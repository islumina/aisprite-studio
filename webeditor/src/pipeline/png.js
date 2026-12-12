// Pure Web-Standard PNG codec & image header inspector (Browser, Web Worker & Node 22+).
// Zero external dependencies; uses standard CompressionStream / DecompressionStream ("deflate")
// so RGBA pixel values never pass through lossy premultiplied 2D Canvas buffers.

import { decodeJpeg } from "./jpeg.js";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeBytes, dataBytes) {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < dataBytes.length; i++) c = CRC_TABLE[(c ^ dataBytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU32BE(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function writeU32BE(buf, off, val) {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

function hasPngSignature(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 33) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
  return true;
}

function chunkType(bytes, off) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}

export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 16_777_216; // 4096 × 4096 (64 MiB RGBA)
export const MAX_DECOMPRESSED_BYTES = 136 * 1024 * 1024; // 16-bit RGBA 4096×4096 + scanline filter bytes

async function zlibTransform(input, mode, maxOutputBytes = MAX_DECOMPRESSED_BYTES) {
  const StreamCtor = mode === "compress" ? globalThis.CompressionStream : globalThis.DecompressionStream;
  const stream = new StreamCtor("deflate");
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(input).then(() => writer.close()).catch(() => {});
  const chunks = [];
  let total = 0;
  const reader = stream.readable.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (mode === "decompress" && total > maxOutputBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`PNG decompressed stream exceeds ${maxOutputBytes} byte safety limit`);
    }
    chunks.push(value);
  }
  await writePromise;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/**
 * Inspect magic bytes and structural framing to identify an image's real format.
 * Returns "PNG", "JPEG", "WEBP", "GIF", "BMP", or null when empty/corrupt.
 */
export function detectImageFormat(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input ?? []);
  if (bytes.length < 12) return null;

  if (hasPngSignature(bytes)) {
    let pos = 8;
    let sawIhdr = false;
    let sawIdat = false;
    while (pos + 12 <= bytes.length) {
      const len = readU32BE(bytes, pos);
      if (pos + 12 + len > bytes.length) return null;
      const type = chunkType(bytes, pos + 4);
      const typeSlice = bytes.subarray(pos + 4, pos + 8);
      const dataSlice = bytes.subarray(pos + 8, pos + 8 + len);
      const expectedCrc = readU32BE(bytes, pos + 8 + len);
      if (crc32(typeSlice, dataSlice) !== expectedCrc) return null;
      if (!sawIhdr) {
        if (type !== "IHDR" || len !== 13) return null;
        const w = readU32BE(dataSlice, 0);
        const h = readU32BE(dataSlice, 4);
        if (w === 0 || h === 0) return null;
        sawIhdr = true;
      } else if (type === "IDAT") {
        sawIdat = true;
      } else if (type === "IEND") {
        return sawIdat ? "PNG" : null;
      }
      pos += 12 + len;
    }
    return null;
  }

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return parseJpegDimensions(bytes) ? "JPEG" : null;
  }

  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "WEBP";
  }

  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "GIF";
  }

  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
    return "BMP";
  }

  return null;
}

function parseJpegDimensions(bytes) {
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > bytes.length) return null;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.length) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen < 7) return null;
      const height = (bytes[pos + 3] << 8) | bytes[pos + 4];
      const width = (bytes[pos + 5] << 8) | bytes[pos + 6];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    pos += segLen;
  }
  return null;
}

/**
 * Return `{ width, height }` from image headers, or `null` when unreadable.
 */
export function getImageDimensions(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input ?? []);
  const fmt = detectImageFormat(bytes);
  if (!fmt) return null;
  if (fmt === "PNG") {
    return { width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) };
  }
  if (fmt === "JPEG") {
    return parseJpegDimensions(bytes);
  }
  if (fmt === "GIF" && bytes.length >= 10) {
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
  }
  if (fmt === "BMP" && bytes.length >= 26) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
  }
  if (fmt === "WEBP" && bytes.length >= 30) {
    const fourcc = chunkType(bytes, 12);
    if (fourcc === "VP8X") {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width: w, height: h };
    }
    if (fourcc === "VP8L") {
      const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (fourcc === "VP8 ") {
      return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
    }
  }
  return null;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS_BY_COLOR_TYPE = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7_X0 = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_Y0 = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_DX = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_DY = [8, 8, 8, 4, 4, 2, 2];

