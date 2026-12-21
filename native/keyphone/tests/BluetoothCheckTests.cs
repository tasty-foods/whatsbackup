using System;
using Windows.Storage.Streams;

namespace Keyphone
{
    internal static class BluetoothCheckTests
    {
        private static IBuffer Sdp(params byte[] bytes)
        {
            using (var writer = new DataWriter())
            {
                writer.WriteBytes(bytes);
                return writer.DetachBuffer();
            }
        }

        private static void Check(bool? expected, IBuffer types, IBuffer features)
        {
            if (BluetoothCheck.ParseSmsUpload(types, features, out _) != expected)
                throw new Exception("Incorrect advertised SMS upload capability");
        }

        internal static void Run()
        {
            var gsm = Sdp(0x08, 0x02);
            var upload = Sdp(0x0a, 0, 0, 0, 0x08);
            Check(true, gsm, upload);
            Check(true, Sdp(0x08, 0x04), upload);
            Check(true, Sdp(0x08, 0x0e), Sdp(0x0a, 0, 6, 3, 0xff));
            BluetoothCheck.ParseSmsUpload(Sdp(0x08, 0x04), upload, out var cdma);
            BluetoothCheck.ParseSmsUpload(Sdp(0x08, 0x06), upload, out var both);
            if (cdma != "SMS_CDMA" || both != "SMS_GSM") throw new Exception("Wrong SMS type");
            Check(false, gsm, Sdp(0x0a, 0x08, 0, 0, 0x04)); // Browsing only
            Check(false, Sdp(0x08, 0x01), upload); // Email-only MAP instance
            Check(null, null, upload);
            Check(null, Sdp(0x09, 0x02), upload);
            Check(null, gsm, null);
            Check(null, gsm, Sdp(0x0a, 0x08));
            Check(null, gsm, Sdp(0x09, 0, 0, 0, 0x08));
        }
    }
}
