using System;
using System.Threading;
using System.Threading.Tasks;

namespace Keyphone
{
    // Electron confirms the exact number and text before making this request.
    // Keep the draft out of backup state, files, logs and error messages.
    internal sealed class SmsSubmission
    {
        private readonly Func<string, string, string, CancellationToken, Task<string>> send;
        private int active;
        internal bool Sending => Volatile.Read(ref active) != 0;

        internal SmsSubmission(Func<string, string, string, CancellationToken, Task<string>> send)
        {
            this.send = send;
        }

        internal static object Uncertain() =>
            new { error = "Couldn’t confirm whether your phone sent the SMS. Check Sent on your phone before trying again." };

        internal async Task<object> SubmitAsync(Host.Input input, string pairedId, bool? upload, bool backingUp,
            CancellationToken cancellation)
        {
            if (input.action != "sendSms" || !input.Valid()) return new { error = "Invalid SMS request." };
            if (string.IsNullOrWhiteSpace(pairedId)) return new { error = "Connect your paired phone first." };
            if (upload == null) return new { error = "Sync your phone to check if it supports sending SMS over Bluetooth." };
            if (!upload.Value) return new { error = "This phone doesn’t advertise SMS sending over Bluetooth." };
            if (cancellation.IsCancellationRequested) return new { error = "Phone support is closing." };
            if (backingUp || Interlocked.CompareExchange(ref active, 1, 0) != 0)
                return new { error = "Wait for the current Bluetooth transfer to finish." };

            try
            {
                switch (await send(pairedId, input.recipient, input.text, cancellation).ConfigureAwait(false))
                {
                    case "submitted": return new { submitted = true };
                    case "unavailable": return new { error = "Couldn’t connect for SMS sending. Check Bluetooth and message access on your phone." };
                    case "rejected": return new { error = "Your phone declined the SMS." };
                    case "invalid": return new { error = "Check the international phone number and SMS text." };
                    default: return Uncertain();
                }
            }
            catch { return Uncertain(); }
            finally { Volatile.Write(ref active, 0); }
        }
    }
}
