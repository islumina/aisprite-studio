// Separable premultiplied-alpha Lanczos-3 & Box resampling on raw TypedArrays.
// Matches PIL's `image.convert("RGBa").resize(size, Image.LANCZOS).convert("RGBA")`
// and `Image.BOX` thumbnail downsampling identically across Browser Workers and Node.

const LANCZOS_A = 3;

function sinc(x) {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

function lanczos3(x) {
  const ax = Math.abs(x);
  if (ax >= LANCZOS_A) return 0;
  return sinc(ax) * sinc(ax / LANCZOS_A);
}

function buildAxisWeights(inSize, outSize) {
  const scale = inSize / outSize;
  const filterScale = Math.max(1, scale);
  const support = LANCZOS_A * filterScale;
  const maxTaps = Math.ceil(support * 2) + 2;
  const starts = new Int32Array(outSize);
  const counts = new Int32Array(outSize);
  const weights = new Float32Array(outSize * maxTaps);

  for (let out = 0; out < outSize; out++) {
    const center = (out + 0.5) * scale - 0.5;
    const left = Math.max(0, Math.ceil(center - support));
    const right = Math.min(inSize - 1, Math.floor(center + support));
    const count = Math.max(1, right - left + 1);
    const start = Math.min(inSize - 1, Math.max(0, left));
    starts[out] = start;
    counts[out] = count;
    const base = out * maxTaps;
    let sum = 0;
    if (right < left) {
      weights[base] = 1;
      counts[out] = 1;
      continue;
    }
    for (let i = 0; i < count; i++) {
      const w = lanczos3((start + i - center) / filterScale);
      weights[base + i] = w;
      sum += w;
    }
    if (sum !== 0) {
      for (let i = 0; i < count; i++) weights[base + i] /= sum;
    } else {
      weights[base] = 1;
      counts[out] = 1;
    }
  }
  return { starts, counts, weights, maxTaps };
}

/**
 * Resize an unpremultiplied 8-bit RGBA image `{ width, height, data }` to `dstW x dstH`
 * using separable Lanczos-3 in premultiplied RGBA space (preventing dark/coloured fringes).
 */
export function resizeLanczosPremultiplied(image, dstW, dstH) {
  const { width: srcW, height: srcH, data: src } = image;
  if (srcW === dstW && srcH === dstH) {
    return { width: dstW, height: dstH, data: new Uint8Array(src) };
  }

  // Pass 0: premultiply source into Float32 [r*a, g*a, b*a, a] in 0..255
  const pre = new Float32Array(srcW * srcH * 4);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3];
    const af = a / 255;
    pre[i] = src[i] * af;
    pre[i + 1] = src[i + 1] * af;
    pre[i + 2] = src[i + 2] * af;
    pre[i + 3] = a;
  }

  // Pass 1: horizontal srcW -> dstW
  const hWeights = buildAxisWeights(srcW, dstW);
  const mid = new Float32Array(dstW * srcH * 4);
  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      const start = hWeights.starts[x];
      const count = hWeights.counts[x];
      const wBase = x * hWeights.maxTaps;
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < count; k++) {
        const w = hWeights.weights[wBase + k];
        const s = srcRow + (start + k) * 4;
        r += pre[s] * w;
        g += pre[s + 1] * w;
        b += pre[s + 2] * w;
        a += pre[s + 3] * w;
      }
      const d = dstRow + x * 4;
      mid[d] = r;
      mid[d + 1] = g;
      mid[d + 2] = b;
      mid[d + 3] = a;
    }
  }

  // Pass 2: vertical srcH -> dstH and unpremultiply back to uint8 RGBA
  const vWeights = buildAxisWeights(srcH, dstH);
  const out = new Uint8Array(dstW * dstH * 4);
  const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

  for (let y = 0; y < dstH; y++) {
    const start = vWeights.starts[y];
    const count = vWeights.counts[y];
    const wBase = y * vWeights.maxTaps;
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      const col = x * 4;
      for (let k = 0; k < count; k++) {
        const w = vWeights.weights[wBase + k];
        const s = (start + k) * dstW * 4 + col;
        r += mid[s] * w;
        g += mid[s + 1] * w;
        b += mid[s + 2] * w;
        a += mid[s + 3] * w;
      }
      const d = dstRow + col;
      const alphaByte = clampByte(a);
      if (alphaByte === 0) {
        out[d] = out[d + 1] = out[d + 2] = out[d + 3] = 0;
      } else {
        const invA = 255 / Math.max(a, 1e-3);
        out[d] = clampByte(r * invA);
        out[d + 1] = clampByte(g * invA);
        out[d + 2] = clampByte(b * invA);
        out[d + 3] = alphaByte;
      }
    }
  }
  return { width: dstW, height: dstH, data: out };
}

