'use strict';

// Older imports may only have the saved filename or the attachment's MIME type.
// The gallery and the file reader must choose the same preview for them.
const PreviewFormat = (() => {
  const formats = {
    pdf: ['pdf'],
    sheet: ['xlsx', 'xls', 'xlsm', 'xlsb', 'xltx', 'ods', 'csv', 'tsv'],
    text: ['docx', 'docm', 'odt', 'pptx', 'pptm', 'odp', 'rtf', 'txt', 'md', 'json', 'xml', 'html', 'htm', 'log', 'yaml', 'yml', 'ics', 'vcf', 'srt', 'vtt'],
    image: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp', 'tif', 'tiff', 'svg', 'heic', 'heif'],
    video: ['mp4', 'm4v', 'mov', 'webm', 'ogv', '3gp', '3gpp', 'avi', 'mkv', 'wmv', 'mpeg', 'mpg'],
    audio: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'flac', 'weba'],
  };
  const byExtension = new Map(Object.entries(formats).flatMap(([format, extensions]) => extensions.map(ext => [ext, format])));
  const mimeExtensions = {
    'application/pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.oasis.opendocument.text': 'odt',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods',
    'application/vnd.oasis.opendocument.presentation': 'odp',
    'text/csv': 'csv', 'text/tab-separated-values': 'tsv', 'text/html': 'html',
    'application/xhtml+xml': 'html', 'application/xml': 'xml', 'text/xml': 'xml',
    'application/rtf': 'rtf', 'text/rtf': 'rtf', 'application/json': 'json',
    'image/svg+xml': 'svg', 'video/quicktime': 'mov', 'video/ogg': 'ogv', 'audio/webm': 'weba', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3',
    'video/3gpp': '3gp', 'video/x-msvideo': 'avi', 'video/x-matroska': 'mkv', 'video/x-ms-wmv': 'wmv', 'video/mpeg': 'mpeg',
  };
  function extension(record) {
    for (const name of [record.docName, record.originalFilename, record.filename]) {
      const ext = String(name || '').match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
      if (byExtension.has(ext)) return ext;
    }
    const mime = String(record.mimetype || '').split(';')[0].trim().toLowerCase();
    return mimeExtensions[mime] || (mime.startsWith('text/') ? 'txt' : mime.split('/')[1]);
  }
  function of(record) { return byExtension.get(extension(record)) || 'file'; }
  return { extension, of };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = PreviewFormat;
