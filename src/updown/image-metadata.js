// @ts-check
const { crc32 } = require('node:zlib');

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_RENDER_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'pHYs', 'bKGD',
  'acTL', 'fcTL', 'fdAT', // Animated PNG frame data and controls.
]);
const PNG_DEPTHS = new Map([
  [0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]],
]);

/** @param {Buffer} image */
function stripPng(image) {
  if (!image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
  const output = Buffer.allocUnsafe(image.length);
  let written = PNG_SIGNATURE.copy(output);
  let colorType;
  let palette = false;
  let dataStarted = false;
  let dataBytes = 0;
  let dataEnded = false;
  for (let offset = PNG_SIGNATURE.length; offset + 12 <= image.length;) {
    const size = image.readUInt32BE(offset);
    const data = offset + 8;
    const end = data + size + 4;
    if (end > image.length) return null;
    const type = image.toString('latin1', offset + 4, data);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || crc32(image.subarray(offset + 4, end - 4)) !== image.readUInt32BE(end - 4)) {
      return null;
    }

    const first = offset === PNG_SIGNATURE.length;
    if (first !== (type === 'IHDR')) return null;
    if (type === 'IHDR') {
      if (size !== 13) return null;
      colorType = image[data + 9];
      if (!image.readUInt32BE(data) || image.readUInt32BE(data) > 0x7fffffff ||
          !image.readUInt32BE(data + 4) || image.readUInt32BE(data + 4) > 0x7fffffff ||
          !PNG_DEPTHS.get(colorType)?.includes(image[data + 8]) ||
          image[data + 10] !== 0 || image[data + 11] !== 0 || image[data + 12] > 1) return null;
    }
    if (type === 'PLTE') {
      if (palette || dataStarted || colorType === 0 || colorType === 4 || !size || size > 768 || size % 3 !== 0) return null;
      palette = true;
    }
    if (type === 'IDAT') {
      if (dataEnded || (colorType === 3 && !palette)) return null;
      dataStarted = true;
      dataBytes += size;
    } else if (dataStarted) {
      dataEnded = true;
    }
    if (type === 'IEND' && (size || !dataBytes || end !== image.length)) return null;

    if (PNG_RENDER_CHUNKS.has(type)) {
      written += image.copy(output, written, offset, end);
    } else if (type[0] === type[0].toUpperCase()) {
      return null; // An unknown critical chunk may be required to decode the image.
    }
    if (type === 'IEND') return output.subarray(0, written);
    offset = end;
  }
  return null;
}

const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const JPEG_CODING_SEGMENTS = new Set([0xc4, 0xcc, 0xdb, 0xdc, 0xdd, 0xde, 0xdf]);

/** @param {Buffer} image */
function stripJpeg(image) {
  if (image[0] !== 0xff || image[1] !== 0xd8) return null;
  const output = Buffer.allocUnsafe(image.length);
  let written = image.copy(output, 0, 0, 2);
  let frame = false;
  let scan = false;
  let inScan = false;
  let offset = 2;
  while (offset < image.length) {
    const start = inScan ? image.indexOf(0xff, offset) : offset;
    if (start < 0 || image[start] !== 0xff) return null;
    let markerOffset = start + 1;
    while (image[markerOffset] === 0xff) markerOffset++;
    const marker = image[markerOffset];
    if (marker === undefined) return null;

    // In entropy-coded data, FF00 escapes a literal FF and RST markers
    // resynchronize the decoder without ending the scan.
    if (inScan) {
      const continues = marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7);
      written += image.copy(output, written, offset, continues ? markerOffset + 1 : start);
      if (continues) {
        offset = markerOffset + 1;
        continue;
      }
    }
    if (marker === 0xd9) {
      if (!scan || markerOffset + 1 !== image.length) return null;
      written += image.copy(output, written, start, markerOffset + 1);
      return output.subarray(0, written);
    }

    const lengthOffset = markerOffset + 1;
    if (lengthOffset + 2 > image.length) return null;
    const length = image.readUInt16BE(lengthOffset);
    const end = lengthOffset + length;
    if (length < 2 || end > image.length) return null;
    const payload = lengthOffset + 2;

    if (JPEG_FRAMES.has(marker)) {
      if (length < 11 || !image.readUInt16BE(payload + 3) || length !== 8 + 3 * image[payload + 5]) return null;
      frame = true;
    } else if (marker === 0xda) {
      if (!frame || length < 8 || length !== 6 + 2 * image[payload]) return null;
      scan = true;
    }

    const jfif = marker === 0xe0 && length >= 16 && image.toString('latin1', payload, payload + 5) === 'JFIF\0';
    const adobe = marker === 0xee && length === 14 && image.toString('latin1', payload, payload + 5) === 'Adobe';
    if (jfif) {
      // Keep JFIF density but remove any embedded thumbnail.
      if (length !== 16 + 3 * image[payload + 12] * image[payload + 13]) return null;
      const kept = image.copy(output, written, start, lengthOffset + 16);
      output.writeUInt16BE(16, written + lengthOffset - start);
      output.fill(0, written + kept - 2, written + kept);
      written += kept;
    } else if (adobe || JPEG_FRAMES.has(marker) || JPEG_CODING_SEGMENTS.has(marker) || marker === 0xda) {
      written += image.copy(output, written, start, end);
    } else if ((marker < 0xe0 || marker > 0xef) && marker !== 0xfe) {
      return null;
    }
    inScan = marker === 0xda || (inScan && marker === 0xdc);
    offset = end;
  }
  return null;
}

