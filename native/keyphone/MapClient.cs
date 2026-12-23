using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Rfcomm;
using Windows.Networking.Sockets;
using Windows.Storage.Streams;

namespace Keyphone
{
    internal sealed class MapItem
    {
        public string Handle { get; }
        public string Timestamp { get; }
        public string Type { get; }
        public string Sender { get; }
        public string Recipient { get; }
        public string SenderName { get; }
        public string RecipientName { get; }
        public string Delivery { get; }

        internal MapItem(XmlReader xml)
        {
            Handle = xml.GetAttribute("handle");
            Timestamp = xml.GetAttribute("datetime") ?? "";
            Type = xml.GetAttribute("type") ?? "";
            Sender = xml.GetAttribute("sender_addressing") ?? "";
            Recipient = xml.GetAttribute("recipient_addressing") ?? "";
            SenderName = xml.GetAttribute("sender_name") ?? "";
            RecipientName = xml.GetAttribute("recipient_name") ?? "";
            // MAP 1.4.3 §3.1.6. Neither the local read flag nor a successful
            // PushMessage operation demonstrates delivery to the recipient.
            string status = xml.GetAttribute("delivery_status");
            Delivery = string.Equals(status, "delivered", StringComparison.OrdinalIgnoreCase) ? "delivered" :
                string.Equals(status, "sent", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(xml.GetAttribute("sent"), "yes", StringComparison.OrdinalIgnoreCase) ? "sent" : "unknown";
        }
    }

    // Bluetooth MAP 1.4, sections 5.5, 5.6, 6.3 and 6.4. One session per sync.
    // SETPATH always forbids creating a folder. Only a separate, confirmed SMS
    // submission session can PUT. Archive sessions remain read-only.
    internal sealed partial class MapClient : IDisposable
    {
        private static readonly byte[] Target = {
            0xbb,0x58,0x2b,0x40,0x42,0x0c,0x11,0xdb,0xb0,0xde,8,0,0x20,0x0c,0x9a,0x66
        };
        private const string Listing = "x-bt/MAP-msg-listing";
        private const string Message = "x-bt/message";
        private const byte NotFound = 0xc4;
        private const int BodyLimit = 4 * 1024 * 1024;
        private BluetoothDevice phone;
        private RfcommDeviceService service;
        private StreamSocket socket;
        private DataReader reader;
        private DataWriter writer;
        private byte[] connection;
        private bool legacyListing, skipReceipts;
        private int busy, disposed;
        private MapClient() { }

        public static async Task<MapClient> OpenAsync(string deviceId, CancellationToken token)
        {
            var client = new MapClient();
            try
            {
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(55));
                    await client.ConnectAsync(deviceId, timeout.Token).ConfigureAwait(false);
                }
                return client;
            }
            catch
            {
                client.Dispose();
                throw;
            }
        }

        private async Task OpenServiceAsync(string id, Guid profile, CancellationToken token, bool forUpload = false)
        {
            token.ThrowIfCancellationRequested();
            phone = await BluetoothDevice.FromIdAsync(id).AsTask(token).ConfigureAwait(false);
            if (phone == null || !phone.DeviceInformation.Pairing.IsPaired)
                throw new InvalidOperationException("Pair the phone with this PC first.");
            var result = await phone.GetRfcommServicesAsync(BluetoothCacheMode.Uncached)
                .AsTask(token).ConfigureAwait(false);
            var services = result.Services?.ToArray();
            if (services == null) throw Disconnected();
            try
            {
                if (result.Error != BluetoothError.Success) throw Disconnected();
                foreach (var candidate in services)
                {
                    if (candidate.ServiceId.Uuid != profile) continue;
                    if (forUpload)
                    {
                        uploadType = await BluetoothCheck.LiveUploadTypeAsync(candidate, token).ConfigureAwait(false);
                        if (uploadType == null) continue;
                    }
                    service = candidate;
                    break;
                }
            }
            finally
            {
                foreach (var candidate in services)
                    if (candidate != service) candidate.Dispose();
            }
            if (service == null)
                throw new IOException("The phone's Bluetooth message service is unavailable.");

            socket = new StreamSocket();
            await socket.ConnectAsync(service.ConnectionHostName, service.ConnectionServiceName,
                SocketProtectionLevel.BluetoothEncryptionWithAuthentication).AsTask(token).ConfigureAwait(false);
            reader = new DataReader(socket.InputStream);
            writer = new DataWriter(socket.OutputStream);
        }

