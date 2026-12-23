using System;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    internal static class UsbArchiveTests
    {
        private static void Check(bool ok, string test)
        {
            if (!ok) throw new Exception("USB archive: " + test);
        }

        private static void Throws<T>(Action action) where T : Exception
        {
            try { action(); }
            catch (T) { return; }
            throw new Exception("USB archive: expected " + typeof(T).Name);
        }

        // The phone may return partial blocks and a stream that can't seek.
        private sealed class PhoneStream : MemoryStream
        {
            private readonly Action callback;
            internal PhoneStream(byte[] data, Action callback) : base(data, false) { this.callback = callback; }
            public override bool CanSeek => false;
            public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token)
            {
                if (Position > 0) callback?.Invoke();
                return base.ReadAsync(buffer, offset, Math.Min(count, 11311), token);
            }
        }

        internal static void Run()
        {
            string home = Path.Combine(Path.GetTempPath(), "KeyphoneUSB-" + Guid.NewGuid().ToString("N"));
            string folder = Path.Combine(home, "USB", "Phone", "DCIM");
            string staging = Path.Combine(home, ".keyphone-incoming");
            const string name = "café.jpg";
            string original = Path.Combine(folder, name);
            try
            {
                var archive = new UsbArchive(home);
                bool Save(byte[] bytes, string leaf = name, long? size = null, string from = "DCIM",
                    Action callback = null, CancellationToken token = default, Func<DateTime?> date = null)
                {
                    int opens = 0;
                    bool added = archive.SaveAsync(new[] { "Phone", from, leaf }, size ?? bytes.Length, _ =>
                    {
                        opens++;
                        return Task.FromResult<Stream>(new PhoneStream(bytes, callback));
                    }, token, date).GetAwaiter().GetResult();
                    Check(opens == 1, "source was reopened");
                    return added;
                }
                var first = new byte[174001];
                new Random(514).NextBytes(first);
                var second = (byte[])first.Clone();
                second[170000] ^= 0xFF;
                Check(Save(first), "new photo");
                Check(!Save(first, callback: () => Check(!Directory.EnumerateFiles(staging).Any(),
                    "unchanged data staged")), "repeated photo");
                Check(Save(second), "same size changed near end");
                Check(File.ReadAllBytes(original).SequenceEqual(first), "first version preserved");
                var changed = Directory.GetFiles(folder).Single(f => f != original);
                Check(File.ReadAllBytes(changed).SequenceEqual(second), "matching prefix preserved");
                archive = new UsbArchive(home);
                Check(!Save(second) && !Save(first), "deduplication after restart and reverting");
                Check(Save(first, from: "Pictures"), "different source folder");
                Check(Save(second, Path.GetFileName(changed)), "real file named like a version");
                Check(Save(new byte[] { 1 }), "changed length");
                File.Delete(changed);
                archive = new UsbArchive(home);
                Check(!Save(new byte[] { 1 }), "version gap");
                string deep = new string('d', 190), prefix = new string('p', 210);
                Check(Save(first, prefix + "1.pdf", from: deep) &&
                    Save(first, prefix + "2.pdf", from: deep) &&
                    Save(second, prefix + "1.pdf", from: deep), "long paths stay distinct");
                archive = new UsbArchive(home);
                var pdfs = Directory.GetFiles(home, "*.pdf", SearchOption.AllDirectories);
                Check(pdfs.Length == 3 && pdfs.All(f => f.Length < 260) &&
                    !Save(second, prefix + "1.pdf", from: deep), "long paths are stable");
                Check(Save(Array.Empty<byte>(), "empty.txt") && !Save(Array.Empty<byte>(), "empty.txt"),
                    "genuine empty file");
                // A photo keeps the date the phone reports, and never fails over it.
                var taken = new DateTime(2021, 5, 6, 7, 8, 9, DateTimeKind.Utc);
                Check(Save(first, "dated.jpg", date: () => taken) &&
                    File.GetLastWriteTimeUtc(Path.Combine(folder, "dated.jpg")) == taken, "phone date");
                Check(!Save(first, "dated.jpg", date: () => { throw new Exception("asked for the date of an unchanged file"); }), "unchanged dated photo");
                Check(Save(second, "dated.jpg", date: () => taken.AddDays(1)) && !Save(first, "dated.jpg") && !Save(second, "dated.jpg") &&
                    File.GetLastWriteTimeUtc(Path.Combine(folder, "dated.jpg")) == taken, "changed dated photo");
                int undated = 0;
                foreach (Func<DateTime?> bad in new Func<DateTime?>[] { () => null, () => DateTime.MinValue, () => DateTime.MaxValue,
                    () => new DateTime(1980, 1, 1, 0, 0, 0, DateTimeKind.Utc), () => DateTime.UtcNow.AddDays(3), () => { throw new COMException(); } })
                {
                    string leaf = "undated" + ++undated + ".jpg";
                    Check(Save(first, leaf, date: bad) && Math.Abs((File.GetLastWriteTimeUtc(Path.Combine(folder, leaf)) - DateTime.UtcNow)
                        .TotalMinutes) < 5, "implausible date " + undated);
                }
                foreach (string leaf in new[] { "CON.txt", "AUX .doc", "LPT²", "foo:stream", "trailing.",
                    "bad?.doc", "direction\u202e.png", "shortcut.lnk", "shortcut.url", "desktop.ini" })
                    Check(Save(first, leaf), "Windows-incompatible name");
                Check(!File.Exists(Path.Combine(folder, "desktop.ini")) && !Directory.GetFiles(folder, "*.lnk").Any() &&
                    !Directory.GetFiles(folder, "*.url").Any(), "inert shell names");
                foreach (string part in new[] { ".", "..", "", "a/b", @"a\b", "x\0tail" })
                {
                    Throws<InvalidDataException>(() => Save(first, part));
                    Throws<InvalidDataException>(() => Save(first, from: part));
                }
                int completed = Directory.GetFiles(folder).Length;
                Throws<EndOfStreamException>(() => Save(first, "broken.bin", first.Length + 1));
                Throws<EndOfStreamException>(() => Save(Array.Empty<byte>(), "broken.bin", first.Length));
                Throws<InvalidDataException>(() => Save(first, "broken.bin", first.Length - 1));
                Throws<InvalidDataException>(() => Save(first, "broken.bin", -1));
                Throws<IOException>(() => Save(first, "broken.bin", callback: () => { throw new IOException(); }));
                using (var stop = new CancellationTokenSource())
                    Throws<OperationCanceledException>(() => Save(first, "cancel.bin", callback: stop.Cancel, token: stop.Token));
                Check(Directory.GetFiles(folder).Length == completed && !Directory.GetFiles(staging).Any(),
                    "no partial files");
                string abandoned = Path.Combine(staging, Guid.NewGuid().ToString("N") + ".part");
                File.WriteAllBytes(abandoned, first);
                archive = new UsbArchive(home);
                Check(!File.Exists(abandoned) && !Save(first), "crash cleanup preserves completed originals");
            }
            finally
            {
                if (Directory.Exists(home)) Directory.Delete(home, true);
            }
        }
    }
}
