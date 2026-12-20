using System;
namespace Keyphone
{
    internal static class TestRunner
    {
        static void Main()
        {
            MapTests.Run();
            ArchiveTests.Run();
            ReceiverTests.Run();
            UsbArchiveTests.Run();
            UsbBackupTests.Run();
            Console.WriteLine("Keyphone SMS, encryption, Bluetooth, USB archiving and reconnect tests passed.");
        }
    }
}
