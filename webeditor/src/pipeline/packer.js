// In-memory spritesheet packer: key, trim, SHA-256 deduplicate, shelf-pack & emit atlas.json + RGBA sheet.
// Exact 1-to-1 port of tools/sprite_pipeline/packer.py working in Browser Web Workers & Node.

import { ChromaKeyError, keyImage } from "./chroma.js";
import { OPAQUE_ALPHA } from "./image-ops.js";
import { decodeImage, encodePng } from "./png.js";
import { resizeLanczosPremultiplied } from "./resample.js";
import { frameSpecs } from "./spec.js";

export const DEFAULT_FPS = 8;
export const PACKER_KEYS = new Set(["meta", "assetType", "frames", "animations"]);
export const MAX_SHEET_PX = 4096;
export const TRIM_MARGIN_PX = 1;
export const GUTTER_PX = 2;

export function trimRgba(image) {
  const { width, height, data } = image;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (data[(row + x) * 4 + 3] !== 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) {
    return { crop: { width: 1, height: 1, data: new Uint8Array(4) }, offset: [0, 0] };
  }
  const x0 = Math.max(minX - TRIM_MARGIN_PX, 0);
  const y0 = Math.max(minY - TRIM_MARGIN_PX, 0);
  const x1 = Math.min(maxX + 1 + TRIM_MARGIN_PX, width);
  const y1 = Math.min(maxY + 1 + TRIM_MARGIN_PX, height);
  const cw = x1 - x0;
  const ch = y1 - y0;
  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcOff = ((y0 + y) * width + x0) * 4;
    out.set(data.subarray(srcOff, srcOff + cw * 4), y * cw * 4);
  }
  return { crop: { width: cw, height: ch, data: out }, offset: [x0, y0] };
}

function shelfPack(sizes, maxWidth) {
  const positions = new Array(sizes.length);
  const order = Array.from({ length: sizes.length }, (_, i) => i).sort((a, b) => {
    const dh = sizes[b][1] - sizes[a][1];
    return dh !== 0 ? dh : sizes[b][0] - sizes[a][0];
  });
  let x = 0, y = 0, shelfHeight = 0, usedWidth = 0;
  for (const index of order) {
    const [w, h] = sizes[index];
    if (x > 0 && x + w > maxWidth) {
      x = 0;
      y += shelfHeight + GUTTER_PX;
      shelfHeight = 0;
    }
    positions[index] = [x, y];
    usedWidth = Math.max(usedWidth, x + w);
    x += w + GUTTER_PX;
    shelfHeight = Math.max(shelfHeight, h);
  }
  return { positions, width: usedWidth, height: y + shelfHeight };
}

export function packRects(sizes) {
  let area = 0;
  let widest = 0;
  for (const [w, h] of sizes) {
    area += (w + GUTTER_PX) * (h + GUTTER_PX);
    if (w > widest) widest = w;
  }
  let best = null;
  let bestArea = Infinity;
  let bestMaxSide = Infinity;
  for (const factor of [1.0, 1.15, 1.3, 1.5, 2.0]) {
    const candidate = shelfPack(sizes, Math.max(widest, Math.ceil(Math.sqrt(area) * factor)));
    const candArea = candidate.width * candidate.height;
    const candMaxSide = Math.max(candidate.width, candidate.height);
    if (
      best === null ||
      candArea < bestArea ||
      (candArea === bestArea && candMaxSide < bestMaxSide)
    ) {
      best = candidate;
      bestArea = candArea;
      bestMaxSide = candMaxSide;
    }
  }
  return best;
}

function subjectBox(image) {
  const { width, height, data } = image;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (data[(row + x) * 4 + 3] >= OPAQUE_ALPHA) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : [minX, minY, maxX + 1, maxY + 1];
}

export function autoAnchor(boxes, size, assetType) {
  const found = boxes.filter((b) => b !== null);
  if (found.length === 0) return { x: 0.5, y: 0.5 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of found) {
    if (b[0] < x0) x0 = b[0];
    if (b[1] < y0) y0 = b[1];
    if (b[2] > x1) x1 = b[2];
    if (b[3] > y1) y1 = b[3];
  }
  const x = (x0 + x1) / 2 / size;
  const y = assetType === "effect" ? (y0 + y1) / 2 / size : y1 / size;
  return { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)) };
}

async function hashCrop(crop, offset) {
  const header = new TextEncoder().encode(`${offset[0]},${offset[1]}:${crop.width}x${crop.height}|`);
  const payload = new Uint8Array(header.length + crop.data.length);
  payload.set(header, 0);
  payload.set(crop.data, header.length);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", payload));
  let hex = "";
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, "0");
  return hex;
}

/**
 * Pack declared frames into an RGBA spritesheet + `atlas.json` object in memory.
 * `getFrameInput(name)` returns `Uint8Array` (PNG bytes) or `{ width, height, data }` (RGBA), or `null` if missing.
 */
