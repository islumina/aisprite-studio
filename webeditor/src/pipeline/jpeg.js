// Pure-JS baseline DCT JPEG decoder & minimal encoder (zero dependencies, Browser & Node).
// Used when QA inspects renamed JPEG frames so sequence checks (palette/duplicate drift)
// still diagnose what the artist or model painted, matching the pipeline's QA contract.

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

const COS_TABLE = (() => {
  const t = new Float64Array(64);
  for (let x = 0; x < 8; x++) {
    for (let u = 0; u < 8; u++) {
      const cu = u === 0 ? Math.SQRT1_2 : 1;
      t[x * 8 + u] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return t;
})();

function idct8x8(coeffs, out) {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) {
    const rowOff = y * 8;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += coeffs[rowOff + u] * COS_TABLE[x * 8 + u];
      tmp[rowOff + x] = s;
    }
  }
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += tmp[v * 8 + x] * COS_TABLE[y * 8 + v];
      const px = Math.round(s + 128);
      out[y * 8 + x] = px < 0 ? 0 : px > 255 ? 255 : px;
    }
  }
}

function buildHuffman(lengths, symbols) {
  let code = 0;
  let symIdx = 0;
  const maxCode = new Int32Array(17).fill(-1);
  const valOffset = new Int32Array(17);
  for (let len = 1; len <= 16; len++) {
    const count = lengths[len - 1];
    if (count > 0) {
      valOffset[len] = symIdx - code;
      symIdx += count;
      maxCode[len] = code + count - 1;
      code += count;
    }
    code <<= 1;
  }
  return { maxCode, valOffset, symbols };
}

class BitReader {
  constructor(bytes, start) {
    this.bytes = bytes;
    this.pos = start;
    this.bitBuf = 0;
    this.bitCount = 0;
    this.hitMarker = 0;
  }

  reset() {
    this.bitBuf = 0;
    this.bitCount = 0;
    this.hitMarker = 0;
  }

  readBit() {
    if (this.bitCount === 0) {
      if (this.hitMarker) return 0;
      if (this.pos >= this.bytes.length) throw new Error("Unexpected EOF in JPEG scan");
      let b = this.bytes[this.pos++];
      if (b === 0xff) {
        while (this.pos < this.bytes.length && this.bytes[this.pos] === 0xff) this.pos++;
        const next = this.bytes[this.pos++];
        if (next !== 0x00) {
          this.hitMarker = next;
          return 0;
        }
      }
      this.bitBuf = b;
      this.bitCount = 8;
    }
    this.bitCount--;
    return (this.bitBuf >> this.bitCount) & 1;
  }

  readBits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.readBit();
    return v;
  }

  decodeSymbol(huff) {
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | this.readBit();
      if (code <= huff.maxCode[len]) {
        return huff.symbols[code + huff.valOffset[len]];
      }
    }
    throw new Error("Invalid JPEG Huffman code");
  }

  receiveExtend(n) {
    if (n === 0) return 0;
    const vt = 1 << (n - 1);
    let v = this.readBits(n);
    if (v < vt) v += (-1 << n) + 1;
    return v;
  }
}

/**
 * Decode a baseline/extended sequential 8-bit JPEG into `{ width, height, data: Uint8Array }` RGBA.
 */
