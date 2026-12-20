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
                            await ReadSmsSupportAsync(servers),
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

        private static async Task<bool?> ReadSmsSupportAsync(RfcommDeviceService[] servers)
        {
            if (servers.Length == 0) return null;
            try
            {
                return await RunAsync<bool?>(async token =>
                {
                    // One phone can advertise multiple MAP instances. A negative requires
                    // well-formed SupportedMessageTypes on every message server.
                    bool? result = false;
                    foreach (var server in servers)
                    {
                        token.ThrowIfCancellationRequested();
                        try
                        {
                            var attributes = await server.GetSdpRawAttributesAsync(BluetoothCacheMode.Uncached).AsTask(token);
                            IBuffer value;
                            var sms = attributes.TryGetValue(0x0316, out value) ? ParseSmsSupport(value) : null;
                            if (sms == true) return true;
                            if (sms == null) result = null;
                        }
                        catch (Exception) { result = null; }
                    }
                    return result;
                }, 5, "Message details unavailable.");
            }
            catch (InvalidOperationException) { return null; }
        }

        private static bool? ParseSmsSupport(IBuffer value)
        {
            // Bluetooth MAP 1.4.3, Table 7.1. SDP uint8, bits 1 (GSM) and 2 (CDMA).
            if (value == null || value.Length != 2) return null;
            using (var reader = DataReader.FromBuffer(value))
            {
                if (reader.ReadByte() != 0x08) return null;
                return (reader.ReadByte() & 0x06) != 0;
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
