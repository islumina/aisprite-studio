// 4K/2K/1K whole-animation row layout, guide renderer & pose extractor (Browser, Worker & Node).
// Exact 1-to-1 port of tools/sprite_pipeline/row.py with built-in deterministic bitmap digits.

import { ChromaKeyError, keyImage, sanitizeAlpha, TRANSPARENT_ALPHA } from "./chroma.js";
import { resizeLanczosPremultiplied } from "./resample.js";
import { animationName, frameSpecs } from "./spec.js";

export const GUIDE_CANVAS_1K = [1536, 1024];
export const GUIDE_CANVAS_2K = [2304, 1536];
export const GUIDE_CANVAS_4K = [3840, 2560];
export const GUIDE_CANVAS = GUIDE_CANVAS_4K;
export const GUIDE_CANVASES = {
  "1k": GUIDE_CANVAS_1K,
  "2k": GUIDE_CANVAS_2K,
  "4k": GUIDE_CANVAS_4K,
};

export const GUIDE_BACKGROUND = [0, 255, 0, 255];
export const GUIDE_LINE = [0, 196, 48, 255];
export const GUIDE_LINE_RGBA = [128, 128, 128, 12];
export const SAFE_MARGIN = 0.08;
export const MAX_ROW_FRAMES = 24;
export const SEGMENT_ALPHA = 16;
export const MIN_POSE_SHARE = 0.03;
export const MIN_GAP_SHARE = 0.04;

export class RowError extends Error {
  constructor(message) {
    super(message);
    this.name = "RowError";
  }
}

export function canvasForResolution(resolution = "4k") {
  const key = String(resolution || "4k").toLowerCase();
  const canvas = GUIDE_CANVASES[key];
  if (!canvas) {
    throw new RowError(`unsupported row_resolution '${resolution}'; expected 1k, 2k or 4k`);
  }
  return [canvas[0], canvas[1]];
}

export function layoutOrigin(layout) {
  return [
    Math.floor((layout.canvas[0] - layout.columns * layout.slot) / 2),
    Math.floor((layout.canvas[1] - layout.rows * layout.slot) / 2),
  ];
}

export function layoutPerRow(layout, row) {
  return Math.min(layout.columns, layout.frames - row * layout.columns);
}

export function planLayout(frames, canvas = GUIDE_CANVAS) {
  if (frames < 1) throw new RowError("an animation needs at least one frame");
  let best = null;
  for (let columns = 1; columns <= frames; columns++) {
    const rows = Math.ceil(frames / columns);
    const slot = Math.min(Math.floor(canvas[0] / columns), Math.floor(canvas[1] / rows));
    if (best === null || slot > best.slot) {
      best = { frames, columns, rows, slot, canvas: [canvas[0], canvas[1]] };
    }
  }
  return best;
}

export function upscaleFactor(layout, frameSize) {
  return frameSize / (layout.slot * (1 - 2 * SAFE_MARGIN));
}

// 5x7 crisp pixel glyphs for digits '0'..'9', platform-independent across Node & Browsers.
const DIGIT_GLYPHS = {
  "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  "2": [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  "3": [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  "6": [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
};

function fillRect(data, width, height, x0, y0, x1, y1, rgba) {
  const sx = Math.max(0, x0), sy = Math.max(0, y0);
  const ex = Math.min(width, x1), ey = Math.min(height, y1);
  for (let y = sy; y < ey; y++) {
    const row = y * width;
    for (let x = sx; x < ex; x++) {
      const o = (row + x) * 4;
      data[o] = rgba[0];
      data[o + 1] = rgba[1];
      data[o + 2] = rgba[2];
      data[o + 3] = rgba[3];
    }
  }
}

function strokeRect(data, width, height, left, top, right, bottom, thickness, rgba) {
  const w = right - left + 1;
  const h = bottom - top + 1;
  fillRect(data, width, height, left, top, left + w, top + thickness, rgba);
  fillRect(data, width, height, left, bottom + 1 - thickness, left + w, bottom + 1, rgba);
  fillRect(data, width, height, left, top + thickness, left + thickness, bottom + 1 - thickness, rgba);
  fillRect(data, width, height, right + 1 - thickness, top + thickness, right + 1, bottom + 1 - thickness, rgba);
}

