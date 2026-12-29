using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

[assembly: AssemblyTitle("WhatsBackUp device support")]
[assembly: AssemblyProduct("WhatsBackUp")]
[assembly: AssemblyVersion("2.6.3.0")]
[assembly: AssemblyFileVersion("2.6.3.0")]

namespace Keyphone
{
    // The name exists as long as one program holds it. An old program can quit and
    // a previous helper can still be closing, so a refusal is not final.
    internal sealed class SingleInstance : IDisposable
    {
        private readonly string key;
        private EventWaitHandle held;
        internal SingleInstance(string key) { this.key = key; }

        internal bool Acquire()
        {
            if (held != null) return true;
            var handle = new EventWaitHandle(false, EventResetMode.AutoReset, key, out bool first);
            if (first) held = handle;
            else handle.Dispose();
            return first;
        }

        public void Dispose()
        {
            held?.Dispose();
            held = null;
        }
    }

    // Internal child of the desktop shell. No window, tray, HTTP server, startup
    // registration, or files containing RPC messages. Parent exit closes stdin.
    internal static class Host
    {
        internal sealed class Input
        {
            public int id { get; set; }
            public string action { get; set; }
            public string query { get; set; }
            public int offset { get; set; }
            public bool? enabled { get; set; }
            public string recipient { get; set; }
            public string text { get; set; }
            public string device { get; set; }
            public string name { get; set; }
            public string number { get; set; }
            public string file { get; set; }
            public long? bytes { get; set; }
            public string mime { get; set; }

            internal bool Valid()
            {
                if (id < 1 || offset < 0 || offset > 10000000 || (query?.Length ?? 0) > 256) return false;
                if (action != "sendSms" && (recipient != null || text != null)) return false;
                if (action != "sendContact" && (name != null || number != null)) return false;
                if (action != "sendFile" && (file != null || bytes != null || mime != null)) return false;
                if (device != null && ((action != "enroll" && !(action == "usb" && enabled == true)) ||
                    device.Length != 64 || !device.All(c => "0123456789abcdef".Contains(c)))) return false;
                switch (action)
                {
                    case "sendFile":
                        return offset == 0 && query == null && enabled == null && file != null && file.Length <= 1500 &&
                            System.Text.RegularExpressions.Regex.IsMatch(file, @"\A[A-Za-z]:\\[^:\x00-\x1f]+\z") &&
                            Path.GetFullPath(file) == file && bytes > 0 && bytes <= uint.MaxValue &&
                            mime != null && mime.Length <= 64 &&
                            System.Text.RegularExpressions.Regex.IsMatch(mime, @"\A[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+\z");
                    case "cancelFile":
                        return offset == 0 && query == null && enabled == null;
                    case "sendSms":
                        return offset == 0 && query == null && enabled == null && MapClient.ValidSms(recipient, text);
                    case "sendContact":
                        return offset == 0 && query == null && enabled == null && MapClient.ValidContact(name, number);
                    case "devices": case "usbDevices": case "syncContacts":
                        return offset == 0 && query == null && enabled == null;
                    case "contacts": return enabled == null;
                    case "state": case "enroll": case "pair": case "folder": case "usbfolder":
                    case "usbscan": case "sync": case "cancel": case "messages": case "files":
                        return true;
                    case "automatic": case "usb": case "receive": case "whatsbackup":
                        return enabled.HasValue;
                    default: return false;
                }
            }
        }

