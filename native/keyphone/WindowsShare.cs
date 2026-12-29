using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;

namespace Keyphone
{
    // Separate short-lived STA owner for the Windows picker. This mode never
    // starts Desk or opens the phone profile. Paths arrive on a private pipe.
    internal sealed class WindowsShare : Form
    {
        [ComImport, Guid("3A3DCD6C-3EAB-43DC-BCDE-45671CE800C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IManagerInterop
        {
            [return: MarshalAs(UnmanagedType.IInspectable)]
            object GetForWindow(IntPtr owner, ref Guid iid);
            void ShowShareUIForWindow(IntPtr owner);
        }

        private DataTransferManager manager;
        private readonly List<IStorageItem> items = new List<IStorageItem>();
        private bool opened;

        private WindowsShare()
        {
            Text = "WhatsBackUp";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterScreen;
            Width = Height = 1;
            Opacity = 0;
        }

        internal static int Run()
        {
            int result = 1;
            var thread = new Thread(() => {
                try
                {
                    using (var owner = new WindowsShare())
                    {
                        Application.Run(owner);
                        if (owner.opened) result = 0;
                    }
                }
                catch { }
            });
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            thread.Join();
            return result;
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
                {
                    var files = new JavaScriptSerializer().Deserialize<string[]>(input.ReadToEnd());
                    if (files.Length == 0 || files.Length > 1000) { Close(); return; }
                    foreach (string file in files) items.Add(await StorageFile.GetFileFromPathAsync(file));
                }
                var factory = Prepare();
                Activate();
                factory.ShowShareUIForWindow(Handle);
                opened = true;
                Console.WriteLine("opened");
                Console.Out.Flush();
            }
            catch { Close(); }
        }

        private IManagerInterop Prepare()
        {
            var factory = (IManagerInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(DataTransferManager));
            var iid = new Guid("A5CAEE9B-8708-49D1-8D36-67D25A8DA00C");
            manager = (DataTransferManager)factory.GetForWindow(Handle, ref iid);
            manager.DataRequested += OnDataRequested;
            return factory;
        }

        internal static void CheckOwner()
        {
            using (var owner = new WindowsShare()) owner.Prepare();
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            if (manager != null) manager.DataRequested -= OnDataRequested;
            base.OnHandleDestroyed(e);
        }

        private void Finish()
        {
            if (!IsDisposed && IsHandleCreated) BeginInvoke((Action)Close);
        }

        private void OnDataRequested(DataTransferManager sender, DataRequestedEventArgs args)
        {
            try
            {
                var data = args.Request.Data;
                data.Properties.Title = items.Count == 1 ? items[0].Name : items.Count + " files from WhatsBackUp";
                data.SetStorageItems(items, true);
                data.ShareCompleted += (s, e) => Finish();
                if (Windows.Foundation.Metadata.ApiInformation.IsEventPresent(
                    "Windows.ApplicationModel.DataTransfer.DataPackage", "ShareCanceled"))
                    data.ShareCanceled += (s, e) => Finish();
            }
            catch
            {
                args.Request.FailWithDisplayText("Could not share these files. Use Copy for attachment in WhatsBackUp.");
                Finish();
            }
        }
    }
}
