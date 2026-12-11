// Per-frame subject measurements for QA & packer (Browser, Web Worker & Node).
// Exact 1-to-1 port of tools/sprite_pipeline/image_ops.py.

import { ChromaKeyError, keyImage } from "./chroma.js";
import { decodeImage, detectImageFormat, getImageDimensions } from "./png.js";
import { premultipliedBoxThumbnail } from "./resample.js";

export const OPAQUE_ALPHA = 128;
export const THUMBNAIL_PX = 64;
export const EDGE_MARGIN_PX = 2;
export const HISTOGRAM_LEVELS = 4;
export const COLOUR_FAMILIES = [
  "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink", "black", "grey", "white",
];
const HUE_EDGES = [15, 45, 70, 160, 200, 260, 290, 345];

export { detectImageFormat as imageFormat, getImageDimensions as getDimensions };

export function edgeContact(subjectMask, width, height, margin = EDGE_MARGIN_PX) {
  const sides = [];
  const topH = Math.min(margin, height);
  let hit = false;
  for (let y = 0; y < topH && !hit; y++) {
    const r = y * width;
    for (let x = 0; x < width; x++) if (subjectMask[r + x]) { hit = true; break; }
  }
  if (hit) sides.push("top");

  hit = false;
  for (let y = Math.max(0, height - margin); y < height && !hit; y++) {
    const r = y * width;
    for (let x = 0; x < width; x++) if (subjectMask[r + x]) { hit = true; break; }
  }
  if (hit) sides.push("bottom");

  hit = false;
  const leftW = Math.min(margin, width);
  for (let y = 0; y < height && !hit; y++) {
    const r = y * width;
    for (let x = 0; x < leftW; x++) if (subjectMask[r + x]) { hit = true; break; }
  }
  if (hit) sides.push("left");

  hit = false;
  for (let y = 0; y < height && !hit; y++) {
    const r = y * width;
    for (let x = Math.max(0, width - margin); x < width; x++) if (subjectMask[r + x]) { hit = true; break; }
  }
  if (hit) sides.push("right");

  return sides;
}

export function frameDifference(a, b) {
  let area = 0;
  let diffSum = 0;
  for (let i = 0; i < a.length; i += 4) {
    area += Math.max(a[i + 3], b[i + 3]);
    diffSum +=
      Math.abs(a[i] - b[i]) +
      Math.abs(a[i + 1] - b[i + 1]) +
      Math.abs(a[i + 2] - b[i + 2]) +
      Math.abs(a[i + 3] - b[i + 3]);
  }
  if (area <= 0) return 0.0;
  return diffSum / (4 * area);
}

export function colourHistogram(rgbPixels, pixelCount, levels = HISTOGRAM_LEVELS) {
  const binCount = levels * levels * levels;
  const counts = new Float64Array(binCount);
  if (pixelCount === 0) return counts;
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 3;
    const br = Math.floor((rgbPixels[o] * levels) / 256);
    const bg = Math.floor((rgbPixels[o + 1] * levels) / 256);
    const bb = Math.floor((rgbPixels[o + 2] * levels) / 256);
    counts[(br * levels + bg) * levels + bb]++;
  }
  const inv = 1 / Math.max(pixelCount, 1);
  for (let i = 0; i < binCount; i++) counts[i] *= inv;
  return counts;
}

export function histogramOverlap(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.min(a[i], b[i]);
  return sum;
}

