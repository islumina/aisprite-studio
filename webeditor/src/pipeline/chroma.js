// Chroma-key removal & native 4-channel RGBA alpha sanitisation (Browser, Web Worker & Node).
// Exact 1-to-1 port of tools/sprite_pipeline/chroma.py operating on raw TypedArrays.

export const KEY_DISTANCE = 96.0;
export const EDGE_BAND_PX = 3;
export const GLOW_MIN_MIX = 0.15;
export const GLOW_MAX_PX = 96;
export const MIN_BORDER_SHARE = 0.5;
export const MIN_TRANSPARENT_BORDER_SHARE = 0.10;
export const MIN_KEY_SATURATION = 64.0;
export const TRANSPARENT_ALPHA = 8;
export const MIN_ALPHA = TRANSPARENT_ALPHA / 255;
export const MIN_SUBJECT_KEY_DISTANCE = 64.0;

export class ChromaKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = "ChromaKeyError";
  }
}

export function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (idx - lo) * (sorted[hi] - sorted[lo]);
}

/**
 * Collect the outermost ring of pixels from an RGBA or RGB buffer (`channels` = 4 or 3).
 * Matches `np.concatenate([array[0], array[-1], array[1:-1, 0], array[1:-1, -1]])`.
 */
export function borderPixels(data, width, height, channels = 4) {
  const count = height <= 1 ? width : 2 * width + 2 * Math.max(0, height - 2);
  const out = new Uint8Array(count * channels);
  let dst = 0;
  const copyPx = (x, y) => {
    const s = (y * width + x) * channels;
    for (let c = 0; c < channels; c++) out[dst++] = data[s + c];
  };
  for (let x = 0; x < width; x++) copyPx(x, 0);
  if (height > 1) {
    for (let x = 0; x < width; x++) copyPx(x, height - 1);
    for (let y = 1; y < height - 1; y++) copyPx(0, y);
    if (width > 1) {
      for (let y = 1; y < height - 1; y++) copyPx(width - 1, y);
    }
  }
  return { data: out, count, channels };
}

/**
 * True when >= 10% of border pixels already carry real alpha transparency (`alpha <= 8`).
 */
export function hasTransparentBackground(image) {
  const { data, width, height } = image;
  const border = borderPixels(data, width, height, 4);
  if (border.count === 0) return false;
  let transparent = 0;
  for (let i = 0; i < border.count; i++) {
    if (border.data[i * 4 + 3] <= TRANSPARENT_ALPHA) transparent++;
  }
  return transparent / border.count >= MIN_TRANSPARENT_BORDER_SHARE;
}

/**
 * Snap near-zero alpha (`<= 8`) to 0 and zero hidden RGB channels in transparent pixels.
 */
export function sanitizeAlpha(image) {
  const { width, height, data } = image;
  const out = new Uint8Array(data);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] <= TRANSPARENT_ALPHA) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
    }
  }
  return { width, height, data: out };
}

function edgeScanlineFlips(data, width, length, getOffset, channels, mid, band) {
  const nonzero = [];
  for (let i = 0; i < length; i++) {
    const off = getOffset(i) * channels;
    const r = data[off], g = data[off + 1], b = data[off + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC - minC >= 24) continue;
    const luma = (r + g + b) / 3;
    if (luma >= mid + band) nonzero.push(1);
    else if (luma <= mid - band) nonzero.push(-1);
  }
  let flips = 0;
  for (let i = 1; i < nonzero.length; i++) {
    if (nonzero[i] !== nonzero[i - 1]) flips++;
  }
  return flips;
}

/**
 * True when an opaque border looks like a drawn grey/white or dark-mode checkerboard.
 */
