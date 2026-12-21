using System;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Keyphone
{
    internal static class HostSmsTests
    {
        private static string Json(object value) => new JavaScriptSerializer().Serialize(value);

        private static void Check(bool passed, string test)
        {
            if (!passed) throw new Exception("SMS host test failed: " + test);
        }

        public static void Run()
        {
            TestSubmission().GetAwaiter().GetResult();
        }

        private static async Task TestSubmission()
        {
            const string recipient = "+12025550123";
            const string text = "SYNTHETIC\nשלום";
            var input = new Host.Input { id = 42, action = "sendSms", recipient = recipient, text = text };
            Check(input.Valid(), "valid international multiline request");
            Check(!new Host.Input { id = 1, action = "sendSms" }.Valid() &&
                !new Host.Input { id = 1, action = "sendSms", recipient = "1234", text = text }.Valid() &&
                !new Host.Input { id = 1, action = "sendSms", recipient = recipient, text = new string('a', 481) }.Valid() &&
                !new Host.Input { id = 1, action = "messages", recipient = recipient, text = text }.Valid(),
                "reject malformed requests");
            var sample = new Host.Sample();
            const string accepted = "{\"submitted\":true}";
            Check(Json(sample.Run(input)) == accepted && !Json(sample.Run(new Host.Input { action = "state" })).Contains(text),
                "test profile never stores the draft");

            var pending = new TaskCompletionSource<string>();
            int calls = 0;
            var sender = new SmsSubmission((id, number, body, token) =>
            {
                calls++;
                Check(id == "test" && number == recipient && body == text, "exact paired device, recipient and body");
                return pending.Task;
            });
            foreach (var blocked in new[] {
                sender.SubmitAsync(input, null, true, false, CancellationToken.None),
                sender.SubmitAsync(input, "test", null, false, CancellationToken.None),
                sender.SubmitAsync(input, "test", false, false, CancellationToken.None),
                sender.SubmitAsync(input, "test", true, true, CancellationToken.None),
                sender.SubmitAsync(input, "test", true, false, new CancellationToken(true))
            }) Check(Json(await blocked).Contains("\"error\""), "preflight gates");
            Check(calls == 0 && !sender.Sending, "no send on blocked request");
            var attempt = sender.SubmitAsync(input, "test", true, false, CancellationToken.None);
            var second = await sender.SubmitAsync(input, "test", true, false, CancellationToken.None);
            Check(sender.Sending && calls == 1 && Json(second).Contains("\"error\""), "no overlapping sends");
            pending.SetResult("submitted");
            Check(Json(await attempt) == accepted && !sender.Sending && calls == 1, "single submission");

            foreach (var status in new[] { "unavailable", "invalid", "rejected", "uncertain", "unexpected" })
            {
                pending = new TaskCompletionSource<string>();
                int before = calls;
                var outcome = sender.SubmitAsync(input, "test", true, false, CancellationToken.None);
                if (status == "unexpected") pending.SetException(new Exception(text + recipient));
                else pending.SetResult(status);
                var reply = Json(await outcome);
                Check(reply.Contains("\"error\"") && !reply.Contains(recipient) && !reply.Contains("SYNTHETIC") &&
                    !sender.Sending && calls == before + 1, "no retries or private errors");
                if (status == "uncertain" || status == "unexpected") Check(reply.Contains("Check Sent"), "uncertain response");
            }
        }
    }
}
