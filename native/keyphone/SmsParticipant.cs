using System;
using System.Linq;
using System.Text;

namespace Keyphone
{
    internal static class SmsParticipant
    {
        internal static string Clean(string value, string address)
        {
            if (string.IsNullOrWhiteSpace(value) || value.Length > 256 || value.Any(char.IsControl)) return "";
            value = value.Trim();
            // Some phones repeat a number or an empty-contact placeholder as a name.
            if (value == address || !value.Any(char.IsLetter) ||
                value.Equals("null", StringComparison.OrdinalIgnoreCase) ||
                value.Equals("unknown", StringComparison.OrdinalIgnoreCase)) return "";
            return value;
        }

        // The originator's card precedes BENV. Recipient cards are inside BENV.
        // Only inspect that part of the validated header, never the message text.
        internal static string FromHeader(string[] header, bool incoming, string address)
        {
            int envelope = Array.IndexOf(header, "BEGIN:BENV");
            int from = incoming ? 1 : envelope + 1;
            int until = incoming ? envelope : Array.IndexOf(header, "BEGIN:BBODY");
            int start = Array.IndexOf(header, "BEGIN:VCARD", from, until - from);
            if (start < 0) return "";
            int end = Array.IndexOf(header, "END:VCARD", start, until - start);
            if (end < 0 || Array.IndexOf(header, "BEGIN:VCARD", start + 1, until - start - 1) >= 0) return "";

            string full = "", structured = "";
            bool hasNumber = false, matches = false;
            for (int i = start + 1; i < end; i++)
            {
                var line = header[i];
                while (i + 1 < end && (header[i + 1].StartsWith(" ") || header[i + 1].StartsWith("\t")))
                {
                    var part = header[++i].Substring(1);
                    if (line.Length < 1024) line += part;
                }
                int colon = line.IndexOf(':');
                if (colon < 1 || line.Length > 1024) continue;
                var field = line.Substring(0, colon).ToUpperInvariant();
                if (field.Contains("ENCODING=")) continue;
                var value = line.Substring(colon + 1);
                switch (field.Split(';')[0])
                {
                    case "FN": full = Clean(Unescape(value), address); break;
                    case "N": structured = Clean(StructuredName(value), address); break;
                    case "TEL":
                        if (value.Length == 0) break;
                        hasNumber = true;
                        matches |= SameNumber(value, address);
                        break;
                }
            }
            if (address.Length != 0 && hasNumber && !matches) return "";
            return full.Length != 0 ? full : structured;
        }

        private static bool SameNumber(string number, string address)
        {
            if (number.StartsWith("tel:", StringComparison.OrdinalIgnoreCase)) number = number.Substring(4);
            if (number == address) return true;
            if (!(number + address).All(c => char.IsDigit(c) || "+ -().".Contains(c))) return false;
            var a = new string(number.Where(char.IsDigit).ToArray());
            var b = new string(address.Where(char.IsDigit).ToArray());
            if (a.StartsWith("00")) a = a.Substring(2);
            if (b.StartsWith("00")) b = b.Substring(2);
            return a.Length > 0 && a == b;
        }

        internal static string Unescape(string value) =>
            value.Replace(@"\,", ",").Replace(@"\;", ";").Replace(@"\\", @"\");

        // N is family;given;additional;prefix;suffix. Preserve escaped punctuation.
        internal static string StructuredName(string value)
        {
            var fields = new string[5];
            var text = new StringBuilder();
            int slot = 0;
            for (int i = 0; i < value.Length && slot < fields.Length; i++)
            {
                if (value[i] == ';')
                {
                    fields[slot++] = text.ToString().Trim();
                    text.Clear();
                }
                else if (value[i] == '\\' && i + 1 < value.Length) text.Append(value[++i]);
                else text.Append(value[i]);
            }
            if (slot < fields.Length) fields[slot] = text.ToString().Trim();
            return string.Join(" ", new[] { 3, 1, 2, 0, 4 }.Select(i => fields[i]).Where(s => !string.IsNullOrEmpty(s)));
        }
    }
}
