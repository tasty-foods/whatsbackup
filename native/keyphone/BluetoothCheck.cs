using System;
using System.Linq;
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

        internal PairedDevice(string id, string name)
        {
            Id = id;
            Name = string.IsNullOrWhiteSpace(name) ? "Unnamed device" : name.Trim();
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
        internal static async Task<bool?> CachedSmsUploadAsync(string id)
        {
            try
            {
                return await RunAsync<bool?>(async token =>
                {
                    using (var device = await BluetoothDevice.FromIdAsync(id).AsTask(token))
                    {
                        if (device == null || !device.DeviceInformation.Pairing.IsPaired) return null;
                        var mas = RfcommServiceId.FromShortId(0x1132);
                        var result = await device.GetRfcommServicesForIdAsync(mas, BluetoothCacheMode.Cached)
                            .AsTask(token);
                        try
                        {
                            if (result.Error != BluetoothError.Success || result.Services == null) return null;
                            return await ReadSmsSupportAsync(result.Services.ToArray(), BluetoothCacheMode.Cached, true, token);
                        }
                        finally
                        {
                            if (result.Services != null)
                                foreach (var service in result.Services) service.Dispose();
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
            if (features == null || features.Length != 5) return null;
            using (var reader = DataReader.FromBuffer(features))
            {
                reader.ByteOrder = ByteOrder.BigEndian;
                if (reader.ReadByte() != 0x0a) return null;
                return (reader.ReadUInt32() & 0x08) != 0;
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
