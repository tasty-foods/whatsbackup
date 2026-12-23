using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;

namespace Keyphone
{
    internal static class ArchiveTests
    {
        public static void Run()
        {
            RunIsolated(CheckArchive);
            RunIsolated(CheckNames);
            RunIsolated(CheckDelivery);
            RunIsolated(CheckTimeZone);
            RunIsolated(CheckShortPages);
            RunIsolated(CheckPhonebook);
        }

        private static Task CheckPhonebook(string home)
        {
            var rows = new[] { new PhoneContact("SYNTHETIC", "+12025550123") };
            var contactBook = new Phonebook(rows, DateTime.UtcNow);
            contactBook.Save(home, "A");
            var stored = Phonebook.Load(home, "A");
            var file = Path.Combine(home, "contacts.dat");
            Check(stored.Imported == contactBook.Imported && stored.Rows.Single().Name == "SYNTHETIC" &&
                !Encoding.UTF8.GetString(File.ReadAllBytes(file)).Contains("SYNTHETIC"), "Protected phonebook snapshot");
            Check(Phonebook.Load(home, "B").Rows.Length == 0, "Only original phone can use the snapshot");
            File.WriteAllBytes(file, new byte[] { 1,2,3 });
            Check(Phonebook.Load(home, "A").Rows.Length == 0, "Corrupted contacts don't block SMS access");
            return Task.CompletedTask;
        }

        private static async Task CheckDelivery(string home)
        {
            var phone = new Phone();
            var archive = new SmsArchive(home);
            const string address = "recipient_addressing='+1555' ";
            phone.Inbox = new[] { Item("1", attributes: "sender_addressing='+1555' delivery_status='delivered'") };
            phone.Sent = new[] { Item("2", attributes: address + "read='yes' sent='no'") };
            await phone.Copy(archive);
            Check(archive.Search("", 0, 10).All(m => m.Delivery == "unknown"), "Read flag and inbox are not delivery");
            var first = archive.Search("", 0, 10).Single(m => m.Direction == "sent");
            var original = File.ReadAllBytes(Path.Combine(home, "sms.dat"));
            phone.Reads.Clear();
            foreach (var fields in new[] { "sent='yes'", "delivery_status='unknown'", "delivery_status='delivered'",
                "sent='yes'", "delivery_status='sent'", "delivery_status='unknown'" })
            {
                phone.Sent = new[] { Item("2", attributes: address + fields) };
                Check(await phone.Copy(archive) == 0, "Status refresh never duplicates SMS");
                archive = new SmsArchive(home);
                var next = archive.Search("", 0, 10).Single(m => m.Id == first.Id);
                Check(next.Delivery == (fields.Contains("delivered") || first.Delivery == "delivered" ? "delivered" : "sent"),
                    "Sent and delivered reports persist without downgrades");
                first = next;
            }
            Check(phone.Reads.Count == 0 && original.SequenceEqual(File.ReadAllBytes(Path.Combine(home, "sms.dat"))),
                "Receipt refresh leaves protected bodies intact");
            Check(Item("3", attributes: "delivery_status='SENT'").Delivery == "sent" &&
                Item("4", attributes: "delivery_status='read'").Delivery == "unknown", "Receipt values restricted to MAP");
        }