        static int Main(string[] args)
        {
            if (args.SequenceEqual(new[] { "--windows-share" }) && Console.IsInputRedirected && Console.IsOutputRedirected)
                return WindowsShare.Run();
            bool test = args.SequenceEqual(new[] { "--test-profile" });
            if ((!test && args.Length != 0) || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 2;
            try
            {
                var key = @"Local\KeyphoneDesk-" + WindowsIdentity.GetCurrent().User.Value;
                // Do not let the legacy program run overlapping USB/SMS jobs.
                using (var instance = new SingleInstance(key))
                using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true)))
                using (var output = TextWriter.Synchronized(new StreamWriter(Console.OpenStandardOutput(),
                    new UTF8Encoding(false)) { AutoFlush = true }))
                {
                    Desk desk = null;
                    var sample = test ? new Sample() : null;
                    var json = new JavaScriptSerializer { RecursionLimit = 10, MaxJsonLength = 16000000 };
                    try
                    {
                        // Previously enabled jobs run while the main WhatsBackUp
                        // window is closed, even if the Phone tab is never opened.
                        if (!test && instance.Acquire() && Directory.Exists(Desk.Home))
                        {
                            try { desk = new Desk(); }
                            catch { /* Report a fixed, content-free error on first use. */ }
                        }
                        string line;
                        while ((line = input.ReadLine()) != null)
                        {
                            if (line.Length > 4096) return 3;
                            var command = json.Deserialize<Input>(line);
                            if (command == null) return 3;
                            string response;
                            try
                            {
                                object result;
                                if (!command.Valid()) result = new { error = "Invalid phone request." };
                                else if (!test && !instance.Acquire()) result = new { error = "Quit the old Keyphone program and restart WhatsBackUp." };
                                else if (test) result = sample.Run(command);
                                else
                                {
                                    if (desk == null) desk = new Desk();
                                    var action = desk.RouteAsync(command.action, command);
                                    if (command.action == "sendSms" || command.action == "syncContacts" || command.action == "sendFile" ||
                                        command.action == "sendContact" || command.action == "devices" || command.action == "usbDevices")
                                    {
                                        // Keep reading state requests and parent EOF while
                                        // Bluetooth connects. Responses carry request IDs.
                                        _ = ReplyToTransferAsync(output, command.id, command.action, action);
                                        continue;
                                    }
                                    result = action.GetAwaiter().GetResult();
                                }
                                response = json.Serialize(new { id = command.id, result });
                            }
                            catch
                            {
                                response = json.Serialize(new { id = command.id, result = new { error = "Couldn’t open your local phone backup. Check Windows folder access." } });
                            }
                            output.WriteLine(response);
                        }
                    }
                    finally { desk?.Dispose(); }
                }
                return 0;
            }
            catch { return 1; }
        }

        private static async Task ReplyToTransferAsync(TextWriter output, int id, string route, Task<object> action)
        {
            object result;
            try { result = await action.ConfigureAwait(false); }
            catch { result = route == "sendSms" ? SmsSubmission.Uncertain() : new { error = "Check the phone before trying again." }; }
            try { output.WriteLine(new JavaScriptSerializer().Serialize(new { id, result })); }
            catch (IOException) { /* Parent disconnected. Never repeat the request. */ }
            catch (ObjectDisposedException) { }
        }

        // Isolated integration fixture. No Desk, storage, Bluetooth or USB objects.
        internal sealed class Sample
        {
            private bool automatic, usb, receiving, whatsbackup = true;
            private string lastSync, contactsAt;

            internal object Run(Input cmd)
            {
                switch (cmd.action)
                {
                    case "automatic": automatic = cmd.enabled.Value; break;
                    case "usb": usb = cmd.enabled.Value; break;
                    case "receive": receiving = cmd.enabled.Value; break;
                    case "whatsbackup": whatsbackup = cmd.enabled.Value; break;
                    case "sync": lastSync = DateTime.UtcNow.ToString("o"); break;
                    case "sendSms": return new { submitted = true };
                    case "sendContact": return new { offered = true };
                    case "sendFile": return new { offered = true };
                    case "devices": case "usbDevices": return new[] { new { id = new string('a', 64), name = "Example phone" } };
                    case "syncContacts": contactsAt = DateTime.UtcNow.ToString("o"); break;
                    case "contacts":
                        if (contactsAt == null) return Array.Empty<PhoneContact>();
                        return new[] { new PhoneContact("Sample contact", "+12025550123") }
                            .Where(c => (c.Name + c.Address).IndexOf(cmd.query ?? "", StringComparison.OrdinalIgnoreCase) >= 0)
                            .Skip(cmd.offset).ToArray();
                    case "messages":
                        return new[] {
                            new LocalSms("sample-in", "2026-01-03T09:01:00Z", "inbox", "Sample", "Sample café <b>photo</b>", "Sample contact"),
                            new LocalSms("sample-out", "2026-01-03T09:02:00Z", "sent", "Example", "שלום", "Example contact", "delivered")
                        }.Where(m => (m.Body + m.Address).IndexOf(cmd.query ?? "", StringComparison.OrdinalIgnoreCase) >= 0).Skip(cmd.offset).ToArray();
                    case "files":
                        return new[] { new { name = "Sample.jpg", id = "sample", folder = "USB / Pictures", size = 5120, time = "2026-01-03T08:01:00Z" } }
                            .Where(f => f.name.IndexOf(cmd.query ?? "", StringComparison.OrdinalIgnoreCase) >= 0).Skip(cmd.offset).ToArray();
                }
                return new { paired = true, automatic, working = false, smsUpload = true, sending = false,
                    deviceName = "Example phone", usbPaired = true, phonebook = true, contactPush = true, contactBusy = false,
                    contacts = contactsAt == null ? 0 : 1, contactsAt,
                    result = "", failed = false, progress = 0,
                    lastSync, messages = 2, files = 1, bluetoothFiles = 0, receiving, transfer = "", pc = "SAMPLE-PC",
                    usb, whatsbackup, usbStatus = new { status = usb ? "waiting" : "off", detail = usb ? "Waiting for your phone to connect." : "", lastCount = 0 } };
            }
        }
    }
}