export function hasCheckerboardBackground(image, channels = 4) {
  const { data, width, height } = image;
  const border = borderPixels(data, width, height, channels);
  if (border.count < 16) return false;

  const achromaticLuma = [];
  for (let i = 0; i < border.count; i++) {
    const off = i * channels;
    const r = border.data[off], g = border.data[off + 1], b = border.data[off + 2];
    if (Math.max(r, g, b) - Math.min(r, g, b) < 24) {
      achromaticLuma.push((r + g + b) / 3);
    }
  }
  if (achromaticLuma.length / border.count < 0.75) return false;

  const low = percentile(achromaticLuma, 15);
  const high = percentile(achromaticLuma, 85);
  const contrast = high - low;
  if (contrast < 18.0) return false;

  const mid = 0.5 * (low + high);
  const band = Math.max(6.0, 0.2 * contrast);
  let outsideDeadband = 0;
  for (let i = 0; i < achromaticLuma.length; i++) {
    if (Math.abs(achromaticLuma[i] - mid) >= band) outsideDeadband++;
  }
  if (outsideDeadband / achromaticLuma.length < 0.50) return false;

  const edges = [
    edgeScanlineFlips(data, width, width, (x) => x, channels, mid, band),
    edgeScanlineFlips(data, width, width, (x) => (height - 1) * width + x, channels, mid, band),
    edgeScanlineFlips(data, width, height, (y) => y * width, channels, mid, band),
    edgeScanlineFlips(data, width, height, (y) => y * width + (width - 1), channels, mid, band),
  ];

  let totalFlips = 0;
  let maxEdgeFlips = 0;
  let alternatingEdges = 0;
  for (const flips of edges) {
    totalFlips += flips;
    if (flips > maxEdgeFlips) maxEdgeFlips = flips;
    if (flips >= 2) alternatingEdges++;
  }
  return totalFlips >= 8 && maxEdgeFlips >= 3 && alternatingEdges >= 2;
}

export function keyChannels(key) {
  const maxVal = Math.max(key[0], key[1], key[2]);
  const threshold = maxVal * 0.5;
  return [key[0] >= threshold, key[1] >= threshold, key[2] >= threshold];
}

export function keyFamily(key) {
  const [r, g, b] = keyChannels(key);
  if (!r && g && !b) return "green";
  if (!r && !g && b) return "blue";
  if (r && !g && b) return "magenta";
  return "other";
}

/**
 * Measure the background key colour `[r, g, b]` (`Float32Array(3)`) from the border.
 */
export function measureKey(image, channels = 4) {
  if (hasCheckerboardBackground(image, channels)) {
    throw new ChromaKeyError("border looks like a drawn checkerboard, not real alpha transparency");
  }
  const border = borderPixels(image.data, image.width, image.height, channels);
  const counts = new Int32Array(4096);
  const codes = new Int32Array(border.count);
  let bestBin = 0;
  let bestCount = -1;

  for (let i = 0; i < border.count; i++) {
    const off = i * channels;
    const code = ((border.data[off] >> 4) << 8) | ((border.data[off + 1] >> 4) << 4) | (border.data[off + 2] >> 4);
    codes[i] = code;
    const c = ++counts[code];
    if (c > bestCount || (c === bestCount && code < bestBin)) {
      bestCount = c;
      bestBin = code;
    }
  }

  let cr = 0, cg = 0, cb = 0, cn = 0;
  for (let i = 0; i < border.count; i++) {
    if (codes[i] === bestBin) {
      const off = i * channels;
      cr += border.data[off];
      cg += border.data[off + 1];
      cb += border.data[off + 2];
      cn++;
    }
  }
  cr /= cn; cg /= cn; cb /= cn;

  const halfKeySq = (KEY_DISTANCE / 2) * (KEY_DISTANCE / 2);
  const nearR = [], nearG = [], nearB = [];
  for (let i = 0; i < border.count; i++) {
    const off = i * channels;
    const dr = border.data[off] - cr;
    const dg = border.data[off + 1] - cg;
    const db = border.data[off + 2] - cb;
    if (dr * dr + dg * dg + db * db < halfKeySq) {
      nearR.push(border.data[off]);
      nearG.push(border.data[off + 1]);
      nearB.push(border.data[off + 2]);
    }
  }

  const share = nearR.length / border.count;
  if (share < MIN_BORDER_SHARE) {
    throw new ChromaKeyError(`border is not a solid background (${Math.round(share * 100)}% of border pixels share one colour)`);
  }

  const key = new Float32Array([
    percentile(nearR, 50),
    percentile(nearG, 50),
    percentile(nearB, 50),
  ]);
  const spread = Math.max(key[0], key[1], key[2]) - Math.min(key[0], key[1], key[2]);
  if (spread < MIN_KEY_SATURATION) {
    const rgbText = `${Math.round(key[0])},${Math.round(key[1])},${Math.round(key[2])}`;
    throw new ChromaKeyError(`border colour (${rgbText}) is not a chroma key`);
  }
  return key;
}