        // A phone lists every text at another wall time after a journey or a clock change.
        private static async Task CheckTimeZone(string home)
        {
            var archive = new SmsArchive(home);
            const string alice = "sender_addressing='Alice' recipient_addressing='Bob' sender_name='SYNTHETIC Alice'";
            const string original = "20261220T103000";
            var phone = new Phone { Inbox = new[] { Item("1"), Item("2", time: "20261220T235907") }, Sent = new[] { Item("3") } };
            Check(await phone.Copy(archive) == 3, "first copy");
            var ids = archive.Search("", 0, 10).Select(m => m.Id + m.Time).ToArray();
            phone.Reads.Clear();
            foreach (var hours in new[] { 1, -5.5, 14, -12, 26, 0.25 })
            {
                Func<string, string> shift = time => DateTime.ParseExact(time, "yyyyMMdd'T'HHmmss", null).AddHours(hours).ToString("yyyyMMdd'T'HHmmss");
                phone.Inbox = new[] { Item("1", time: shift(original), attributes: alice), Item("2", time: shift("20261220T235907")) };
                phone.Sent = new[] { Item("3", time: shift(original)) };
                Check(await phone.Copy(archive) == 0 && phone.Reads.Count == 0, "same texts after a shift of " + hours + " hours");
                archive = new SmsArchive(home);
                Check(archive.Search("", 0, 10).Select(m => m.Id + m.Time).SequenceEqual(ids), "saved texts keep their time and identity");
            }
            Check(archive.Search("", 0, 10).Count(m => m.Name == "SYNTHETIC Alice") == 1, "names still arrive after a shift");

            // Anything less certain is another text and is copied.
            const string carol = "sender_addressing='Carol' recipient_addressing='Carol'";
            foreach (var other in new[] { Item("1", time: "20261220T113000", attributes: carol), Item("1", time: "20261220T113001"),
                Item("1", time: "20261220T104000"), Item("1", time: "20261221T124500"), Item("4", time: "20261220T113000") })
            {
                phone.Inbox = new[] { other };
                phone.Sent = Array.Empty<MapItem>();
                Check(await phone.Copy(archive) == 1, "different text " + other.Handle + " " + other.Timestamp);
            }
            phone.Inbox = Array.Empty<MapItem>();
            phone.Sent = new[] { Item("1", time: "20261220T123000", attributes: "sender_addressing='Alice' recipient_addressing='Alice'") };
            Check(await phone.Copy(archive) == 1 && archive.Count == 9, "the other direction is another text");

            // Two texts in one listing are two texts, whichever comes first.
            phone.Sent = Array.Empty<MapItem>();
            phone.Inbox = new[] { Item("5", time: "20261220T100000"), Item("5", time: "20261220T110000") };
            Check(await phone.Copy(archive) == 2 && await phone.Copy(archive) == 0, "both new");
            phone.Inbox = new[] { Item("6", time: "20261220T100000") };
            Check(await phone.Copy(archive) == 1, "one saved");
            phone.Inbox = new[] { Item("6", time: "20261220T110000"), Item("6", time: "20261220T100000") };
            Check(await phone.Copy(archive) == 1 && await phone.Copy(archive) == 0, "saved text listed after a newer one");
            Check(await phone.Copy(archive, "PHONE-B") == 2, "another phone never matches");

            // A text arriving during the listing pushes an entry onto the next page as well.
            phone.Inbox = new[] { Item("8", time: "20261220T100000") };
            Check(await phone.Copy(archive) == 1, "saved before the shift");
            phone.Inbox = new[] { Item("8", time: "20261220T110000"), Item("8", time: "20261220T110000"), Item("8", time: "20261220T110000") };
            Check(await phone.Copy(archive) == 0, "one shifted text listed repeatedly");

            // An explicit offset identifies the moment, whatever the wall time.
            phone.Inbox = new[] { Item("7", time: "20261220T100000+0100") };
            Check(await phone.Copy(archive) == 1, "saved with an offset");
            phone.Inbox = new[] { Item("7", time: "20261220T040000-0500") };
            Check(await phone.Copy(archive) == 0, "same moment in another zone");
            phone.Inbox = new[] { Item("7", time: "20261220T110000+0100") };
            Check(await phone.Copy(archive) == 1, "one hour later in the same zone");
        }

