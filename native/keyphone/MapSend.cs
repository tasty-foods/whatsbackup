using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    internal sealed partial class MapClient
    {
        private int maxPacket;
        private string uploadType;
        private bool putStarted;

        internal static bool ValidSms(string recipient, string body)
        {
            if (recipient == null || recipient.Length > 16 ||
                !Regex.IsMatch(recipient, @"\A\+[1-9][0-9]{7,14}\z") ||
                body == null || body.Length > 480 || string.IsNullOrWhiteSpace(body)) return false;
            // Some phone parsers treat even an inline terminator as the end of
            // the body. Never let untrusted text introduce another envelope.
            if (body.IndexOf("END:MSG", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            for (int i = 0; i < body.Length; i++)
            {
                char ch = body[i];
                if (ch == '\n' || (ch == '\r' && i+1 < body.Length && body[i+1] == '\n')) continue;
                if (char.IsSurrogatePair(body, i)) { i++; continue; }
                if (char.IsSurrogate(ch) || char.IsControl(ch) || ch == '\u061c' ||
                    ch == '\u200e' || ch == '\u200f' || (ch >= '\u202a' && ch <= '\u202e') ||
                    (ch >= '\u2066' && ch <= '\u2069')) return false;
            }
            return true;
        }

        // Exactly one user-confirmed submission on a fresh, authenticated
        // connection. Do not surface exception details or retry a failed PUT.
        internal static async Task<string> SendSmsAsync(string deviceId, string recipient, string body,
            CancellationToken token)
        {
            if (!ValidSms(recipient, body)) return "invalid";
            if (string.IsNullOrWhiteSpace(deviceId)) return "unavailable";
            var client = new MapClient();
            try
            {
                using (client)
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(45));
                    await client.ConnectAsync(deviceId, timeout.Token, true).ConfigureAwait(false);
                    return await client.PushSmsAsync(recipient, body, timeout.Token).ConfigureAwait(false);
                }
            }
            catch (Exception) { return client.putStarted ? "uncertain" : "unavailable"; }
        }

        // MAP 1.4.3 §3.1.3. Upload with one vCard and a single UTF-8 MSG
        // block. LENGTH counts the bytes of both delimiters and final CRLF.
        private static byte[] SmsEnvelope(string type, string recipient, string body)
        {
            var content = "BEGIN:MSG\r\n" + body + "\r\nEND:MSG\r\n";
            var size = Encoding.UTF8.GetByteCount(content).ToString(CultureInfo.InvariantCulture);
            return Encoding.UTF8.GetBytes("BEGIN:BMSG\r\nVERSION:1.0\r\nSTATUS:READ\r\nTYPE:" + type +
                "\r\nFOLDER:\r\nBEGIN:BENV\r\nBEGIN:VCARD\r\nVERSION:2.1\r\nN:\r\nTEL:" + recipient +
                "\r\nEND:VCARD\r\nBEGIN:BBODY\r\nCHARSET:UTF-8\r\nLENGTH:" + size + "\r\n" + content +
                "END:BBODY\r\nEND:BENV\r\nEND:BMSG\r\n");
        }

        // Client errors and Not Implemented explicitly reject the request.
        // Server failures may happen after queueing, so leave those uncertain.
        private static bool UploadRejected(byte code) => (code >= 0xc0 && code <= 0xcf) || code == 0xd1;

        private Task<string> PushSmsAsync(string recipient, string body, CancellationToken token)
        {
            if (uploadType != "SMS_GSM" && uploadType != "SMS_CDMA") return Task.FromResult("unavailable");
            var envelope = SmsEnvelope(uploadType, recipient, body);
            var type = Header(0x42, Encoding.ASCII.GetBytes(Message + "\0"));
            var name = Name("outbox");
            // MAP §5.8. Request a saved Sent copy, no network retries, UTF-8.
            var options = Header(0x4c, new byte[] { 0x0b,1,0, 0x0c,1,0, 0x14,1,1 });
            return PutAsync(envelope, type, name, options, true, token);
        }

        private async Task<string> PutAsync(byte[] envelope, byte[] type, byte[] name, byte[] options,
            bool sms, CancellationToken token)
        {
            using (var stream = new MemoryStream(envelope, false))
                return await PutStreamAsync(stream, type, name, options, sms, token).ConfigureAwait(false);
        }

        private async Task<string> PutStreamAsync(Stream stream, byte[] type, byte[] name, byte[] options,
            bool sms, CancellationToken token)
        {
            if (maxPacket < 255 || connection == null || putStarted || disposed != 0) return "unavailable";
            // Never flush a failed or partially buffered PUT during Dispose.
            busy = 1;
            try
            {
                long offset = 0, length = stream.Length;
                while (offset < length)
                {
                    token.ThrowIfCancellationRequested();
                    // Packet prefix and Body header each occupy three bytes.
                    int room = maxPacket - 6 - connection.Length;
                    if (offset == 0) room -= type.Length + name.Length + options.Length;
                    if (room <= 0) return "unavailable";
                    int count = (int)Math.Min(room, length - offset);
                    var chunk = new byte[count];
                    for (int read = 0; read < count;)
                    {
                        int got = await stream.ReadAsync(chunk, read, count - read, token).ConfigureAwait(false);
                        if (got == 0) throw new EndOfStreamException();
                        read += got;
                    }
                    token.ThrowIfCancellationRequested();
                    bool last = offset + count == length;
                    byte opcode = last ? (byte)0x82 : (byte)0x02;
                    var payload = Header(last ? (byte)0x49 : (byte)0x48, chunk);
                    var request = offset == 0 ? Request(opcode, connection, type, name, options, payload)
                                              : Request(opcode, connection, payload);
                    putStarted = true;
                    var reply = await ExchangeAsync(request, token).ConfigureAwait(false);
                    if (UploadRejected(reply.Code)) { busy = 0; return "rejected"; }
                    if (last)
                    {
                        if (reply.Code != 0xa0 || (sms && !ValidHandle(reply.Handle))) return "uncertain";
                        busy = 0;
                        return sms ? "submitted" : "offered";
                    }
                    if (reply.Code != 0x90) return "uncertain";
                    offset += count;
                }
                return "uncertain";
            }
            catch (Exception) { return putStarted ? "uncertain" : "unavailable"; }
        }
    }
}
