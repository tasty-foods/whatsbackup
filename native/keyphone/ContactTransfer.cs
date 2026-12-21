using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Windows.Devices.Bluetooth.Rfcomm;

namespace Keyphone
{
    // Two independent profiles. PBAP only reads the phone's primary address
    // book. A separate, explicit OPP command offers one card to the phone.
    internal sealed partial class MapClient
    {
        private static readonly byte[] PhonebookTarget = {
            0x79,0x61,0x35,0xf0,0xf0,0xc5,0x11,0xd8,0x09,0x66,0x08,0x00,0x20,0x0c,0x9a,0x66
        };

        internal static async Task<PhoneContact[]> ReadContactsAsync(string id, CancellationToken token)
        {
            using (var client = new MapClient())
            {
                await client.OpenServiceAsync(id, RfcommServiceId.FromShortId(0x112f).Uuid, token).ConfigureAwait(false);
                return await client.PullPhonebookAsync(token).ConfigureAwait(false);
            }
        }

        // PBAP 1.2.3 PullPhoneBook over RFCOMM. Select download only, then
        // VERSION, FN, N and TEL (no photos, notes, email, SIM or call logs).
        private async Task<PhoneContact[]> PullPhonebookAsync(CancellationToken token)
        {
            var reply = await ExchangeAsync(Request(0x80, new byte[] { 0x10,0,255,255 },
                Header(0x46, PhonebookTarget), Header(0x4c, new byte[] { 0x10,4,0,0,0,1 })), token).ConfigureAwait(false);
            if (reply.Code != 0xa0 || !reply.ValidPhonebook || reply.Id == null) throw InvalidPacket();
            connection = reply.Id;
            const string type = "x-bt/phonebook", name = "telecom/pb.vcf";
            var count = await GetAsync(type, name, new byte[] { 4,2,0,0 }, true, token).ConfigureAwait(false);
            if (!count.PhonebookSize.HasValue) throw InvalidPacket();
            int size = count.PhonebookSize.Value;
            var contacts = new List<PhoneContact>();
            var pages = new HashSet<string>();
            // Entry zero in pb is reserved for the owner. Confirm page lengths
            // so a broken response never replaces a complete local snapshot.
            for (int offset = 1; offset < size; )
            {
                int take = Math.Min(size - offset, 128);
                var options = new byte[] {
                    4,2,0,(byte)take, 5,2,(byte)(offset >> 8),(byte)offset,
                    6,8,0,0,0,0,0,0,0,0x87, 7,1,1
                };
                var page = await GetAsync(type, name, options, false, token).ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
                byte[] bytes = page.Body.ToArray();
                using (var sha = System.Security.Cryptography.SHA256.Create())
                    if (!pages.Add(Convert.ToBase64String(sha.ComputeHash(bytes)))) throw InvalidPacket();
                int cards = PhoneContact.ParsePage(bytes, contacts);
                if (cards < 1 || cards > take || contacts.Count > 100000) throw InvalidPacket();
                offset += cards;
            }
            return PhoneContact.Distinct(contacts);
        }

        internal static bool ValidContact(string name, string number) =>
            name != null && name.Length <= 100 && name == name.Trim() && !name.Contains("\n") &&
            !name.Contains("\r") && !name.Contains("\u2028") && !name.Contains("\u2029") && ValidSms(number, name);

        internal static async Task<string> OfferContactAsync(string id, string name, string number, CancellationToken token)
        {
            if (!ValidContact(name, number)) return "invalid";
            using (var client = new MapClient())
            {
                await client.OpenServiceAsync(id, RfcommServiceId.ObexObjectPush.Uuid, token).ConfigureAwait(false);
                return await client.PushCardAsync(name, number, token).ConfigureAwait(false);
            }
        }

        private async Task<string> PushCardAsync(string name, string number, CancellationToken token)
        {
            // OPP default OBEX inbox. Never use a phonebook update or delete.
            var reply = await ExchangeAsync(Request(0x80, new byte[] { 0x10,0,255,255 }), token).ConfigureAwait(false);
            if (reply.Code != 0xa0) throw InvalidPacket();
            connection = reply.Id ?? Array.Empty<byte>();
            maxPacket = reply.MaxPacket;
            var escaped = name.Replace("\\", "\\\\").Replace(";", "\\;").Replace(",", "\\,");
            var data = Encoding.UTF8.GetBytes("BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8:" + escaped +
                ";;;;\r\nFN;CHARSET=UTF-8:" + escaped + "\r\nTEL;CELL:" + number + "\r\nEND:VCARD\r\n");
            return await PutAsync(data, Name("contact.vcf"), Header(0x42, Encoding.ASCII.GetBytes("text/x-vcard\0")),
                new byte[] { 0xc3,0,0,(byte)(data.Length >> 8),(byte)data.Length }, false, token).ConfigureAwait(false);
        }
    }
}