        // Some phones return fewer rows than asked for although there are more.
        private static async Task CheckShortPages(string home)
        {
            Func<int, int, MapItem[]> items = (from, n) => Enumerable.Range(from, n).Select(i => Item(i.ToString("X"))).ToArray();
            Func<Phone> create = () => new Phone { Inbox = items(1, 250), Sent = items(1001, 130), Cap = 100 };
            int next = 0;
            Func<SmsArchive> empty = () => new SmsArchive(Directory.CreateDirectory(Path.Combine(home, "a" + ++next)).FullName);
            try
            {
                var phone = create();
                phone.Total = folder => folder == "inbox" ? 250 : 130;
                var archive = empty();
                Check(await phone.Copy(archive) == 380 && archive.Count == 380 && archive.LastSyncUtc != null &&
                    phone.Counts == 2 && phone.Lists == 5, "read on until the reported total");
                Check(await phone.Copy(archive) == 0 && phone.Reads.Count == 380, "repeat reads no bodies");

                // Whatever goes wrong with the count, the backup ends as it does without one.
                foreach (Func<string, int> total in new Func<string, int>[] { null, folder => { throw new IOException("SYNTHETIC"); },
                    folder => { throw new OperationCanceledException(); }, folder => 100, folder => 0 })
                {
                    phone = create();
                    phone.Total = total;
                    archive = empty();
                    Check(await phone.Copy(archive) == 200 && archive.LastSyncUtc != null && phone.Lists == 2, "unusable count changes nothing");
                }
                // A total can include items that are never listed.
                phone = create();
                phone.Inbox = items(1, 40);
                phone.Sent = Array.Empty<MapItem>();
                phone.Total = folder => 45;
                Check(await phone.Copy(empty()) == 40 && phone.Lists == 3 && phone.Counts == 1, "empty page ends the folder");
                phone.Lists = 0;
                phone.OnList = (folder, offset) => { if (offset == 40) throw new IOException("SYNTHETIC"); };
                archive = empty();
                Check(await phone.Copy(archive) == 40 && archive.LastSyncUtc != null, "nothing after the listed texts");
                phone = create();
                phone.Repeat = true;
                phone.Total = folder => 5000;
                Check(await phone.Copy(empty()) == 200 && phone.Lists == 4, "a phone that ignores offsets ends after one repeated page");

                phone = create();
                phone.Total = folder => 250;
                phone.OnList = (folder, offset) => { if (offset == 200) throw new IOException("SYNTHETIC"); };
                archive = empty();
                await ExpectFailure(phone.Copy(archive), "connection lost between further pages");
                Check(archive.Count == 300 && archive.LastSyncUtc == null, "keeps what was read");
                using (var stop = new CancellationTokenSource())
                {
                    phone = create();
                    phone.Total = folder => { stop.Cancel(); throw new OperationCanceledException(); };
                    archive = empty();
                    try { await phone.Copy(archive, cancel: stop.Token); throw new Exception("Expected cancellation."); }
                    catch (OperationCanceledException) { }
                    Check(archive.Count == 200 && archive.LastSyncUtc == null, "cancelled during the count");
                }
            }
            finally { foreach (var folder in Directory.GetDirectories(home)) Directory.Delete(folder, true); }
        }

