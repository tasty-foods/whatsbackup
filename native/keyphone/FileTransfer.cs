using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Windows.Devices.Bluetooth.Rfcomm;

namespace Keyphone
{
    internal sealed partial class MapClient
    {
        // Only the desktop can supply a resolved archive path. The remote name
        // never contains the folder, and the file stays open read-only.
        internal static async Task<string> OfferFileAsync(string id, Host.Input input, CancellationToken token)
        {
            if ((File.GetAttributes(input.file) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                return "unavailable";
            using (var stream = new FileStream(input.file, FileMode.Open, FileAccess.Read, FileShare.Read,
                65536, FileOptions.Asynchronous | FileOptions.SequentialScan))
            using (var client = new MapClient())
            {
                if (stream.Length != input.bytes) return "changed";
                await client.OpenServiceAsync(id, RfcommServiceId.ObexObjectPush.Uuid, token).ConfigureAwait(false);
                return await client.PushFileAsync(stream, Path.GetFileName(input.file), input.mime, token).ConfigureAwait(false);
            }
        }

        internal async Task<string> PushFileAsync(Stream stream, string name, string mime, CancellationToken token)
        {
            long size = stream.Length;
            if (size <= 0 || size > uint.MaxValue || string.IsNullOrWhiteSpace(name)) return "invalid";
            var reply = await ExchangeAsync(Request(0x80, new byte[] { 0x10,0,255,255 }), token).ConfigureAwait(false);
            if (reply.Code != 0xa0) return "unavailable";
            connection = reply.Id ?? Array.Empty<byte>();
            maxPacket = reply.MaxPacket;
            // Leave room for Type, Length, connection ID and payload even for
            // receivers negotiating the minimum 255-byte packet size.
            name = Regex.Replace(name, @"[\p{Cc}\p{Cf}\\/]", "_");
            if (name.Length > 76)
            {
                string ext = Path.GetExtension(name);
                if (ext.Length > 20) ext = "";
                int cut = 76 - ext.Length;
                if (char.IsHighSurrogate(name[cut - 1])) cut--;
                name = name.Substring(0, cut) + ext;
            }
            return await PutStreamAsync(stream, Name(name), Header(0x42, Encoding.ASCII.GetBytes(mime + "\0")),
                new byte[] { 0xc3, (byte)(size >> 24), (byte)(size >> 16), (byte)(size >> 8), (byte)size },
                false, token).ConfigureAwait(false);
        }
    }
}