function unfilterPass(raw, offset, passW, passH, bitDepth, channels) {
  const bitsPerPixel = bitDepth * channels;
  const bpp = Math.max(1, (bitsPerPixel + 7) >> 3);
  const stride = (passW * bitsPerPixel + 7) >> 3;
  const out = new Uint8Array(passH * stride);
  let src = offset;
  for (let y = 0; y < passH; y++) {
    if (src >= raw.length) throw new Error("Truncated PNG scanline data");
    const filter = raw[src++];
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    if (src + stride > raw.length) throw new Error("Truncated PNG scanline bytes");
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const left = i >= bpp ? out[rowStart + i - bpp] : 0;
      const up = y > 0 ? out[prevStart + i] : 0;
      const upLeft = y > 0 && i >= bpp ? out[prevStart + i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = (x + left) & 0xff;
      else if (filter === 2) val = (x + up) & 0xff;
      else if (filter === 3) val = (x + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`Unsupported PNG filter type ${filter}`);
      out[rowStart + i] = val;
    }
    src += stride;
  }
  return { pixels: out, stride, nextOffset: src };
}

function writePassToRgba(outRgba, width, passPixels, stride, passW, passH, x0, y0, dx, dy, colorType, bitDepth, palette, trns) {
  const scale = bitDepth < 8 ? 255 / ((1 << bitDepth) - 1) : 1;
  for (let py = 0; py < passH; py++) {
    const rowOff = py * stride;
    const dstY = y0 + py * dy;
    for (let px = 0; px < passW; px++) {
      const dstIdx = (dstY * width + (x0 + px * dx)) * 4;
      let r = 0, g = 0, b = 0, a = 255;

      if (colorType === 6) {
        if (bitDepth === 8) {
          const s = rowOff + px * 4;
          r = passPixels[s]; g = passPixels[s + 1]; b = passPixels[s + 2]; a = passPixels[s + 3];
        } else {
          const s = rowOff + px * 8;
          r = passPixels[s]; g = passPixels[s + 2]; b = passPixels[s + 4]; a = passPixels[s + 6];
        }
      } else if (colorType === 2) {
        if (bitDepth === 8) {
          const s = rowOff + px * 3;
          r = passPixels[s]; g = passPixels[s + 1]; b = passPixels[s + 2];
          if (trns && trns.length >= 6 && r === trns[1] && g === trns[3] && b === trns[5]) a = 0;
        } else {
          const s = rowOff + px * 6;
          const r16 = (passPixels[s] << 8) | passPixels[s + 1];
          const g16 = (passPixels[s + 2] << 8) | passPixels[s + 3];
          const b16 = (passPixels[s + 4] << 8) | passPixels[s + 5];
          if (trns && trns.length >= 6) {
            const tr = (trns[0] << 8) | trns[1];
            const tg = (trns[2] << 8) | trns[3];
            const tb = (trns[4] << 8) | trns[5];
            if (r16 === tr && g16 === tg && b16 === tb) a = 0;
          }
          r = r16 >> 8; g = g16 >> 8; b = b16 >> 8;
        }
      } else if (colorType === 0) {
        if (bitDepth <= 8) {
          let sample;
          if (bitDepth === 8) {
            sample = passPixels[rowOff + px];
          } else {
            const perByte = 8 / bitDepth;
            const byte = passPixels[rowOff + ((px / perByte) | 0)];
            const shift = 8 - bitDepth * ((px % perByte) + 1);
            sample = (byte >> shift) & ((1 << bitDepth) - 1);
          }
          if (trns && trns.length >= 2 && sample === ((trns[0] << 8) | trns[1])) a = 0;
          const v = Math.round(sample * scale);
          r = g = b = v;
        } else {
          const s = rowOff + px * 2;
          const v16 = (passPixels[s] << 8) | passPixels[s + 1];
          if (trns && trns.length >= 2 && v16 === ((trns[0] << 8) | trns[1])) a = 0;
          r = g = b = v16 >> 8;
        }
      } else if (colorType === 4) {
        if (bitDepth === 8) {
          const s = rowOff + px * 2;
          r = g = b = passPixels[s];
          a = passPixels[s + 1];
        } else {
          const s = rowOff + px * 4;
          r = g = b = passPixels[s];
          a = passPixels[s + 2];
        }
      } else if (colorType === 3) {
        if (!palette) throw new Error("Indexed PNG missing PLTE chunk");
        let idx;
        if (bitDepth === 8) {
          idx = passPixels[rowOff + px];
        } else {
          const perByte = 8 / bitDepth;
          const byte = passPixels[rowOff + ((px / perByte) | 0)];
          const shift = 8 - bitDepth * ((px % perByte) + 1);
          idx = (byte >> shift) & ((1 << bitDepth) - 1);
        }
        const p = idx * 3;
        r = palette[p] ?? 0;
        g = palette[p + 1] ?? 0;
        b = palette[p + 2] ?? 0;
        a = trns && idx < trns.length ? trns[idx] : 255;
      }

      outRgba[dstIdx] = r;
      outRgba[dstIdx + 1] = g;
      outRgba[dstIdx + 2] = b;
      outRgba[dstIdx + 3] = a;
    }
  }
}