export async function packFramesInMemory({
  assetName,
  request,
  getFrameInput,
  previousAtlas = null,
  fresh = false,
  imageExtension = ".png",
}) {
  const specs = frameSpecs(request);
  if (specs.length === 0) throw new Error("request.yml declares no animation frames");

  const frameSize = Number(request.frame_size ?? 512);
  const assetType = request.asset_type ?? "character";

  const inputs = new Map();
  const missing = [];
  for (const spec of specs) {
    const val = await getFrameInput(spec.name);
    if (val == null) missing.push(spec.name);
    else inputs.set(spec.name, val);
  }
  if (missing.length > 0) {
    const err = new Error(`${missing.length} declared frame(s) missing, first: ${missing[0]}.png`);
    err.code = "ENOENT";
    throw err;
  }

  const prev = !fresh && previousAtlas && typeof previousAtlas === "object" && !Array.isArray(previousAtlas)
    ? previousAtlas
    : {};
  const prevFrames = prev.frames && typeof prev.frames === "object" && !Array.isArray(prev.frames)
    ? prev.frames
    : {};

  const animations = {};
  const boxes = {};
  const rects = {};
  const crops = [];
  const seen = new Map();
  const durations = {};

  for (const spec of specs) {
    const raw = inputs.get(spec.name);
    const decoded = raw instanceof Uint8Array ? await decodeImage(raw) : raw;
    let keyed;
    try {
      keyed = keyImage(decoded).image;
    } catch (err) {
      if (err instanceof ChromaKeyError) throw new Error(`${spec.name}.png: ${err.message}`);
      throw err;
    }

    if (keyed.width !== frameSize || keyed.height !== frameSize) {
      keyed = resizeLanczosPremultiplied(keyed, frameSize, frameSize);
    }

    if (!animations[spec.animation]) animations[spec.animation] = [];
    animations[spec.animation].push(spec.name);
    if (!boxes[spec.animation]) boxes[spec.animation] = [];
    boxes[spec.animation].push(subjectBox(keyed));

    const { crop, offset } = trimRgba(keyed);
    const digest = await hashCrop(crop, offset);
    if (!seen.has(digest)) {
      seen.set(digest, crops.length);
      crops.push({ crop, offset });
    }
    rects[spec.name] = seen.get(digest);
    durations[spec.name] = Math.round(1000 / (spec.fps || DEFAULT_FPS));
  }

  const packed = packRects(crops.map(({ crop }) => [crop.width, crop.height]));
  const sheetW = packed.width;
  const sheetH = packed.height;
  const sheetData = new Uint8Array(sheetW * sheetH * 4);

  for (let i = 0; i < crops.length; i++) {
    const { crop } = crops[i];
    const [px, py] = packed.positions[i];
    for (let y = 0; y < crop.height; y++) {
      const srcOff = y * crop.width * 4;
      const dstOff = ((py + y) * sheetW + px) * 4;
      sheetData.set(crop.data.subarray(srcOff, srcOff + crop.width * 4), dstOff);
    }
  }

  const frames = {};
  const frameOrder = [];
  for (const spec of specs) {
    const name = spec.name;
    frameOrder.push(name);
    const idx = rects[name];
    const { crop, offset } = crops[idx];
    const [x, y] = packed.positions[idx];
    const w = crop.width;
    const h = crop.height;
    frames[name] = {
      frame: { x, y, w, h },
      rotated: false,
      trimmed: w !== frameSize || h !== frameSize,
      spriteSourceSize: { x: offset[0], y: offset[1], w, h },
      sourceSize: { w: frameSize, h: frameSize },
      anchor: null,
      duration: durations[name],
    };
  }

  for (const [animation, names] of Object.entries(animations)) {
    const anchor = autoAnchor(boxes[animation], frameSize, assetType);
    for (const name of names) {
      frames[name].anchor = { ...anchor };
      const tuned = Object.hasOwn(prevFrames, name) ? prevFrames[name] : null;
      if (tuned && typeof tuned === "object" && !Array.isArray(tuned)) {
        if (Object.hasOwn(tuned, "anchor")) frames[name].anchor = tuned.anchor;
        if (Object.hasOwn(tuned, "duration")) frames[name].duration = tuned.duration;
      }
    }
  }

  const frameTags = Object.entries(animations).map(([animation, names]) => ({
    name: animation,
    from: frameOrder.indexOf(names[0]),
    to: frameOrder.indexOf(names[names.length - 1]),
    direction: "forward",
  }));

  const atlas = {
    meta: {
      image: `${assetName}${imageExtension}`,
      format: "RGBA8888",
      size: { w: sheetW, h: sheetH },
      scale: "1",
      frameTags,
    },
    assetType,
    frames,
    animations,
  };

  for (const [key, value] of Object.entries(prev)) {
    if (!PACKER_KEYS.has(key) && key !== "__proto__" && key !== "constructor" && key !== "prototype") {
      Object.defineProperty(atlas, key, { value, writable: true, enumerable: true, configurable: true });
    }
  }

  const sheetPngBytes = await encodePng(sheetW, sheetH, sheetData);
  return {
    atlas,
    sheet: { width: sheetW, height: sheetH, data: sheetData },
    sheetPngBytes,
    oversized: Math.max(sheetW, sheetH) > MAX_SHEET_PX,
  };
}
