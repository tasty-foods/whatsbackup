using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Windows.Devices.Enumeration;
using Windows.Devices.Portable;

namespace Keyphone
{
    // One worker owns the USB reader. A new connection, manual retry or setting
    // change advances the generation so that late results cannot mark it complete.
    internal sealed class UsbBackup : IDisposable
    {
        private readonly string home, identityPath, enabledPath, lastPath;
        private readonly IUsbPhone phone;
        private readonly Func<int, TimeSpan> retryDelay;
        private readonly object gate = new object();
        private readonly SemaphoreSlim wake = new SemaphoreSlim(0, 1);
        private readonly SemaphoreSlim settings = new SemaphoreSlim(1);
        private readonly CancellationTokenSource lifetime = new CancellationTokenSource();
        private CancellationTokenSource job;
        private DeviceWatcher watcher;
        private bool enabled, disposed;
        private string identity, status = "off", detail = "", lastSync;
        private long generation;
        private int lastCount;

        internal UsbBackup(string home, IUsbPhone source = null, Func<int, TimeSpan> retryAfter = null)
        {
            this.home = home;
            retryDelay = retryAfter ?? RetryDelay;
            identityPath = Path.Combine(home, "usb-paired.dat");
            enabledPath = Path.Combine(home, "usb-automatic");
            lastPath = Path.Combine(home, "usb-last");
            phone = source ?? new UsbPhone();
            try
            {
                if (File.Exists(identityPath))
                    identity = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(identityPath), null, DataProtectionScope.CurrentUser));
                if (File.Exists(lastPath))
                {
                    var record = File.ReadAllLines(lastPath);
                    if (record.Length == 2 && DateTime.TryParseExact(record[0], "o", CultureInfo.InvariantCulture,
                        DateTimeStyles.RoundtripKind, out _) && int.TryParse(record[1], out lastCount)) lastSync = record[0];
                }
                enabled = !string.IsNullOrEmpty(identity) && File.Exists(enabledPath);
                if (enabled) SetStatus("checking", "Looking for your phone…");
            }
            catch (Exception)
            {
                SetStatus("error", "Windows couldn’t read your USB settings. Check the backup folder permissions.");
            }
            if (source == null) StartWatcher();
            _ = Task.Run(RunAsync);
        }

        private void StartWatcher()
        {
            try
            {
                watcher = DeviceInformation.CreateWatcher(StorageDevice.GetDeviceSelector());
                watcher.Added += OnAdded;
                watcher.Removed += OnRemoved;
                watcher.Updated += OnUpdated;
                watcher.Start();
            }
            catch { /* Timed discovery still handles arrivals if notifications are unavailable. */ }
        }

        private void OnAdded(DeviceWatcher sender, DeviceInformation device) => Changed();
        private void OnUpdated(DeviceWatcher sender, DeviceInformationUpdate device) => Changed();
        private void OnRemoved(DeviceWatcher sender, DeviceInformationUpdate device) => Changed(device.Id);

        private void Signal()
        {
            if (wake.CurrentCount == 0) wake.Release();
        }

        internal void Changed(string removedId = null)
        {
            lock (gate)
            {
                if (disposed || !enabled) return;
                if (removedId != null && SamePhone(removedId, identity))
                {
                    generation++;
                    job?.Cancel();
                    SetStatus("waiting", "Waiting for your phone to reconnect.");
                }
                Signal();
            }
        }

        internal void Rescan()
        {
            lock (gate)
            {
                if (disposed || !enabled || status == "working" || status == "checking") return;
                generation++;
                SetStatus("checking", "Checking your phone…");
                Signal();
            }
        }

        internal bool Enabled { get { lock (gate) return enabled; } }
        internal bool Paired { get { lock (gate) return identity != null; } }
        internal async Task<object[]> ChoicesAsync()
        {
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token))
            {
                timeout.CancelAfter(TimeSpan.FromSeconds(12));
                return (await phone.FindAsync(timeout.Token)).Select(d => d.Choice).ToArray();
            }
        }
        internal string Status { get { lock (gate) return status; } }
        internal object Snapshot()
        {
            lock (gate) return new { status, detail, lastSync, lastCount };
        }

        private static bool SamePhone(string a, string b) =>
            string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

        private void SetStatus(string state, string text) { status = state; detail = text; }

        internal async Task SetAsync(bool value, string token = null)
        {
            await settings.WaitAsync();
            try
            {
                if (value && identity == null)
                {
                    using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token))
                    {
                        timeout.CancelAfter(TimeSpan.FromSeconds(12));
                        var devices = await phone.FindAsync(timeout.Token);
                        var selected = PairedDevice.Select(devices, token);
                        if (selected == null)
                            throw new InvalidOperationException("Connect your phone by USB, choose File transfer and select it again.");
                        var bytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(selected.Id), null, DataProtectionScope.CurrentUser);
                        using (var file = new FileStream(identityPath, FileMode.CreateNew, FileAccess.Write))
                            file.Write(bytes, 0, bytes.Length);
                        lock (gate) identity = selected.Id;
                    }
                }
                lock (gate)
                {
                    if (disposed) throw new ObjectDisposedException("USB backup");
                    if (value) File.WriteAllText(enabledPath, "Enabled by user");
                    else File.Delete(enabledPath);
                    if (value == enabled) return;
                    enabled = value;
                    generation++;
                    job?.Cancel();
                    if (enabled) SetStatus("checking", "Looking for your phone…");
                    else SetStatus("off", "");
                    Signal();
                }
            }
            finally { settings.Release(); }
        }

        private void Report(long current, string state, string text)
        {
            lock (gate)
                if (current == generation && enabled && !disposed) SetStatus(state, text);
        }

        private static string FileCount(int n) => n == 1 ? "1 file" : n + " files";
        private static string Summary(UsbProgress stats) =>
            FileCount(stats.Checked) + " checked. " + (stats.Saved == 0 ? "No changes." : FileCount(stats.Saved) + " saved.");

        // Every pass reads the whole phone again. A file it can never deliver must
        // not do that every minute.
        internal static TimeSpan RetryDelay(int passes) =>
            TimeSpan.FromMinutes(passes <= 1 ? 1 : passes == 2 ? 5 : passes == 3 ? 15 : 60);

        private async Task RunAsync()
        {
            var token = lifetime.Token;
            long completed = -1;
            DateTime retry = DateTime.MinValue;
            long retryGeneration = -1;
            int partial = 0;
            while (!token.IsCancellationRequested)
            {
                long current;
                string id;
                lock (gate) { current = generation; id = enabled ? identity : null; }
                if (id != null)
                {
                    try
                    {
                        PairedDevice[] devices;
                        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
                        {
                            timeout.CancelAfter(TimeSpan.FromSeconds(15));
                            devices = await phone.FindAsync(timeout.Token);
                        }
                        if (!devices.Any(d => SamePhone(d.Id, id)))
                        {
                            completed = -1;
                            retryGeneration = -1;
                            if (devices.Length == 0) Report(current, "waiting", "Waiting for your phone to connect.");
                            else Report(current, "other", "Only the linked phone can back up. Check the cable and choose File transfer.");
                        }
                        else if (current != completed && (retryGeneration != current || DateTime.UtcNow >= retry))
                        {
                            lock (gate)
                            {
                                if (current != generation || disposed) continue;
                                job = CancellationTokenSource.CreateLinkedTokenSource(token);
                                SetStatus("checking", "Checking for shared folders…");
                            }
                            var stats = new UsbProgress();
                            var copyToken = job.Token;
                            try
                            {
                                await phone.CopyAsync(id, new UsbArchive(home), stats, s =>
                                    Report(current, "working", FileCount(s.Checked) + " checked. " + s.Saved + " saved so far…"), copyToken);
                                copyToken.ThrowIfCancellationRequested();
                                if (!stats.Accessible)
                                    Report(current, "locked", "Unlock your phone and select File transfer (MTP). Backup will start automatically.");
                                else if (stats.Errors > 0)
                                {
                                    Report(current, "partial", FileCount(stats.Saved) + " saved. Couldn’t read or save " +
                                        stats.Errors + (stats.Errors == 1 ? " item." : " items.") + " Retrying shortly.");
                                    partial = retryGeneration != current || stats.Saved > 0 ? 1 : partial + 1;
                                    retry = DateTime.UtcNow + retryDelay(partial);
                                    retryGeneration = current;
                                }
                                else
                                {
                                    var connected = await phone.FindAsync(copyToken);
                                    if (!connected.Any(d => SamePhone(d.Id, id))) throw new IOException();
                                    lock (gate)
                                    {
                                        if (current != generation || disposed) continue;
                                        var now = DateTime.UtcNow.ToString("o");
                                        File.WriteAllLines(lastPath, new[] { now, stats.Checked.ToString(CultureInfo.InvariantCulture) });
                                        lastSync = now;
                                        lastCount = stats.Checked;
                                        completed = current;
                                        SetStatus("done", Summary(stats));
                                    }
                                }
                            }
                            finally
                            {
                                lock (gate) { job.Dispose(); job = null; }
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        if (token.IsCancellationRequested) return;
                        retry = DateTime.UtcNow.AddSeconds(20);
                        retryGeneration = current;
                        Report(current, "error", (ex.HResult & 0xffff) == 112 ?
                            "Your PC is out of space. Free up space and check again." :
                            "USB backup interrupted. Check the cable and File transfer on your phone. Retrying shortly.");
                    }
                }
                try { await wake.WaitAsync(id == null ? Timeout.Infinite : 4000, token); }
                catch (OperationCanceledException) { return; }
            }
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true;
                generation++;
                lifetime.Cancel();
            }
            if (watcher != null)
            {
                watcher.Added -= OnAdded;
                watcher.Removed -= OnRemoved;
                watcher.Updated -= OnUpdated;
                try { watcher.Stop(); } catch (InvalidOperationException) { }
            }
        }
    }
}
