using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Rfcomm;
using Windows.Networking.Sockets;
using Windows.Storage.Streams;

namespace Keyphone
{
    // An Object Push server accepts a share initiated on the phone. It has no
    // browsing, read-back, remote delete or phone-side scheduling capability.
    internal sealed class PushReceiver : IDisposable
    {
        private const SocketProtectionLevel Protection = SocketProtectionLevel.BluetoothEncryptionWithAuthentication;
        private const string StagingName = ".keyphone-incoming";
        private readonly string folder;
        private readonly Action<string> status, saved;
        private readonly object gate = new object();
        private readonly CancellationTokenSource stop = new CancellationTokenSource();
        private RfcommServiceProvider service;
        private StreamSocketListener listener;
        private StreamSocket active;
        private ulong address;
        private bool started;
        private volatile bool disposed;
        internal Action<string> Trace { get; set; }

        public PushReceiver(string folder, Action<string> status, Action<string> saved)
        {
            this.folder = Path.GetFullPath(folder);
            this.status = status;
            this.saved = saved;
        }

        // A forced exit can prevent IncomingFile.Dispose from running. Only
        // inspect our staging directory, never the user's completed files.
        internal static void CleanupStaging(string folder)
        {
            var directory = Path.Combine(folder, StagingName);
            try
            {
                if (!Directory.Exists(directory) || IsLink(folder) || IsLink(directory)) return;
                foreach (var path in Directory.EnumerateFiles(directory, "*.part", SearchOption.TopDirectoryOnly))
                {
                    var name = Path.GetFileName(path);
                    if (name.Length != 37 || !name.EndsWith(".part", StringComparison.Ordinal) ||
                        !Guid.TryParseExact(name.Substring(0, 32), "N", out _)) continue;
                    try
                    {
                        if (IsLink(path)) continue;
                        // Exclusive open and delete on the same handle. If a transfer
                        // still has the file open, Windows refuses this operation.
                        using (new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None, 1,
                            FileOptions.DeleteOnClose)) { }
                    }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        private static bool IsLink(string path) => (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;

        private static FileStream CreateStagingFile(string folder)
        {
            if (IsLink(folder)) throw new IOException();
            var directory = Directory.CreateDirectory(Path.Combine(folder, StagingName));
            if (IsLink(directory.FullName)) throw new IOException();
            if ((directory.Attributes & FileAttributes.Hidden) == 0) directory.Attributes |= FileAttributes.Hidden;
            string path = Path.Combine(directory.FullName, Guid.NewGuid().ToString("N") + ".part");
            return new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536,
                FileOptions.SequentialScan);
        }

        public async Task StartAsync(string deviceId)
        {
            CancellationToken token;
            lock (gate)
            {
                if (disposed) throw new ObjectDisposedException(nameof(PushReceiver));
                if (started) throw new InvalidOperationException("The file receiver has already started.");
                started = true;
                token = stop.Token;
            }
            StreamSocketListener pending = null;
            try
            {
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(20));
                    using (var phone = await BluetoothDevice.FromIdAsync(deviceId).AsTask(timeout.Token).ConfigureAwait(false))
                    {
                        if (phone == null || !phone.DeviceInformation.Pairing.IsPaired || phone.BluetoothAddress == 0)
                            throw new InvalidOperationException();
                        address = phone.BluetoothAddress;
                    }
                    Directory.CreateDirectory(folder);
                    var provider = await RfcommServiceProvider.CreateAsync(RfcommServiceId.ObexObjectPush)
                        .AsTask(timeout.Token).ConfigureAwait(false);
                    pending = new StreamSocketListener();
                    pending.ConnectionReceived += OnConnection;
                    await pending.BindServiceNameAsync(provider.ServiceId.AsString(), Protection)
                        .AsTask(timeout.Token).ConfigureAwait(false);
                    // OPP SupportedFormatsList is an SDP sequence of uint8s.
                    // Include vCard 2.1 and the "any object" format for files.
                    using (var formats = new DataWriter())
                    {
                        formats.WriteBytes(new byte[] { 0x35, 4, 8, 1, 8, 0xff });
                        provider.SdpRawAttributes[0x0303] = formats.DetachBuffer();
                    }
                    lock (gate)
                    {
                        timeout.Token.ThrowIfCancellationRequested();
                        if (disposed) throw new ObjectDisposedException(nameof(PushReceiver));
                        provider.StartAdvertising(pending, false);
                        listener = pending;
                        service = provider;
                        pending = null;
                    }
                }
                Notify(status, "Ready to receive files from your phone.");
            }
            catch (Exception)
            {
                lock (gate) started = false;
                throw new InvalidOperationException("Couldn’t start Bluetooth receiving. Check pairing, close Windows Bluetooth File Transfer and try again.");
            }
            finally
            {
                if (pending != null)
                {
                    pending.ConnectionReceived -= OnConnection;
                    pending.Dispose();
                }
            }
        }

