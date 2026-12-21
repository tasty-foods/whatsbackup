using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    internal static class UsbBackupTests
    {
        private const string Owner = @"\\?\USB#VID_1111&PID_2222#OWNER#{6AC27878-A6FA-4155-BA85-F98F491D4F33}";
        private const string Other = @"\\?\USB#VID_1111&PID_2222#OTHER#{6AC27878-A6FA-4155-BA85-F98F491D4F33}";

        // Both IDs represent phones named KP1. Never ask Windows for devices.
        private sealed class FakePhone : IUsbPhone
        {
            internal volatile string[] Connected = Array.Empty<string>();
            internal volatile bool Locked, Partial, Hold, WrongPhone;
            private int started, blocked, canceled, discoveries;
            internal int Discoveries => Volatile.Read(ref discoveries);
            internal int Started => Volatile.Read(ref started);
            internal int Blocked => Volatile.Read(ref blocked);
            internal int Canceled => Volatile.Read(ref canceled);

            public Task<PairedDevice[]> FindAsync(CancellationToken token)
            {
                token.ThrowIfCancellationRequested();
                Interlocked.Increment(ref discoveries);
                return Task.FromResult(Array.ConvertAll(Connected, id => new PairedDevice(id, "KP1")));
            }

            public async Task CopyAsync(string id, UsbArchive archive, UsbProgress progress,
                Action<UsbProgress> report, CancellationToken token)
            {
                if (!string.Equals(id, Owner, StringComparison.OrdinalIgnoreCase))
                {
                    WrongPhone = true;
                    throw new IOException();
                }
                token.ThrowIfCancellationRequested();
                if (Locked) return;
                progress.Accessible = true;
                Interlocked.Increment(ref started);
                if (Hold)
                {
                    Interlocked.Increment(ref blocked);
                    try { await Task.Delay(Timeout.Infinite, token).ConfigureAwait(false); }
                    catch (OperationCanceledException) { Interlocked.Increment(ref canceled); throw; }
                }
                progress.Checked = 3;
                progress.Saved = 1;
                progress.Bytes = 256;
                progress.Errors = Partial ? 1 : 0;
                report(progress);
            }
        }

        private static void Check(bool ok, string test)
        {
            if (!ok) throw new Exception("USB monitor: " + test);
        }

        private static void Expect(UsbBackup backup, FakePhone phone, string status, int started)
        {
            bool reached = SpinWait.SpinUntil(() => phone.WrongPhone || phone.Started > started ||
                (backup.Status == status && phone.Started == started), TimeSpan.FromSeconds(10));
            Check(!phone.WrongPhone, "accessed a different KP1");
            Check(reached && backup.Status == status && phone.Started == started,
                $"expected {status} after {started} scans, got {backup.Status} after {phone.Started}");
        }

        private static void RefuseEnrollment(UsbBackup backup)
        {
            try { backup.SetAsync(true).GetAwaiter().GetResult(); }
            catch (InvalidOperationException)
            {
                Check(!backup.Enabled, "failed enrollment enabled backup");
                return;
            }
            throw new Exception("USB monitor: enrollment requires exactly one KP1");
        }

        private static void Rescan(UsbBackup backup)
        {
            // The previous scan can still be disposing its cancellation token
            // just after the terminal status becomes visible.
            string before = backup.Status;
            Check(SpinWait.SpinUntil(() =>
            {
                backup.Rescan();
                return backup.Status != before;
            }, 2000), "manual retry ignored");
        }

        internal static void Run()
        {
            string home = Path.Combine(Path.GetTempPath(), "KeyphoneMonitor-" + Guid.NewGuid().ToString("N"));
            var phone = new FakePhone();
            Directory.CreateDirectory(home);
            try
            {
                using (var backup = new UsbBackup(home, phone))
                {
                    Check(!backup.Enabled, "enabled by default");
                    Expect(backup, phone, "off", 0);
                    RefuseEnrollment(backup);
                    phone.Connected = new[] { Owner, Other };
                    RefuseEnrollment(backup);
                    phone.Connected = new[] { Owner };
                    phone.Locked = true;
                    backup.SetAsync(true).GetAwaiter().GetResult();
                    Check(backup.Enabled, "enabled switch not reflected");
                    Expect(backup, phone, "locked", 0);

                    phone.Locked = false;
                    backup.Changed();
                    Expect(backup, phone, "done", 1);
                    // Observe two discovery passes before disconnecting. A
                    // duplicate arrival or unrelated removal must not recopy.
                    foreach (var removed in new string[] { null, Other })
                    {
                        int previous = phone.Discoveries;
                        backup.Changed(removed);
                        Check(SpinWait.SpinUntil(() => phone.Discoveries > previous, 10000), "hint ignored");
                        Expect(backup, phone, "done", 1);
                    }
                    phone.Connected = Array.Empty<string>();
                    backup.Changed(Owner);
                    Expect(backup, phone, "waiting", 1);
                    phone.Connected = new[] { Other };
                    backup.Changed();
                    Expect(backup, phone, "other", 1);
                    phone.Connected = new[] { Owner };
                    backup.Changed();
                    Expect(backup, phone, "done", 2);

                    phone.Partial = true;
                    Rescan(backup);
                    Expect(backup, phone, "partial", 3);
                    phone.Partial = false;
                    Rescan(backup);
                    Expect(backup, phone, "done", 4);
                }

                using (var restart = new UsbBackup(home, phone))
                {
                    Check(restart.Enabled, "enabled switch lost on restart");
                    Expect(restart, phone, "done", 5);
                    phone.Hold = true;
                    Rescan(restart);
                    Check(SpinWait.SpinUntil(() => phone.Blocked == 1, 10000), "rescan never started");
                    phone.Connected = Array.Empty<string>();
                    restart.Changed(Owner);
                    Check(SpinWait.SpinUntil(() => phone.Canceled == 1, 10000), "disconnect did not cancel");
                    Expect(restart, phone, "waiting", 6);
                    phone.Connected = new[] { Owner };
                    restart.Changed();
                    Check(SpinWait.SpinUntil(() => phone.Blocked == 2, 10000), "reconnection after cancellation");
                    restart.SetAsync(false).GetAwaiter().GetResult();
                    Check(SpinWait.SpinUntil(() => phone.Canceled == 2, 10000), "switching off did not cancel");
                    phone.Hold = false;
                    restart.Changed();
                    restart.Rescan();
                    Expect(restart, phone, "off", 7);
                }

                phone.Connected = new[] { Other };
                using (var disabled = new UsbBackup(home, phone))
                {
                    Check(!disabled.Enabled, "disabled switch lost on restart");
                    Expect(disabled, phone, "off", 7);
                    disabled.SetAsync(true).GetAwaiter().GetResult();
                    Expect(disabled, phone, "other", 7);
                    phone.Connected = new[] { Owner };
                    disabled.Changed();
                    Expect(disabled, phone, "done", 8);
                }
            }
            finally
            {
                if (Directory.Exists(home)) Directory.Delete(home, true);
            }
        }
    }
}
