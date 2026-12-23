using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Keyphone
{
    internal static partial class MapTests
    {
        private static string ParsedNumber(string value)
        {
            var rows = new List<PhoneContact>();
            PhoneContact.ParsePage(Encoding.UTF8.GetBytes("BEGIN:VCARD\r\nFN:Example\r\nTEL:" + value + "\r\nEND:VCARD\r\n"), rows);
            return rows.Count == 0 ? "" : rows.Single().Address;
        }

        private static void PhonebookNumbers()
        {
            // tests/phone-fix-brackets.test.cjs reads the same table for the desktop app.
            var shared = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "keyphone", "tests", "numbers.txt"));
            Check(shared.Length > 30, "shared number table");
            foreach (var row in shared.Concat(new[] {
                // The domestic 0 in brackets is not dialled after a country code.
                "+32 (0)470 12 34 56=+32470123456", "+32(0)470123456=+32470123456", "0032 (0)3 123 45 67=+3231234567",
                "tel:+31 (0)6 12345678=+31612345678", "+44-(0)20-7946-0018=+442079460018", "+353.(0)1.234.5678=+35312345678",
                // These countries dial that 0 from abroad as well.
                "+39 (0)6 698 1234=+39066981234", "+225 (0)7 12 34 56 78=+2250712345678",
                // Brackets elsewhere are only punctuation.
                "(0470) 12 34 56=0470123456", "(0)470 12 34 56=0470123456", "+1 (202) 555-0123=+12025550123", "+32 470 (0)12345=+32470012345",
                // Punctuation other phones and copied numbers use.
                "0470/12.34.56=0470123456", "03/123 45 67=031234567", "+32 470/12.34.56=+32470123456", "0032 3/123.45.67=+3231234567",
                "+49 6221/123456=+496221123456", "0470\u00a012\u202f34\u200956=0470123456", "\u202a+32 470 12 34 56\u202c=+32470123456",
                "\u2066\u200e+32\u2011470\u2013123456\u2069=+32470123456", "+1 202\u2212555\u20100123=+12025550123",
                // Unchanged from before.
                "+32470123456=+32470123456", "0470123456=0470123456", "0032470123456=+32470123456", "1234=1234", "112=112",
                "+320470123456=+320470123456", "+390612345678=+390612345678", "+972 54-123-4567=+972541234567",
                // Two numbers, an extension or a network code is never joined into a number.
                "031234567/68=", "03/1234567/8=", "031234567/031234568=", "021234/021235=", "112/113=", "+32470123456/7=", "/0470123456=", "0470/=",
                "+32 3 123 45 67 p12=", "031234567,12=", "031234567;12=", "031234567w12=", "031234567x12=", "031234567 ext. 12=",
                "*100#=", "#31#0470123456=", "*21*0470123456#=", "0470+123456=", "\u0660\u0664\u0667\u0660\u0661\u0662\u0663\u0664\u0665\u0666=",
                "12=", "Alex=", "\u200e=",
            }))
            {
                int split = row.LastIndexOf('=');
                var got = ParsedNumber(row.Substring(0, split));
                Check(got == row.Substring(split + 1), "Phonebook number " + row + ", got " + got);
            }
        }

        // One damaged or unusually folded name must not stop the whole import.
        private static void PhonebookNames()
        {
            Func<string, byte[]> latin = s => Encoding.GetEncoding(28591).GetBytes(s);
            Func<string, string> utf8 = s => Encoding.GetEncoding(28591).GetString(Encoding.UTF8.GetBytes(s));
            Func<string, string> card = fields => "BEGIN:VCARD\r\n" + fields + "\r\nEND:VCARD\r\n";
            var rows = new List<PhoneContact>();
            var hebrew = utf8("שלום");
            Check(PhoneContact.ParsePage(latin(card("FN:Before\r\nTEL:+12025550121") +
                card("FN:Ren\xe9\r\nTEL:+12025550122") + card("FN:Ren\xe9\r\nN:Levy;Anna;;;\r\nTEL:+12025550123") +
                card("FN:" + hebrew.Substring(0, 3) + "\r\n " + hebrew.Substring(3) + "\r\nTEL:+12025550124") +
                card("FN:Example\r\nTEL:+1202\xff5550125") + card("FN:After\r\nTEL:+12025550126")), rows) == 6, "read every card");
            Check(rows.Select(r => r.Name + "=" + r.Address).SequenceEqual(new[] { "Before=+12025550121", "=+12025550122",
                "Anna Levy=+12025550123", "שלום=+12025550124", "After=+12025550126" }), "blank only what cannot be read");
        }

        private static void PhonebookTransfer()
        {
            var device = new PairedDevice("private-id-A", "Phone");
            var another = new PairedDevice("private-id-B", "Phone");
            var choices = new[] { another, device };
            var choice = new JavaScriptSerializer().Serialize(device.Choice);
            Check(!choice.Contains("private-id") && device.Token.Length == 64 &&
                PairedDevice.Select(choices, device.Token) == device && PairedDevice.Select(choices, null) == null &&
                PairedDevice.Select(choices, "private-id-A") == null, "Exact opaque selection and no name-based fallback");
            Check(new Host.Input { id = 1, action = "enroll", device = device.Token }.Valid() &&
                !new Host.Input { id = 1, action = "enroll", device = "private-id-A" }.Valid() &&
                !new Host.Input { id = 1, action = "syncContacts", device = device.Token }.Valid(), "Device selection scope");
            Check(new Host.Input { id = 2, action = "sendContact", name = "שלום", number = Recipient }.Valid() &&
                !MapClient.ValidContact("Alex\r\nTEL:+12025550124", Recipient) &&
                !MapClient.ValidContact("Alex", "1234") && !MapClient.ValidContact("\u202eBob", Recipient),
                "One validated contact card only");

            const string raw = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Example\\, Ali\r\n ce\r\nTEL;TYPE=CELL:+1 (202) 555-0123\r\n" +
                "item1.TEL:0012025550123\r\nEMAIL:example@test.invalid\r\nEND:VCARD\r\n" +
                "BEGIN:VCARD\r\nN:Levy;שלום;;;\r\nTEL:tel:+12025550123\r\nTEL:+12025550124\r\nEND:VCARD\r\n" +
                "BEGIN:VCARD\r\nFN:Example\\, Alice\r\nTEL:+12025550123\r\nEND:VCARD\r\n";
            var rows = new List<PhoneContact>();
            var cards = Encoding.UTF8.GetBytes(raw);
            Check(PhoneContact.ParsePage(cards, rows) == 3 && rows.Count == 4, "Folded vCard, Unicode, multiple numbers");
            var contacts = PhoneContact.Distinct(rows);
            Check(contacts.Length == 3 && contacts.Count(c => c.Address == Recipient) == 2 &&
                contacts.Any(c => c.Name == "Example, Alice" && c.Copies == 2) && contacts.Any(c => c.Name == "שלום Levy"),
                "Drop exact duplicates and retain shared numbers");
            Reject<InvalidDataException>(() => PhoneContact.ParsePage(Encoding.UTF8.GetBytes("BEGIN:VCARD\r\n"), rows),
                "Incomplete book");
            int packet = cards.Length + 6;
            var replies = new byte[] {
                0xa0,0,31,0x10,0,255,255, 0xcb,0,0,0,1, 0x4a,0,19,
                0x79,0x61,0x35,0xf0,0xf0,0xc5,0x11,0xd8,0x09,0x66,0x08,0x00,0x20,0x0c,0x9a,0x66,
                0xa0,0,10, 0x4c,0,7, 8,2,0,4,
                0xa0,(byte)(packet>>8),(byte)packet, 0x49,(byte)((packet-3)>>8),(byte)(packet-3)
            }.Concat(cards).ToArray();
            using (var wire = new Session(replies))
            {
                var pull = typeof(MapClient).GetMethod("PullPhonebookAsync", BindingFlags.NonPublic | BindingFlags.Instance);
                var result = (Task<PhoneContact[]>)pull.Invoke(wire.Client, new object[] { CancellationToken.None });
                Check(result.GetAwaiter().GetResult().Length == 3, "PBAP book transfer");
                var sent = wire.Requests();
                int pos = Size(sent, 1);
                Check(sent[0] == 0x80 && sent[pos] == 0x83, "CONNECT then count GET");
                pos += Size(sent, pos + 1);
                Check(sent[pos] == 0x83 && sent.Length == pos + Size(sent, pos + 1) &&
                    sent.Skip(sent.Length - 21).SequenceEqual(new byte[] {
                        4,2,0,3, 5,2,0,1, 6,8,0,0,0,0,0,0,0,0x87, 7,1,1
                    }), "Read-only PBAP, skip owner, request only name and number");
            }
            using (var wire = new Session(0xa0,0,7,0x10,0,255,255, 0xa0,0,3))
            {
                var offer = typeof(MapClient).GetMethod("PushCardAsync", BindingFlags.NonPublic | BindingFlags.Instance);
                var result = (Task<string>)offer.Invoke(wire.Client, new object[] { "Doe; שלום", Recipient, CancellationToken.None });
                Check(result.GetAwaiter().GetResult() == "offered", "OPP success does not claim the contact was saved");
                var request = wire.Requests();
                var body = Encoding.UTF8.GetString(request);
                Check(request[7] == 0x82 && request.Length == 7 + Size(request, 8) &&
                    body.Contains("text/x-vcard") && body.Contains("FN;CHARSET=UTF-8:Doe\\; שלום") &&
                    body.EndsWith("TEL;CELL:" + Recipient + "\r\nEND:VCARD\r\n"), "Offer exactly one escaped contact");
            }
        }
    }
}