export function analyseKey(image, key, channels = 4) {
  const { width, height, data } = image;
  const total = width * height;
  const background = new Uint8Array(total);
  const mix = new Float32Array(total);
  const ch = keyChannels(key);
  let posCount = 0, negCount = 0, keyPos = 0, keyNeg = 0;
  for (let c = 0; c < 3; c++) {
    if (ch[c]) { keyPos += key[c]; posCount++; }
    else { keyNeg += key[c]; negCount++; }
  }
  const keyTint = (posCount ? keyPos / posCount : 0) - (negCount ? keyNeg / negCount : 0);
  const keyDistSq = KEY_DISTANCE * KEY_DISTANCE;

  for (let i = 0; i < total; i++) {
    const off = i * channels;
    const r = data[off], g = data[off + 1], b = data[off + 2];
    const dr = r - key[0], dg = g - key[1], db = b - key[2];
    if (dr * dr + dg * dg + db * db < keyDistSq) background[i] = 1;

    let pSum = 0, nSum = 0;
    if (ch[0]) pSum += r; else nSum += r;
    if (ch[1]) pSum += g; else nSum += g;
    if (ch[2]) pSum += b; else nSum += b;
    const tint = (posCount ? pSum / posCount : 0) - (negCount ? nSum / negCount : 0);
    const m = keyTint !== 0 ? tint / keyTint : 0;
    mix[i] = m <= 0 ? 0 : m >= 1 ? 1 : m;
  }

  return { width, height, key, background, mix };
}

function grow4(mask, width, height, steps, within = null) {
  let grown = new Uint8Array(mask);
  let step = new Uint8Array(width * height);
  for (let iter = 0; iter < steps; iter++) {
    step.set(grown);
    let changed = false;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        if (step[idx]) continue;
        if (within && !within[idx]) continue;
        if (
          (y > 0 && grown[idx - width]) ||
          (y + 1 < height && grown[idx + width]) ||
          (x > 0 && grown[idx - 1]) ||
          (x + 1 < width && grown[idx + 1])
        ) {
          step[idx] = 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
    const tmp = grown;
    grown = step;
    step = tmp;
  }
  return grown;
}

export function subjectEdge(background, width, height, bandWidth = 1) {
  const pw = width + 2;
  const ph = height + 2;
  const padded = new Uint8Array(pw * ph);
  padded.fill(1);
  for (let y = 0; y < height; y++) {
    const srcOff = y * width;
    const dstOff = (y + 1) * pw + 1;
    for (let x = 0; x < width; x++) padded[dstOff + x] = background[srcOff + x];
  }
  const grown = grow4(padded, pw, ph, bandWidth);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const srcOff = (y + 1) * pw + 1;
    const dstOff = y * width;
    for (let x = 0; x < width; x++) {
      out[dstOff + x] = grown[srcOff + x] && !background[dstOff + x] ? 1 : 0;
    }
  }
  return out;
}