/** @param {Buffer} image @param {number} offset @param {number} limit */
function readRiffChunk(image, offset, limit) {
  if (offset + 8 > limit) return null;
  const size = image.readUInt32LE(offset + 4);
  const data = offset + 8;
  const end = data + size + (size % 2);
  if (end > limit || (size % 2 && image[end - 1] !== 0)) return null;
  return { type: image.toString('latin1', offset, offset + 4), size, data, end };
}

/** @param {Buffer} image @param {NonNullable<ReturnType<typeof readRiffChunk>>} chunk */
function isWebpImage(image, { type, size, data }) {
  if (type === 'VP8L') return size >= 6 && image[data] === 0x2f && (image[data + 4] & 0xe0) === 0;
  return size >= 10 && (image[data] & 1) === 0 &&
    image[data + 3] === 0x9d && image[data + 4] === 0x01 && image[data + 5] === 0x2a &&
    (image.readUInt16LE(data + 6) & 0x3fff) > 0 && (image.readUInt16LE(data + 8) & 0x3fff) > 0;
}

/** @param {Buffer} image */
function stripWebp(image) {
  if (image.length < 12 || image.toString('latin1', 0, 4) !== 'RIFF' ||
      image.toString('latin1', 8, 12) !== 'WEBP' || image.readUInt32LE(4) !== image.length - 8) return null;

  const output = Buffer.allocUnsafe(image.length);
  let written = image.copy(output, 0, 0, 12);
  let flags = 0;
  let imageFound = false;
  let animation = false;
  let frameFound = false;
  let alpha = false;
  for (let offset = 12; offset < image.length;) {
    const chunk = readRiffChunk(image, offset, image.length);
    if (!chunk) return null;
    const { type, size, data, end } = chunk;
    if (type === 'VP8X') {
      if (offset !== 12 || size !== 10) return null;
      flags = image[data];
      if ((flags & 0xc1) !== 0 || image.readUIntBE(data + 1, 3) !== 0) return null;
      image.copy(output, written, offset, end);
      // Clear flags for removed ICC, EXIF, and XMP chunks.
      output[written + 8] &= ~0x2c;
      written += end - offset;
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (imageFound || (flags & 0x02) || (alpha && type === 'VP8L') || !isWebpImage(image, chunk)) return null;
      imageFound = true;
      written += image.copy(output, written, offset, end);
    } else if (type === 'ALPH') {
      if (!(flags & 0x10) || (flags & 0x02) || alpha || imageFound || !size) return null;
      alpha = true;
      written += image.copy(output, written, offset, end);
    } else if (type === 'ANIM') {
      if (!(flags & 0x02) || animation || size !== 6) return null;
      animation = true;
      written += image.copy(output, written, offset, end);
    } else if (type === 'ANMF') {
      if (!animation || size < 16) return null;
      const frameStart = written;
      written += image.copy(output, written, offset, data + 16);
      let pixels = false;
      let frameAlpha = false;
      // Animation frames can also contain unknown RIFF chunks.
      for (let childOffset = data + 16; childOffset < data + size;) {
        const child = readRiffChunk(image, childOffset, data + size);
        if (!child) return null;
        if (child.type === 'ALPH') {
          if (pixels || frameAlpha || !child.size) return null;
          frameAlpha = true;
          written += image.copy(output, written, childOffset, child.end);
        } else if (child.type === 'VP8 ' || child.type === 'VP8L') {
          if (pixels || (frameAlpha && child.type === 'VP8L') || !isWebpImage(image, child)) return null;
          pixels = true;
          written += image.copy(output, written, childOffset, child.end);
        }
        childOffset = child.end;
      }
      if (!pixels) return null;
      output.writeUInt32LE(written - frameStart - 8, frameStart + 4);
      frameFound = true;
    }
    offset = end;
  }
  if (!(imageFound || frameFound)) return null;
  output.writeUInt32LE(written - 8, 4);
  return output.subarray(0, written);
}

