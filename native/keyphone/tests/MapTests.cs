using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using Windows.Storage.Streams;

namespace Keyphone
{
    internal static partial class MapTests
    {
        public static void Run()
        {
            ConnectReply();
            SmsSending();
            FileSending();
            PhonebookNumbers();
            PhonebookNames();
            PhonebookTransfer();
            CountOnly();
            ParseListing();
            ListingNames();
            SplitMessage();
            MissingMessage();
            RejectMalformedReplies();
        }

        private static void FileSending()
        {
            var phone = new byte[] { 0xa0,0,7, 0x10,0,0,255 };
            var bytes = Enumerable.Range(0, 600).Select(n => (byte)n).ToArray();
            using (var wire = new Session(phone.Concat(new byte[] { 0x90,0,3, 0x90,0,3, 0xa0,0,3 }).ToArray()))
            using (var stream = new MemoryStream(bytes))
            {
                var result = wire.Client.PushFileAsync(stream, "Test שלום.jpg", "image/jpeg", CancellationToken.None).GetAwaiter().GetResult();
                Check(result == "offered", "Phone confirmed the last file packet");
                var data = wire.Requests();
                int start = 7, at = start + 3;
                Check(data[0] == 0x80 && data[at] == 1 &&
                    Encoding.BigEndianUnicode.GetString(data, at+3, Size(data, at+1)-3) == "Test שלום.jpg\0", "Original filename");
                at += Size(data, at+1);
                Check(data[at] == 0x42 && Encoding.ASCII.GetString(data, at+3, Size(data, at+1)-3) == "image/jpeg\0", "File type");
                at += Size(data, at+1);
                Check(data.Skip(at).Take(5).SequenceEqual(new byte[] { 0xc3,0,0,2,88 }), "File size");
                at += 5;
                using (var sent = new MemoryStream())
                {
                    while (start < data.Length)
                    {
                        int count = Size(data, start+1);
                        bool final = start + count == data.Length;
                        Check(count > 6 && count <= 255 && data[start] == (final ? 0x82 : 2) &&
                            data[at] == (final ? 0x49 : 0x48), "File packet order and size");
                        sent.Write(data, at+3, Size(data, at+1)-3);
                        start += count;
                        at = start + 3;
                    }
                    Check(sent.ToArray().SequenceEqual(bytes), "Original bytes across packets");
                }
            }
            foreach (var code in new byte[] { 0xc3, 0xa0 })
            using (var wire = new Session(phone.Concat(new byte[] { code,0,3 }).ToArray()))
            using (var stream = new MemoryStream(bytes))
            {
                var result = wire.Client.PushFileAsync(stream, "Test.jpg", "image/jpeg", CancellationToken.None).GetAwaiter().GetResult();
                Check(result == (code == 0xc3 ? "rejected" : "uncertain") && wire.Requests().Length == 262, "No retries or false completion");
            }
        }

        private static void ConnectReply()
        {
            // CONNECT has four fixed response bytes before the OBEX headers.
            var type = typeof(MapClient).GetNestedType("Reply", BindingFlags.NonPublic);
            var reply = Activator.CreateInstance(type, true);
            var response = new byte[] {
                0x10,0,255,255, 0xcb,0,0,0,1, 0x4a,0,19,
                0xbb,0x58,0x2b,0x40,0x42,0x0c,0x11,0xdb,0xb0,0xde,8,0,0x20,0x0c,0x9a,0x66
            };
            type.GetMethod("Parse").Invoke(reply, new object[] { response, 4 });
            var id = (byte[])type.GetField("Id").GetValue(reply);
            Check((int)type.GetField("MaxPacket").GetValue(reply) == 65535, "Negotiated packet size");
            Check((bool)type.GetField("ValidTarget").GetValue(reply) &&
                id.SequenceEqual(new byte[] { 0xcb,0,0,0,1 }), "Message server target and connection ID");
        }

        private static void CountOnly()
        {
            // NewMessage (0x0d) precedes ListingSize (0x12) in this response.
            var response = new byte[] { 0xa0,0,13, 0x4c,0,10, 0x0d,1,0, 0x12,2,1,12 };
            using (var wire = new Session(response))
            {
                Check(wire.Count() == 268, "Big-endian ListingSize");
                // One final GET with the exact MaxListCount=0 parameter. A second
                // request or a fallback to downloading the list must fail this check.
                byte[] expected = new byte[] { 0x83,0,54, 0xcb,0,0,0,1, 0x42,0,24 }
                    .Concat(Encoding.ASCII.GetBytes("x-bt/MAP-msg-listing\0"))
                    .Concat(new byte[] { 1,0,15 })
                    .Concat(Encoding.BigEndianUnicode.GetBytes("inbox\0"))
                    .Concat(new byte[] { 0x4c,0,7, 1,2,0,0 }).ToArray();
                Check(wire.Requests().SequenceEqual(expected), "Count-only request bytes");
            }
            using (var empty = new Session(0xa0,0,10, 0x4c,0,7, 0x12,2,0,0))
                Check(empty.Count() == 0, "Empty inbox");
            using (var missing = new Session(0xa0,0,3))
                Reject<IOException>(() => missing.Count(), "Missing count mistaken for an empty inbox");
        }