function drawNumber(data, width, height, x, y, text, fontPx, rgba) {
  const scale = Math.max(2, Math.round(fontPx / 7));
  let cursorX = x;
  for (const ch of text) {
    const glyph = DIGIT_GLYPHS[ch];
    if (!glyph) continue;
    for (let gy = 0; gy < 7; gy++) {
      const bits = glyph[gy];
      for (let gx = 0; gx < 5; gx++) {
        if ((bits >> (4 - gx)) & 1) {
          fillRect(
            data,
            width,
            height,
            cursorX + gx * scale,
            y + gy * scale,
            cursorX + (gx + 1) * scale,
            y + (gy + 1) * scale,
            rgba,
          );
        }
      }
    }
    cursorX += 6 * scale;
  }
}

/**
 * Draw the numbered row layout guide as `{ width, height, data: Uint8Array }` RGBA.
 */
export function drawGuide(layout, assetType = "character", background = "transparent") {
  const [width, height] = layout.canvas;
  const data = new Uint8Array(width * height * 4);
  let lineColour = GUIDE_LINE_RGBA;

  if (background === "chroma") {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = GUIDE_BACKGROUND[0];
      data[i + 1] = GUIDE_BACKGROUND[1];
      data[i + 2] = GUIDE_BACKGROUND[2];
      data[i + 3] = 255;
    }
    lineColour = GUIDE_LINE;
  }

  const stroke = Math.max(1, Math.round(width / 1536));
  const fontPx = Math.max(12, Math.floor(layout.slot / 10));
  const [x0, y0] = layoutOrigin(layout);
  const margin = Math.round(layout.slot * SAFE_MARGIN);

  for (let index = 0; index < layout.frames; index++) {
    const left = x0 + (index % layout.columns) * layout.slot;
    const top = y0 + Math.floor(index / layout.columns) * layout.slot;
    const right = left + layout.slot - 1;
    const bottom = top + layout.slot - 1;
    strokeRect(data, width, height, left, top, right, bottom, 3 * stroke, lineColour);
    strokeRect(data, width, height, left + margin, top + margin, right - margin, bottom - margin, stroke, lineColour);
    if (assetType !== "effect") {
      const fy = bottom - margin;
      fillRect(data, width, height, left + margin, fy - Math.floor((3 * stroke) / 2), right - margin + 1, fy - Math.floor((3 * stroke) / 2) + 3 * stroke, lineColour);
    }
    drawNumber(data, width, height, left + 6 * stroke, top + 4 * stroke, String(index + 1), fontPx, lineColour);
  }

  return { width, height, data };
}

/**
 * Porter-Duff `over` alpha-compositing of `src` onto `dst` at `(dx, dy)`, returning a new image.
 */
export function alphaComposite(dst, src, dx = 0, dy = 0) {
  const out = new Uint8Array(dst.data);
  const clamp = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
  for (let sy = 0; sy < src.height; sy++) {
    const ty = dy + sy;
    if (ty < 0 || ty >= dst.height) continue;
    for (let sx = 0; sx < src.width; sx++) {
      const tx = dx + sx;
      if (tx < 0 || tx >= dst.width) continue;
      const sOff = (sy * src.width + sx) * 4;
      const sa = src.data[sOff + 3] / 255;
      if (sa <= 0) continue;
      const dOff = (ty * dst.width + tx) * 4;
      const da = out[dOff + 3] / 255;
      const oa = sa + da * (1 - sa);
      if (oa <= 0) {
        out[dOff] = out[dOff + 1] = out[dOff + 2] = out[dOff + 3] = 0;
      } else {
        out[dOff] = clamp((src.data[sOff] * sa + out[dOff] * da * (1 - sa)) / oa);
        out[dOff + 1] = clamp((src.data[sOff + 1] * sa + out[dOff + 1] * da * (1 - sa)) / oa);
        out[dOff + 2] = clamp((src.data[sOff + 2] * sa + out[dOff + 2] * da * (1 - sa)) / oa);
        out[dOff + 3] = clamp(oa * 255);
      }
    }
  }
  return { width: dst.width, height: dst.height, data: out };
}