/** @param {Buffer} image @param {number} offset */
function skipGifSubBlocks(image, offset) {
  while (offset < image.length) {
    const size = image[offset++];
    if (size === 0) return offset;
    offset += size;
  }
  return null;
}

/** @param {number} flags */
function gifColorTableSize(flags) {
  return (flags & 0x80) ? 3 * (2 << (flags & 7)) : 0;
}

/** @param {Buffer} image */
function stripGif(image) {
  const signature = image.toString('latin1', 0, 6);
  if (image.length < 13 || (signature !== 'GIF87a' && signature !== 'GIF89a') ||
      !image.readUInt16LE(6) || !image.readUInt16LE(8)) return null;

  const globalColors = gifColorTableSize(image[10]);
  let offset = 13 + globalColors;
  if (offset >= image.length) return null;
  const output = Buffer.allocUnsafe(image.length);
  let written = image.copy(output, 0, 0, offset);
  let frame = false;
  while (offset < image.length) {
    const start = offset++;
    switch (image[start]) {
      case 0x3b: // Trailer
        if (!frame || offset !== image.length) return null;
        output[written++] = 0x3b;
        return output.subarray(0, written);
      case 0x2c: { // Image descriptor and compressed pixels
        if (offset + 9 > image.length || !image.readUInt16LE(offset + 4) || !image.readUInt16LE(offset + 6)) return null;
        const localColors = gifColorTableSize(image[offset + 8]);
        if (!(globalColors || localColors)) return null;
        offset += 9 + localColors;
        const codeSize = image[offset++];
        if (codeSize === undefined || codeSize < 2 || codeSize > 8 || !image[offset]) return null;
        const end = skipGifSubBlocks(image, offset);
        if (end === null) return null;
        written += image.copy(output, written, start, end);
        offset = end;
        frame = true;
        break;
      }
      case 0x21: { // Extension
        const label = image[offset++];
        const size = image[offset];
        const end = skipGifSubBlocks(image, offset);
        if (end === null) return null;
        const control = label === 0xf9;
        if (control && (size !== 4 || end !== offset + 6)) return null;
        if (label === 0xff && size !== 11) return null;
        // The well-known loop count is the only application extension the
        // image needs. Its fixed layout leaves no room for extra sub-blocks.
        const app = image.toString('latin1', offset + 1, offset + 12);
        const loop = label === 0xff && (app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0') &&
          image[offset + 12] === 3 && image[offset + 13] === 1 && end === offset + 17;
        if (control || loop) written += image.copy(output, written, start, end);
        offset = end;
        break;
      }
      default:
        return null;
    }
  }
  return null;
}

const STRIPPERS = new Map([
  ['image/png', stripPng], ['image/jpeg', stripJpeg], ['image/webp', stripWebp], ['image/gif', stripGif],
]);

/**
 * Validate the image's container and keep only the portions needed to render it.
 * Compressed pixel data stays intact.
 * @param {Buffer} image
 * @param {string} contentType
 */
function stripImageMetadata(image, contentType) {
  const type = contentType.split(';', 1)[0].trim().toLowerCase();
  const mediaType = type === 'image/jpg' ? 'image/jpeg' : type;
  const strip = STRIPPERS.get(mediaType);
  if (!strip) return { ok: false, error: 'Unsupported image type. Use PNG, JPEG, WebP, or GIF.' };
  const imageBuffer = strip(image);
  if (!imageBuffer) return { ok: false, error: 'Image is malformed or does not match its content type.' };
  return { ok: true, imageBuffer, mediaType };
}

module.exports = { stripImageMetadata };