        private static void RunIsolated(Func<string, Task> test)
        {
            string directory = Path.Combine(Path.GetTempPath(), "KeyphoneArchiveTests-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            try { Task.Run(() => test(directory)).GetAwaiter().GetResult(); }
            finally
            {
                foreach (string file in Directory.GetFiles(directory)) File.Delete(file);
                Directory.Delete(directory);
            }
        }

        private static void Check(bool passed, string test)
        {
            if (!passed) throw new Exception("SMS archive test failed: " + test);
        }

        private static MapItem Item(string handle, string type = "SMS_GSM", string time = "20261220T103000",
            string attributes = "sender_addressing='Alice' recipient_addressing='Bob'")
        {
            string xml = "<msg type='" + type + "' handle='" + handle + "' datetime='" + time + "' " + attributes + " />";
            using (var reader = XmlReader.Create(new StringReader(xml)))
            {
                reader.MoveToContent();
                return new MapItem(reader);
            }
        }

        private static byte[] Message(string body, string type = "SMS_GSM")
        {
            var block = "BEGIN:MSG\r\n" + body + "\r\nEND:MSG\r\n";
            return Encoding.UTF8.GetBytes("BEGIN:BMSG\r\nVERSION:1.0\r\nSTATUS:UNREAD\r\nTYPE:" + type +
                "\r\nFOLDER:telecom/msg/inbox\r\nBEGIN:VCARD\r\nVERSION:2.1\r\nTEL:555\r\nEND:VCARD\r\n" +
                "BEGIN:BENV\r\nBEGIN:BBODY\r\nCHARSET:UTF-8\r\nLENGTH:" + Encoding.UTF8.GetByteCount(block) +
                "\r\n" + block + "END:BBODY\r\nEND:BENV\r\nEND:BMSG\r\n");
        }

        private sealed class Phone
        {
            internal MapItem[] Inbox = Array.Empty<MapItem>();
            internal MapItem[] Sent = Array.Empty<MapItem>();
            internal readonly List<string> Reads = new List<string>();
            internal Func<string, byte[]> Reply = h => Message("SYNTHETIC ARCHIVE TEXT");
            internal int Lists;
            internal bool Repeat;
            internal int Cap = int.MaxValue;
            internal int Counts;
            internal Func<string, int> Total;
            internal Action<string, int> OnList;

            internal Task<int> Copy(SmsArchive archive, string id = "PHONE-A", Action<int> progress = null,
                CancellationToken cancel = default(CancellationToken))
            {
                return archive.SyncFromAsync(id, cancel, progress, (folder, offset, limit, token) =>
                {
                    Lists++;
                    OnList?.Invoke(folder, offset);
                    var rows = folder == "inbox" ? Inbox : Sent;
                    return Task.FromResult<IReadOnlyList<MapItem>>(rows.Skip(Repeat ? 0 : offset).Take(Math.Min(Cap, limit)).ToArray());
                }, (handle, token) =>
                {
                    Reads.Add(handle);
                    return Task.FromResult(Reply(handle));
                }, Total == null ? (Func<string, CancellationToken, Task<int>>)null : (folder, token) =>
                {
                    Counts++;
                    return Task.FromResult(Total(folder));
                });
            }
        }

        private static async Task ExpectFailure(Task<int> copy, string test)
        {
            try { await copy; }
            catch (InvalidOperationException e)
            {
                Check(!e.Message.Contains("SYNTHETIC") && e.InnerException == null, "private error");
                return;
            }
            throw new Exception("Expected archive failure: " + test);
        }

        private static async Task CheckNames(string directory)
        {
            string file = Path.Combine(directory, "sms.dat");
            const string numbers = "sender_addressing='+1555' recipient_addressing='+1666'";
            const string listed = numbers + " sender_name='SYNTHETIC Alice' recipient_name='SYNTHETIC Bob'";
            var archive = new SmsArchive(directory);
            var phone = new Phone {
                Inbox = new[] { Item("1", attributes: numbers) },
                Sent = new[] { Item("2", attributes: numbers) }
            };
            await phone.Copy(archive);
            var original = File.ReadAllBytes(file);
            var rows = archive.Search(null, 0, 10);
            var ids = rows.Select(m => m.Id).ToArray();
            Check(rows.All(m => m.Name == "" && m.Id.Length == 64 && m.Id.All(Uri.IsHexDigit)) &&
                ids.Distinct().Count() == 2 && !File.Exists(file + ".names"), "stable IDs without names on old archives");
            phone.Reads.Clear();
            phone.Inbox = new[] { Item("1", attributes: listed) };
            phone.Sent = new[] { Item("2", attributes: listed) };
            Check(await phone.Copy(archive) == 0 && phone.Reads.Count == 0 &&
                File.ReadAllBytes(file).SequenceEqual(original), "backfill names without reading bodies or rewriting archive");
            archive = new SmsArchive(directory);
            rows = archive.Search(null, 0, 10);
            Check(rows.Single(m => m.Direction == "inbox").Name == "SYNTHETIC Alice" &&
                rows.Single(m => m.Direction == "sent").Name == "SYNTHETIC Bob" &&
                ids.SequenceEqual(rows.Select(m => m.Id)), "loaded names use the correct direction");
            Check(!Encoding.UTF8.GetString(File.ReadAllBytes(file + ".names")).Contains("SYNTHETIC") &&
                !new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(rows).Contains("PHONE-A"),
                "protected names and no raw keys in RPC");
            Check(archive.Search("Alice", 0, 10).Count == 0, "private names do not expand MCP search");

            const string owner = "BEGIN:VCARD\r\nFN:Owner\r\nTEL:+1999\r\nEND:VCARD\r\n";
            const string recipient = "BEGIN:VCARD\r\nN:Doe;Jane;;Dr.;\r\nTEL;TYPE=CELL:+1 666\r\nEND:VCARD\r\n";
            const string sender = "BEGIN:VCARD\r\nN:Unused\r\nFN;CHARSET=UTF-8:Alice\\, \r\n שלום\r\nTEL:001555\r\nEND:VCARD\r\n";
            string fakeBody = "BEGIN:VCARD\r\nFN:Never trust a text\r\nEND:VCARD";
            var raw = Encoding.UTF8.GetString(Message(fakeBody));
            var prefix = raw.Substring(0, raw.IndexOf("BEGIN:VCARD", StringComparison.Ordinal));
            var suffix = raw.Substring(raw.IndexOf("BEGIN:BBODY", StringComparison.Ordinal));
            phone.Inbox = new[] { Item("3", attributes: numbers), Item("4", attributes: numbers), Item("5", attributes: numbers) };
            phone.Sent = new[] { Item("6", attributes: numbers), Item("7", attributes: numbers) };
            phone.Reply = h => Encoding.UTF8.GetBytes(prefix + (h == "3" ? sender : owner) + "BEGIN:BENV\r\n" +
                (h == "7" ? recipient + owner : h == "4" ? sender : recipient) + suffix);
            Check(await phone.Copy(archive) == 5, "vCard metadata never prevents message backup");
            rows = new SmsArchive(directory).Search("Never trust", 0, 10);
            Check(rows.Count == 5 && rows.Single(m => m.Name == "Alice, שלום").Direction == "inbox" &&
                rows.Single(m => m.Name == "Dr. Jane Doe").Direction == "sent" &&
                rows.Count(m => m.Name == "") == 3 && rows.All(m => m.Body == fakeBody),
                "only the participant's matching vCard, no mismatches, multiple recipients or body injection");
            File.WriteAllBytes(file + ".names", new byte[] { 5, 6, 7 });
            archive = new SmsArchive(directory);
            Check(archive.Count == 7 && archive.Search("", 0, 10).All(m => m.Name == ""), "unreadable cache leaves SMS available");
        }

        private static async Task CheckArchive(string directory)
        {
            var text = "  שלום ☕\r\n/END:MSG\r\n//END:MSG\n\n ";
            Check(SmsArchive.ExtractText(Message(text), "SMS_GSM") == "  שלום ☕\r\nEND:MSG\r\n/END:MSG\n\n ",
                "multiline UTF-8 and escaped MAP delimiters");
            Check(SmsArchive.ExtractText(Message("inline /END:MSG"), "SMS_GSM") == "inline END:MSG",
                "Android inline escaping");
            Check(SmsArchive.ExtractText(Message(""), "SMS_GSM") == "", "empty text");
            Check(SmsArchive.ExtractText(Message("abc", "MMS"), "SMS_GSM") == null, "wrong type");
            var raw = Encoding.UTF8.GetString(Message("abc"));
            Check(SmsArchive.ExtractText(Encoding.UTF8.GetBytes(raw.Replace("LENGTH:25", "LENGTH:99")), "SMS_GSM") == null,
                "wrong byte length");
            Check(SmsArchive.ExtractText(Encoding.UTF8.GetBytes(raw.Replace("END:BBODY", "END:OTHER")), "SMS_GSM") == null,
                "bad envelope");
            var bad = Message("abc");
            bad[raw.IndexOf("abc", StringComparison.Ordinal)] = 0xff;
            Check(SmsArchive.ExtractText(bad, "SMS_GSM") == null, "invalid UTF-8");

            var archive = new SmsArchive(directory);
            Check(archive.Count == 0 && archive.LastSyncUtc == null, "initial empty state");
            var phone = new Phone
            {
                Inbox = new[] { Item("a"), Item("000A"), Item("2", "MMS"), Item("3", "EMAIL"),
                    Item("B"), Item("B", time: "20261220T103001") },
                Sent = new[] { Item("4", "SMS_CDMA", "20261220T103002+0100") },
                Reply = h => Message("SYNTHETIC ARCHIVE TEXT", h == "4" ? "SMS_CDMA" : "SMS_GSM")
            };
            var progress = new List<int>();
            Check(await phone.Copy(archive, progress: progress.Add) == 4, "distinct handles and timestamps");
            Check(progress.SequenceEqual(new[] { 1, 2, 3, 4 }) && phone.Reads.SequenceEqual(new[] { "a", "B", "B", "4" }),
                "progress and metadata filtering");
            var first = archive.Search(null, 0, 1).Single();
            Check(first.Direction == "sent" && first.Address == "Bob" && first.Time == "2026-12-20T10:30:02",
                "newest first and phone wall time");
            Check(archive.Search("alICe", 0, 9).All(m => m.Direction == "inbox")
                && archive.Search("archive", 1, 2).Count == 2 && archive.Search("ALICE", 0, 9).Count == 3, "search and paging");
            var file = Path.Combine(directory, "sms.dat");
            var cipher = Encoding.UTF8.GetString(File.ReadAllBytes(file));
            Check(!cipher.Contains("SYNTHETIC") && !cipher.Contains("PHONE-A") && !cipher.Contains("Alice"), "protected disk data");

            archive = new SmsArchive(directory);
            Check(archive.Count == 4 && archive.LastSyncUtc?.Kind == DateTimeKind.Utc, "reload persisted metadata");
            phone.Reads.Clear();
            var original = File.ReadAllBytes(file);
            var originalTime = archive.LastSyncUtc;
            await Task.Delay(25);
            using (var held = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                Check(await phone.Copy(archive) == 0 && phone.Reads.Count == 0, "repeat avoids body retrieval");
            Check(archive.LastSyncUtc > originalTime && new SmsArchive(directory).LastSyncUtc == archive.LastSyncUtc &&
                original.SequenceEqual(File.ReadAllBytes(file)), "repeat updates success time without rewriting archive");
            var stamp = file + ".checked";
            File.WriteAllBytes(stamp, new byte[] { 1, 2, 3 });
            Check(new SmsArchive(directory).LastSyncUtc == originalTime, "invalid stamp falls back to archive time");
            await phone.Copy(archive);
            phone.Sent = Array.Empty<MapItem>();
            phone.Inbox = new[] { Item("A") };
            Check(await phone.Copy(archive, "PHONE-B") == 1 && archive.Count == 5, "separate phone and no mirror deletions");

            phone.Inbox = Enumerable.Range(1, 256).Select(i => Item(i.ToString("X"), "MMS")).Concat(new[] { Item("CAFE") }).ToArray();
            phone.Lists = 0;
            Check(await phone.Copy(archive) == 1 && phone.Lists == 3 && phone.Reads.Last() == "CAFE", "next metadata page");
            var last = archive.LastSyncUtc;
            phone.Repeat = true;
            await ExpectFailure(phone.Copy(archive), "phone ignores offsets");
            phone.Repeat = false;

            phone.Inbox = new[] { Item("AA"), Item("BB") };
            using (var stop = new CancellationTokenSource())
            {
                try
                {
                    await phone.Copy(archive, progress: n => stop.Cancel(), cancel: stop.Token);
                    throw new Exception("Expected cancellation.");
                }
                catch (OperationCanceledException) { }
            }
            archive = new SmsArchive(directory);
            Check(archive.Count == 7 && archive.LastSyncUtc == last, "interrupted copy retains saved data");
            phone.Reply = h => { throw new IOException("SYNTHETIC"); };
            await ExpectFailure(phone.Copy(archive), "connection failure");
            phone.Reply = h => Message("SYNTHETIC ARCHIVE TEXT");
            Check(await phone.Copy(archive) == 1 && phone.Reads.Last() == "BB", "resume only missing texts");

            await phone.Copy(archive);
            var complete = archive.LastSyncUtc;
            phone.Inbox = new[] { Item("C1"), Item("C2") };
            phone.Sent = new[] { Item("C3") };
            phone.Reads.Clear();
            phone.Reply = h => h == "C1" ? null : Message("SYNTHETIC ARCHIVE TEXT");
            try
            {
                await phone.Copy(archive);
                throw new Exception("A missing message was marked complete.");
            }
            catch (InvalidOperationException e)
            {
                Check(e.Message.Contains("incomplete") && e.Message.Contains("2 new texts saved"), "partial status");
            }
            archive = new SmsArchive(directory);
            Check(archive.Count == 10 && archive.LastSyncUtc == complete &&
                phone.Reads.SequenceEqual(new[] { "C1", "C2", "C3" }), "unavailable item allows later inbox and sent messages");
            File.Delete(stamp);
            Check(new SmsArchive(directory).LastSyncUtc == complete, "partial save incorporates previous successful check");
            phone.Reads.Clear();
            phone.Reply = h => Message("SYNTHETIC ARCHIVE TEXT");
            Check(await phone.Copy(archive) == 1 && phone.Reads.SequenceEqual(new[] { "C1" }), "retry only missing message");

            var saved = File.ReadAllBytes(file);
            using (var held = File.Open(file + ".lock", FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                await ExpectFailure(phone.Copy(archive), "simultaneous writer");
            Check(saved.SequenceEqual(File.ReadAllBytes(file)), "preserve previous data on writer contention");
            phone.Inbox = new[] { Item("DEAD") };
            using (var held = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                await ExpectFailure(phone.Copy(archive), "replacement denied");
            Check(archive.Count == 11 && saved.SequenceEqual(File.ReadAllBytes(file)) &&
                Directory.GetFiles(directory, "*.tmp").Length == 0, "failed replace preserves original and cleans temp");
            File.WriteAllBytes(file, new byte[] { 0, 1, 2 });
            await ExpectFailure(phone.Copy(archive), "unreadable archive");
            Check(File.ReadAllBytes(file).Length == 3 && archive.Count == 11, "never overwrite unreadable data");
        }
    }
}