export function decodeJpeg(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("Invalid JPEG SOI");
  }

  const quantTables = new Array(4);
  const dcTables = new Array(4);
  const acTables = new Array(4);
  let width = 0, height = 0;
  let components = [];
  let restartInterval = 0;
  let pos = 2;

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    if (pos + 2 > bytes.length) throw new Error("Truncated JPEG marker segment");
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > bytes.length) throw new Error("Invalid JPEG segment length");

    if (marker === 0xdb) {
      // DQT
      let p = pos + 2;
      while (p < segEnd) {
        const info = bytes[p++];
        const precision = info >> 4;
        const id = info & 0x0f;
        const step = precision ? 2 : 1;
        if (id > 3 || p + 64 * step > segEnd) throw new Error("Invalid JPEG DQT segment");
        const qt = new Int32Array(64);
        for (let i = 0; i < 64; i++) {
          qt[ZIGZAG[i]] = precision ? ((bytes[p] << 8) | bytes[p + 1]) : bytes[p];
          p += step;
        }
        quantTables[id] = qt;
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      // SOF0 / SOF1
      if (segLen < 8) throw new Error("Truncated JPEG SOF segment");
      const precision = bytes[pos + 2];
      if (precision !== 8) throw new Error(`Unsupported JPEG sample precision ${precision}`);
      height = (bytes[pos + 3] << 8) | bytes[pos + 4];
      width = (bytes[pos + 5] << 8) | bytes[pos + 6];
      if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16_777_216) {
        throw new Error(`JPEG dimensions ${width}x${height} exceed safety limit`);
      }
      const numComp = bytes[pos + 7];
      if ((numComp !== 1 && numComp !== 3) || segLen < 8 + numComp * 3) {
        throw new Error(`Unsupported JPEG component count ${numComp}`);
      }
      components = [];
      let p = pos + 8;
      for (let i = 0; i < numComp; i++) {
        const id = bytes[p];
        const hv = bytes[p + 1];
        const h = hv >> 4;
        const v = hv & 0x0f;
        const qId = bytes[p + 2];
        if (h < 1 || h > 4 || v < 1 || v > 4 || qId > 3) {
          throw new Error("Invalid JPEG component sampling factors");
        }
        components.push({ id, h, v, qId, pred: 0, dcId: 0, acId: 0, blocks: null });
        p += 3;
      }
    } else if (marker === 0xc4) {
      // DHT
      let p = pos + 2;
      while (p < segEnd) {
        const info = bytes[p++];
        const tableClass = info >> 4;
        const id = info & 0x0f;
        if (id > 3 || p + 16 > segEnd) throw new Error("Invalid JPEG DHT header");
        const lengths = bytes.subarray(p, p + 16);
        p += 16;
        let total = 0;
        for (let i = 0; i < 16; i++) total += lengths[i];
        if (p + total > segEnd) throw new Error("Truncated JPEG DHT symbols");
        const symbols = bytes.subarray(p, p + total);
        p += total;
        if (tableClass === 0) dcTables[id] = buildHuffman(lengths, symbols);
        else acTables[id] = buildHuffman(lengths, symbols);
      }
    } else if (marker === 0xdd) {
      if (segLen < 4) throw new Error("Truncated JPEG DRI segment");
      restartInterval = (bytes[pos + 2] << 8) | bytes[pos + 3];
    } else if (marker === 0xda) {
      // SOS
      if (components.length === 0) throw new Error("JPEG SOS before SOF");
      const scanCompsCount = bytes[pos + 2];
      if (scanCompsCount < 1 || segLen < 3 + scanCompsCount * 2) {
        throw new Error("Invalid JPEG SOS header");
      }
      const scanComps = [];
      let p = pos + 3;
      for (let i = 0; i < scanCompsCount; i++) {
        const id = bytes[p++];
        const tdta = bytes[p++];
        const comp = components.find((c) => c.id === id);
        if (!comp) throw new Error(`Unknown JPEG scan component ${id}`);
        comp.dcId = tdta >> 4;
        comp.acId = tdta & 0x0f;
        scanComps.push(comp);
      }

      let maxH = 1, maxV = 1;
      for (const c of components) {
        if (c.h > maxH) maxH = c.h;
        if (c.v > maxV) maxV = c.v;
      }
      const mcuW = maxH * 8;
      const mcuH = maxV * 8;
      const mcuCols = Math.ceil(width / mcuW);
      const mcuRows = Math.ceil(height / mcuH);

      for (const c of components) {
        c.stride = mcuCols * c.h * 8;
        c.plane = new Uint8Array(mcuRows * c.v * 8 * c.stride);
        c.maxH = maxH;
        c.maxV = maxV;
      }

      const reader = new BitReader(bytes, segEnd);
      const coeffs = new Int32Array(64);
      const spatial = new Uint8Array(64);
      let mcuCount = 0;

      for (let my = 0; my < mcuRows; my++) {
        for (let mx = 0; mx < mcuCols; mx++) {
          if (restartInterval > 0 && mcuCount > 0 && mcuCount % restartInterval === 0) {
            if (reader.hitMarker >= 0xd0 && reader.hitMarker <= 0xd7) {
              reader.reset();
            } else {
              reader.reset();
              while (reader.pos < bytes.length && bytes[reader.pos] !== 0xff) reader.pos++;
              while (reader.pos < bytes.length && bytes[reader.pos] === 0xff) reader.pos++;
              if (reader.pos < bytes.length && bytes[reader.pos] >= 0xd0 && bytes[reader.pos] <= 0xd7) reader.pos++;
            }
            for (const c of scanComps) c.pred = 0;
          }

          for (const c of scanComps) {
            const qt = quantTables[c.qId];
            const dcHuff = dcTables[c.dcId];
            const acHuff = acTables[c.acId];
            if (!qt || !dcHuff || !acHuff) {
              throw new Error("JPEG scan references missing quantisation or Huffman table");
            }
            for (let vy = 0; vy < c.v; vy++) {
              for (let hx = 0; hx < c.h; hx++) {
                coeffs.fill(0);
                const dcLen = reader.decodeSymbol(dcHuff);
                const diff = reader.receiveExtend(dcLen);
                c.pred += diff;
                coeffs[0] = c.pred * qt[0];

                let k = 1;
                while (k < 64) {
                  const rs = reader.decodeSymbol(acHuff);
                  const r = rs >> 4;
                  const s = rs & 0x0f;
                  if (s === 0) {
                    if (r === 15) {
                      k += 16;
                      continue;
                    }
                    break;
                  }
                  k += r;
                  if (k < 64) {
                    coeffs[ZIGZAG[k]] = reader.receiveExtend(s) * qt[ZIGZAG[k]];
                    k++;
                  }
                }

                idct8x8(coeffs, spatial);
                const bx = (mx * c.h + hx) * 8;
                const by = (my * c.v + vy) * 8;
                for (let py = 0; py < 8; py++) {
                  const dstOff = (by + py) * c.stride + bx;
                  const srcOff = py * 8;
                  for (let px = 0; px < 8; px++) c.plane[dstOff + px] = spatial[srcOff + px];
                }
              }
            }
          }
          mcuCount++;
        }
      }
      break;
    }

    pos = segEnd;
  }

  if (!width || !height || components.length === 0 || !components[0].plane) {
    throw new Error("Unsupported or incomplete JPEG stream");
  }

  const out = new Uint8Array(width * height * 4);
  if (components.length === 1) {
    const c0 = components[0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const lum = c0.plane[y * c0.stride + x];
        const o = (y * width + x) * 4;
        out[o] = lum;
        out[o + 1] = lum;
        out[o + 2] = lum;
        out[o + 3] = 255;
      }
    }
  } else {
    const cy = components[0], cb = components[1], cr = components[2];
    for (let y = 0; y < height; y++) {
      const yy = ((y * cy.v) / cy.maxV) | 0;
      const cby = ((y * cb.v) / cb.maxV) | 0;
      const cry = ((y * cr.v) / cr.maxV) | 0;
      for (let x = 0; x < width; x++) {
        const yx = ((x * cy.h) / cy.maxH) | 0;
        const cbx = ((x * cb.h) / cb.maxH) | 0;
        const crx = ((x * cr.h) / cr.maxH) | 0;
        const Y = cy.plane[yy * cy.stride + yx];
        const Cb = cb.plane[cby * cb.stride + cbx] - 128;
        const Cr = cr.plane[cry * cr.stride + crx] - 128;
        let r = Math.round(Y + 1.402 * Cr);
        let g = Math.round(Y - 0.344136 * Cb - 0.714136 * Cr);
        let b = Math.round(Y + 1.772 * Cb);
        const o = (y * width + x) * 4;
        out[o] = r < 0 ? 0 : r > 255 ? 255 : r;
        out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
        out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
        out[o + 3] = 255;
      }
    }
  }

  return { width, height, data: out };
}

