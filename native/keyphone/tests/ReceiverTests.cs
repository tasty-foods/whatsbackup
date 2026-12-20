using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

namespace Keyphone
{
    internal static class ReceiverTests
    {
        // Test the production stream reader using short reads. No Bluetooth adapter needed.
        private sealed class Fragmented : MemoryStream
        {
            public Fragmented(byte[] data) : base(data) { }
            public override int Read(byte[] data, int offset, int count) => base.Read(data, offset, Math.Min(count, 2));
            public override System.Threading.Tasks.Task<int> ReadAsync(byte[] data, int offset, int count,
                CancellationToken token) => base.ReadAsync(data, offset, Math.Min(count, 2), token);
        }

        private static void Check(bool ok, string what)
        {
            if (!ok) throw new Exception("Object Push: " + what);
        }

        public static void Run()
        {
            var folder = Path.Combine(Path.GetTempPath(), "KeyphoneReceiver-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(folder);
            var staging = Path.Combine(folder, ".keyphone-incoming");
            try
            {
                PushReceiver.CleanupStaging(folder);
                Check(!Directory.Exists(staging), "empty recovery should not create a staging directory");
                var saved = new List<string>();
                using (var receiver = new PushReceiver(folder, _ => { }, saved.Add))
                {
                    byte[] Connect = Packet(0x80, new byte[] { 0x10, 0, 255, 255 });
                    byte[] Disconnect = Packet(0x81);
                    byte[] Object(string name, params byte[] bytes) => Packet(0x82, Name(name),
                        new byte[] { 0xc3, 0, 0, 0, (byte)bytes.Length }, Packet(0x49, bytes));
                    byte[] Exchange(params byte[][] packets)
                    {
                        using (var input = new Fragmented(packets.SelectMany(b => b).ToArray()))
                        using (var output = new MemoryStream())
                        {
                            receiver.ReceiveAsync(input, output, CancellationToken.None).GetAwaiter().GetResult();
                            return output.ToArray();
                        }
                    }

                    var first = Packet(2, Name("café.jpg"), new byte[] { 0xc3, 0, 0, 0, 4 },
                        Packet(0x42, Encoding.ASCII.GetBytes("image/jpeg\0")), Packet(0x48, new byte[] { 11, 12 }));
                    var responses = Exchange(Connect, first, Packet(0x82, Packet(0x49, new byte[] { 13, 14 })),
                        Object("café.jpg", 11, 12, 13, 14), Object("café.jpg", 11, 12, 13, 15),
                        Object("backup.kpb", 42), Disconnect);
                    Check(responses.SequenceEqual(new byte[] { 0xa0, 0, 7, 16, 0, 255, 255, 0x90, 0, 3,
                        0xa0, 0, 3, 0xa0, 0, 3, 0xa0, 0, 3, 0xa0, 0, 3, 0xa0, 0, 3 }), "batch responses");
                    Check(saved.SequenceEqual(new[] { "café.jpg", "café (1).jpg", "backup.kpb" }), "deduplication");
                    Check(File.ReadAllBytes(Path.Combine(folder, saved[0])).SequenceEqual(new byte[] { 11, 12, 13, 14 }),
                        "original content preserved");
                    Check(File.ReadAllBytes(Path.Combine(folder, saved[1]))[3] == 15, "changed file saved");
                    Exchange(Connect, first, Packet(0xff), Object("empty.txt"), Disconnect);
                    Check(saved.Last() == "empty.txt" && new FileInfo(Path.Combine(folder, "empty.txt")).Length == 0,
                        "aborted object discarded and next object saved");
                    Exchange(Connect, Object("shortcut.lnk", 42), Disconnect);
                    Check(saved.Last() == "shortcut.lnk.download", "inert shortcut");

                    foreach (var invalid in new[] { "../bad.jpg", @"a\b", "data:stream", "COM1.txt", "LPT²", "NUL",
                        "AUX .txt", ".", "..", " bad.txt", "trailing.", "embed\0ded.txt", "bidi\u202eexe.png" })
                        Check(Exchange(Connect, Object(invalid, 1))[7] == 0xc0, "unsafe name");
                    Check(Exchange(Object("unexpected.jpg", 7))[0] == 0xc0, "missing connect");
                    Check(Exchange(Connect, Packet(0x83))[7] == 0xc0, "no read-back");
                    Check(Exchange(Connect, first, Packet(0x82, Packet(0x49, new byte[] { 9 })))[10] == 0xc0,
                        "declared length mismatch");
                    Check(Exchange(Connect, Packet(0x82, Name("large"), new byte[] { 0xc3, 255, 255, 255, 255 }))[7]
                        == 0xc0, "oversize");
                    Check(Exchange(Connect, Packet(0x82, Name("no-end"), Packet(0x48, new byte[] { 5 })))[7]
                        == 0xc0, "no length or end marker");
                    Check(Exchange(Connect, Packet(0x82, new byte[] { 1, 0, 2 }))[7] == 0xc0, "invalid header");
                    foreach (var partial in new[] { new byte[0], new byte[] { 0x82 }, new byte[] { 0x82, 0, 9, 1 } })
                    {
                        try { Exchange(Connect, first, partial); throw new Exception("Truncated stream accepted."); }
                        catch (EndOfStreamException) { }
                    }
                    Check(saved.Count == 5 && Directory.GetFiles(folder).Length == 5, "no partial files or false receipts");
                    Check(!Directory.EnumerateFiles(staging).Any(), "interrupted transfer removed from staging");

                    // Deliberately receive a real file whose name looks like a temporary file.
                    string realName = Guid.NewGuid().ToString("N") + ".part";
                    Exchange(Connect, Object(realName, 7, 9), Disconnect);
                    Check(saved.Last() == realName, "completed .part is reported");
                    string abandoned = Path.Combine(staging, realName);
                    string active = Path.Combine(staging, Guid.NewGuid().ToString("N") + ".part");
                    string unrelated = Path.Combine(staging, "example.part");
                    string otherExtension = Path.Combine(staging, Guid.NewGuid().ToString("N") + ".txt");
                    File.WriteAllText(abandoned, "interrupted");
                    File.WriteAllText(unrelated, "unrelated");
                    File.WriteAllText(otherExtension, "other");
                    using (var busy = new FileStream(active, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
                    {
                        PushReceiver.CleanupStaging(folder);
                        Check(!File.Exists(abandoned) && File.Exists(active), "only abandoned transfers are removed");
                        busy.WriteByte(5);
                    }
                    PushReceiver.CleanupStaging(folder);
                    Check(!File.Exists(active) && File.Exists(unrelated) && File.Exists(otherExtension), "cleanup scope");
                    Check(File.ReadAllBytes(Path.Combine(folder, realName)).SequenceEqual(new byte[] { 7, 9 }),
                        "completed .part survives startup cleanup");
                }
            }
            finally
            {
                if (Directory.Exists(staging))
                {
                    foreach (var file in Directory.EnumerateFiles(staging)) File.Delete(file);
                    Directory.Delete(staging);
                }
                foreach (var file in Directory.EnumerateFiles(folder)) File.Delete(file);
                Directory.Delete(folder);
            }
        }

        private static byte[] Packet(byte type, params byte[][] fields)
        {
            var data = fields.SelectMany(b => b).ToArray();
            return new byte[] { type, (byte)((data.Length + 3) >> 8), (byte)(data.Length + 3) }.Concat(data).ToArray();
        }
        private static byte[] Name(string value) => Packet(1, Encoding.BigEndianUnicode.GetBytes(value + "\0"));
    }
}
