using System;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Rfcomm;
using Windows.Devices.Enumeration;
using Windows.Devices.Radios;
using Windows.Storage.Streams;

namespace Keyphone
{
    internal sealed class PairedDevice
    {
        public string Id { get; }
        public string Name { get; }
        internal string Token { get; }

        internal PairedDevice(string id, string name)
        {
            Id = id;
            Name = string.IsNullOrWhiteSpace(name) || name.Length > 180 || name.Any(char.IsControl) ?
                "Unnamed device" : name.Trim();
            using (var sha = SHA256.Create())
                Token = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(id))).Replace("-", "").ToLowerInvariant();
        }

        internal object Choice => new { id = Token, name = Name };
        internal static PairedDevice Select(PairedDevice[] devices, string token)
        {
            // Older clients know only the unique KP1. A new enrollment must
            // resolve a fresh, exact match. Never infer a phone from list order.
            var choices = devices.Where(d => token != null ? d.Token == token :
                string.Equals(d.Name, "KP1", StringComparison.OrdinalIgnoreCase)).ToArray();
            return choices.Length == 1 ? choices[0] : null;
        }

        public override string ToString() => Name;
    }

    // These flags represent advertised services only. No content session is opened.
    internal sealed class CheckResult
    {
        public bool FileAccess { get; }
        public bool MessageAccess { get; }
        public bool ObjectPush { get; }
        public bool? SmsSupport { get; }
        public int ServiceCount { get; }

        internal CheckResult(bool fileAccess, bool messageAccess, bool objectPush, bool? smsSupport, int serviceCount)
        {
            FileAccess = fileAccess;
            MessageAccess = messageAccess;
            ObjectPush = objectPush;
            SmsSupport = smsSupport;
            ServiceCount = serviceCount;
        }
    }

    internal static class BluetoothCheck
    {
        internal sealed class Capabilities
        {
            internal string Name;
            internal bool? SmsUpload, Phonebook, ContactPush;
            internal bool Phone;
        }

        internal static async Task<object[]> ChoicesAsync()
        {
            var all = await ListAsync();
            var checks = await Task.WhenAll(all.Select(d => CachedAsync(d.Id)));
            return all.Where((d,i) => checks[i]?.Phone == true).Select(d => d.Choice).ToArray();
        }
        public static async Task<PairedDevice[]> ListAsync()
        {
            return await RunAsync(ListPairedAsync, 12, "Windows couldn't list paired devices. Check Bluetooth and try again.");
        }

        public static async Task<CheckResult> InspectAsync(string id)
        {
            return await RunAsync(async token =>
            {
                // Revalidate the selection in case the device was unpaired while the window was open.
                var paired = await ListPairedAsync(token);
                if (!paired.Any(d => d.Id == id))
                    throw new CheckFailure("Choose a paired device and try again.");

                using (var device = await BluetoothDevice.FromIdAsync(id).AsTask(token))
                {
                    if (device == null)
                        throw new CheckFailure("Windows couldn't open the device. Check Bluetooth access and pairing.");

                    var discovery = await device.GetRfcommServicesAsync(BluetoothCacheMode.Uncached).AsTask(token);
                    var services = discovery.Services;
                    try
                    {
                        if (discovery.Error == BluetoothError.ConsentRequired)
                            throw new CheckFailure("Allow Bluetooth access in Windows and try again.");
                        if (discovery.Error != BluetoothError.Success || services == null)
                            throw new CheckFailure("No live response. Keep the phone nearby with Bluetooth on and try again.");

                        var fileId = RfcommServiceId.ObexFileTransfer.Uuid;
                        var pushId = RfcommServiceId.ObexObjectPush.Uuid;
                        var messageId = RfcommServiceId.FromShortId(0x1132).Uuid;
                        var servers = services.Where(s => s.ServiceId.Uuid == messageId).ToArray();
                        return new CheckResult(
                            services.Any(s => s.ServiceId.Uuid == fileId),
                            servers.Length != 0,
                            services.Any(s => s.ServiceId.Uuid == pushId),
                            await ReadSmsSupportAsync(servers, BluetoothCacheMode.Uncached, false, token),
                            services.Count);
                    }
                    finally
                    {
                        if (services != null)
                            foreach (var service in services) service.Dispose();
                    }
                }
            }, 30, "Windows couldn't check the device. Check Bluetooth access and try again.");
        }

        private static async Task<PairedDevice[]> ListPairedAsync(CancellationToken token)
        {
            var adapter = await BluetoothAdapter.GetDefaultAsync().AsTask(token);
            if (adapter == null || !adapter.IsClassicSupported)
                throw new CheckFailure("Windows couldn't find a Bluetooth Classic adapter.");
            var radio = await adapter.GetRadioAsync().AsTask(token);
            if (radio == null || radio.State != RadioState.On)
                throw new CheckFailure("Turn on Bluetooth in Windows and try again.");

            var selector = BluetoothDevice.GetDeviceSelectorFromPairingState(true);
            var devices = await DeviceInformation.FindAllAsync(selector).AsTask(token);
            return devices.Select(d => new PairedDevice(d.Id, d.Name))
                          .OrderBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
        }

        // On Windows these two RFCOMM APIs use the system cache only in Cached
        // mode, even on a miss. No connection, OBEX command or test SMS.
        internal static async Task<Capabilities> CachedAsync(string id)
        {
            try
            {
                return await RunAsync<Capabilities>(async token =>
                {
                    using (var device = await BluetoothDevice.FromIdAsync(id).AsTask(token))
                    {
                        if (device == null || !device.DeviceInformation.Pairing.IsPaired) return null;
                        var result = await device.GetRfcommServicesAsync(BluetoothCacheMode.Cached)
                            .AsTask(token);
                        var services = result.Services?.ToArray();
                        try
                        {
                            if (result.Error != BluetoothError.Success || services == null) return null;
                            var mas = RfcommServiceId.FromShortId(0x1132).Uuid;
                            var map = services.Where(s => s.ServiceId.Uuid == mas).ToArray();
                            var pbap = services.Any(s => s.ServiceId.Uuid == RfcommServiceId.FromShortId(0x112f).Uuid);
                            var push = services.Any(s => s.ServiceId.Uuid == RfcommServiceId.ObexObjectPush.Uuid);
                            return new Capabilities {
                                Name = new PairedDevice(id, device.Name).Name,
                                Phone = map.Length != 0 || pbap || device.ClassOfDevice.MajorClass == BluetoothMajorClass.Phone,
                                Phonebook = services.Length == 0 ? (bool?)null : pbap,
                                ContactPush = services.Length == 0 ? (bool?)null : push,
                                SmsUpload = await ReadSmsSupportAsync(map, BluetoothCacheMode.Cached, true, token)
                            };
                        }
                        finally
                        {
                            if (services != null)
                                foreach (var service in services) service.Dispose();
                        }
                    }
                }, 5, "Bluetooth service details unavailable.");
            }
            catch (InvalidOperationException) { return null; }
        }

        private static async Task<bool?> ReadSmsSupportAsync(RfcommDeviceService[] servers,
            BluetoothCacheMode mode, bool requireUpload, CancellationToken token)
        {
            if (servers.Length == 0) return null;
            // Both flags must come from the same MAP instance. Any unknown
            // instance prevents a definite negative, but a positive wins.
            bool? result = false;
            foreach (var server in servers)
            {
                token.ThrowIfCancellationRequested();
                try
                {
                    var attributes = await server.GetSdpRawAttributesAsync(mode).AsTask(token);
                    attributes.TryGetValue(0x0316, out var types);
                    attributes.TryGetValue(0x0317, out var features);
                    var sms = requireUpload ? ParseSmsUpload(types, features, out _) : ParseSmsSupport(types, out _);
                    if (sms == true) return true;
                    if (sms == null) result = null;
                }
                catch (Exception) when (!token.IsCancellationRequested) { result = null; }
            }
            return result;
        }

        // MAP §6.4.1 excludes the SupportedFeatures CONNECT header unless
        // the server advertises bit 19. Advertise listing v1.1 for receipts.
        internal static async Task<byte[]> MapConnectFeaturesAsync(RfcommDeviceService service, CancellationToken token)
        {
            try
            {
                var attributes = await service.GetSdpRawAttributesAsync(BluetoothCacheMode.Cached)
                    .AsTask(token).ConfigureAwait(false);
                if (attributes.TryGetValue(0x0317, out var record) && (FeatureBits(record) & 0x80000) == 0x80000)
                    return new byte[] { 0x4c,0,9, 0x29,4,0,8,2,12 };
            }
            catch (Exception) when (!token.IsCancellationRequested) { }
            return Array.Empty<byte>();
        }

        // Never use a cached capability as permission to write. Confirm both
        // flags on the actual instance selected for this single submission.
        internal static async Task<string> LiveUploadTypeAsync(RfcommDeviceService server, CancellationToken token)
        {
            var attributes = await server.GetSdpRawAttributesAsync(BluetoothCacheMode.Uncached)
                .AsTask(token).ConfigureAwait(false);
            attributes.TryGetValue(0x0316, out var types);
            attributes.TryGetValue(0x0317, out var features);
            return ParseSmsUpload(types, features, out var type) == true ? type : null;
        }

        internal static bool? ParseSmsUpload(IBuffer types, IBuffer features, out string type)
        {
            var sms = ParseSmsSupport(types, out type);
            if (sms != true) return sms;
            // MAP 1.4.3 Table 7.1. MapSupportedFeatures is an SDP uint32.
            // Legacy records may omit it. Only bit 3 advertises uploading.
            var bits = FeatureBits(features);
            return bits.HasValue ? (bool?)((bits.Value & 0x08) != 0) : null;
        }

        private static uint? FeatureBits(IBuffer features)
        {
            if (features == null || features.Length != 5) return null;
            using (var reader = DataReader.FromBuffer(features))
            {
                reader.ByteOrder = ByteOrder.BigEndian;
                if (reader.ReadByte() != 0x0a) return null;
                return reader.ReadUInt32();
            }
        }

        private static bool? ParseSmsSupport(IBuffer value, out string type)
        {
            type = null;
            // Bluetooth MAP 1.4.3, Table 7.1. SDP uint8, bits 1 (GSM) and 2 (CDMA).
            if (value == null || value.Length != 2) return null;
            using (var reader = DataReader.FromBuffer(value))
            {
                if (reader.ReadByte() != 0x08) return null;
                var flags = reader.ReadByte();
                if ((flags & 0x02) != 0) type = "SMS_GSM";
                else if ((flags & 0x04) != 0) type = "SMS_CDMA";
                return type != null;
            }
        }

        // WinRT operations can take time to honor cancellation. Bound the wait separately
        // and let late completions run their cleanup without blocking the window.
        private static async Task<T> RunAsync<T>(Func<CancellationToken, Task<T>> operation, int seconds, string fallback)
        {
            using (var cancel = new CancellationTokenSource())
            {
                try
                {
                    var timer = Task.Delay(TimeSpan.FromSeconds(seconds), cancel.Token);
                    var work = operation(cancel.Token);
                    if (await Task.WhenAny(work, timer) != work)
                    {
                        _ = work.ContinueWith(t => { var ignored = t.Exception; },
                            CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
                        throw new CheckFailure("Bluetooth check timed out. Keep the phone nearby and try again.");
                    }
                    return await work;
                }
                catch (CheckFailure e) { throw new InvalidOperationException(e.Message); }
                catch (UnauthorizedAccessException) { throw new InvalidOperationException("Allow Bluetooth access in Windows and try again."); }
                catch (Exception) { throw new InvalidOperationException(fallback); }
                finally { cancel.Cancel(); }
            }
        }

        // Only locally authored messages may reach the UI.
        private sealed class CheckFailure : Exception
        {
            internal CheckFailure(string message) : base(message) { }
        }
    }
}