// Minimal baseline 4:4:4 JPEG encoder used for unit-testing renamed-JPEG QA rules without Python PIL.
const STD_DC_LENS = new Uint8Array([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
const STD_DC_SYMS = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
const STD_AC_LENS = new Uint8Array([0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d]);
const STD_AC_SYMS = new Uint8Array([
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

function buildEncodeTable(lengths, symbols) {
  const codes = new Uint16Array(256);
  const sizes = new Uint8Array(256);
  let code = 0, idx = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < lengths[len - 1]; i++) {
      const sym = symbols[idx++];
      codes[sym] = code++;
      sizes[sym] = len;
    }
    code <<= 1;
  }
  return { codes, sizes };
}

function fdct8x8(block, out) {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += block[y * 8 + x] * COS_TABLE[x * 8 + u];
      tmp[y * 8 + u] = s;
    }
  }
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS_TABLE[y * 8 + v];
      out[ZIGZAG.indexOf(v * 8 + u)] = Math.round(s / 4); // quant = 4 everywhere (near-lossless)
    }
  }
}

export function encodeJpeg(width, height, rgba) {
  const dcEnc = buildEncodeTable(STD_DC_LENS, STD_DC_SYMS);
  const acEnc = buildEncodeTable(STD_AC_LENS, STD_AC_SYMS);
  const out = [0xff, 0xd8];

  // DQT (table 0, all 4s)
  out.push(0xff, 0xdb, 0x00, 67, 0x00);
  for (let i = 0; i < 64; i++) out.push(4);

  // SOF0 (3 components, 1x1 4:4:4)
  out.push(
    0xff, 0xc0, 0x00, 17, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    3,
    1, 0x11, 0,
    2, 0x11, 0,
    3, 0x11, 0,
  );

  // DHT (DC 0 + AC 0)
  const dhtLen = 2 + 1 + 16 + STD_DC_SYMS.length + 1 + 16 + STD_AC_SYMS.length;
  out.push(0xff, 0xc4, (dhtLen >> 8) & 0xff, dhtLen & 0xff, 0x00, ...STD_DC_LENS, ...STD_DC_SYMS, 0x10, ...STD_AC_LENS, ...STD_AC_SYMS);

  // SOS
  out.push(0xff, 0xda, 0x00, 12, 3, 1, 0x00, 2, 0x00, 3, 0x00, 0x00, 63, 0x00);

  let bitBuf = 0, bitCount = 0;
  const emitBits = (val, n) => {
    for (let i = n - 1; i >= 0; i--) {
      bitBuf = (bitBuf << 1) | ((val >> i) & 1);
      if (++bitCount === 8) {
        out.push(bitBuf);
        if (bitBuf === 0xff) out.push(0x00);
        bitBuf = 0;
        bitCount = 0;
      }
    }
  };
  const magBits = (v) => {
    let a = Math.abs(v), n = 0;
    while (a > 0) { a >>= 1; n++; }
    return { n, bits: v < 0 ? v + (1 << n) - 1 : v };
  };

  const preds = [0, 0, 0];
  const block = new Float64Array(64);
  const zz = new Int32Array(64);
  const mcuCols = Math.ceil(width / 8);
  const mcuRows = Math.ceil(height / 8);

  for (let my = 0; my < mcuRows; my++) {
    for (let mx = 0; mx < mcuCols; mx++) {
      for (let c = 0; c < 3; c++) {
        for (let py = 0; py < 8; py++) {
          const sy = Math.min(height - 1, my * 8 + py);
          for (let px = 0; px < 8; px++) {
            const sx = Math.min(width - 1, mx * 8 + px);
            const o = (sy * width + sx) * 4;
            const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
            let v;
            if (c === 0) v = 0.299 * r + 0.587 * g + 0.114 * b;
            else if (c === 1) v = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
            else v = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
            block[py * 8 + px] = v - 128;
          }
        }
        fdct8x8(block, zz);
        const diff = zz[0] - preds[c];
        preds[c] = zz[0];
        const dc = magBits(diff);
        emitBits(dcEnc.codes[dc.n], dcEnc.sizes[dc.n]);
        if (dc.n > 0) emitBits(dc.bits, dc.n);

        let zeroRun = 0;
        for (let k = 1; k < 64; k++) {
          if (zz[k] === 0) {
            zeroRun++;
          } else {
            while (zeroRun >= 16) {
              emitBits(acEnc.codes[0xf0], acEnc.sizes[0xf0]);
              zeroRun -= 16;
            }
            const ac = magBits(zz[k]);
            const sym = (zeroRun << 4) | ac.n;
            emitBits(acEnc.codes[sym], acEnc.sizes[sym]);
            emitBits(ac.bits, ac.n);
            zeroRun = 0;
          }
        }
        if (zeroRun > 0) emitBits(acEnc.codes[0x00], acEnc.sizes[0x00]);
      }
    }
  }
  if (bitCount > 0) emitBits((1 << (8 - bitCount)) - 1, 8 - bitCount);
  out.push(0xff, 0xd9);
  return new Uint8Array(out);
}