        private static void ParseListing()
        {
            const string xml = "<MAP-msg-listing version='1.0'>" +
                "<msg handle='2000000011223344' sender_addressing='+123' recipient_addressing='+456' " +
                "sender_name='Alice &amp; Co' recipient_name='Bob' type='SMS_GSM' datetime='20260121T100000'/>" +
                "<msg handle='AA' type='SMS_CDMA'/></MAP-msg-listing>";
            using (var body = new MemoryStream(Encoding.UTF8.GetBytes(xml)))
            {
                var list = MapClient.ParseListing(body, 2, CancellationToken.None);
                Check(list.Count == 2 && list[0].Handle == "2000000011223344" &&
                    list[0].Sender == "+123" && list[0].Recipient == "+456" &&
                    list[0].SenderName == "Alice & Co" && list[0].RecipientName == "Bob" &&
                    list[0].Type == "SMS_GSM" && list[0].Timestamp == "20260121T100000" &&
                    list[1].Handle == "AA" && list[1].Sender == "" && list[1].SenderName == "", "Listing fields and order");
                Reject<InvalidDataException>(() => MapClient.ParseListing(body, 1, CancellationToken.None),
                    "More messages than requested");
                Reject<OperationCanceledException>(() => MapClient.ParseListing(body, 2, new CancellationToken(true)),
                    "Cancelled listing");
            }
            foreach (string bad in new[] { "", "../bad", "1234567890abcdef0" })
            using (var body = new MemoryStream(Encoding.UTF8.GetBytes(xml.Replace("AA", bad))))
                Reject<InvalidDataException>(() => MapClient.ParseListing(body, 2, CancellationToken.None),
                    "Invalid message handle");
        }

        private static void ListingNames()
        {
            var empty = new byte[] { 0xa0,0,10, 0x4c,0,7, 0x12,2,0,0 };
            using (var wire = new Session(new byte[] { 0xc0,0,3 }.Concat(empty).Concat(empty).ToArray()))
            {
                for (int i = 0; i < 2; i++)
                    wire.Client.ListAsync("sent", 0, 256, CancellationToken.None).GetAwaiter().GetResult();
                var sent = wire.Requests();
                int size = sent[2];
                Check(sent.Length == size*3 && sent.Take(size).Skip(size-4).SequenceEqual(new byte[] { 0,1,0x20,0x7e }) &&
                    sent[2*size-3] == 0 && sent[2*size-2] == 0 && sent[3*size-1] == 0x7e,
                    "Receipt mask fallback keeps participant names without repeated requests");
            }
            using (var wire = new Session(empty))
            {
                wire.Client.ListAsync("inbox", 0, 256, CancellationToken.None).GetAwaiter().GetResult();
                Check(wire.Requests().Last() == 0x7e, "Request participant names without subjects");
            }
            foreach (byte rejection in new byte[] { 0xc0, 0xc6, 0xd1 })
            using (var wire = new Session(new byte[] { rejection,0,6,0x05,0,3 }.Concat(empty).Concat(empty).ToArray()))
            {
                for (int i = 0; i < 2; i++)
                    wire.Client.ListAsync("inbox", 0, 256, CancellationToken.None).GetAwaiter().GetResult();
                var sent = wire.Requests();
                var size = sent[2];
                Check(sent.Length == 3 * size && sent[size-1] == 0x7e &&
                    sent[2*size-1] == 0x6a && sent[3*size-1] == 0x6a, "Retry old mask once per session");
            }
            using (var wire = new Session(0xc3,0,3))
            {
                Reject<IOException>(() => wire.Client.ListAsync("inbox", 0, 256, CancellationToken.None).GetAwaiter().GetResult(),
                    "Do not retry permission denial");
                var sent = wire.Requests();
                Check(sent.Length == sent[2], "One request after denial");
            }
        }

        private static void SplitMessage()
        {
            using (var wire = new Session(0x90,0,8, 0x48,0,5,10,11, 0xa0,0,7, 0x49,0,4,12))
            {
                var data = wire.Client.ReadAsync("1A", CancellationToken.None).GetAwaiter().GetResult();
                Check(data.SequenceEqual(new byte[] { 10,11,12 }), "Body across continuation packets");
                var sent = wire.Requests();
                Check(sent.Skip(sent.Length - 17).SequenceEqual(new byte[] {
                    0x4c,0,9, 10,1,0, 20,1,1, // No attachments, UTF-8
                    0x83,0,8, 0xcb,0,0,0,1    // Continuation GET
                }), "Read parameters and continuation");
            }
        }