/**
 * Decode a PNG buffer into `{ width, height, data: Uint8Array }` (unpremultiplied 8-bit RGBA).
 */
export async function decodePng(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (detectImageFormat(bytes) !== "PNG") throw new Error("Input is not a valid PNG");

  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 6, interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];
  let idatTotal = 0;

  while (pos + 12 <= bytes.length) {
    const len = readU32BE(bytes, pos);
    const type = chunkType(bytes, pos + 4);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = readU32BE(data, 0);
      height = readU32BE(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[10] !== 0 || data[11] !== 0) throw new Error("Unsupported PNG compression/filter method");
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
      idatTotal += data.byteLength;
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }

  if (width < 1 || height < 1 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > MAX_IMAGE_PIXELS) {
    throw new Error(`PNG dimensions ${width}x${height} exceed safety limit (${MAX_IMAGE_SIDE}px side, ${MAX_IMAGE_PIXELS} pixels)`);
  }

  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  if (!channels) throw new Error(`Unsupported PNG colorType ${colorType}`);

  const compressed = new Uint8Array(idatTotal);
  let off = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, off);
    off += chunk.byteLength;
  }
  const maxRawBytes = Math.min(
    MAX_DECOMPRESSED_BYTES,
    Math.ceil((width * channels * bitDepth) / 8 + 8) * (height + 16) * 2,
  );
  const raw = await zlibTransform(compressed, "decompress", maxRawBytes);
  const outRgba = new Uint8Array(width * height * 4);

  if (interlace === 0) {
    const { pixels, stride } = unfilterPass(raw, 0, width, height, bitDepth, channels);
    writePassToRgba(outRgba, width, pixels, stride, width, height, 0, 0, 1, 1, colorType, bitDepth, palette, trns);
  } else if (interlace === 1) {
    let cursor = 0;
    for (let pass = 0; pass < 7; pass++) {
      const x0 = ADAM7_X0[pass], y0 = ADAM7_Y0[pass], dx = ADAM7_DX[pass], dy = ADAM7_DY[pass];
      if (width <= x0 || height <= y0) continue;
      const passW = Math.ceil((width - x0) / dx);
      const passH = Math.ceil((height - y0) / dy);
      const { pixels, stride, nextOffset } = unfilterPass(raw, cursor, passW, passH, bitDepth, channels);
      cursor = nextOffset;
      writePassToRgba(outRgba, width, pixels, stride, passW, passH, x0, y0, dx, dy, colorType, bitDepth, palette, trns);
    }
  } else {
    throw new Error(`Unsupported PNG interlace method ${interlace}`);
  }

  return { width, height, data: outRgba };
}