function findRuns(profile, minGap) {
  const filled = [];
  for (let i = 0; i < profile.length; i++) {
    if (profile[i] > 0) filled.push(i);
  }
  if (filled.length === 0) return [];

  const starts = [filled[0]];
  const ends = [];
  for (let i = 0; i < filled.length - 1; i++) {
    if (filled[i + 1] - filled[i] > minGap) {
      ends.push(filled[i] + 1);
      starts.push(filled[i + 1]);
    }
  }
  ends.push(filled[filled.length - 1] + 1);

  const masses = [];
  let largest = 0;
  for (let i = 0; i < starts.length; i++) {
    let m = 0;
    for (let k = starts[i]; k < ends[i]; k++) m += profile[k];
    masses.push(m);
    if (m > largest) largest = m;
  }

  const out = [];
  for (let i = 0; i < starts.length; i++) {
    if (masses[i] >= largest * MIN_POSE_SHARE) {
      out.push([starts[i], ends[i]]);
    }
  }
  return out;
}

function cropRgba(image, x0, y0, x1, y1) {
  const cw = x1 - x0;
  const ch = y1 - y0;
  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcOff = ((y0 + y) * image.width + x0) * 4;
    const dstOff = y * cw * 4;
    out.set(image.data.subarray(srcOff, srcOff + cw * 4), dstOff);
  }
  return { width: cw, height: ch, data: out };
}

/**
 * Key a row picture, find its poses by alpha gaps, and fit each into a `frameSize x frameSize` RGBA frame.
 */
