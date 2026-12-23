using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    internal sealed class LocalSms
    {
        public string Time { get; }
        public string Direction { get; }
        public string Address { get; }
        public string Body { get; }
        public string Name { get; }
        public string Delivery { get; }
        internal string Key { get; }

        // Stable across pages, address-book edits and restarts. The device ID and
        // raw MAP handle in Key must never be returned to the renderer.
        public string Id
        {
            get
            {
                using (var sha = SHA256.Create())
                    return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(Key))).Replace("-", "").ToLowerInvariant();
            }
        }

        internal LocalSms(string key, string time, string direction, string address, string body, string name = "", string delivery = "unknown")
        {
            Key = key;
            Time = time;
            Direction = direction;
            Address = address;
            Body = body;
            Name = name;
            Delivery = direction == "sent" && (delivery == "sent" || delivery == "delivered") ? delivery : "unknown";
        }

        internal LocalSms WithMetadata(string name, string delivery)
        {
            if (name.Length == 0) name = Name;
            if (Direction != "sent" || Delivery == "delivered" || delivery == "unknown") delivery = Delivery;
            return name == Name && delivery == Delivery ? this :
                new LocalSms(Key, Time, Direction, Address, Body, name, delivery);
        }
    }

    internal sealed class SmsArchive
    {
        private const int PageSize = 256;
        private const int SizeLimit = 128 * 1024 * 1024;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private readonly string path;

        // Readers can keep using the previous immutable snapshot during Bluetooth or disk I/O.
        private sealed class Snapshot
        {
            internal readonly LocalSms[] Messages;
            internal readonly DateTime? LastSync;
            internal readonly byte[] ArchiveId;

            internal Snapshot(LocalSms[] messages, DateTime? lastSync, byte[] archiveId = null)
            {
                Messages = messages;
                LastSync = lastSync;
                ArchiveId = archiveId;
            }
        }

        private volatile Snapshot current;
        public int Count => current.Messages.Length;
        public DateTime? LastSyncUtc => current.LastSync;

        public SmsArchive(string rootDirectory)
        {
            try
            {
                var directory = Directory.CreateDirectory(rootDirectory);
                path = Path.Combine(directory.FullName, "sms.dat");
                current = Load();
            }
            catch (ArchiveError) { throw; }
            catch (Exception) { throw new ArchiveError("Windows couldn't open the local message folder."); }
        }

        public List<LocalSms> Search(string query, int offset, int limit)
        {
            if (offset < 0 || limit < 0) throw new ArgumentOutOfRangeException();
            var text = (query ?? "").Trim();
            IEnumerable<LocalSms> rows = current.Messages;
            if (text.Length != 0)
                rows = rows.Where(m => m.Address.IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0 ||
                                       m.Body.IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0 ||
                                       m.Time.IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0);
            return rows.Skip(offset).Take(limit).ToList();
        }

        public async Task<int> SyncAsync(string deviceId, CancellationToken token, Action<int> progress)
        {
            return await SyncFromAsync(deviceId, token, progress, null, null).ConfigureAwait(false);
        }

        // The tests supply in-memory listing and read functions. The app always uses one MAP session.
        internal async Task<int> SyncFromAsync(string deviceId, CancellationToken token, Action<int> progress,
            Func<string, int, int, CancellationToken, Task<IReadOnlyList<MapItem>>> list,
            Func<string, CancellationToken, Task<byte[]>> read, Func<string, CancellationToken, Task<int>> count = null)
        {
            if (string.IsNullOrWhiteSpace(deviceId)) throw new ArchiveError("Choose a paired phone first.");
            token.ThrowIfCancellationRequested();
            using (AcquireWriter())
            {
                current = Load();
                var known = current.Messages.ToDictionary(m => m.Key, StringComparer.Ordinal);
                var earlier = known.Values.ToLookup(m => m.Key.Substring(0, m.Key.LastIndexOf('|') + 1), StringComparer.Ordinal);
                var updates = new Dictionary<string, LocalSms>(StringComparer.Ordinal);
                var pending = new List<LocalSms>();
                var listed = new HashSet<string>(StringComparer.Ordinal);
                var moved = new List<Func<Task>>();
                int copied = 0;
                int skipped = 0;
                // Enrich previously saved texts from the regular listing.
                // Never fetch a known body just to look for a name.
                void Enrich(string key, MapItem item, string name)
                {
                    var next = known[key].WithMetadata(name, item.Delivery);
                    if (next != known[key]) known[key] = updates[key] = next;
                }
                async Task CopyText(MapItem item, string folder, string key, string address, string name)
                {
                    var time = FormatTime(item.Timestamp);
                    if (time == null) { skipped++; return; }
                    var bytes = await read(item.Handle, token).ConfigureAwait(false);
                    token.ThrowIfCancellationRequested();
                    string[] header;
                    var body = ExtractText(bytes, item.Type, out header);
                    if (body == null) { skipped++; return; }
                    if (name.Length == 0) name = SmsParticipant.FromHeader(header, folder == "inbox", address);
                    var sms = new LocalSms(key, time, folder, address, body);
                    pending.Add(sms);
                    var enriched = sms.WithMetadata(name, item.Delivery);
                    known.Add(key, enriched);
                    if (enriched != sms) updates[key] = enriched;
                    copied++;
                    progress?.Invoke(copied);
                }
                async Task CopyPage(string folder, IReadOnlyList<MapItem> items)
                {
                    foreach (var item in items)
                    {
                        token.ThrowIfCancellationRequested();
                        if (string.IsNullOrWhiteSpace(item.Type)) { skipped++; continue; }
                        if (!IsSms(item.Type)) continue;
                        string handle = deviceId + "|" + item.Handle.ToUpperInvariant().PadLeft(16, '0') + "|";
                        string key = handle + item.Timestamp;
                        bool incoming = folder == "inbox";
                        string address = incoming ? item.Sender : item.Recipient;
                        string name = SmsParticipant.Clean(incoming ? item.SenderName : item.RecipientName, address);
                        LocalSms previous;
                        if (known.TryGetValue(key, out previous))
                        {
                            listed.Add(key);
                            if (previous.Direction == folder && previous.Address == address) Enrich(key, item, name);
                            continue;
                        }
                        // A time zone or clock change lists the same text at another wall time.
                        // Decide after the whole folder: if the saved time is listed as well,
                        // or was already matched, these are two texts.
                        var shifted = earlier[handle].Where(m => m.Direction == folder && m.Address == address &&
                            SameMoment(m.Key.Substring(handle.Length), item.Timestamp)).Select(m => m.Key).ToArray();
                        Func<Task> copy = () => CopyText(item, folder, key, address, name);
                        if (shifted.Length == 0) await copy().ConfigureAwait(false);
                        else moved.Add(() =>
                        {
                            if (!listed.Add(key)) return Task.CompletedTask;
                            var same = shifted.FirstOrDefault(listed.Add);
                            if (same == null) return copy();
                            Enrich(same, item, name);
                            return Task.CompletedTask;
                        });
                    }
                }
                async Task CopyMoved()
                {
                    foreach (var decide in moved)
                    {
                        token.ThrowIfCancellationRequested();
                        await decide().ConfigureAwait(false);
                    }
                    moved.Clear();
                }
                // Some phones return fewer rows than asked for although there are more.
                // Go on after the received rows. False ends the backup where it is.
                async Task<bool> CopyRest(string folder, int rows, HashSet<string> pageStarts)
                {
                    int total;
                    try { total = await count(folder, token).ConfigureAwait(false); }
                    catch (Exception) when (!token.IsCancellationRequested) { return false; }
                    for (bool more = false; rows < total && rows <= ushort.MaxValue; more = true)
                    {
                        token.ThrowIfCancellationRequested();
                        IReadOnlyList<MapItem> items;
                        // The total can include items that are never listed. Until a further
                        // page has arrived, a refusal only means that there is none.
                        try { items = await list(folder, rows, PageSize, token).ConfigureAwait(false); }
                        catch (Exception) when (!more && !token.IsCancellationRequested) { return false; }
                        if (items.Count == 0 || items.Count > PageSize ||
                            !pageStarts.Add(items[0].Handle + "|" + items[0].Timestamp)) break;
                        await CopyPage(folder, items).ConfigureAwait(false);
                        rows += items.Count;
                        if (pending.Count != 0) Save(pending, current.LastSync, updates);
                    }
                    await CopyMoved().ConfigureAwait(false);
                    return true;
                }
                try
                {
                    using (var phone = list == null ? await MapClient.OpenAsync(deviceId, token).ConfigureAwait(false) : null)
                    {
                        if (phone != null)
                        {
                            list = phone.ListAsync;
                            read = phone.ReadAsync;
                            count = phone.CountAsync;
                        }
                        var ends = new List<Func<Task<bool>>>();
                        foreach (string folder in new[] { "inbox", "sent" })
                        {
                            // Walk all metadata, even past known pages. Older imported messages
                            // can appear anywhere. Only request bodies for missing identities.
                            var pageStarts = new HashSet<string>(StringComparer.Ordinal);
                            int rows = 0;
                            for (int offset = 0; ; offset += PageSize)
                            {
                                token.ThrowIfCancellationRequested();
                                if (offset > ushort.MaxValue)
                                    throw new ArchiveError("This folder exceeds the Bluetooth message listing limit.");
                                var items = await list(folder, offset, PageSize, token).ConfigureAwait(false);
                                if (items.Count > PageSize || (items.Count == PageSize &&
                                    !pageStarts.Add(items[0].Handle + "|" + items[0].Timestamp)))
                                    throw new ArchiveError("The phone returned an inconsistent message list. Try again.");
                                await CopyPage(folder, items).ConfigureAwait(false);
                                rows += items.Count;
                                if (items.Count < PageSize)
                                {
                                    if (items.Count != 0)
                                    {
                                        pageStarts.Add(items[0].Handle + "|" + items[0].Timestamp);
                                        ends.Add(() => CopyRest(folder, rows, pageStarts));
                                    }
                                    break;
                                }
                                if (pending.Count != 0) Save(pending, current.LastSync, updates);
                            }
                            await CopyMoved().ConfigureAwait(false);
                        }
                        // Last, because a phone that does not support the count ends the session.
                        if (count != null)
                        {
                            if (pending.Count != 0) Save(pending, current.LastSync, updates);
                            foreach (var rest in ends) if (!await rest().ConfigureAwait(false)) break;
                        }
                    }
                    token.ThrowIfCancellationRequested();
                    if (skipped != 0)
                    {
                        string saved = copied == 1 ? "1 new text saved." : copied + " new texts saved.";
                        string missing = skipped == 1 ? "1 text was" : skipped + " texts were";
                        throw new ArchiveError("Backup incomplete. " + saved + " " + missing + " unavailable or unreadable.");
                    }
                }
                catch (Exception ex)
                {
                    // Keep successfully decoded messages on interruption, but never mark a
                    // partial sync complete. A later attempt resumes by identity.
                    if (pending.Count != 0 && !(ex is SaveError)) Save(pending, current.LastSync, updates);
                    token.ThrowIfCancellationRequested();
                    if (ex is ArchiveError) throw;
                    if (ex is OperationCanceledException)
                        throw new ArchiveError("The phone took too long to respond. Try again.");
                    throw new ArchiveError("Couldn't finish copying texts. Check Bluetooth and allow message access on the phone.");
                }
                Save(pending, DateTime.UtcNow, updates);
                return copied;
            }
        }

        private static bool IsSms(string type) =>
            string.Equals(type, "SMS_GSM", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(type, "SMS_CDMA", StringComparison.OrdinalIgnoreCase);

        private static DateTimeOffset? ParseTime(string stamp)
        {
            if (stamp.Length == 20) stamp = stamp.Insert(18, ":");
            DateTimeOffset value;
            return DateTimeOffset.TryParseExact(stamp,
                new[] { "yyyyMMdd'T'HHmmss", "yyyyMMdd'T'HHmmsszzz", "yyyyMMdd'T'HHmmss'Z'" },
                CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out value) ? value : (DateTimeOffset?)null;
        }

        // Keep the phone's wall time for display. The key retains the original UTC offset.
        private static string FormatTime(string stamp) =>
            ParseTime(stamp)?.ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture);

        // Zones differ by whole quarters of an hour, at most 26 hours apart. With an
        // offset on both sides the moment itself is known and has to be equal.
        private static bool SameMoment(string saved, string listed)
        {
            var a = ParseTime(saved);
            var b = ParseTime(listed);
            if (a == null || b == null) return false;
            const int WallTime = 15;
            if (saved.Length > WallTime && listed.Length > WallTime) return a == b;
            var shift = (a.Value.DateTime - b.Value.DateTime).Duration();
            return shift <= TimeSpan.FromHours(26) && shift.Ticks % TimeSpan.FromMinutes(15).Ticks == 0;
        }

        internal static string ExtractText(byte[] bytes, string type) => ExtractText(bytes, type, out _);

        private static string ExtractText(byte[] bytes, string type, out string[] header)
        {
            header = null;
            // MAP 1.4.3 §3.1.3. UTF-8 SMS has exactly one MSG block. LENGTH is in
            // octets, including the two delimiters and all three framing CRLFs.
            if (!IsSms(type) || bytes == null || bytes.Length > 4 * 1024 * 1024) return null;
            string raw;
            try { raw = Utf8.GetString(bytes); }
            catch (DecoderFallbackException) { return null; }
            const string start = "BEGIN:MSG\r\n";
            const string end = "\r\nEND:MSG\r\n";
            const string trailer = end + "END:BBODY\r\nEND:BENV\r\nEND:BMSG";
            if (raw.EndsWith("\r\n", StringComparison.Ordinal)) raw = raw.Substring(0, raw.Length - 2);
            if (!raw.StartsWith("BEGIN:BMSG\r\n", StringComparison.Ordinal) ||
                !raw.EndsWith(trailer, StringComparison.Ordinal)) return null;
            int marker = raw.IndexOf("\r\n" + start, StringComparison.Ordinal);
            if (marker < 0 || marker > 65536) return null;
            header = raw.Substring(0, marker).Split(new[] { "\r\n" }, StringSplitOptions.None);
            int envelope = Array.IndexOf(header, "BEGIN:BENV");
            int body = Array.IndexOf(header, "BEGIN:BBODY");
            if (envelope < 1 || body <= envelope) return null;
            var typed = header.Take(envelope).Where(h => h.StartsWith("TYPE:", StringComparison.Ordinal)).ToArray();
            if (typed.Length != 1 || !string.Equals(typed[0], "TYPE:" + type, StringComparison.OrdinalIgnoreCase))
                return null;
            var fields = header.Skip(body + 1).ToArray();
            if (fields.Count(h => h.StartsWith("CHARSET:", StringComparison.Ordinal)) != 1 ||
                !fields.Contains("CHARSET:UTF-8", StringComparer.OrdinalIgnoreCase) ||
                fields.Any(h => h.StartsWith("ENCODING:", StringComparison.Ordinal) && h != "ENCODING:8BIT"))
                return null;
            var lengths = fields.Where(h => h.StartsWith("LENGTH:", StringComparison.Ordinal)).ToArray();
            int length;
            if (lengths.Length != 1 || !int.TryParse(lengths[0].Substring(7).Trim(), NumberStyles.None,
                CultureInfo.InvariantCulture, out length)) return null;
            int from = marker + 2 + start.Length;
            int count = raw.Length - trailer.Length - from;
            if (count < 0) return null;
            var text = raw.Substring(from, count);
            if (length != Utf8.GetByteCount(text) + start.Length + end.Length) return null;
            if (text.Contains("\r\nEND:MSG\r\n")) return null;
            // Android's MAP encoder escapes occurrences within a line as well.
            return text.Replace("/END:MSG", "END:MSG");
        }

        private FileStream AcquireWriter()
        {
            // Only one writer may update a directory, even across app instances.
            try { return new FileStream(path + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (Exception) { throw new ArchiveError("The local message archive is busy or unavailable. Try again."); }
        }

        private Snapshot Load()
        {
            try
            {
                byte[] encrypted;
                FileStream file;
                try { file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete); }
                catch (FileNotFoundException) { return new Snapshot(Array.Empty<LocalSms>(), null); }
                using (file)
                using (var input = new BinaryReader(file))
                {
                    if (file.Length > SizeLimit) throw new InvalidDataException();
                    encrypted = input.ReadBytes((int)file.Length);
                }
                var plain = ProtectedData.Unprotect(encrypted, null, DataProtectionScope.CurrentUser);
                try
                {
                    using (var data = new MemoryStream(plain, false))
                    using (var reader = new BinaryReader(data, Utf8))
                    {
                        if (reader.ReadInt32() != 1) throw new InvalidDataException();
                        long ticks = reader.ReadInt64();
                        int count = reader.ReadInt32();
                        if (count < 0 || count > plain.Length / 25) throw new InvalidDataException();
                        var names = ReadMetadata(".names", NamesPurpose);
                        var receipts = ReadMetadata(".delivery", DeliveryPurpose);
                        var messages = new LocalSms[count];
                        for (int i = 0; i < count; i++)
                        {
                            var key = reader.ReadString();
                            messages[i] = new LocalSms(key, reader.ReadString(), reader.ReadString(),
                                reader.ReadString(), reader.ReadString(), names.TryGetValue(key, out var name) ? name : "",
                                receipts.TryGetValue(key, out var status) ? status : "unknown");
                        }
                        if (data.Position != data.Length) throw new InvalidDataException();
                        var id = ArchiveId(encrypted);
                        var last = ticks == 0 ? (DateTime?)null : new DateTime(ticks, DateTimeKind.Utc);
                        return new Snapshot(messages, ReadCheckTime(id) ?? last, id);
                    }
                }
                finally { Array.Clear(plain, 0, plain.Length); }
            }
            catch (Exception) { throw new ArchiveError("Couldn't read the protected message archive. Check your Windows account."); }
        }

        // Bind the small success stamp to the exact protected archive. When a partial
        // save replaces that file, its embedded previous success time remains authoritative.
        private static byte[] ArchiveId(byte[] encrypted)
        {
            using (var sha = SHA256.Create()) return sha.ComputeHash(encrypted);
        }

        private DateTime? ReadCheckTime(byte[] id)
        {
            try
            {
                using (var file = new FileStream(path + ".checked", FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                using (var input = new BinaryReader(file))
                {
                    if (file.Length < 1 || file.Length > 4096) return null;
                    var stamp = ProtectedData.Unprotect(input.ReadBytes((int)file.Length), id, DataProtectionScope.CurrentUser);
                    if (stamp.Length != sizeof(long)) return null;
                    return new DateTime(BitConverter.ToInt64(stamp, 0), DateTimeKind.Utc);
                }
            }
            catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            catch (CryptographicException) { return null; }
            catch (ArgumentOutOfRangeException) { return null; }
        }

        // Names are optional and rebuildable. Keep the original v1 SMS archive
        // readable by older apps and protect the separate cache under the same
        // Windows account. A missing or damaged cache must not hide any messages.
        private static readonly byte[] NamesPurpose = Utf8.GetBytes("WhatsBackUp SMS names v1");
        private static readonly byte[] DeliveryPurpose = Utf8.GetBytes("WhatsBackUp SMS delivery v1");

        private Dictionary<string, string> ReadMetadata(string suffix, byte[] purpose)
        {
            var names = new Dictionary<string, string>(StringComparer.Ordinal);
            try
            {
                using (var file = new FileStream(path + suffix, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                using (var input = new BinaryReader(file))
                {
                    if (file.Length < 1 || file.Length > SizeLimit) return names;
                    var plain = ProtectedData.Unprotect(input.ReadBytes((int)file.Length), purpose, DataProtectionScope.CurrentUser);
                    try
                    {
                        using (var data = new MemoryStream(plain, false))
                        using (var reader = new BinaryReader(data, Utf8))
                            while (data.Position < data.Length)
                            {
                                var key = reader.ReadString();
                                names[key] = reader.ReadString();
                            }
                    }
                    finally { Array.Clear(plain, 0, plain.Length); }
                }
            }
            catch (Exception) { names.Clear(); }
            return names;
        }

        private void Save(List<LocalSms> pending, DateTime? lastSync, Dictionary<string, LocalSms> updates)
        {
            // Publish the new sync stamp and participant labels together. The
            // desktop may refresh its conversation list as soon as the stamp changes.
            var saved = SaveMessages(pending, lastSync);
            if (updates.Count == 0) { current = saved; return; }
            var next = saved.Messages.Select(m => updates.TryGetValue(m.Key, out var row) ? row : m).ToArray();
            current = new Snapshot(next, saved.LastSync, saved.ArchiveId);
            if (updates.Values.Any(m => m.Name.Length != 0))
                WriteMetadata(next, ".names", NamesPurpose, m => m.Name);
            if (updates.Values.Any(m => m.Delivery != "unknown"))
                WriteMetadata(next, ".delivery", DeliveryPurpose, m => m.Delivery == "unknown" ? "" : m.Delivery);
            updates.Clear();
        }

        private void WriteMetadata(LocalSms[] next, string suffix, byte[] purpose, Func<LocalSms, string> select)
        {
            try
            {
                using (var data = new MemoryStream())
                using (var writer = new BinaryWriter(data, Utf8))
                {
                    try
                    {
                        foreach (var sms in next)
                        {
                            var value = select(sms);
                            if (value.Length == 0) continue;
                            writer.Write(sms.Key);
                            writer.Write(value);
                            if (data.Length > SizeLimit) return;
                        }
                        var plain = data.ToArray();
                        try
                        {
                            var encrypted = ProtectedData.Protect(plain, purpose, DataProtectionScope.CurrentUser);
                            if (encrypted.Length <= SizeLimit) ReplaceFile(path + suffix, encrypted);
                        }
                        finally { Array.Clear(plain, 0, plain.Length); }
                    }
                    finally { Array.Clear(data.GetBuffer(), 0, (int)data.Length); }
                }
            }
            catch (Exception) { /* The protected messages were already saved. */ }
        }

        private Snapshot SaveMessages(List<LocalSms> pending, DateTime? lastSync)
        {
            try
            {
                if (pending.Count == 0 && current.ArchiveId != null && lastSync.HasValue)
                {
                    var stamp = ProtectedData.Protect(BitConverter.GetBytes(lastSync.Value.Ticks),
                        current.ArchiveId, DataProtectionScope.CurrentUser);
                    ReplaceFile(path + ".checked", stamp);
                    return new Snapshot(current.Messages, lastSync, current.ArchiveId);
                }
                var next = pending.Concat(current.Messages).OrderByDescending(m => m.Time, StringComparer.Ordinal).ToArray();
                byte[] encrypted;
                using (var data = new MemoryStream())
                using (var writer = new BinaryWriter(data, Utf8))
                {
                    writer.Write(1);
                    writer.Write(lastSync?.Ticks ?? 0L);
                    writer.Write(next.Length);
                    foreach (var message in next)
                    {
                        writer.Write(message.Key);
                        writer.Write(message.Time);
                        writer.Write(message.Direction);
                        writer.Write(message.Address);
                        writer.Write(message.Body);
                        if (data.Length > SizeLimit) throw new SaveError();
                    }
                    var plain = data.ToArray();
                    Array.Clear(data.GetBuffer(), 0, (int)data.Length);
                    try { encrypted = ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser); }
                    finally { Array.Clear(plain, 0, plain.Length); }
                }
                if (encrypted.Length > SizeLimit) throw new SaveError();
                var updated = new Snapshot(next, lastSync, ArchiveId(encrypted));
                ReplaceFile(path, encrypted);
                pending.Clear();
                return updated;
            }
            catch (Exception) { throw new SaveError(); }
        }

        internal static void ReplaceFile(string target, byte[] encrypted)
        {
            string temp = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    output.Write(encrypted, 0, encrypted.Length);
                    output.Flush(true);
                }
                if (File.Exists(target)) File.Replace(temp, target, null);
                else File.Move(temp, target);
            }
            catch (Exception)
            {
                try { File.Delete(temp); } catch (Exception) { /* Only protected bytes were written. */ }
                throw;
            }
        }

        private class ArchiveError : InvalidOperationException
        {
            internal ArchiveError(string message) : base(message) { }
        }

        private sealed class SaveError : ArchiveError
        {
            internal SaveError() : base("Couldn't save the protected message archive. Check available disk space and folder access.") { }
        }
    }
}
