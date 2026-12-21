using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    internal sealed class Desk : IDisposable
    {
        internal static readonly string Home = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "KeyphoneDesk");
        internal static readonly string Files = Path.Combine(Home, "Received");
        internal static readonly string UsbFiles = Path.Combine(Home, "USB");
        private static readonly string DevicePath = Path.Combine(Home, "paired.dat");
        private static readonly string Enabled = Path.Combine(Home, "automatic");
        private static readonly string PhotoSharing = Path.Combine(Home, "whatsbackup-photos");
        private readonly SmsArchive archive = new SmsArchive(Home);
        private readonly SmsSubmission submission = new SmsSubmission(MapClient.SendSmsAsync);
        private readonly object gate = new object();
        private readonly CancellationTokenSource lifetime = new CancellationTokenSource();
        private readonly SemaphoreSlim setup = new SemaphoreSlim(1);
        private readonly Timer timer;
        private readonly UsbBackup usb;
        private PushReceiver receiver;
        private string device, result = "", transfer = "";
        private bool automatic, working, scheduledJob, failed, receiving, disposed;
        private bool? smsUpload;
        private DateTime? lastAttempt;
        private int progress;
        private CancellationTokenSource sync;

        public Desk()
        {
            Directory.CreateDirectory(Files);
            PushReceiver.CleanupStaging(Files);
            if (File.Exists(DevicePath))
                device = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(DevicePath), null, DataProtectionScope.CurrentUser));
            automatic = device != null && File.Exists(Enabled);
            timer = new Timer(_ => StartBackup(true), null, automatic ? 2000 : Timeout.Infinite, 120000);
            usb = new UsbBackup(Home);
            if (device != null) _ = RefreshSmsUploadAsync(device);
        }

        // Report advertised support, independently of whether a backup succeeds.
        // MapClient refreshes Windows' service discovery during normal backups.
        private async Task RefreshSmsUploadAsync(string id)
        {
            var advertised = await BluetoothCheck.CachedSmsUploadAsync(id);
            lock (gate) if (!disposed && device == id) smsUpload = advertised;
        }

        // Enroll only the unique, already paired KP1. Keep the original Windows
        // device identity even if a different phone subsequently uses its name.
        internal async Task EnrollAsync()
        {
            await setup.WaitAsync();
            try
            {
                if (device != null) return;
                var phones = (await BluetoothCheck.ListAsync()).Where(x =>
                    string.Equals(x.Name, "KP1", StringComparison.OrdinalIgnoreCase)).ToArray();
                if (phones.Length != 1)
                    throw new InvalidOperationException("Pair one phone named KP1 in Windows Bluetooth settings, then try again.");
                var bytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(phones[0].Id), null, DataProtectionScope.CurrentUser);
                using (var output = new FileStream(DevicePath, FileMode.CreateNew, FileAccess.Write))
                    output.Write(bytes, 0, bytes.Length);
                lock (gate) device = phones[0].Id;
                _ = RefreshSmsUploadAsync(phones[0].Id);
            }
            finally { setup.Release(); }
        }

        private void StartBackup(bool scheduled)
        {
            lock (gate)
            {
                if (working || submission.Sending || disposed || device == null || (scheduled && !automatic)) return;
                working = true;
                scheduledJob = scheduled;
                failed = false;
                progress = 0;
                result = "";
                lastAttempt = DateTime.UtcNow;
                sync = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                var token = sync.Token;
                _ = Task.Run(async () =>
                {
                    try
                    {
                        int added = await archive.SyncAsync(device, token, n => { lock (gate) progress = n; });
                        _ = RefreshSmsUploadAsync(device);
                        lock (gate) result = added == 0 ? "No new texts." : added == 1 ? "1 new text saved." : added + " new texts saved.";
                    }
                    catch (OperationCanceledException) { lock (gate) result = "Backup stopped. Saved texts are still available."; }
                    catch (Exception ex)
                    {
                        lock (gate)
                        {
                            failed = true;
                            result = ex is InvalidOperationException ? ex.Message : "Check Bluetooth and allow message access on your KP1, then retry.";
                        }
                    }
                    finally
                    {
                        lock (gate) { sync.Dispose(); sync = null; working = false; }
                    }
                });
            }
        }

        private async Task ReceiveAsync(bool enable)
        {
            await setup.WaitAsync();
            try
            {
                if (disposed || enable == receiving) return;
                if (!enable)
                {
                    receiver?.Dispose();
                    lock (gate) { receiver = null; receiving = false; transfer = "File receiving is off."; }
                    return;
                }
                var candidate = new PushReceiver(Files,
                    text => { lock (gate) transfer = text; },
                    name => { lock (gate) transfer = "File saved. Ready for another."; });
                try
                {
                    await candidate.StartAsync(device);
                    lock (gate)
                    {
                        if (disposed) { candidate.Dispose(); return; }
                        receiver = candidate;
                        receiving = true;
                    }
                }
                catch { candidate.Dispose(); throw; }
            }
            finally { setup.Release(); }
        }

        // List only local copies. No dashboard input is ever interpreted as a path.
        internal static IEnumerable<FileInfo> SavedFiles(string root, bool recursive)
        {
            var pending = new Stack<DirectoryInfo>();
            pending.Push(new DirectoryInfo(root));
            while (pending.Count != 0)
            {
                var folder = pending.Pop();
                FileSystemInfo[] entries;
                try
                {
                    if (!folder.Exists || (folder.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                    entries = folder.GetFileSystemInfos();
                }
                catch (IOException) { continue; }
                catch (UnauthorizedAccessException) { continue; }
                foreach (var entry in entries)
                {
                    if ((entry.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                    if (entry is FileInfo file) yield return file;
                    else if (recursive && entry is DirectoryInfo child) pending.Push(child);
                }
            }
        }

        private static IEnumerable<FileInfo> Library() =>
            SavedFiles(Files, false).Concat(SavedFiles(UsbFiles, true));

        internal static string FileId(FileInfo file)
        {
            using (var sha = SHA256.Create())
                return Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(file.FullName)));
        }

        private static string FolderLabel(FileInfo file) => file.DirectoryName.Equals(Files, StringComparison.OrdinalIgnoreCase)
            ? "Bluetooth" : file.DirectoryName.Substring(Home.Length + 1).Replace("\\", " / ");

        internal static bool PhotosShared()
        {
            var marker = new FileInfo(PhotoSharing);
            return marker.Exists && marker.Length <= 16 && (marker.Attributes & FileAttributes.ReparsePoint) == 0 &&
                File.ReadAllText(PhotoSharing).Trim() == "enabled";
        }

        private static void SetPhotoSharing(bool enabled)
        {
            if (!enabled) { File.Delete(PhotoSharing); return; }
            if (PhotosShared()) return;
            using (var target = new FileStream(PhotoSharing, FileMode.CreateNew, FileAccess.Write))
            {
                var value = Encoding.ASCII.GetBytes("enabled");
                target.Write(value, 0, value.Length);
            }
        }

        private object State()
        {
            var bluetoothFiles = SavedFiles(Files, false).Count();
            var fileCount = bluetoothFiles + SavedFiles(UsbFiles, true).Count();
            var usbStatus = usb.Snapshot();
            lock (gate) return new {
                paired = device != null, automatic, working, result, failed, progress, smsUpload, sending = submission.Sending,
                lastAttempt = lastAttempt?.ToString("o"), lastSync = archive.LastSyncUtc?.ToString("o"),
                messages = archive.Count, files = fileCount, bluetoothFiles, receiving, transfer, pc = Environment.MachineName,
                usb = usb.Enabled, usbStatus, whatsbackup = PhotosShared()
            };
        }

        public async Task<object> RouteAsync(string path, Host.Input input)
        {
            try
            {
                switch (path)
                {
                    case "state": break;
                    case "enroll": await EnrollAsync(); break;
                    case "pair": Process.Start(new ProcessStartInfo("ms-settings:bluetooth") { UseShellExecute = true }); break;
                    case "folder":
                        if ((File.GetAttributes(Files) & FileAttributes.ReparsePoint) != 0) throw new IOException();
                        Process.Start(new ProcessStartInfo(Files) { UseShellExecute = true }); break;
                    case "usbfolder":
                        var folder = Directory.CreateDirectory(UsbFiles);
                        if ((folder.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
                        Process.Start(new ProcessStartInfo(UsbFiles) { UseShellExecute = true });
                        break;
                    case "usb": await usb.SetAsync(input.enabled.Value); break;
                    case "usbscan": usb.Rescan(); break;
                    case "whatsbackup": SetPhotoSharing(input.enabled.Value); break;
                    case "messages": return archive.Search(input.query, input.offset, 51);
                    case "sendSms":
                        // Take the same lock as the backup timer through the synchronous
                        // reservation. Never queue or retry a confirmed carrier message.
                        Task<object> attempt;
                        lock (gate)
                        {
                            if (disposed) return new { error = "Keyphone is closing." };
                            attempt = submission.SubmitAsync(input, device, smsUpload, working, lifetime.Token);
                        }
                        return await attempt.ConfigureAwait(false);
                    case "files":
                        var library = Library().Where(f => f.Name.IndexOf(input.query ?? "", StringComparison.OrdinalIgnoreCase) >= 0)
                            .OrderByDescending(f => f.LastWriteTimeUtc).ThenBy(f => f.FullName, StringComparer.OrdinalIgnoreCase);
                        return library.Skip(input.offset).Take(51)
                            .Select(f => new { id = FileId(f), name = f.Name, folder = FolderLabel(f), size = f.Length,
                                time = f.LastWriteTimeUtc.ToString("o") }).ToArray();
                    case "cancel": lock (gate) sync?.Cancel(); break;
                    case "sync":
                    case "receive":
                    case "automatic":
                        if (device == null) return new { error = "Connect your paired KP1 first." };
                        if (path == "sync") StartBackup(false);
                        else if (path == "receive") await ReceiveAsync(input.enabled.Value);
                        else lock (gate)
                        {
                            bool value = input.enabled.Value;
                            if (value) File.WriteAllText(Enabled, "Enabled by user");
                            else File.Delete(Enabled);
                            automatic = value;
                            timer.Change(value ? 0 : Timeout.Infinite, 120000);
                            if (!value && scheduledJob) sync?.Cancel();
                        }
                        break;
                    default: return null;
                }
                return State();
            }
            catch when (path == "sendSms") { return SmsSubmission.Uncertain(); }
            catch (InvalidOperationException ex) when (path == "receive" || path == "enroll") { return new { error = ex.Message }; }
            catch (InvalidOperationException ex) when (path == "usb" && ex.Message.StartsWith("Connect just your KP1")) { return new { error = ex.Message }; }
            catch when (path.StartsWith("usb", StringComparison.Ordinal)) { return new { error = "Check your KP1’s USB connection and local storage, then try again." }; }
            catch { return new { error = "Windows couldn't complete that action. Check Bluetooth and folder permissions, then try again." }; }
        }

        public void Dispose()
        {
            lock (gate) disposed = true;
            timer.Dispose();
            usb?.Dispose();
            lifetime.Cancel();
            receiver?.Dispose();
            lifetime.Dispose();
        }
    }
}