export function extractPoses(image, layout, frameSize, assetType = "character") {
  if (layout.frames < 1 || layout.frames > MAX_ROW_FRAMES) {
    throw new RowError(`row tasks require 1 to ${MAX_ROW_FRAMES} frames`);
  }
  if (frameSize < 16 || frameSize > 4096) {
    throw new RowError("row frame_size must be 16-4096 px");
  }

  let keyed;
  let key;
  try {
    const res = keyImage(image);
    keyed = res.image;
    key = res.key;
  } catch (err) {
    if (err instanceof ChromaKeyError) throw new RowError(`cannot key the row: ${err.message}`);
    throw err;
  }

  const { width, height } = keyed;
  const rgba = new Uint8Array(keyed.data);
  if (key === null) {
    for (let i = 0; i < rgba.length; i += 4) {
      const a = rgba[i + 3];
      if (a > 0 && a <= SEGMENT_ALPHA) {
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        if (Math.max(r, g, b) - Math.min(r, g, b) <= 8) {
          rgba[i] = rgba[i + 1] = rgba[i + 2] = rgba[i + 3] = 0;
        }
      }
    }
  }
  const cleanedKeyed = { width, height, data: rgba };

  const mask = new Uint8Array(width * height);
  let anyMask = false;
  const rowProfile = new Int32Array(height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      if (rgba[(rowOff + x) * 4 + 3] > SEGMENT_ALPHA) {
        mask[rowOff + x] = 1;
        rowSum++;
      }
    }
    rowProfile[y] = rowSum;
    if (rowSum > 0) anyMask = true;
  }
  if (!anyMask) throw new RowError("the row is empty after keying");

  const gapFor = ({ columns, rows }) => {
    const slot = Math.max(1, Math.min(Math.floor(width / columns), Math.floor(height / rows)));
    return Math.max(2, Math.round(slot * MIN_GAP_SHARE));
  };
  let minGap = gapFor(layout);
  const bands = findRuns(rowProfile, minGap);
  if (bands.length === 1 && layout.rows > 1) {
    // Every pose in one line instead of the guide's grid: a plain sprite strip. The pose count is still checked.
    layout = { ...layout, columns: layout.frames, rows: 1 };
    minGap = gapFor(layout);
  }
  if (bands.length !== layout.rows) {
    throw new RowError(`found ${bands.length} row(s) of poses, expected ${layout.rows}`);
  }

  const boxes = [];
  const floors = [];
  for (let row = 0; row < bands.length; row++) {
    const [top, bottom] = bands[row];
    const colProfile = new Int32Array(width);
    for (let y = top; y < bottom; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) colProfile[x] += mask[rowOff + x];
    }
    const columns = findRuns(colProfile, minGap);
    const expectedCols = layoutPerRow(layout, row);
    if (columns.length !== expectedCols) {
      throw new RowError(`grid row ${row + 1}: found ${columns.length} pose(s), expected ${expectedCols}`);
    }
    const rowBoxes = [];
    let floor = 0;
    for (const [left, right] of columns) {
      let minY = bottom, maxY = top;
      for (let y = top; y < bottom; y++) {
        const rowOff = y * width;
        for (let x = left; x < right; x++) {
          if (mask[rowOff + x]) {
            if (y < minY) minY = y;
            if (y + 1 > maxY) maxY = y + 1;
            break;
          }
        }
      }
      rowBoxes.push([left, minY, right, maxY]);
      if (maxY > floor) floor = maxY;
    }
    for (const b of rowBoxes) {
      boxes.push(b);
      floors.push(floor);
    }
  }

  const usable = frameSize * (1 - 2 * SAFE_MARGIN);
  let scale = Infinity;
  if (assetType === "effect") {
    for (const [x0, y0, x1, y1] of boxes) {
      scale = Math.min(scale, usable / Math.max(x1 - x0, y1 - y0));
    }
  } else {
    for (let i = 0; i < boxes.length; i++) {
      const [x0, y0, x1] = boxes[i];
      scale = Math.min(scale, usable / (x1 - x0), usable / (floors[i] - y0));
    }
  }

  const frames = [];
  const baseline = frameSize * (1 - SAFE_MARGIN);
  for (let i = 0; i < boxes.length; i++) {
    const [x0, y0, x1, y1] = boxes[i];
    const cropped = cropRgba(cleanedKeyed, x0, y0, x1, y1);
    const dstW = Math.max(1, Math.round((x1 - x0) * scale));
    const dstH = Math.max(1, Math.round((y1 - y0) * scale));
    const resized = resizeLanczosPremultiplied(cropped, dstW, dstH);
    const left = Math.round((frameSize - dstW) / 2);
    const top = assetType === "effect"
      ? Math.round((frameSize - dstH) / 2)
      : Math.round(baseline - (floors[i] - y0) * scale);
    const blank = { width: frameSize, height: frameSize, data: new Uint8Array(frameSize * frameSize * 4) };
    const composited = alphaComposite(blank, resized, left, Math.max(0, top));
    frames.push(sanitizeAlpha(composited));
  }

  const hexKey = key === null
    ? null
    : `#${[0, 1, 2].map((i) => Math.round(key[i]).toString(16).padStart(2, "0")).join("")}`;

  const report = {
    layout: {
      frames: layout.frames,
      columns: layout.columns,
      rows: layout.rows,
      slot: layout.slot,
      canvas: [layout.canvas[0], layout.canvas[1]],
    },
    key: hexKey,
    scale: Number(scale.toFixed(4)),
    poses: boxes.map((b) => [b[0], b[1], b[2], b[3]]),
  };

  return { frames, report };
}

export function animationRowSpecs(request, animation) {
  const selected = (request.animations ?? []).filter(
    (a) => animationName(a.action, a.direction ?? "") === animation,
  );
  if (selected.length === 0) {
    throw new RowError(`animation '${animation}' is not declared in request.yml`);
  }
  let total = 0;
  for (const a of selected) {
    const n = a.frames ?? 4;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
      throw new RowError(`row tasks require 1 to ${MAX_ROW_FRAMES} frames; use frame tasks for longer animations`);
    }
    total += n;
  }
  if (total > MAX_ROW_FRAMES) {
    throw new RowError(`row tasks require 1 to ${MAX_ROW_FRAMES} frames; use frame tasks for longer animations`);
  }
  return frameSpecs({ animations: selected });
}