        private static void MissingMessage()
        {
            // The server sends a continuation, then Not Found with a diagnostic header.
            // The next request must receive its own body from the same stream.
            using (var wire = new Session(0x90,0,7, 0x48,0,4,42,
                                           0xc4,0,8, 0x05,0,5,0,0,
                                           0xa0,0,7, 0x49,0,4,11))
            {
                Check(wire.Client.ReadAsync("1A", CancellationToken.None).GetAwaiter().GetResult() == null,
                    "Missing item discards previous body");
                var next = wire.Client.ReadAsync("1B", CancellationToken.None).GetAwaiter().GetResult();
                Check(next.SequenceEqual(new byte[] { 11 }), "Continue after missing item");
            }
            // One text the phone cannot produce does not end the session either.
            foreach (byte code in new byte[] { 0xc0, 0xcc, 0xd0 })
            {
                using (var wire = new Session(code,0,8, 0x05,0,5,0,0, 0xa0,0,7, 0x49,0,4,11))
                {
                    Check(wire.Client.ReadAsync("1A", CancellationToken.None).GetAwaiter().GetResult() == null, "Skip an unreadable text");
                    Check(wire.Client.ReadAsync("1B", CancellationToken.None).GetAwaiter().GetResult()
                        .SequenceEqual(new byte[] { 11 }), "Continue after an unreadable text");
                }
                using (var wire = new Session(code,0,3))
                    Reject<IOException>(() => wire.Count(), "Only a single text can be skipped");
            }
            using (var wire = new Session(0xc4,0,3))
                Reject<IOException>(() => wire.Count(), "Missing folder");
            foreach (byte code in new byte[] { 0xc1, 0xc3 })
            using (var wire = new Session(code,0,3, 0xa0,0,7, 0x49,0,4,11))
            {
                Reject<IOException>(() => wire.Client.ReadAsync("1A", CancellationToken.None).GetAwaiter().GetResult(),
                    "Permission denied");
                Reject<ObjectDisposedException>(() => wire.Client.ReadAsync("1B", CancellationToken.None).GetAwaiter().GetResult(),
                    "Permission denial must stop the session");
            }
            using (var wire = new Session(0xc4,0,8, 0x05,0))
                Reject<IOException>(() => wire.Client.ReadAsync("1A", CancellationToken.None).GetAwaiter().GetResult(),
                    "Truncated Not Found packet");
        }

        private static void RejectMalformedReplies()
        {
            foreach (var headers in new[] {
                new byte[] { 0x4c }, new byte[] { 0x4c,0,0 }, new byte[] { 0x4c,0,4,0x12 },
                new byte[] { 0x4c,0,5,0x12,2 }, new byte[] { 0x4c,0,6,0x12,2,0 },
                new byte[] { 0x4c,0,8,0x12,2,0 }, new byte[] { 0xcb,0,0,0 },
                new byte[] { 0x48,0,4,42 }, new byte[] { 0x49,0,4,42 }
            })
            {
                var packet = new byte[] { 0xa0,0,(byte)(headers.Length+3) }.Concat(headers).ToArray();
                using (var wire = new Session(packet))
                    Reject<InvalidDataException>(() => wire.Count(), "Invalid header or content in count reply");
            }
        }

        // Replace both ends of the OBEX exchange with memory streams. The private
        // constructor avoids opening a radio or calling any device discovery API.
        private sealed class Session : IDisposable
        {
            private readonly InMemoryRandomAccessStream input = new InMemoryRandomAccessStream();
            private readonly InMemoryRandomAccessStream output = new InMemoryRandomAccessStream();
            public readonly MapClient Client = (MapClient)Activator.CreateInstance(typeof(MapClient), true);

            public Session(params byte[] response)
            {
                using (var source = new DataWriter(input.GetOutputStreamAt(0)))
                {
                    source.WriteBytes(response);
                    source.StoreAsync().AsTask().GetAwaiter().GetResult();
                }
                Set("reader", new DataReader(input.GetInputStreamAt(0)));
                Set("writer", new DataWriter(output.GetOutputStreamAt(0)));
                Set("connection", new byte[] { 0xcb,0,0,0,1 });
            }

            internal void Set(string name, object value) =>
                typeof(MapClient).GetField(name, BindingFlags.NonPublic | BindingFlags.Instance).SetValue(Client, value);

            public int Count() => Client.CountAsync("inbox", CancellationToken.None).GetAwaiter().GetResult();

            public byte[] Requests()
            {
                using (var capture = new DataReader(output.GetInputStreamAt(0)))
                {
                    var bytes = new byte[(int)output.Size];
                    capture.LoadAsync((uint)bytes.Length).AsTask().GetAwaiter().GetResult();
                    capture.ReadBytes(bytes);
                    return bytes;
                }
            }

            public void Dispose()
            {
                Client.Dispose();
                input.Dispose();
                output.Dispose();
            }
        }

        private static void Check(bool condition, string name)
        {
            if (!condition) throw new InvalidOperationException("MAP test failed: " + name);
        }

        private static void Reject<T>(Action operation, string name) where T : Exception
        {
            try { operation(); }
            catch (T) { return; }
            throw new InvalidOperationException("MAP test did not reject: " + name);
        }
    }
}
