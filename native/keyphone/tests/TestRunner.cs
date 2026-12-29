using System;
namespace Keyphone
{
    internal static class TestRunner
    {
        static void Main()
        {
            MapTests.Run();
            // Exercise the Windows picker binding on a hidden, empty owner.
            // No share UI or destination, file access or live transfer.
            var owner = new System.Threading.Thread(WindowsShare.CheckOwner);
            owner.SetApartmentState(System.Threading.ApartmentState.STA);
            owner.Start();
            owner.Join();
            BluetoothCheckTests.Run();
            ArchiveTests.Run();
            HostSmsTests.Run();
            ReceiverTests.Run();
            UsbArchiveTests.Run();
            UsbBackupTests.Run();
            Console.WriteLine("Keyphone SMS, encryption, Bluetooth, USB archiving and reconnect tests passed.");
        }
    }
}