        private async void OnConnection(StreamSocketListener sender, StreamSocketListenerConnectionReceivedEventArgs args)
        {
            StreamSocket socket = null;
            bool authorized = false;
            try
            {
                socket = args.Socket;
                Trace?.Invoke("Bluetooth connection request");
                CancellationToken token;
                lock (gate)
                {
                    if (disposed || listener != sender || active != null)
                    {
                        Trace?.Invoke("Receiver busy or stopped");
                        return;
                    }
                    active = socket;
                    token = stop.Token;
                }
                var info = socket.Information;
                // Require BluetoothEncryptionWithAuthentication when binding the only
                // listener. Windows reports PlainSocket on an accepted StreamSocket
                // even with that RFCOMM policy. Independently check the remote
                // Bluetooth device's address and current pairing before any I/O.
                Trace?.Invoke("Checking paired sender");
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(10));
                    using (var peer = await BluetoothDevice.FromHostNameAsync(info.RemoteHostName)
                        .AsTask(timeout.Token).ConfigureAwait(false))
                    {
                        if (peer == null) { Trace?.Invoke("No peer returned"); return; }
                        if (peer.BluetoothAddress != address) { Trace?.Invoke("Different phone"); return; }
                        if (!peer.DeviceInformation.Pairing.IsPaired) { Trace?.Invoke("Pairing not verified"); return; }
                    }
                }
                authorized = true;
                Notify(status, "Receiving files from your phone…");
                using (var input = socket.InputStream.AsStreamForRead())
                using (var output = socket.OutputStream.AsStreamForWrite())
                    await ReceiveAsync(input, output, token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Trace?.Invoke("Transfer error " + ex.GetType().Name + " " + ex.HResult.ToString("X8"));
                Notify(status, authorized ? "Transfer interrupted. Send any missing files again."
                    : "Windows couldn't verify the sender. Check Bluetooth pairing and retry.");
            }
            finally
            {
                lock (gate) if (active == socket) active = null;
                try { socket?.Dispose(); } catch (Exception) { }
            }
        }

