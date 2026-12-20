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
            string directory = Path.Combine(Path.GetTempPath(), "KeyphoneArchiveTests-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            try { Task.Run(() => CheckArchive(directory)).GetAwaiter().GetResult(); }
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

        private static MapItem Item(string handle, string type = "SMS_GSM", string time = "20261220T103000")
        {
            string xml = "<msg type='" + type + "' handle='" + handle + "' datetime='" + time +
                         "' sender_addressing='Alice' recipient_addressing='Bob' />";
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

            internal Task<int> Copy(SmsArchive archive, string id = "PHONE-A", Action<int> progress = null,
                CancellationToken cancel = default(CancellationToken))
            {
                return archive.SyncFromAsync(id, cancel, progress, (folder, offset, limit, token) =>
                {
                    Lists++;
                    var rows = folder == "inbox" ? Inbox : Sent;
                    return Task.FromResult<IReadOnlyList<MapItem>>(rows.Skip(Repeat ? 0 : offset).Take(limit).ToArray());
                }, (handle, token) =>
                {
                    Reads.Add(handle);
                    return Task.FromResult(Reply(handle));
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