        private async Task ConnectAsync(string id, CancellationToken token, bool forUpload = false)
        {
            await OpenServiceAsync(id, RfcommServiceId.FromShortId(0x1132).Uuid, token, forUpload).ConfigureAwait(false);
            // OBEX 1.0, maximum incoming packet 65,535 bytes. Target is in network order.
            var features = await BluetoothCheck.MapConnectFeaturesAsync(service, token).ConfigureAwait(false);
            var response = await ExchangeAsync(Request(0x80, new byte[] { 0x10,0,255,255 },
                Header(0x46, Target), features), token).ConfigureAwait(false);
            if (response.Code != 0xa0 || response.Id == null || !response.ValidTarget) throw InvalidPacket();
            connection = response.Id;
            maxPacket = response.MaxPacket;
            foreach (string path in new[] { "telecom", "msg" })
            {
                var reply = await ExchangeAsync(Request(0x85, new byte[] { 2,0 }, connection,
                    Name(path)), token).ConfigureAwait(false);
                if (reply.Code != 0xa0) throw InvalidPacket();
            }
        }

        public async Task<int> CountAsync(string folder, CancellationToken token)
        {
            CheckFolder(folder);
            // MaxListCount=0 requests only response headers. Never fall back to a listing.
            var reply = await GetAsync(Listing, folder, new byte[] { 1,2,0,0 }, true, token)
                .ConfigureAwait(false);
            if (!reply.Size.HasValue) throw new IOException("The phone did not report a message count.");
            return reply.Size.Value;
        }

        public async Task<IReadOnlyList<MapItem>> ListAsync(string folder, int offset, int limit, CancellationToken token)
        {
            CheckFolder(folder);
            if (offset < 0 || offset > 65535) throw new ArgumentOutOfRangeException(nameof(offset));
            if (limit < 1 || limit > 65535) throw new ArgumentOutOfRangeException(nameof(limit));
            // MAP 5.5.4.4. Request sent (bit 13) and delivery_status (bit 16)
            // only for outbound SMS. Fall back to names, then legacy fields.
            bool receipts = folder == "sent" && !skipReceipts;
            var parameters = new byte[] {
                1,2,(byte)(limit >> 8),(byte)limit, 2,2,(byte)(offset >> 8),(byte)offset,
                0x10,4,0,(byte)(receipts ? 1 : 0),(byte)(receipts ? 0x20 : 0),(byte)(legacyListing ? 0x6a : 0x7e)
            };
            var reply = await GetAsync(Listing, folder, parameters, false, token, receipts || !legacyListing).ConfigureAwait(false);
            if (receipts && UnsupportedMask(reply.Code))
            {
                skipReceipts = true;
                parameters[parameters.Length - 3] = parameters[parameters.Length - 2] = 0;
                reply = await GetAsync(Listing, folder, parameters, false, token, !legacyListing).ConfigureAwait(false);
            }
            if (UnsupportedMask(reply.Code))
            {
                legacyListing = true;
                parameters[parameters.Length - 1] = 0x6a;
                reply = await GetAsync(Listing, folder, parameters, false, token).ConfigureAwait(false);
            }
            if (reply.Body.Length == 0 && reply.Size == 0) return Array.Empty<MapItem>();
            try { return ParseListing(reply.Body, limit, token); }
            // An XML exception can include part of the message metadata in its text.
            catch (XmlException) { throw InvalidPacket(); }
        }

