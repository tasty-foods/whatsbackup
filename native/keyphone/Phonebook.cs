using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Keyphone
{
    internal sealed class PhoneContact
    {
        // Raise this when the same phonebook is read differently. Automatic copying then
        // leaves the differences for the owner's review.
        internal const int Format = 2;
        public string Name { get; }
        public string Address { get; }
        public int Copies { get; }
        internal PhoneContact(string name, string address, int copies = 1) { Name = name; Address = address; Copies = copies; }

        private static string Number(string value)
        {
            if (value.StartsWith("tel:", StringComparison.OrdinalIgnoreCase)) value = value.Substring(4);
            // Copied numbers carry typographic spaces, hyphens and invisible direction marks.
            value = Regex.Replace(value, "[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]", "");
            value = Regex.Replace(Regex.Replace(value, "[\u2010-\u2015\u2212]", "-"), @"\s", " ").Trim();
            if (value.Length > 96 || value.Any(c => !"0123456789+ -()./".Contains(c))) return "";
            // "+32 (0)470" shows a 0 that is only dialled inside the country. Italy, San Marino,
            // the Vatican, Ivory Coast and Congo dial theirs from abroad too.
            value = Regex.Replace(value, @"\A((?:\+|00)(?!39|378|379|225|242)[1-9][0-9]{0,2})[ .-]*\(0\)", "$1");
            var digits = Regex.Replace(value, "[ .()-]", "");
            if (digits.StartsWith("00", StringComparison.Ordinal)) digits = "+" + digits.Substring(2);
            // One slash after an area code is punctuation. Any other may separate two numbers.
            digits = Regex.Replace(digits, @"\A(\+[1-9][0-9]{0,6}|0[1-9][0-9]{0,4})/([1-9][0-9]{4,})\z", "$1$2");
            return Regex.IsMatch(digits, @"\A(?:\+[1-9][0-9]{6,14}|[0-9]{3,16})\z") ? digits : "";
        }

        internal static int ParsePage(byte[] bytes, List<PhoneContact> contacts)
        {
            // Request vCard 3.0 only. Unfold continuation lines before decoding: a fold
            // can split a character. Latin-1 keeps every byte as it is.
            var latin = Encoding.GetEncoding(28591);
            var unfolded = latin.GetBytes(Regex.Replace(latin.GetString(bytes), "\r?\n[ \t]", ""));
            var lines = Encoding.UTF8.GetString(unfolded).TrimStart('\ufeff').Split('\n');
            var numbers = new HashSet<string>(StringComparer.Ordinal);
            int cards = 0;
            string full = "", structured = "";
            bool inside = false;
            foreach (var raw in lines)
            {
                var line = raw.TrimEnd('\r');
                if (line.Length == 0) continue;
                if (line.Equals("BEGIN:VCARD", StringComparison.OrdinalIgnoreCase))
                {
                    if (inside) throw new InvalidDataException();
                    inside = true;
                    numbers.Clear();
                    full = structured = "";
                    continue;
                }
                if (!inside) throw new InvalidDataException();
                if (line.Equals("END:VCARD", StringComparison.OrdinalIgnoreCase))
                {
                    foreach (string number in numbers)
                        contacts.Add(new PhoneContact(full.Length > 0 ? full : structured, number));
                    cards++;
                    inside = false;
                    continue;
                }
                int split = line.IndexOf(':');
                if (split < 1 || line.Length > 1024) continue;
                var field = line.Substring(0, split).ToUpperInvariant();
                if (field.Contains("ENCODING=")) continue;
                var value = line.Substring(split+1).Trim();
                switch (field.Split(';')[0].Split('.').Last())
                {
                    case "TEL":
                        var number = Number(value);
                        if (number.Length != 0) numbers.Add(number);
                        break;
                    case "FN": full = Readable(SmsParticipant.Unescape(value)); break;
                    case "N": structured = Readable(SmsParticipant.StructuredName(value)); break;
                }
            }
            if (inside) throw new InvalidDataException();
            return cards;
        }

        // An undecodable byte leaves a replacement character. Never show or copy a damaged name.
        private static string Readable(string name) => name.Contains('\ufffd') ? "" : SmsParticipant.Clean(name, "");

        // A shared number isn't proof two people are the same. Keep conflicting
        // names for review and drop only duplicate or redundant blank entries.
        internal static PhoneContact[] Distinct(IEnumerable<PhoneContact> input) =>
            input.GroupBy(c => c.Address)
                .SelectMany(group => {
                    bool anyNames = group.Any(c => c.Name.Length > 0);
                    return group.Where(c => !anyNames || c.Name.Length > 0)
                        .GroupBy(c => c.Name, StringComparer.OrdinalIgnoreCase).Select(names =>
                            new PhoneContact(names.First().Name, names.First().Address, names.Sum(c => c.Copies)));
                })
                .OrderBy(c => c.Name, StringComparer.CurrentCultureIgnoreCase).ThenBy(c => c.Address).ToArray();
    }

    // A single manual import replaces the previous snapshot only after every
    // page was decoded. The data stays in the private Windows backup folder.
    internal sealed class Phonebook
    {
        internal readonly PhoneContact[] Rows;
        internal readonly DateTime? Imported;
        private const int Limit = 32 * 1024 * 1024;

        internal Phonebook(PhoneContact[] rows, DateTime? imported)
        {
            Rows = rows;
            Imported = imported;
        }

        private static byte[] Purpose(string id) => Encoding.UTF8.GetBytes("WhatsBackUp contacts v1|" + id);
        internal static Phonebook Load(string home, string id)
        {
            var empty = new Phonebook(Array.Empty<PhoneContact>(), null);
            if (string.IsNullOrEmpty(id)) return empty;
            try
            {
                var file = new FileInfo(Path.Combine(home, "contacts.dat"));
                if (!file.Exists || file.Length > Limit || (file.Attributes & FileAttributes.ReparsePoint) != 0) return empty;
                var bytes = ProtectedData.Unprotect(File.ReadAllBytes(file.FullName), Purpose(id), DataProtectionScope.CurrentUser);
                try
                {
                    using (var reader = new BinaryReader(new MemoryStream(bytes, false)))
                    {
                        var stamp = new DateTime(reader.ReadInt64(), DateTimeKind.Utc);
                        int count = reader.ReadInt32();
                        if (count < 0 || count > 100000) return empty;
                        var rows = new PhoneContact[count];
                        for (int i = 0; i < count; i++)
                            rows[i] = new PhoneContact(reader.ReadString(), reader.ReadString());
                        if (reader.BaseStream.Position < reader.BaseStream.Length)
                        {
                            // Old snapshots end directly after the last address.
                            for (int i = 0; i < count; i++)
                            {
                                int copies = reader.ReadInt32();
                                if (copies < 1 || copies > 100000) return empty;
                                rows[i] = new PhoneContact(rows[i].Name, rows[i].Address, copies);
                            }
                        }
                        return new Phonebook(rows, stamp);
                    }
                }
                finally { Array.Clear(bytes, 0, bytes.Length); }
            }
            catch (Exception) { return empty; }
        }

        internal void Save(string home, string id)
        {
            using (var data = new MemoryStream())
            using (var writer = new BinaryWriter(data))
            {
                try
                {
                    writer.Write(Imported.Value.Ticks);
                    writer.Write(Rows.Length);
                    foreach (var row in Rows)
                    {
                        writer.Write(row.Name);
                        writer.Write(row.Address);
                        if (data.Length > Limit) throw new InvalidDataException();
                    }
                    foreach (var row in Rows) writer.Write(row.Copies);
                    byte[] plain = data.ToArray();
                    try
                    {
                        var bytes = ProtectedData.Protect(plain, Purpose(id), DataProtectionScope.CurrentUser);
                        if (bytes.Length > Limit) throw new InvalidDataException();
                        SmsArchive.ReplaceFile(Path.Combine(home, "contacts.dat"), bytes);
                    }
                    finally { Array.Clear(plain, 0, plain.Length); }
                }
                finally { Array.Clear(data.GetBuffer(), 0, (int)data.Length); }
            }
        }
    }
}