        private void Notify(Action<string> callback, string message)
        {
            if (disposed) return;
            try { callback?.Invoke(message); }
            catch (Exception) { /* A closed window must not interrupt a transfer. */ }
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true;
                if (listener != null) listener.ConnectionReceived -= OnConnection;
            }
            stop.Cancel();
            try { service?.StopAdvertising(); } catch (Exception) { }
            try { listener?.Dispose(); } catch (Exception) { }
            try { active?.Dispose(); } catch (Exception) { }
            stop.Dispose();
        }

        // OBEX 1.x over RFCOMM. Only process this stream after verifying the
        // peer and link. A batch has one CONNECT and a series of separate PUTs.
        internal async Task ReceiveAsync(Stream input, Stream output, CancellationToken token)
        {
            var header = new byte[3];
            var buffer = new byte[65535 - 3];
            bool connected = false;
            int count = 0;
            long remaining = 4L << 30;
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
            using (var file = new IncomingFile(folder))
            {
                var ct = timeout.Token;
                while (true)
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(45));
                    if (!await ReadAsync(input, header, 3, ct).ConfigureAwait(false))
                    {
                        if (count > 0 && !file.Started) return;
                        throw new EndOfStreamException();
                    }
                    byte op = header[0];
                    if (!connected || op != 2) Trace?.Invoke("Object Push opcode " + op.ToString("X2"));
                    int size = (header[1] << 8) + header[2] - 3;
                    if (size < 0 || (size > 0 && !await ReadAsync(input, buffer, size, ct).ConfigureAwait(false)))
                        throw new InvalidDataException();
                    byte[] response = { 0xa0, 0, 3 };
                    try
                    {
                        if (!connected)
                        {
                            if (op != 0x80 || size < 4 || buffer[0] >> 4 != 1 || buffer[1] != 0 ||
                                ((buffer[2] << 8) | buffer[3]) < 255) throw new InvalidDataException();
                            file.Parse(buffer, 4, size, false, false, ref remaining);
                            response = new byte[] { 0xa0, 0, 7, 0x10, 0, 0xff, 0xff };
                            connected = true;
                        }
                        else if (op == 0x02 || op == 0x82)
                        {
                            if (count >= 512) throw new InvalidDataException();
                            bool final = op == 0x82;
                            file.Parse(buffer, 0, size, true, final, ref remaining);
                            if (!final) response[0] = 0x90;
                            else
                            {
                                var name = file.Commit(ct);
                                count++;
                                if (name == null) Notify(status, "This file was already saved.");
                                else Notify(saved, name);
                            }
                        }
                        else if (op == 0xff || op == 0x81)
                        {
                            if (file.Started) Notify(status, "Transfer canceled. The unfinished file was discarded.");
                            file.Reset();
                        }
                        else throw new InvalidDataException(); // No GET or SETPATH.
                    }
                    catch (InvalidDataException) { response[0] = 0xc0; }
                    catch (IOException) { response[0] = 0xd0; }
                    catch (UnauthorizedAccessException) { response[0] = 0xd0; }
                    await output.WriteAsync(response, 0, response.Length, ct).ConfigureAwait(false);
                    await output.FlushAsync(ct).ConfigureAwait(false);
                    if (response[0] == 0xc0)
                    {
                        Notify(status, "File rejected. Check the file name and the 2 GB size limit.");
                        return;
                    }
                    if (response[0] == 0xd0)
                    {
                        Notify(status, "Couldn’t save the file. Check the destination and available space.");
                        return;
                    }
                    if (op == 0x81) return;
                }
            }
        }

        private static async Task<bool> ReadAsync(Stream input, byte[] buffer, int length, CancellationToken token)
        {
            int offset = 0;
            while (offset < length)
            {
                int n = await input.ReadAsync(buffer, offset, length - offset, token).ConfigureAwait(false);
                if (n == 0)
                {
                    if (offset == 0) return false;
                    throw new EndOfStreamException();
                }
                offset += n;
            }
            return true;
        }

        private sealed class IncomingFile : IDisposable
        {
            private const long MaxBytes = 2L << 30;
            private static readonly Encoding Unicode = new System.Text.UnicodeEncoding(true, false, true);
            private readonly string folder;
            private FileStream staging;
            private string name;
            private long? expected;
            public bool Started { get; private set; }
            public IncomingFile(string folder) { this.folder = folder; }

            public void Parse(byte[] data, int pos, int end, bool put, bool final, ref long remaining)
            {
                if (put) Started = true;
                bool ended = false;
                while (pos < end)
                {
                    byte id = data[pos++];
                    int n;
                    if (id < 0x80)
                    {
                        if (end - pos < 2) throw new InvalidDataException();
                        n = (data[pos] << 8) + data[pos + 1] - 3;
                        pos += 2;
                    }
                    else n = id < 0xc0 ? 1 : 4;
                    if (n < 0 || pos + n > end) throw new InvalidDataException();
                    switch (id)
                    {
                        case 0x46: // A directed CONNECT belongs to a different profile.
                            throw new InvalidDataException();
                        case 0x01:
                            if (!put || name != null) throw new InvalidDataException();
                            name = FileName(data, pos, n);
                            break;
                        case 0xc3:
                            if (!put || expected.HasValue || staging != null) throw new InvalidDataException();
                            expected = ((long)data[pos] << 24) + (data[pos + 1] << 16) +
                                (data[pos + 2] << 8) + data[pos + 3];
                            if (expected > MaxBytes || expected > remaining) throw new InvalidDataException();
                            break;
                        case 0x48: case 0x49:
                            if (!put || name == null || ended || (id == 0x49 && !final)) throw new InvalidDataException();
                            ended = id == 0x49;
                            if (staging == null) staging = CreateStagingFile(folder);
                            if (n > remaining || staging.Position + n > (expected ?? MaxBytes)) throw new InvalidDataException();
                            staging.Write(data, pos, n);
                            remaining -= n;
                            break;
                    }
                    pos += n;
                }
                if (final && (staging == null || (!ended && !expected.HasValue) ||
                    (expected.HasValue && expected != staging.Position))) throw new InvalidDataException();
            }

            private static string FileName(byte[] data, int pos, int length)
            {
                if (length < 4 || length > 322 || length % 2 != 0 ||
                    data[pos + length - 1] != 0 || data[pos + length - 2] != 0)
                    throw new InvalidDataException();
                string value;
                try { value = Unicode.GetString(data, pos, length - 2); }
                catch (DecoderFallbackException) { throw new InvalidDataException(); }
                if (value != value.Trim() || value.EndsWith(".") || value.StartsWith(".") ||
                    value.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                    value.Any(c => char.GetUnicodeCategory(c) == UnicodeCategory.Format || char.IsControl(c)))
                    throw new InvalidDataException();
                string stem = value.Split('.')[0].TrimEnd().ToUpperInvariant();
                if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" ||
                    stem == "CONIN$" || stem == "CONOUT$" ||
                    (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) &&
                    "0123456789¹²³".Contains(stem[3]))) throw new InvalidDataException();
                // Prevent Explorer from interpreting incoming shortcuts or folder settings.
                switch (Path.GetExtension(value).ToLowerInvariant())
                {
                    case ".lnk": case ".url": case ".scf": case ".library-ms":
                    case ".search-ms": case ".searchconnector-ms": return value + ".download";
                }
                return value.Equals("desktop.ini", StringComparison.OrdinalIgnoreCase) ? value + ".download" : value;
            }

            // A retry of an identical file is acknowledged but does not produce
            // another saved event. Preserve earlier versions of a changed file.
            public string Commit(CancellationToken token)
            {
                staging.Flush(true);
                for (int i = 0; i < 1000; i++)
                {
                    token.ThrowIfCancellationRequested();
                    string candidate = i == 0 ? name :
                        Path.GetFileNameWithoutExtension(name) + " (" + i + ")" + Path.GetExtension(name);
                    string target = Path.Combine(folder, candidate);
                    if (Directory.Exists(target)) continue;
                    if (File.Exists(target))
                    {
                        if (IsLink(target) || !SameFile(target, token))
                            continue;
                        Reset();
                        return null;
                    }
                    var temp = staging.Name;
                    staging.Dispose();
                    token.ThrowIfCancellationRequested();
                    File.Move(temp, target);
                    staging = null;
                    Reset();
                    return candidate;
                }
                throw new IOException();
            }

            private bool SameFile(string target, CancellationToken token)
            {
                using (var original = File.OpenRead(target))
                {
                    if (original.Length != staging.Length) return false;
                    staging.Position = 0;
                    var a = new byte[65536];
                    var b = new byte[65536];
                    int n;
                    while ((n = original.Read(a, 0, a.Length)) > 0)
                    {
                        token.ThrowIfCancellationRequested();
                        if (staging.Read(b, 0, n) != n) return false;
                        for (int i = 0; i < n; i++) if (a[i] != b[i]) return false;
                    }
                    return staging.Position == staging.Length;
                }
            }

            public void Reset()
            {
                if (staging != null)
                {
                    var temp = staging.Name;
                    try { staging.Dispose(); }
                    finally { File.Delete(temp); staging = null; }
                }
                Started = false;
                name = null;
                expected = null;
            }
            public void Dispose() => Reset();
        }
    }
}