        internal static IReadOnlyList<MapItem> ParseListing(MemoryStream body, int limit, CancellationToken token)
        {
            var items = new List<MapItem>();
            body.Position = 0;
            var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Ignore,
                XmlResolver = null, MaxCharactersInDocument = BodyLimit };
            using (var xml = XmlReader.Create(body, settings))
            {
                if (xml.MoveToContent() != XmlNodeType.Element || xml.LocalName != "MAP-msg-listing")
                    throw InvalidPacket();
                while (xml.Read())
                {
                    token.ThrowIfCancellationRequested();
                    if (xml.NodeType != XmlNodeType.Element || xml.Depth != 1 || xml.LocalName != "msg") continue;
                    var item = new MapItem(xml);
                    if (items.Count >= limit || !ValidHandle(item.Handle)) throw InvalidPacket();
                    items.Add(item);
                }
            }
            return items;
        }

        // A message can disappear between listing and GET, or the phone can fail to
        // produce a single one. Only those cases return null.
        public async Task<byte[]> ReadAsync(string handle, CancellationToken token)
        {
            if (!ValidHandle(handle)) throw new ArgumentException("Invalid MAP message handle.", nameof(handle));
            // Attachment=off, Charset=UTF-8
            var reply = await GetAsync(Message, handle, new byte[] { 10,1,0, 20,1,1 }, false, token)
                .ConfigureAwait(false);
            if (MissingText(reply.Code)) return null;
            if (reply.Body.Length == 0) throw InvalidPacket();
            return reply.Body.ToArray();
        }

        private static bool ValidHandle(string value) =>
            !string.IsNullOrEmpty(value) && value.Length <= 16 && value.All(Uri.IsHexDigit);

        private static void CheckFolder(string folder)
        {
            if (folder != "inbox" && folder != "sent") throw new ArgumentException("Choose inbox or sent.", nameof(folder));
        }

        // Also Bad Request, Precondition Failed, Internal Server Error. An access
        // denial or an unavailable service still ends the session.
        private static bool MissingText(byte code) => code == NotFound || code == 0xc0 || code == 0xcc || code == 0xd0;

        // Bad Request, Not Acceptable, Not Implemented. Never retry access denials.
        private static bool UnsupportedMask(byte code) => code == 0xc0 || code == 0xc6 || code == 0xd1;

        private async Task<Reply> GetAsync(string type, string name, byte[] parameters,
            bool countOnly, CancellationToken token, bool allowMaskFallback = false)
        {
            if (Interlocked.Exchange(ref busy, 1) != 0) throw new InvalidOperationException("Message request already active.");
            try
            {
                if (disposed != 0) throw new ObjectDisposedException(nameof(MapClient));
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(30));
                    var packet = Request(0x83, connection, Header(0x42, Encoding.ASCII.GetBytes(type + "\0")),
                        Name(name), Header(0x4c, parameters));
                    var reply = new Reply { CountOnly = countOnly };
                    for (int part = 0; part < 4096; part++)
                    {
                        await ExchangeAsync(packet, timeout.Token, reply, type == Message,
                            allowMaskFallback && part == 0).ConfigureAwait(false);
                        if (reply.Code != 0x90) return reply;
                        packet = Request(0x83, connection);
                    }
                    throw InvalidPacket();
                }
            }
            catch
            {
                // A cancelled GET may leave the stream midway through a packet.
                Dispose();
                throw;
            }
            finally { Volatile.Write(ref busy, 0); }
        }

        private static byte[] Name(string name) => Header(1, Encoding.BigEndianUnicode.GetBytes(name + "\0"));

        private static byte[] Header(byte id, byte[] payload) => Request(id, payload);

        private static byte[] Request(byte id, params byte[][] fields)
        {
            var bytes = new List<byte> { id, 0, 0 };
            foreach (var field in fields) bytes.AddRange(field);
            bytes[1] = (byte)(bytes.Count >> 8);
            bytes[2] = (byte)bytes.Count;
            return bytes.ToArray();
        }

        private async Task<Reply> ExchangeAsync(byte[] request, CancellationToken token, Reply reply = null,
            bool allowMissingMessage = false, bool allowMaskFallback = false)
        {
            token.ThrowIfCancellationRequested();
            writer.WriteBytes(request);
            if (await writer.StoreAsync().AsTask(token).ConfigureAwait(false) != request.Length)
                throw new IOException("Could not send the Bluetooth request.");
            if (await reader.LoadAsync(3).AsTask(token).ConfigureAwait(false) != 3) throw Disconnected();
            byte code = reader.ReadByte();
            int length = (reader.ReadByte() << 8) + reader.ReadByte() - 3;
            if (length < 0) throw InvalidPacket();
            bool recoverable = (allowMissingMessage && MissingText(code)) || (allowMaskFallback && UnsupportedMask(code))
                || ((request[0] == 0x02 || request[0] == 0x82) && UploadRejected(code));
            if (code != 0xa0 && code != 0x90 && !recoverable)
                throw new IOException("The phone rejected the message request (0x" + code.ToString("X2") + ").");
            // Consume the entire error packet, including any diagnostic headers,
            // before reusing this stream. Never use a partial body from a previous packet.
            if (length > 0 && await reader.LoadAsync((uint)length).AsTask(token).ConfigureAwait(false) != length)
                throw Disconnected();
            var data = new byte[length];
            if (length > 0) reader.ReadBytes(data);
            if (reply == null) reply = new Reply();
            reply.Code = code;
            if (!recoverable) reply.Parse(data, request[0] == 0x80 ? 4 : 0);
            return reply;
        }

        private static IOException Disconnected() => new IOException("Bluetooth disconnected. Check message access on the phone.");
        private static InvalidDataException InvalidPacket() => new InvalidDataException("The phone sent an invalid MAP response.");

        private sealed class Reply
        {
            public bool CountOnly, ValidTarget, ValidPhonebook;
            public byte Code;
            public byte[] Id;
            public int MaxPacket;
            public string Handle;
            public int? Size;
            public int? PhonebookSize;
            public readonly MemoryStream Body = new MemoryStream();

            public void Parse(byte[] data, int pos)
            {
                if (data.Length < pos) throw InvalidPacket();
                if (pos == 4) MaxPacket = (data[2] << 8) | data[3];
                while (pos < data.Length)
                {
                    byte id = data[pos++];
                    int length;
                    if (id < 0x80)
                    {
                        if (pos + 2 > data.Length) throw InvalidPacket();
                        length = (data[pos] << 8) + data[pos+1] - 3;
                        pos += 2;
                    }
                    else length = id < 0xc0 ? 1 : 4;
                    if (length < 0 || pos + length > data.Length) throw InvalidPacket();
                    switch (id)
                    {
                        case 0x01:
                            // A successful PushMessage returns a NUL-terminated
                            // 16-digit hexadecimal handle in the Name header.
                            if (Handle == null && length == 34 && data[pos+32] == 0 && data[pos+33] == 0)
                                Handle = Encoding.BigEndianUnicode.GetString(data, pos, 32);
                            else Handle = "";
                            break;
                        case 0xcb:
                            Id = new byte[] { id, data[pos], data[pos+1], data[pos+2], data[pos+3] };
                            break;
                        case 0x4a:
                            ValidTarget = length == Target.Length && data.Skip(pos).Take(length).SequenceEqual(Target);
                            ValidPhonebook = length == PhonebookTarget.Length && data.Skip(pos).Take(length).SequenceEqual(PhonebookTarget);
                            break;
                        case 0x4c:
                            ParseParameters(data, pos, pos + length);
                            break;
                        case 0x48: case 0x49:
                            if ((CountOnly && length > 0) || Body.Length + length > BodyLimit) throw InvalidPacket();
                            Body.Write(data, pos, length);
                            break;
                    }
                    pos += length;
                }
            }

            private void ParseParameters(byte[] data, int pos, int end)
            {
                while (pos < end)
                {
                    if (end - pos < 2) throw InvalidPacket();
                    byte tag = data[pos++], length = data[pos++];
                    if (pos + length > end) throw InvalidPacket();
                    if (tag == 0x12 && length == 2) Size = (data[pos] << 8) + data[pos+1];
                    if (tag == 0x08 && length == 2) PhonebookSize = (data[pos] << 8) + data[pos+1];
                    pos += length;
                }
            }
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            if (connection != null && busy == 0)
            {
                try
                {
                    writer.WriteBytes(Request(0x81, connection));
                    writer.StoreAsync().AsTask().Wait(250);
                }
                catch (Exception) { /* Phone may already be out of range. */ }
            }
            reader?.Dispose();
            writer?.Dispose();
            socket?.Dispose();
            service?.Dispose();
            phone?.Dispose();
        }
    }
}
