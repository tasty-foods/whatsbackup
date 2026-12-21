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