function buildBoxWeights(inSize, outSize) {
  const scale = inSize / outSize;
  const support = Math.max(0.5, 0.5 * scale);
  const maxTaps = Math.ceil(support * 2) + 2;
  const starts = new Int32Array(outSize);
  const counts = new Int32Array(outSize);
  const weights = new Float32Array(outSize * maxTaps);

  for (let out = 0; out < outSize; out++) {
    const lo = out * scale;
    const hi = (out + 1) * scale;
    if (scale >= 1) {
      const start = Math.max(0, Math.floor(lo));
      const end = Math.min(inSize - 1, Math.ceil(hi) - 1);
      const count = Math.max(1, end - start + 1);
      starts[out] = start;
      counts[out] = count;
      const base = out * maxTaps;
      let sum = 0;
      for (let i = 0; i < count; i++) {
        const pxLo = start + i;
        const pxHi = pxLo + 1;
        const overlap = Math.max(0, Math.min(hi, pxHi) - Math.max(lo, pxLo));
        weights[base + i] = overlap;
        sum += overlap;
      }
      if (sum > 0) for (let i = 0; i < count; i++) weights[base + i] /= sum;
      else weights[base] = 1;
    } else {
      const center = (out + 0.5) * scale - 0.5;
      const idx = Math.min(inSize - 1, Math.max(0, Math.round(center)));
      starts[out] = idx;
      counts[out] = 1;
      weights[out * maxTaps] = 1;
    }
  }
  return { starts, counts, weights, maxTaps };
}

/**
 * Box-filtered premultiplied RGBA thumbnail in 0..1 (`Float32Array` of length `size * size * 4`).
 * Matches `image_ops.py:premultiplied_thumbnail` (`Image.BOX`).
 */
export function premultipliedBoxThumbnail(rgba, srcW, srcH, size = 64) {
  const pre = new Float32Array(srcW * srcH * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    pre[i] = (rgba[i] / 255) * a;
    pre[i + 1] = (rgba[i + 1] / 255) * a;
    pre[i + 2] = (rgba[i + 2] / 255) * a;
    pre[i + 3] = a;
  }

  const hW = buildBoxWeights(srcW, size);
  const mid = new Float32Array(size * srcH * 4);
  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const dstRow = y * size * 4;
    for (let x = 0; x < size; x++) {
      const start = hW.starts[x];
      const count = hW.counts[x];
      const base = x * hW.maxTaps;
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < count; k++) {
        const w = hW.weights[base + k];
        const s = srcRow + (start + k) * 4;
        r += pre[s] * w;
        g += pre[s + 1] * w;
        b += pre[s + 2] * w;
        a += pre[s + 3] * w;
      }
      const d = dstRow + x * 4;
      mid[d] = r; mid[d + 1] = g; mid[d + 2] = b; mid[d + 3] = a;
    }
  }

  const vW = buildBoxWeights(srcH, size);
  const out = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const start = vW.starts[y];
    const count = vW.counts[y];
    const base = y * vW.maxTaps;
    const dstRow = y * size * 4;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      const col = x * 4;
      for (let k = 0; k < count; k++) {
        const w = vW.weights[base + k];
        const s = (start + k) * size * 4 + col;
        r += mid[s] * w;
        g += mid[s + 1] * w;
        b += mid[s + 2] * w;
        a += mid[s + 3] * w;
      }
      const d = dstRow + col;
      out[d] = r; out[d + 1] = g; out[d + 2] = b; out[d + 3] = a;
    }
  }
  return out;
}