export function colourFamilyShares(rgbPixels, pixelCount) {
  const shares = new Float64Array(COLOUR_FAMILIES.length);
  if (pixelCount === 0) return shares;
  const iWhite = COLOUR_FAMILIES.indexOf("white");
  const iGrey = COLOUR_FAMILIES.indexOf("grey");
  const iBlack = COLOUR_FAMILIES.indexOf("black");

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 3;
    const r = rgbPixels[o] / 255;
    const g = rgbPixels[o + 1] / 255;
    const b = rgbPixels[o + 2] / 255;
    const high = Math.max(r, g, b);
    const low = Math.min(r, g, b);
    const spread = high - low;
    const sat = spread / Math.max(high, 1e-6);

    let fam;
    if (high < 0.2) {
      fam = iBlack;
    } else if (sat < 0.25) {
      fam = high >= 0.75 ? iWhite : iGrey;
    } else {
      let hue = 0;
      if (spread > 0) {
        if (high === r) hue = (((g - b) / spread) % 6 + 6) % 6;
        else if (high === g) hue = (b - r) / spread + 2;
        else hue = (r - g) / spread + 4;
      }
      const deg = hue * 60;
      let idx = 0;
      while (idx < HUE_EDGES.length && deg >= HUE_EDGES[idx]) idx++;
      fam = idx % HUE_EDGES.length;
    }
    shares[fam]++;
  }

  for (let i = 0; i < shares.length; i++) shares[i] /= pixelCount;
  return shares;
}

export function centroidDrift(a, b, frameSize, threshold = 0.05) {
  const driftPx = Math.hypot(a[0] - b[0], a[1] - b[1]);
  const driftRatio = driftPx / frameSize;
  const ok = driftRatio <= threshold;
  return {
    pass: ok,
    drift_px: Number(driftPx.toFixed(1)),
    drift_ratio: Number(driftRatio.toFixed(4)),
    detail: ok ? "OK" : `Centroid drift ${driftPx.toFixed(1)}px (${(driftRatio * 100).toFixed(1)}% of frame)`,
  };
}

/**
 * Key an already-decoded RGBA `{ width, height, data }` and compute all QA metrics.
 */
export function analyseFrameRgba(image) {
  const { width, height } = image;
  let keyed;
  let key = null;
  try {
    const res = keyImage(image);
    keyed = res.image;
    key = res.key;
  } catch (err) {
    if (err instanceof ChromaKeyError) {
      return {
        width,
        height,
        coverage: 0.0,
        centroid: null,
        key: null,
        key_error: err.message,
        bbox: null,
        edge_sides: [],
        thumbnail: null,
        histogram: null,
        colour_families: null,
      };
    }
    throw err;
  }

  const total = width * height;
  const subject = new Uint8Array(total);
  let subjCount = 0;
  let sumX = 0, sumY = 0;
  let minX = width, minY = height, maxX = -1, maxY = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (keyed.data[idx * 4 + 3] >= OPAQUE_ALPHA) {
        subject[idx] = 1;
        subjCount++;
        sumX += x;
        sumY += y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const coverage = total > 0 ? subjCount / total : 0;
  const centroid = subjCount > 0 ? [sumX / subjCount, sumY / subjCount] : null;
  const bbox = subjCount > 0 ? [minX, minY, maxX + 1, maxY + 1] : null;
  const keyRgb = key === null ? null : [Math.round(key[0]), Math.round(key[1]), Math.round(key[2])];

  const subjectPixels = new Uint8Array(subjCount * 3);
  let p = 0;
  for (let i = 0; i < total; i++) {
    if (subject[i]) {
      const o = i * 4;
      subjectPixels[p++] = keyed.data[o];
      subjectPixels[p++] = keyed.data[o + 1];
      subjectPixels[p++] = keyed.data[o + 2];
    }
  }

  return {
    width,
    height,
    coverage,
    centroid,
    key: keyRgb,
    key_error: null,
    bbox,
    edge_sides: edgeContact(subject, width, height),
    thumbnail: premultipliedBoxThumbnail(keyed.data, width, height, THUMBNAIL_PX),
    histogram: colourHistogram(subjectPixels, subjCount),
    colour_families: colourFamilyShares(subjectPixels, subjCount),
  };
}

/**
 * Decode raw image file bytes (PNG or renamed JPEG) and measure the keyed subject.
 * Returns `null` when unreadable.
 */
export async function analyseFrameBytes(bytes) {
  try {
    const decoded = await decodeImage(bytes);
    return analyseFrameRgba(decoded);
  } catch {
    return null;
  }
}