function makeChunk(type, data) {
  const typeBytes = new Uint8Array([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)]);
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32(typeBytes, data));
  return out;
}

/**
 * Encode an unpremultiplied 8-bit RGBA pixel buffer into a valid PNG `Uint8Array`.
 */
export async function encodePng(width, height, rgbaData) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`Invalid PNG dimensions ${width}x${height}`);
  }
  const rgba = rgbaData instanceof Uint8Array
    ? rgbaData
    : new Uint8Array(rgbaData.buffer, rgbaData.byteOffset, rgbaData.byteLength);
  if (rgba.length !== width * height * 4) {
    throw new Error(`RGBA buffer length ${rgba.length} does not match ${width}x${height}x4`);
  }

  const stride = width * 4;
  const raw = new Uint8Array(height * (1 + stride));
  const subRow = new Uint8Array(stride);
  const upRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    let sumNone = 0, sumSub = 0, sumUp = 0;
    for (let i = 0; i < stride; i++) {
      const v = rgba[rowOff + i];
      const left = i >= 4 ? rgba[rowOff + i - 4] : 0;
      const up = y > 0 ? rgba[prevOff + i] : 0;
      const dSub = (v - left) & 0xff;
      const dUp = (v - up) & 0xff;
      subRow[i] = dSub;
      upRow[i] = dUp;
      sumNone += v < 128 ? v : 256 - v;
      sumSub += dSub < 128 ? dSub : 256 - dSub;
      sumUp += dUp < 128 ? dUp : 256 - dUp;
    }
    const dstOff = y * (1 + stride);
    if (sumSub <= sumNone && sumSub <= sumUp) {
      raw[dstOff] = 1;
      raw.set(subRow, dstOff + 1);
    } else if (y > 0 && sumUp <= sumNone) {
      raw[dstOff] = 2;
      raw.set(upRow, dstOff + 1);
    } else {
      raw[dstOff] = 0;
      raw.set(rgba.subarray(rowOff, rowOff + stride), dstOff + 1);
    }
  }

  const compressed = await zlibTransform(raw, "compress");
  const ihdrData = new Uint8Array(13);
  writeU32BE(ihdrData, 0, width);
  writeU32BE(ihdrData, 4, height);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const ihdr = makeChunk("IHDR", ihdrData);
  const idat = makeChunk("IDAT", compressed);
  const iend = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(8 + ihdr.length + idat.length + iend.length);
  out.set(PNG_SIG, 0);
  out.set(ihdr, 8);
  out.set(idat, 8 + ihdr.length);
  out.set(iend, 8 + ihdr.length + idat.length);
  return out;
}

/**
 * Decode PNG or JPEG bytes (plus browser fallback for WEBP/GIF/BMP via `createImageBitmap`)
 * into `{ format, width, height, data: Uint8Array }`.
 */
export async function decodeImage(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const format = detectImageFormat(bytes);
  if (!format) throw new Error("Unreadable or unsupported image format");
  if (format === "PNG") {
    const decoded = await decodePng(bytes);
    return { format, ...decoded };
  }
  if (format === "JPEG") {
    const decoded = decodeJpeg(bytes);
    return { format, ...decoded };
  }
  if (typeof globalThis.createImageBitmap === "function" && typeof globalThis.OffscreenCanvas === "function") {
    const bitmap = await globalThis.createImageBitmap(new Blob([bytes]));
    try {
      const canvas = new globalThis.OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const imgData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      return {
        format,
        width: bitmap.width,
        height: bitmap.height,
        data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
      };
    } finally {
      bitmap.close();
    }
  }
  throw new Error(`Unsupported image format ${format}`);
}
