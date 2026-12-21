using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    internal static partial class MapTests
    {
        private const string Recipient = "+12025550123";

        // Reuse the in-memory OBEX fixture. Never perform device discovery.
        private static string Push(Session wire, string text, int maxPacket = 4096, string type = "SMS_GSM")
        {
            wire.Set("maxPacket", maxPacket);
            wire.Set("uploadType", type);
            var push = typeof(MapClient).GetMethod("PushSmsAsync", BindingFlags.NonPublic | BindingFlags.Instance);
            var result = (Task<string>)push.Invoke(wire.Client, new object[] { Recipient, text, CancellationToken.None });
            return result.GetAwaiter().GetResult();
        }

        private static void SmsSending()
        {
            const string text = "שלום 🌍\nSecond line\r\nThird";
            Check(MapClient.ValidSms(Recipient, text), "Valid multiline Unicode message");
            Check(MapClient.ValidSms("+12345678", new string('a', 480)), "Text boundary");
            foreach (var recipient in new[] { null, "", "1234", "+0123456789", "+1234567", "+1234567890123456",
                     "+1234567٤", Recipient + "\n", Recipient + "\r\nTEL:+12345678", Recipient + "," + Recipient })
                Check(!MapClient.ValidSms(recipient, text), "Invalid recipient");
            foreach (var body in new[] { null, "", " \n", "abc\0", "\udfff", "\ud800", "a\tb", "a\rb",
                     "a\u202eb", "a\u2067b", "a\u061cb", "\r\nEND:MSG\r\nBEGIN:VCARD", "a/end:msg", new string('a', 481) })
                Check(!MapClient.ValidSms(Recipient, body), "Unsafe body");

            var ok = new byte[] { 0xa0,0,40, 1,0,37 }
                .Concat(Encoding.BigEndianUnicode.GetBytes("00000000000000AB\0")).ToArray();
            using (var wire = new Session(ok))
            {
                Check(Push(wire, text) == "submitted", "Phone accepted a message");
                var packet = wire.Requests();
                Check(packet[0] == 0x82 && Size(packet, 1) == packet.Length, "One final PUT");
                var headers = new byte[] { 0xcb,0,0,0,1, 0x42,0,16 }
                    .Concat(Encoding.ASCII.GetBytes("x-bt/message\0"))
                    .Concat(new byte[] { 1,0,17 }).Concat(Encoding.BigEndianUnicode.GetBytes("outbox\0"))
                    .Concat(new byte[] { 0x4c,0,12, 11,1,0, 12,1,0, 20,1,1, 0x49 }).ToArray();
                Check(packet.Skip(3).Take(headers.Length).SequenceEqual(headers), "Outbox, save sent, no retry, UTF-8");
                var envelope = packet.Skip(5 + headers.Length).ToArray();
                Check(Size(packet, 3 + headers.Length) == envelope.Length + 3, "Body header length");
                Check(SmsArchive.ExtractText(envelope, "SMS_GSM") == text, "Unicode byte count and body preserved");
                var raw = Encoding.UTF8.GetString(envelope);
                Check(raw.Contains("BEGIN:VCARD\r\nVERSION:2.1\r\nN:\r\nTEL:" + Recipient + "\r\nEND:VCARD") &&
                    raw.Split(new[] { "TEL:" }, StringSplitOptions.None).Length == 2, "Single vCard recipient");
                Check(Push(wire, text) == "unavailable" && packet.SequenceEqual(wire.Requests()), "One-shot connection");
            }
            foreach (var response in new[] {
                new byte[] { 0xc3,0,3 }, new byte[] { 0xd1,0,3 }, // Explicit rejection
                new byte[] { 0xd0,0,3 }, new byte[] { 0x90,0,3 }, new byte[] { 0xa0,0,3 },
                ok.Take(10).ToArray(), ok.Take(37).Concat(new byte[] { 0x58,0,0 }).ToArray(), new byte[0]
            })
            using (var wire = new Session(response))
            {
                var result = Push(wire, text);
                Check(result == (response.Length == 3 && (response[0] == 0xc3 || response[0] == 0xd1) ?
                    "rejected" : "uncertain"), "No false success");
                var packet = wire.Requests();
                Check(Size(packet, 1) == packet.Length, "Never retry ambiguous or rejected requests");
            }
            using (var wire = new Session(ok))
            {
                Check(Push(wire, text, 254) == "unavailable" && Push(wire, text, 4096, null) == "unavailable",
                    "No malformed negotiation or read-only session uploads");
                Check(wire.Requests().Length == 0, "No requests without an upload session");
            }
            using (var wire = new Session(new byte[] { 0x90,0,3, 0x90,0,3 }.Concat(ok).ToArray()))
            {
                string longText = new string('ש', 210);
                Check(Push(wire, longText, 255, "SMS_CDMA") == "submitted", "Segmented PUT accepted");
                var packets = wire.Requests();
                var bytes = new List<byte>();
                for (int start = 0; start < packets.Length; )
                {
                    int size = Size(packets, start + 1);
                    bool final = start + size == packets.Length;
                    int body = start + (start == 0 ? 53 : 8);
                    Check(size <= 255 && size > 10 && packets[start] == (final ? 0x82 : 0x02) &&
                        packets[body] == (final ? 0x49 : 0x48), "Negotiated packet size and continuation");
                    bytes.AddRange(packets.Skip(body + 3).Take(Size(packets, body + 1) - 3));
                    start += size;
                }
                Check(SmsArchive.ExtractText(bytes.ToArray(), "SMS_CDMA") == longText, "One envelope across PUT fragments");
            }
        }

        private static int Size(byte[] packet, int pos) => (packet[pos] << 8) + packet[pos+1];
    }
}
