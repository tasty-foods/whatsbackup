'use strict';

const sharp = require('sharp');

// Leave room for base64 and the protocol envelope. Never shrink a detailed
// view to meet the byte budget. A smaller crop preserves the source scale.
const maxBytes = 3000000;
const options = { limitInputPixels: 80000000, failOn: 'error', pages: 1 };

function regionFor(crop, width, height) {
  if (!crop) return { left: 0, top: 0, width, height };
  const left = Math.floor(crop.left * width / 100);
  const top = Math.floor(crop.top * height / 100);
  return {
    left, top,
    width: Math.ceil((crop.left + crop.width) * width / 100) - left,
    height: Math.ceil((crop.top + crop.height) * height / 100) - top,
  };
}

async function renderPhoto(bytes, crop, fail) {
  const invalid = () => fail('This file cannot be decoded as a supported raster photo up to 80 megapixels.');
  // Reject markup and other document formats before handing bytes to an
  // image decoder. A Library filename or MIME hint alone is insufficient.
  const prefix = bytes.subarray(0, 12).toString('hex');
  if (!/^(?:ffd8ff|89504e470d0a1a0a|52494646.{8}57454250|474946383[79]61|49492a00|4d4d002a|.{8}66747970)/.test(prefix))
    throw invalid();
  let meta;
  try { meta = await sharp(bytes, options).metadata(); } catch { throw invalid(); }
  if (!['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif'].includes(meta.format)) throw invalid();
  const { width: originalWidth, height: originalHeight } = meta.autoOrient;
  const region = regionFor(crop, originalWidth, originalHeight);
  const { width, height } = region;
  const smaller = () => fail('The saved photo is ' + originalWidth + ' × ' + originalHeight +
    ' pixels. Select a smaller percentage crop to inspect it at full resolution.');
  if (width * height > 32000000) throw smaller();

  // Auto-orient before cropping. Re-encode just the visible pixels, never
  // the original container, EXIF, embedded thumbnails, paths or GPS fields.
  const lossless = (meta.format === 'png' || meta.hasAlpha) && width * height <= 6000000;
  for (const quality of lossless ? [0, 95, 86] : [95, 86, 76]) {
    let data;
    try {
      const image = sharp(bytes, options).autoOrient().extract(region).timeout({ seconds: 8 });
      data = await (quality ? image.flatten({ background: '#fff' }).jpeg({ quality, chromaSubsampling: '4:4:4' })
        : image.png()).toBuffer();
    } catch { throw invalid(); }
    if (data.length > maxBytes) continue;
    const details = { originalWidth, originalHeight, width, height, region, fullResolution: true,
      cropped: !!crop, metadataRemoved: true, firstFrameOnly: (meta.pages || 1) > 1 };
    return { content: [
      { type: 'text', text: JSON.stringify(details) },
      { type: 'image', mimeType: quality ? 'image/jpeg' : 'image/png', data: data.toString('base64') },
    ] };
  }
  throw smaller();
}

module.exports = { renderPhoto };