export function unmixBand(analysis) {
  const { width, height, background, mix } = analysis;
  const total = width * height;
  const within = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (background[i] || mix[i] >= GLOW_MIN_MIX) within[i] = 1;
  }
  const glow = grow4(background, width, height, GLOW_MAX_PX, within);
  const edge = subjectEdge(background, width, height, EDGE_BAND_PX);
  const out = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if ((edge[i] || glow[i]) && !background[i]) out[i] = 1;
  }
  return out;
}

/**
 * Frontier-bounded 4-connected nearest-interior colour propagation.
 * Exact port of `chroma.py:_nearest_colour`.
 */
export function _nearestColour(data, width, height, channels, sourceMask, targetMask) {
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (targetMask[row + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const fullColour = new Float32Array(width * height * 3);
  const fullFound = new Uint8Array(width * height);
  if (maxX < 0) return { colour: fullColour, found: fullFound };

  const x0 = Math.max(minX - 1, 0);
  const y0 = Math.max(minY - 1, 0);
  const x1 = Math.min(maxX + 2, width);
  const y1 = Math.min(maxY + 2, height);
  const bw = x1 - x0;
  const bh = y1 - y0;
  const bTotal = bw * bh;

  const want = new Uint8Array(bTotal);
  const have = new Uint8Array(bTotal);
  const colour = new Float32Array(bTotal * 3);

  for (let by = 0; by < bh; by++) {
    const sy = y0 + by;
    for (let bx = 0; bx < bw; bx++) {
      const sx = x0 + bx;
      const sIdx = sy * width + sx;
      const bIdx = by * bw + bx;
      want[bIdx] = targetMask[sIdx];
      if (sourceMask[sIdx]) {
        have[bIdx] = 1;
        const sOff = sIdx * channels;
        const cOff = bIdx * 3;
        colour[cOff] = data[sOff];
        colour[cOff + 1] = data[sOff + 1];
        colour[cOff + 2] = data[sOff + 2];
      }
    }
  }

  const newlyIndices = new Int32Array(bTotal);
  const newlyR = new Float32Array(bTotal);
  const newlyG = new Float32Array(bTotal);
  const newlyB = new Float32Array(bTotal);

  let ry0 = 0, ry1 = bh, rx0 = 0, rx1 = bw;
  const maxSteps = GLOW_MAX_PX + EDGE_BAND_PX;

  for (let step = 0; step < maxSteps; step++) {
    let newlyCount = 0;
    let nMinX = bw, nMinY = bh, nMaxX = -1, nMaxY = -1;

    for (let by = ry0; by < ry1; by++) {
      const row = by * bw;
      for (let bx = rx0; bx < rx1; bx++) {
        const idx = row + bx;
        if (!want[idx] || have[idx]) continue;

        let count = 0, tr = 0, tg = 0, tb = 0;
        if (by > 0 && have[idx - bw]) {
          const c = (idx - bw) * 3;
          tr += colour[c]; tg += colour[c + 1]; tb += colour[c + 2]; count++;
        }
        if (by + 1 < bh && have[idx + bw]) {
          const c = (idx + bw) * 3;
          tr += colour[c]; tg += colour[c + 1]; tb += colour[c + 2]; count++;
        }
        if (bx > 0 && have[idx - 1]) {
          const c = (idx - 1) * 3;
          tr += colour[c]; tg += colour[c + 1]; tb += colour[c + 2]; count++;
        }
        if (bx + 1 < bw && have[idx + 1]) {
          const c = (idx + 1) * 3;
          tr += colour[c]; tg += colour[c + 1]; tb += colour[c + 2]; count++;
        }

        if (count > 0) {
          newlyIndices[newlyCount] = idx;
          newlyR[newlyCount] = tr / count;
          newlyG[newlyCount] = tg / count;
          newlyB[newlyCount] = tb / count;
          newlyCount++;
          if (bx < nMinX) nMinX = bx;
          if (bx > nMaxX) nMaxX = bx;
          if (by < nMinY) nMinY = by;
          if (by > nMaxY) nMaxY = by;
        }
      }
    }

    if (newlyCount === 0) break;

    for (let i = 0; i < newlyCount; i++) {
      const idx = newlyIndices[i];
      have[idx] = 1;
      const c = idx * 3;
      colour[c] = newlyR[i];
      colour[c + 1] = newlyG[i];
      colour[c + 2] = newlyB[i];
    }

    ry0 = Math.max(nMinY - 2, 0);
    ry1 = Math.min(nMaxY + 3, bh);
    rx0 = Math.max(nMinX - 2, 0);
    rx1 = Math.min(nMaxX + 3, bw);
  }

  for (let by = 0; by < bh; by++) {
    const sy = y0 + by;
    for (let bx = 0; bx < bw; bx++) {
      const sx = x0 + bx;
      const sIdx = sy * width + sx;
      const bIdx = by * bw + bx;
      if (have[bIdx] && want[bIdx]) fullFound[sIdx] = 1;
      const cSrc = bIdx * 3;
      const cDst = sIdx * 3;
      fullColour[cDst] = colour[cSrc];
      fullColour[cDst + 1] = colour[cSrc + 1];
      fullColour[cDst + 2] = colour[cSrc + 2];
    }
  }

  return { colour: fullColour, found: fullFound };
}

export function removeKey(image, analysis) {
  const { width, height, data } = image;
  const total = width * height;
  const band = unmixBand(analysis);
  let hasBand = false;
  for (let i = 0; i < total; i++) {
    if (band[i]) { hasBand = true; break; }
  }

  const out = new Uint8Array(total * 4);
  const { key, background, mix } = analysis;

  let propagated = null;
  if (hasBand) {
    const interior = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (!band[i] && !background[i]) interior[i] = 1;
    }
    propagated = _nearestColour(data, width, height, 4, interior, band);
  }

  const minDistSq = MIN_SUBJECT_KEY_DISTANCE * MIN_SUBJECT_KEY_DISTANCE;
  const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    if (background[i]) {
      out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
      continue;
    }

    let r = data[o], g = data[o + 1], b = data[o + 2];
    let alpha = data[o + 3] / 255;

    if (band[i] && propagated) {
      let k = mix[i];
      if (propagated.found[i]) {
        const c = i * 3;
        const sr = propagated.colour[c], sg = propagated.colour[c + 1], sb = propagated.colour[c + 2];
        const tkr = key[0] - sr, tkg = key[1] - sg, tkb = key[2] - sb;
        const lenSq = tkr * tkr + tkg * tkg + tkb * tkb;
        if (lenSq >= minDistSq) {
          const proj = ((r - sr) * tkr + (g - sg) * tkg + (b - sb) * tkb) / Math.max(lenSq, 1.0);
          k = proj;
        }
      }
      if (k < 0) k = 0;
      else if (k > 1) k = 1;

      const denom = Math.max(1 - k, 1e-3);
      r = (r - k * key[0]) / denom;
      g = (g - k * key[1]) / denom;
      b = (b - k * key[2]) / denom;
      alpha *= 1 - k;
    }

    if (alpha <= MIN_ALPHA) {
      out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
    } else {
      const aByte = clampByte(alpha * 255);
      if (aByte <= TRANSPARENT_ALPHA) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
      } else {
        out[o] = clampByte(r);
        out[o + 1] = clampByte(g);
        out[o + 2] = clampByte(b);
        out[o + 3] = aByte;
      }
    }
  }

  return { width, height, data: out };
}

/**
 * Key one RGBA image `{ width, height, data }` — returns `{ image, key }` where `key` is `null`
 * for native/pre-keyed transparent frames or `Float32Array([r, g, b])` for chroma-keyed frames.
 */
export function keyImage(image) {
  if (hasTransparentBackground(image)) {
    return { image: sanitizeAlpha(image), key: null };
  }
  const key = measureKey(image, 4);
  const analysis = analyseKey(image, key, 4);
  return { image: removeKey(image, analysis), key };
}
