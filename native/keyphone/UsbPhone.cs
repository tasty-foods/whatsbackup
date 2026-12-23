using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Threading;
using System.Threading.Tasks;
using Windows.Devices.Enumeration;
using Windows.Devices.Portable;

namespace Keyphone
{
    internal sealed class UsbProgress
    {
        internal int Checked, Saved, Errors;
        internal bool Accessible;
    }

    internal interface IUsbPhone
    {
        Task<PairedDevice[]> FindAsync(CancellationToken token);
        Task CopyAsync(string id, UsbArchive archive, UsbProgress progress, Action<UsbProgress> report, CancellationToken token);
    }

    internal sealed class UsbPhone : IUsbPhone
    {
        public async Task<PairedDevice[]> FindAsync(CancellationToken token)
        {
            var devices = await DeviceInformation.FindAllAsync(StorageDevice.GetDeviceSelector()).AsTask(token);
            return devices.Where(d => d.IsEnabled && d.Id.StartsWith(@"\\?\USB#", StringComparison.OrdinalIgnoreCase))
                .Select(d => new PairedDevice(d.Id, d.Name)).ToArray();
        }

        // Explorer exposes more folders than StorageFolder (including app media).
        // Match the full device interface, then use shell items, never phone-supplied paths.
        public async Task CopyAsync(string id, UsbArchive archive, UsbProgress progress,
            Action<UsbProgress> report, CancellationToken token)
        {
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application", true));
            dynamic pc = shell.NameSpace(17);
            dynamic devices = pc.Items();
            try
            {
                foreach (object item in devices)
                {
                    token.ThrowIfCancellationRequested();
                    dynamic phone = item;
                    try
                    {
                        string path = phone.Path;
                        if (path == null || !path.EndsWith(@"\" + id, StringComparison.OrdinalIgnoreCase)) continue;
                        await WalkAsync(item, Array.Empty<string>(), archive, progress, report, token);
                        return;
                    }
                    finally { Release(item); }
                }
            }
            finally { Release(devices); Release(pc); Release(shell); }
        }

        private static void Release(object com)
        {
            if (com != null && Marshal.IsComObject(com)) Marshal.ReleaseComObject(com);
        }

        private async Task WalkAsync(object entry, string[] path, UsbArchive archive, UsbProgress progress,
            Action<UsbProgress> report, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            if (path.Length > 96) throw new InvalidDataException();
            dynamic folder = ((dynamic)entry).GetFolder;
            dynamic items = folder.Items();
            try
            {
                int count = items.Count;
                if (path.Length == 0) progress.Accessible = count > 0;
                for (int index = 0; index < count; index++)
                {
                    token.ThrowIfCancellationRequested();
                    object obj = items.Item(index);
                    try
                    {
                        if (obj == null) throw new IOException();
                        dynamic child = obj;
                        bool directory = child.IsFolder;
                        string name = directory ? child.Name : child.ExtendedProperty("System.FileName");
                        if (string.IsNullOrEmpty(name)) throw new InvalidDataException();
                        var parts = path.Concat(new[] { name }).ToArray();
                        if (directory)
                        {
                            await WalkAsync(obj, parts, archive, progress, report, token);
                            continue;
                        }
                        object size = child.ExtendedProperty("System.Size");
                        if (size == null || size is string) throw new InvalidDataException();
                        long length = Convert.ToInt64(size);
                        if (await archive.SaveAsync(parts, length, t => Task.FromResult<Stream>(new PhoneStream(obj)), token,
                            // The shell reports dates in UTC, without marking them.
                            () => child.ExtendedProperty("System.DateModified") is DateTime date ? DateTime.SpecifyKind(date, DateTimeKind.Utc) : (DateTime?)null))
                            progress.Saved++;
                        progress.Checked++;
                    }
                    catch (OperationCanceledException) { throw; }
                    catch (Exception e)
                    {
                        token.ThrowIfCancellationRequested();
                        progress.Errors++;
                        if ((e.HResult & 0xffff) == 112 || (e.HResult & 0xffff) == 1167) throw;
                    }
                    finally { Release(obj); }
                    report(progress);
                }
                if (items.Count != count) throw new IOException();
            }
            finally { Release(items); Release(folder); }
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellItem
        {
            void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IStream stream);
        }

        [DllImport("shell32.dll", PreserveSig = false)]
        private static extern void SHGetIDListFromObject([MarshalAs(UnmanagedType.IUnknown)] object item, out IntPtr id);
        [DllImport("shell32.dll", PreserveSig = false)]
        private static extern void SHCreateItemFromIDList(IntPtr id, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IShellItem item);

        // MTP objects have no filesystem path. Request only the read stream and
        // consume it on the worker. Nothing here writes, renames or deletes on the phone.
        private sealed class PhoneStream : Stream
        {
            private IStream source;
            private IntPtr read;
            internal PhoneStream(object obj)
            {
                var handler = new Guid("1CEBB3AB-7C10-499A-A417-92CA16C4CB83");
                var shellId = typeof(IShellItem).GUID;
                var streamId = typeof(IStream).GUID;
                SHGetIDListFromObject(obj, out var pidl);
                try
                {
                    SHCreateItemFromIDList(pidl, ref shellId, out var item);
                    try { item.BindToHandler(IntPtr.Zero, ref handler, ref streamId, out source); }
                    finally { Release(item); }
                    read = Marshal.AllocCoTaskMem(4);
                }
                finally { Marshal.FreeCoTaskMem(pidl); }
            }

            public override int Read(byte[] buffer, int offset, int count)
            {
                if (source == null) throw new ObjectDisposedException("USB");
                if (offset < 0 || count < 0 || count > buffer.Length - offset) throw new ArgumentOutOfRangeException();
                byte[] target = offset == 0 ? buffer : new byte[count];
                Marshal.WriteInt32(read, 0);
                source.Read(target, count, read);
                int n = Marshal.ReadInt32(read);
                if (n < 0 || n > count) throw new IOException();
                if (offset != 0) Buffer.BlockCopy(target, 0, buffer, offset, n);
                return n;
            }

            public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token)
            {
                token.ThrowIfCancellationRequested();
                return Task.FromResult(Read(buffer, offset, count));
            }

            protected override void Dispose(bool disposing)
            {
                if (source != null) { Release(source); source = null; }
                if (read != IntPtr.Zero) { Marshal.FreeCoTaskMem(read); read = IntPtr.Zero; }
                base.Dispose(disposing);
            }

            public override bool CanRead => true;
            public override bool CanSeek => false;
            public override bool CanWrite => false;
            public override long Length => throw new NotSupportedException();
            public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
            public override void Flush() { }
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
            public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        }
    }
}
