using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    // Each backup walks the phone serially. No manifest is required to recover
    // after a disconnect, and a user can remove any individual saved version.
    internal sealed class UsbArchive
    {
        private const int Block = 65536;
        private readonly string home;
        private readonly byte[] data = new byte[Block], compare = new byte[Block];
        private readonly Dictionary<string, List<string>> versions =
            new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        private static readonly Regex Version = new Regex(@" ~v[0-9]+(?=\.[^.]+\z|\z)");
        private string indexedFolder;

        internal UsbArchive(string home)
        {
            this.home = Path.GetFullPath(home);
            PushReceiver.CleanupStaging(this.home);
        }

        private static string SafeName(string part)
        {
            if (string.IsNullOrEmpty(part) || part == "." || part == ".." ||
                part.IndexOfAny(new[] { '/', '\\', '\0' }) >= 0) throw new InvalidDataException();
            // Quote Windows-only characters and reserve ~v for our own versions.
            var result = new StringBuilder();
            var invalid = Path.GetInvalidFileNameChars();
            for (int i = 0; i < part.Length; i++)
            {
                char ch = part[i];
                if (ch == '~' || Array.IndexOf(invalid, ch) >= 0 || char.IsControl(ch) ||
                    char.GetUnicodeCategory(ch) == UnicodeCategory.Format ||
                    (i == part.Length - 1 && (ch == ' ' || ch == '.')))
                    result.Append('~').Append(((int)ch).ToString("X4", CultureInfo.InvariantCulture));
                else result.Append(ch);
            }
            string name = result.ToString();
            string stem = name.Split('.')[0].TrimEnd().ToUpperInvariant();
            if (stem == "CON" || stem == "NUL" || stem == "PRN" || stem == "AUX" ||
                stem == "CONIN$" || stem == "CONOUT$" ||
                (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) &&
                "0123456789¹²³".Contains(stem[3]))) name = "~_" + name;
            switch (Path.GetExtension(name).ToLowerInvariant())
            {
                case ".lnk": case ".url": case ".scf": case ".library-ms":
                case ".search-ms": case ".searchconnector-ms": return name + "~.download";
            }
            switch (name.ToLowerInvariant())
            {
                case "desktop.ini": case "autorun.inf": case "thumbs.db": return name + "~.download";
                default: return name;
            }
        }

        private static void CheckLink(string path)
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException();
        }

        private static string Fingerprint(string value)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(value)), 0, 12).Replace("-", "");
        }

        // Leave space for the version number under legacy Windows path limits.
        // Only shorten paths that would overflow, keeping a readable file stem
        // and extension. A stable tag distinguishes common prefixes.
        private static string[] LocalParts(string root, string[] parts)
        {
            var safe = parts.Select(SafeName).ToArray();
            int room = 244 - root.Length - 1;
            if (safe.Sum(p => p.Length + 1) <= room + 1) return safe;
            var result = new List<string>();
            for (int i = 0; i < safe.Length - 1; i++)
            {
                if (room - safe[i].Length - 1 < 84)
                {
                    string tag = "~path-" + Fingerprint(string.Join("/", parts.Skip(i).Take(parts.Length - i - 1)));
                    result.Add(tag);
                    room -= tag.Length + 1;
                    break;
                }
                result.Add(safe[i]);
                room -= safe[i].Length + 1;
            }
            string name = safe.Last();
            if (name.Length > room)
            {
                string ext = Path.GetExtension(name);
                if (ext.Length > 16) ext = "";
                string suffix = "~file-" + Fingerprint(parts.Last()) + ext;
                int keep = room - suffix.Length;
                if (keep <= 1) throw new PathTooLongException();
                if (char.IsHighSurrogate(name[keep - 1])) keep--;
                name = name.Substring(0, keep) + suffix;
            }
            result.Add(name);
            return result.ToArray();
        }

        private static string EnsureFolder(string path)
        {
            Directory.CreateDirectory(path);
            CheckLink(path);
            return path;
        }

        // Group numbered versions once per directory. Gaps in the numbers are
        // allowed, and two folders with the same photo name stay independent.
        private List<string> Versions(string folder, string name)
        {
            if (indexedFolder != folder)
            {
                indexedFolder = null;
                versions.Clear();
                foreach (var path in Directory.EnumerateFiles(folder, "*~v*"))
                {
                    var leaf = Path.GetFileName(path);
                    string original = Version.Replace(leaf, "");
                    if (original == leaf) continue;
                    if (!versions.TryGetValue(original, out var group))
                        versions[original] = group = new List<string>();
                    group.Add(path);
                }
                indexedFolder = folder;
            }
            if (!versions.TryGetValue(name, out var found))
                versions[name] = found = new List<string>();
            return found;
        }

        private bool Matches(Stream existing, int count)
        {
            int n = 0;
            while (n < count)
            {
                int read = existing.Read(compare, n, count - n);
                if (read == 0) throw new EndOfStreamException();
                n += read;
            }
            for (int i = 0; i < count; i++) if (compare[i] != data[i]) return false;
            return true;
        }

        private bool AlreadySaved(FileStream staging, string path, CancellationToken token)
        {
            CheckLink(path);
            using (var existing = File.OpenRead(path))
            {
                if (existing.Length != staging.Length) return false;
                staging.Position = 0;
                int count;
                while ((count = staging.Read(data, 0, Block)) != 0)
                {
                    token.ThrowIfCancellationRequested();
                    if (!Matches(existing, count)) return false;
                }
                return true;
            }
        }

        private FileStream Stage()
        {
            CheckLink(home);
            string folder = EnsureFolder(Path.Combine(home, ".keyphone-incoming"));
            return new FileStream(Path.Combine(folder, Guid.NewGuid().ToString("N") + ".part"),
                FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, Block, FileOptions.SequentialScan);
        }

        // Photos are filed by this date. A copy without it is still complete.
        private static void KeepDate(string file, Func<DateTime?> modified)
        {
            try
            {
                var date = modified?.Invoke();
                if (date?.Year >= 1990 && date <= DateTime.UtcNow.AddDays(1)) File.SetLastWriteTimeUtc(file, date.Value);
            }
            catch (Exception) { }
        }

        internal async Task<bool> SaveAsync(string[] parts, long length,
            Func<CancellationToken, Task<Stream>> openRead, CancellationToken token, Func<DateTime?> modified = null)
        {
            token.ThrowIfCancellationRequested();
            if (length < 0 || parts == null || parts.Length < 2) throw new InvalidDataException();
            string folder = EnsureFolder(Path.Combine(EnsureFolder(home), "USB"));
            var safe = LocalParts(folder, parts);
            for (int i = 0; i < safe.Length - 1; i++)
                folder = EnsureFolder(Path.Combine(folder, safe[i]));
            string name = safe.Last(), original = Path.Combine(folder, name);
            var versionsHere = Versions(folder, name);
            var candidates = versionsHere.Concat(new[] { original }).Select(p => new FileInfo(p))
                .Where(f => f.Exists && f.Length == length)
                .OrderByDescending(f => f.LastWriteTimeUtc).ToArray();
            if (candidates.Length > 0) CheckLink(candidates[0].FullName);
            FileStream staging = null;
            string temporary = null;
            try
            {
                // Compare as we read. An unchanged file never needs a temporary
                // copy. If bytes differ, recover the matching prefix locally so
                // a non-seekable MTP stream is only opened and read once.
                using (var prior = candidates.Length == 0 ? null : File.OpenRead(candidates[0].FullName))
                using (var input = await openRead(token).ConfigureAwait(false))
                {
                    if (prior != null && prior.Length != length) throw new IOException();
                    long total = 0;
                    while (true)
                    {
                        token.ThrowIfCancellationRequested();
                        int n = await input.ReadAsync(data, 0, Block, token).ConfigureAwait(false);
                        if (n > length - total) throw new InvalidDataException();
                        if (n == 0 && total != length) throw new EndOfStreamException();
                        if (staging == null && (prior == null || !Matches(prior, n)))
                        {
                            staging = Stage();
                            temporary = staging.Name;
                            if (total > 0)
                            {
                                prior.Position = 0;
                                while (prior.Position < total)
                                {
                                    token.ThrowIfCancellationRequested();
                                    int size = prior.Read(compare, 0, (int)Math.Min(Block, total - prior.Position));
                                    if (size == 0) throw new EndOfStreamException();
                                    staging.Write(compare, 0, size);
                                }
                            }
                        }
                        if (n == 0) break;
                        staging?.Write(data, 0, n);
                        total += n;
                    }
                }
                token.ThrowIfCancellationRequested();
                if (staging == null) return false;
                if (staging.Length != length) throw new IOException();
                foreach (var older in candidates.Skip(1))
                    if (AlreadySaved(staging, older.FullName, token)) return false;
                staging.Flush(true);
                staging.Dispose();
                KeepDate(temporary, modified);
                string target = original;
                int version = 1;
                while (File.Exists(target) || Directory.Exists(target))
                {
                    token.ThrowIfCancellationRequested();
                    target = Path.Combine(folder, Path.GetFileNameWithoutExtension(name) +
                        " ~v" + (++version).ToString(CultureInfo.InvariantCulture) + Path.GetExtension(name));
                }
                token.ThrowIfCancellationRequested();
                File.Move(temporary, target);
                temporary = null;
                if (target != original) versionsHere.Add(target);
                return true;
            }
            finally
            {
                try { staging?.Dispose(); }
                finally { if (temporary != null) File.Delete(temporary); }
            }
        }
    }
}
