// Comprehensive pure-JS pipeline test suite (chroma, row, packer, QA, sequence QA, output policy & pack gate).
// 1-to-1 port of tests/test_chroma.py, test_row.py, test_packer.py, test_qa.py, test_qa_sequence.py,
// test_output_policy.py, and test_pack_gate.py — running entirely on Node 22 + Web Standards without Python.

import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  extractRowDisk,
  findCwebp,
  OutputError,
  packAssetDisk,
  requirePackApproval,
  runQaDisk,
  syncFramesDisk,
  writeGuideDisk,
  writeQaReportDisk,
} from "../tools/sprite-pipeline.mjs";
import {
  _nearestColour,
  ChromaKeyError,
  hasCheckerboardBackground,
  hasTransparentBackground,
  keyFamily,
  keyImage,
  measureKey,
  TRANSPARENT_ALPHA,
} from "../webeditor/src/pipeline/chroma.js";
import { decodeJpeg, encodeJpeg } from "../webeditor/src/pipeline/jpeg.js";
import { DEFAULT_FPS, GUTTER_PX, packFramesInMemory } from "../webeditor/src/pipeline/packer.js";
import { decodePng, encodePng } from "../webeditor/src/pipeline/png.js";
import { _animationReport } from "../webeditor/src/pipeline/qa.js";
import { COLOUR_MIN_OVERLAP } from "../webeditor/src/pipeline/qa-sequence.js";
import {
  alphaComposite,
  drawGuide,
  extractPoses,
  GUIDE_CANVAS_1K,
  GUIDE_CANVAS_4K,
  GUIDE_LINE_RGBA,
  layoutOrigin,
  planLayout,
  RowError,
  SAFE_MARGIN,
  SEGMENT_ALPHA,
} from "../webeditor/src/pipeline/row.js";
import { frameName, validateAtlasSchema } from "../webeditor/src/pipeline/spec.js";

const PAINTED_GREEN = [10, 238, 7];
const PAINTED_BLUE = [20, 62, 181];
const RED = [200, 40, 40];

function makeSolidFrame(bg, subject, size = 64) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const inBox = x >= 16 && x < 48 && y >= 16 && y < 48;
      const c = inBox ? subject : bg;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 1. Chroma & Native RGBA Tests (ported from test_chroma.py)
// ---------------------------------------------------------------------------

test("chroma: measures the painted key, not the requested hex", () => {
  for (const painted of [PAINTED_GREEN, PAINTED_BLUE]) {
    const key = measureKey(makeSolidFrame(painted, RED));
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(key[c] - painted[c]) <= 1);
  }
});

test("chroma: keeps a blue subject on a green screen", () => {
  const { image: keyed, key } = keyImage(makeSolidFrame(PAINTED_GREEN, [30, 90, 250]));
  assert.equal(keyFamily(key), "green");
  for (let y = 20; y < 44; y++) {
    for (let x = 20; x < 44; x++) {
      assert.equal(keyed.data[(y * 64 + x) * 4 + 3], 255);
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 64; x++) {
      assert.equal(keyed.data[(y * 64 + x) * 4 + 3], 0);
    }
  }
});

test("chroma: unmixes a half-key edge pixel", () => {
  const frame = makeSolidFrame(PAINTED_GREEN, RED);
  const blend = [
    Math.round(0.5 * 200 + 0.5 * PAINTED_GREEN[0]),
    Math.round(0.5 * 40 + 0.5 * PAINTED_GREEN[1]),
    Math.round(0.5 * 40 + 0.5 * PAINTED_GREEN[2]),
  ];
  for (let y = 16; y < 48; y++) {
    const o = (y * 64 + 15) * 4;
    frame.data[o] = blend[0];
    frame.data[o + 1] = blend[1];
    frame.data[o + 2] = blend[2];
  }
  const keyed = keyImage(frame).image;
  const eOff = (30 * 64 + 15) * 4;
  assert.ok(Math.abs(keyed.data[eOff + 3] / 255 - 0.5) <= 0.06);
  assert.ok(Math.abs(keyed.data[eOff] - 200) <= 12);
  assert.ok(Math.abs(keyed.data[eOff + 1] - 40) <= 12);
  assert.ok(Math.abs(keyed.data[eOff + 2] - 40) <= 12);
});

test("chroma: unmixes a wide glow painted over the screen", () => {
  const frame = makeSolidFrame(PAINTED_GREEN, [40, 60, 230]);
  for (let step = 0; step < 12; step++) {
    const share = (step + 1) / 13;
    const c = [
      Math.round((1 - share) * 40 + share * PAINTED_GREEN[0]),
      Math.round((1 - share) * 60 + share * PAINTED_GREEN[1]),
      Math.round((1 - share) * 230 + share * PAINTED_GREEN[2]),
    ];
    for (let y = 16; y < 48; y++) {
      const o = (y * 64 + (15 - step)) * 4;
      frame.data[o] = c[0]; frame.data[o + 1] = c[1]; frame.data[o + 2] = c[2];
    }
  }
  const keyed = keyImage(frame).image;
  let visibleCount = 0;
  for (let x = 4; x < 16; x++) {
    const o = (30 * 64 + x) * 4;
    if (keyed.data[o + 3] > 0) {
      visibleCount++;
      assert.ok(keyed.data[o + 1] <= keyed.data[o + 2], `pixel x=${x} kept green cast`);
    }
  }
  assert.ok(visibleCount > 0);
});

test("chroma: refuses non-chroma and busy borders", () => {
  assert.throws(() => measureKey(makeSolidFrame([245, 245, 245], RED)), /not a chroma key/);
  const rng = mulberry32(7);
  const noise = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < noise.length; i += 4) {
    noise[i] = Math.floor(rng() * 256);
    noise[i + 1] = Math.floor(rng() * 256);
    noise[i + 2] = Math.floor(rng() * 256);
    noise[i + 3] = 255;
  }
  assert.throws(() => measureKey({ width: 64, height: 64, data: noise }), /not a solid background/);
});

test("chroma: leaves pre-keyed frames unchanged and sanitises hidden RGB / near-zero alpha", () => {
  const frame = makeSolidFrame([0, 0, 0], RED);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const inBox = x >= 16 && x < 48 && y >= 16 && y < 48;
      if (!inBox) frame.data[(y * 64 + x) * 4 + 3] = 0;
    }
  }
  const preKeyed = keyImage(frame);
  assert.equal(preKeyed.key, null);
  assert.deepEqual(preKeyed.image.data, frame.data);

  // Dirty RGB under alpha == 0 + alpha == TRANSPARENT_ALPHA (8)
  const dirty = makeSolidFrame([180, 210, 90], RED);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const inBox = x >= 16 && x < 48 && y >= 16 && y < 48;
      if (!inBox) dirty.data[(y * 64 + x) * 4 + 3] = x < 4 && y < 4 ? TRANSPARENT_ALPHA : 0;
    }
  }
  const cleaned = keyImage(dirty);
  assert.equal(cleaned.key, null);
  assert.equal(cleaned.image.data[3], 0);
  for (let i = 0; i < cleaned.image.data.length; i += 4) {
    if (cleaned.image.data[i + 3] === 0) {
      assert.equal(cleaned.image.data[i], 0);
      assert.equal(cleaned.image.data[i + 1], 0);
      assert.equal(cleaned.image.data[i + 2], 0);
    }
  }
});

test("chroma: protects partial-border native RGBA effect and rejects near-opaque border", () => {
  const partial = new Uint8Array(64 * 64 * 4);
  for (let y = 4; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const o = (y * 64 + x) * 4;
      partial[o] = 255; partial[o + 1] = 110; partial[o + 2] = 0; partial[o + 3] = 255;
    }
  }
  assert.equal(hasTransparentBackground({ width: 64, height: 64, data: partial }), true);
  const keyedPartial = keyImage({ width: 64, height: 64, data: partial });
  assert.equal(keyedPartial.key, null);
  assert.equal(keyedPartial.image.data[(10 * 64 + 10) * 4 + 3], 255);

  const nearOpaque = makeSolidFrame([245, 245, 245], RED);
  for (let i = 3; i < nearOpaque.data.length; i += 4) nearOpaque.data[i] = 250;
  assert.equal(hasTransparentBackground(nearOpaque), false);
  assert.throws(() => keyImage(nearOpaque), ChromaKeyError);
});

test("chroma: rejects crisp, blurred, and dark-mode checkerboards without gradient false positives", () => {
  // Crisp checkerboard
  const checker = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const o = (y * 64 + x) * 4;
      const inBox = x >= 16 && x < 48 && y >= 16 && y < 48;
      if (inBox) {
        checker[o] = 200; checker[o + 1] = 40; checker[o + 2] = 40; checker[o + 3] = 255;
      } else {
        const v = (((x >> 3) + (y >> 3)) & 1) === 0 ? 255 : 204;
        checker[o] = checker[o + 1] = checker[o + 2] = v; checker[o + 3] = 255;
      }
    }
  }
  assert.equal(hasCheckerboardBackground({ width: 64, height: 64, data: checker }), true);
  assert.throws(() => keyImage({ width: 64, height: 64, data: checker }), /drawn checkerboard/);

  // Blurred ramp checkerboard
  const ramp = [255, 255, 255, 238, 221, 204, 204, 204, 221, 238];
  const blurred = new Uint8Array(80 * 80 * 4);
  for (let y = 0; y < 80; y++) {
    for (let x = 0; x < 80; x++) {
      const o = (y * 80 + x) * 4;
      if (x >= 20 && x < 60 && y >= 20 && y < 60) {
        blurred[o] = 200; blurred[o + 1] = 40; blurred[o + 2] = 40; blurred[o + 3] = 255;
      } else {
        const rv = ramp[x % ramp.length];
        const v = ((y >> 3) & 1) === 1 ? 204 + (255 - rv) : rv;
        blurred[o] = blurred[o + 1] = blurred[o + 2] = v; blurred[o + 3] = 255;
      }
    }
  }
  assert.equal(hasCheckerboardBackground({ width: 80, height: 80, data: blurred }), true);

  // Dark-mode checkerboard (#333 / #666)
  const dark = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const o = (y * 64 + x) * 4;
      const v = (((x >> 3) + (y >> 3)) & 1) === 0 ? 0x66 : 0x33;
      dark[o] = dark[o + 1] = dark[o + 2] = v; dark[o + 3] = 255;
    }
  }
  assert.equal(hasCheckerboardBackground({ width: 64, height: 64, data: dark }), true);

  // Smooth linear gradient & radial vignette must NOT false-positive
  const grad = new Uint8Array(64 * 64 * 4);
  const vignette = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const o = (y * 64 + x) * 4;
      const gv = Math.round(60 + (x / 63) * 160);
      grad[o] = grad[o + 1] = grad[o + 2] = gv; grad[o + 3] = 255;
      const dist = Math.hypot(x - 31.5, y - 31.5) / 45;
      const vv = Math.max(60, Math.min(220, Math.round(220 - dist * 120)));
      vignette[o] = vignette[o + 1] = vignette[o + 2] = vv; vignette[o + 3] = 255;
    }
  }
  assert.equal(hasCheckerboardBackground({ width: 64, height: 64, data: grad }), false);
  assert.equal(hasCheckerboardBackground({ width: 64, height: 64, data: vignette }), false);
});

test("chroma: frontier nearestColour propagates interior colours accurately", () => {
  const rng = mulberry32(42);
  const w = 128, h = 96;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = Math.floor(rng() * 256);
    rgba[i + 1] = Math.floor(rng() * 256);
    rgba[i + 2] = Math.floor(rng() * 256);
    rgba[i + 3] = 255;
  }
  const source = new Uint8Array(w * h);
  const target = new Uint8Array(w * h);
  for (let y = 40; y < 56; y++) for (let x = 30; x < 46; x++) source[y * w + x] = 1;
  for (let y = 28; y < 68; y++) for (let x = 18; x < 58; x++) if (!source[y * w + x]) target[y * w + x] = 1;

  const { colour, found } = _nearestColour(rgba, w, h, 4, source, target);
  for (let i = 0; i < w * h; i++) {
    assert.equal(found[i], target[i]);
  }
  const dstIdx = (45 * w + 29) * 3;
  const srcIdx = (45 * w + 30) * 4;
  assert.equal(colour[dstIdx], rgba[srcIdx]);
  assert.equal(colour[dstIdx + 1], rgba[srcIdx + 1]);
  assert.equal(colour[dstIdx + 2], rgba[srcIdx + 2]);
});

// ---------------------------------------------------------------------------
// 2. Row Layout, Guide & Extraction Tests (ported from test_row.py)
// ---------------------------------------------------------------------------

function makeRowPicture(layout, poses, assetType = "character", background = "chroma") {
  const [cw, ch] = layout.canvas;
  const base = background === "transparent"
    ? { width: cw, height: ch, data: new Uint8Array(cw * ch * 4) }
    : drawGuide(layout, assetType, "chroma");
  const data = new Uint8Array(base.data);
  const [x0, y0] = layoutOrigin(layout);
  poses.forEach(([pw, ph, lift], index) => {
    const left = x0 + (index % layout.columns) * layout.slot + Math.floor((layout.slot - pw) / 2);
    const floor = y0 + (Math.floor(index / layout.columns) + 1) * layout.slot - Math.round(layout.slot * SAFE_MARGIN);
    const top = floor - lift - ph;
    const bottom = floor - lift;
    for (let y = Math.max(0, top); y < Math.min(ch, bottom); y++) {
      for (let x = Math.max(0, left); x < Math.min(cw, left + pw); x++) {
        const o = (y * cw + x) * 4;
        data[o] = RED[0]; data[o + 1] = RED[1]; data[o + 2] = RED[2]; data[o + 3] = 255;
      }
    }
  });
  return { width: cw, height: ch, data };
}

function subjectBoxOf(frame) {
  let minX = frame.width, minY = frame.height, maxX = -1, maxY = -1;
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      if (frame.data[(y * frame.width + x) * 4 + 3] >= 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return [minX, minY, maxX + 1, maxY + 1];
}

test("row: picks largest square slot, keys away chroma guide lines, and cleans transparent guides", () => {
  const l4k = planLayout(8);
  assert.deepEqual([l4k.columns, l4k.rows, l4k.slot], [4, 2, 960]);
  assert.equal(planLayout(6).slot, 1280);
  const l1k = planLayout(8, GUIDE_CANVAS_1K);
  assert.deepEqual([l1k.columns, l1k.rows, l1k.slot], [4, 2, 384]);
  assert.equal(planLayout(6, GUIDE_CANVAS_1K).slot, 512);

  // Chroma guide lines key completely to alpha 0
  const chromaGuide = drawGuide(planLayout(4, GUIDE_CANVAS_1K), "character", "chroma");
  const keyedGuide = keyImage(chromaGuide).image;
  for (let i = 3; i < keyedGuide.data.length; i += 4) assert.equal(keyedGuide.data[i], 0);

  // Transparent 4K guide has transparent corner and low-alpha guide lines
  const transGuide4k = drawGuide(planLayout(4), "character", "transparent");
  assert.deepEqual([transGuide4k.width, transGuide4k.height], GUIDE_CANVAS_4K);
  assert.equal(transGuide4k.data[3], 0);
  assert.ok(GUIDE_LINE_RGBA[3] < SEGMENT_ALPHA);

  // Extracting poses composited over transparent guide cleans Lanczos ringing & residue
  const l4 = planLayout(4, GUIDE_CANVAS_1K);
  const g1k = drawGuide(l4, "character", "transparent");
  const overlay = makeRowPicture(l4, [[121, 259, 0], [121, 259, 0], [121, 259, 0], [121, 259, 0]], "character", "transparent");
  const composited = alphaComposite(g1k, overlay);
  const { frames, report } = extractPoses(composited, l4, 128, "character");
  assert.equal(frames.length, 4);
  assert.equal(report.key, null);
  for (const fr of frames) {
    assert.equal(fr.data[3], 0);
    for (let i = 3; i < fr.data.length; i += 4) {
      assert.ok(!(fr.data[i] > 0 && fr.data[i] <= TRANSPARENT_ALPHA));
    }
  }
});

test("row: cuts poses in reading order at shared scale, keeps jumps, centres effects, and rejects bad pose counts", () => {
  const layout = planLayout(6, GUIDE_CANVAS_1K);
  const poses = [[100, 300, 0], [120, 300, 0], [140, 300, 0], [100, 300, 0], [100, 240, 0], [100, 300, 0]];
  const { frames, report } = extractPoses(makeRowPicture(layout, poses), layout, 256, "character");
  assert.equal(frames.length, 6);
  const widths = frames.map((f) => subjectBoxOf(f)[2] - subjectBoxOf(f)[0]);
  assert.deepEqual(widths.slice(0, 3), [...widths.slice(0, 3)].sort((a, b) => a - b));
  assert.ok(Math.abs(widths[1] / widths[0] - 1.2) <= 0.05);
  const heights = frames.map((f) => subjectBoxOf(f)[3] - subjectBoxOf(f)[1]);
  assert.ok(Math.abs(heights[4] / heights[0] - 0.8) <= 0.03);
  const bottoms = new Set(frames.map((f) => subjectBoxOf(f)[3]));
  assert.equal(bottoms.size, 1);
  assert.equal(report.layout.frames, 6);

  // Jump stays above floor
  const jumpLayout = planLayout(3, GUIDE_CANVAS_1K);
  const jumpFrames = extractPoses(makeRowPicture(jumpLayout, [[80, 200, 0], [80, 200, 120], [80, 200, 0]]), jumpLayout, 256, "character").frames;
  assert.ok(subjectBoxOf(jumpFrames[0])[3] - subjectBoxOf(jumpFrames[1])[3] > 30);

  // Effects centre on canvas
  const fxLayout = planLayout(2, GUIDE_CANVAS_1K);
  const fxFrames = extractPoses(makeRowPicture(fxLayout, [[200, 200, 100], [150, 150, 20]], "effect"), fxLayout, 256, "effect").frames;
  for (const fr of fxFrames) {
    const [x0, y0, x1, y1] = subjectBoxOf(fr);
    assert.ok(Math.abs((x0 + x1) / 2 - 128) <= 2);
    assert.ok(Math.abs((y0 + y1) / 2 - 128) <= 2);
  }

  // Wrong number of poses refused
  const l4 = planLayout(4, GUIDE_CANVAS_1K);
  assert.throws(() => extractPoses(makeRowPicture(l4, [[100, 300, 0], [100, 300, 0], [100, 300, 0]]), l4, 256, "character"), /grid row 2: found 1 pose/);

  // Touching poses refused; tiny speck ignored
  const touchPic = makeRowPicture(fxLayout, [[500, 300, 0], [500, 300, 0]]);
  const [ox, oy] = layoutOrigin(fxLayout);
  const midY = oy + fxLayout.slot - Math.round(fxLayout.slot * SAFE_MARGIN) - 150;
  for (let y = midY; y < midY + 20; y++) {
    for (let x = ox + 200; x < ox + 2 * fxLayout.slot - 200; x++) {
      const o = (y * touchPic.width + x) * 4;
      touchPic.data[o] = RED[0]; touchPic.data[o + 1] = RED[1]; touchPic.data[o + 2] = RED[2]; touchPic.data[o + 3] = 255;
    }
  }
  assert.throws(() => extractPoses(touchPic, fxLayout, 256, "character"), /found 1 pose/);

  const speckPic = makeRowPicture(fxLayout, [[200, 300, 0], [200, 300, 0]]);
  for (let y = oy + 50; y < oy + 53; y++) {
    for (let x = ox + fxLayout.slot - 1; x < ox + fxLayout.slot + 2; x++) {
      const o = (y * speckPic.width + x) * 4;
      speckPic.data[o] = RED[0]; speckPic.data[o + 1] = RED[1]; speckPic.data[o + 2] = RED[2]; speckPic.data[o + 3] = 255;
    }
  }
  assert.equal(extractPoses(speckPic, fxLayout, 256, "character").frames.length, 2);
});

test("extractPoses accepts every pose in one line and still checks the count", () => {
  const l4 = planLayout(4, GUIDE_CANVAS_1K);
  assert.equal(l4.rows, 2);
  const strip = (frames) => {
    const layout = { frames, columns: frames, rows: 1, slot: 256, canvas: [256 * frames, 320] };
    return makeRowPicture(layout, Array.from({ length: frames }, () => [120, 180, 0]));
  };
  const { frames, report } = extractPoses(strip(4), l4, 128, "character");
  assert.equal(frames.length, 4);
  assert.deepEqual([report.layout.columns, report.layout.rows], [4, 1]);
  assert.throws(() => extractPoses(strip(4), planLayout(6, GUIDE_CANVAS_1K), 128, "character"), /found 4 pose\(s\), expected 6/);
});

test("row disk: writes all frames or none and rejects unknown animations", async () => {
  const req = { frame_size: 128, asset_type: "character", row_resolution: "1k", animations: [{ action: "idle", direction: "front", frames: 4 }] };
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-row-test-"));
  try {
    await mkdir(path.join(tmp, "raw"), { recursive: true });
    const l4 = planLayout(4, GUIDE_CANVAS_1K);
    const bad = makeRowPicture(l4, [[100, 300, 0], [100, 300, 0], [100, 300, 0]]);
    const rawPath = path.join(tmp, "raw", "idle_front.png");
    await writeFile(rawPath, await encodePng(bad.width, bad.height, bad.data));

    await assert.rejects(extractRowDisk(tmp, req, "idle_front", rawPath), RowError);
    const afterFail = await readdir(path.join(tmp, "frames")).catch(() => []);
    assert.deepEqual(afterFail, []);

    const good = makeRowPicture(l4, [[100, 300, 0], [100, 300, 0], [100, 300, 0], [100, 300, 0]]);
    await writeFile(rawPath, await encodePng(good.width, good.height, good.data));
    const report = await extractRowDisk(tmp, req, "idle_front", rawPath);
    assert.deepEqual((await readdir(path.join(tmp, "frames"))).sort(), report.frames);
    const decoded0 = await decodePng(await readFile(path.join(tmp, "frames", "idle_front_00.png")));
    assert.deepEqual([decoded0.width, decoded0.height], [128, 128]);

    await assert.rejects(extractRowDisk(tmp, req, "idle_front", rawPath), /already exist/);
    await extractRowDisk(tmp, req, "idle_front", rawPath, { replace: true });
    await assert.rejects(writeGuideDisk(tmp, req, "walk_front"), /not declared/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Packer Tests (ported from test_packer.py)
// ---------------------------------------------------------------------------

async function writeBoxFrame(filePath, size, box, colour = [30, 90, 250], bg = [10, 238, 7, 255]) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      if (x >= box[0] && x < box[2] && y >= box[1] && y < box[3]) {
        data[o] = colour[0]; data[o + 1] = colour[1]; data[o + 2] = colour[2]; data[o + 3] = 255;
      } else {
        data[o] = bg[0]; data[o + 1] = bg[1]; data[o + 2] = bg[2]; data[o + 3] = bg[3];
      }
    }
  }
  await writeFile(filePath, await encodePng(size, size, data));
}

test("packer: packs declared frames, trims accurately, deduplicates identical rects, keeps tuning, and pivots effects", async () => {
  assert.equal(frameName("walk", "front", 3), "walk_front_03");
  assert.equal(frameName("swim", "", 3), "swim_03");

  const request = {
    frame_size: 32,
    asset_type: "character",
    animations: [
      { action: "idle", direction: "front", frames: 2, fps: 10 },
      { action: "swim", direction: "", frames: 1 },
    ],
  };
  const boxes = { idle_front_00: [8, 4, 24, 28], idle_front_01: [10, 6, 22, 28], swim_00: [4, 8, 28, 24] };
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-packer-test-"));
  try {
    const asset = path.join(tmp, "hero");
    await mkdir(path.join(asset, "frames"), { recursive: true });
    for (const [name, box] of Object.entries(boxes)) {
      await writeBoxFrame(path.join(asset, "frames", `${name}.png`), 32, box);
    }
    await writeBoxFrame(path.join(asset, "frames", "unused_00.png"), 32, [0, 0, 4, 4]);

    const atlas = await packAssetDisk(asset, request);
    assert.deepEqual(validateAtlasSchema(atlas), []);
    assert.deepEqual(atlas.animations, { idle_front: ["idle_front_00", "idle_front_01"], swim: ["swim_00"] });
    assert.equal(atlas.frames.idle_front_00.duration, 100);
    assert.equal(atlas.frames.swim_00.duration, Math.round(1000 / DEFAULT_FPS));
    assert.deepEqual(atlas.frames.idle_front_01.anchor, { x: 0.5, y: 0.875 });
    assert.deepEqual(atlas.meta.frameTags, [
      { name: "idle_front", from: 0, to: 1, direction: "forward" },
      { name: "swim", from: 2, to: 2, direction: "forward" },
    ]);

    // Trimmed rect rebuilds exact keyed frame
    assert.deepEqual(atlas.frames.idle_front_00.spriteSourceSize, { x: 7, y: 3, w: 18, h: 26 });
    const sheet = await decodePng(await readFile(path.join(asset, "output", "hero.png")));
    for (const [name, [x0, y0, x1, y1]] of Object.entries(boxes)) {
      const entry = atlas.frames[name];
      const rebuilt = new Uint8Array(32 * 32 * 4);
      for (let y = 0; y < entry.frame.h; y++) {
        for (let x = 0; x < entry.frame.w; x++) {
          const s = ((entry.frame.y + y) * sheet.width + (entry.frame.x + x)) * 4;
          const d = ((entry.spriteSourceSize.y + y) * 32 + (entry.spriteSourceSize.x + x)) * 4;
          rebuilt.set(sheet.data.subarray(s, s + 4), d);
        }
      }
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) {
          const d = (y * 32 + x) * 4;
          const inside = x >= x0 && x < x1 && y >= y0 && y < y1;
          assert.deepEqual([...rebuilt.subarray(d, d + 4)], inside ? [30, 90, 250, 255] : [0, 0, 0, 0]);
        }
      }
    }

    // Re-pack keeps editor tuning unless fresh=true
    atlas.frames.idle_front_00.anchor = { x: 0.25, y: 0.75 };
    atlas.frames.idle_front_00.duration = 250;
    atlas.states = { idle: { animation: "idle_front", loop: true } };
    atlas.initial = "idle";
    await writeFile(path.join(asset, "output", "atlas.json"), JSON.stringify(atlas));

    const repacked = await packAssetDisk(asset, request);
    assert.deepEqual(repacked.frames.idle_front_00.anchor, { x: 0.25, y: 0.75 });
    assert.equal(repacked.frames.idle_front_00.duration, 250);
    assert.equal(repacked.initial, "idle");
    assert.ok("states" in repacked);

    const fresh = await packAssetDisk(asset, request, { fresh: true });
    assert.equal(fresh.frames.idle_front_00.duration, 100);
    assert.ok(!("states" in fresh));

    // Deduplication with dirty hidden RGB under alpha == 0 + gutter spacing
    const dedupDir = path.join(tmp, "dedup");
    await mkdir(path.join(dedupDir, "frames"), { recursive: true });
    await writeBoxFrame(path.join(dedupDir, "frames", "idle_00.png"), 32, [8, 8, 24, 24], [30, 90, 250], [255, 10, 20, 0]);
    await writeBoxFrame(path.join(dedupDir, "frames", "idle_01.png"), 32, [8, 8, 24, 24], [30, 90, 250], [10, 255, 200, 0]);
    await writeBoxFrame(path.join(dedupDir, "frames", "idle_02.png"), 32, [2, 2, 30, 30], [30, 90, 250], [0, 0, 0, 0]);
    const dedupAtlas = await packAssetDisk(dedupDir, {
      frame_size: 32,
      asset_type: "effect",
      animations: [{ action: "idle", frames: 3 }],
    });
    assert.deepEqual(dedupAtlas.frames.idle_00.frame, dedupAtlas.frames.idle_01.frame);
    assert.deepEqual(dedupAtlas.frames.idle_00.anchor, { x: 0.5, y: 0.5 });
    const a = dedupAtlas.frames.idle_00.frame;
    const b = dedupAtlas.frames.idle_02.frame;
    assert.ok(a.x + a.w + GUTTER_PX <= b.x || b.x + b.w + GUTTER_PX <= a.x || a.y + a.h + GUTTER_PX <= b.y || b.y + b.h + GUTTER_PX <= a.y);

    // Missing frame fails loudly
    await unlink(path.join(asset, "frames", "swim_00.png"));
    await assert.rejects(packAssetDisk(asset, request), /swim_00\.png/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Per-Frame & Sequence QA Tests (ported from test_qa.py & test_qa_sequence.py)
// ---------------------------------------------------------------------------

async function writeSwingingFrame(filePath, {
  size = 128,
  phase = 0,
  scale = 1.0,
  colour = [200, 60, 60],
  body = [30, 56],
  shift = [0, 0],
  fmt = "PNG",
} = {}) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 0; data[i + 1] = 255; data[i + 2] = 0; data[i + 3] = 255;
  }
  const fill = (top, bottom, left, right, rgb) => {
    for (let y = Math.max(0, top); y < Math.min(size, Math.max(0, bottom)); y++) {
      for (let x = Math.max(0, left); x < Math.min(size, Math.max(0, right)); x++) {
        const o = (y * size + x) * 4;
        data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2]; data[o + 3] = 255;
      }
    }
  };
  const cx = Math.floor(size / 2) + shift[0];
  const cy = Math.floor(size / 2) + shift[1];
  const w = Math.trunc(body[0] * scale);
  const h = Math.trunc(body[1] * scale);
  const head = Math.trunc(12 * scale);
  const top = cy - Math.floor(h / 2);
  fill(top, top + h, cx - Math.floor(w / 2), cx + Math.floor(w / 2), colour);
  fill(top - head, top, cx - Math.floor(head / 2), cx + Math.floor(head / 2), [230, 190, 150]);
  const armTop = top + Math.trunc(phase * 7 * scale);
  fill(armTop, armTop + Math.trunc(20 * scale), cx + Math.floor(w / 2), cx + Math.floor(w / 2) + Math.trunc(8 * scale), [240, 200, 60]);

  const bytes = fmt === "JPEG" ? encodeJpeg(size, size, data) : await encodePng(size, size, data);
  await writeFile(filePath, bytes);
}

test("qa: missing frame, renamed JPEG, unkeyable background, pending visual review, drift & checkerboard hints", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-qa-test-"));
  try {
    await mkdir(path.join(tmp, "frames"), { recursive: true });

    // Missing frame
    let report = await runQaDisk(tmp, { frameNames: ["idle_front_00"], expectedSize: 64, skipVision: true });
    assert.equal(report.frames.idle_front_00.status, "fail");
    assert.match(report.frames.idle_front_00.repair_hint, /missing or invalid PNG/);

    // Renamed JPEG
    const jpegData = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < jpegData.length; i += 4) { jpegData[i + 1] = 255; jpegData[i + 3] = 255; }
    await writeFile(path.join(tmp, "frames", "idle_front_00.png"), encodeJpeg(64, 64, jpegData));
    report = await runQaDisk(tmp, { frameNames: ["idle_front_00"], expectedSize: 64, skipVision: true });
    assert.equal(report.frames.idle_front_00.checks.exists.detail, "File is JPEG data, not PNG");
    assert.match(report.frames.idle_front_00.repair_hint, /real PNG/);

    // Unkeyable grey background: transparent vs chroma hint
    const grey = new Uint8Array(64 * 64 * 4).fill(240);
    for (let i = 3; i < grey.length; i += 4) grey[i] = 255;
    await writeFile(path.join(tmp, "frames", "idle_front_00.png"), await encodePng(64, 64, grey));
    const transReport = await runQaDisk(tmp, { frameNames: ["idle_front_00"], expectedSize: 64, skipVision: true, background: "transparent" });
    assert.match(transReport.frames.idle_front_00.repair_hint, /transparent background/i);
    const chromaReport = await runQaDisk(tmp, { frameNames: ["idle_front_00"], expectedSize: 64, skipVision: true, background: "chroma" });
    assert.equal(chromaReport.frames.idle_front_00.checks.chroma_key.pass, false);
    assert.match(chromaReport.frames.idle_front_00.repair_hint, /solid chroma-key colour/);

    // Pending visual QA returns warn
    await writeBoxFrame(path.join(tmp, "frames", "idle_front_00.png"), 64, [20, 20, 44, 44], [220, 80, 80], [0, 255, 0, 255]);
    const warnReport = await runQaDisk(tmp, { frameNames: ["idle_front_00"], expectedSize: 64, skipVision: false });
    assert.equal(warnReport.overall, "warn");
    assert.equal(warnReport.frames.idle_front_00.checks.vision_qa.status, "pending");

    // Centroid drift across animation boundary is ignored, within same animation fails
    await writeBoxFrame(path.join(tmp, "frames", "idle_front_00.png"), 64, [4, 20, 20, 44], [220, 80, 80], [0, 255, 0, 255]);
    await writeBoxFrame(path.join(tmp, "frames", "walk_front_00.png"), 64, [44, 20, 60, 44], [220, 80, 80], [0, 255, 0, 255]);
    const crossAnim = await runQaDisk(tmp, { frameNames: ["idle_front_00", "walk_front_00"], expectedSize: 64, skipVision: true });
    assert.equal(crossAnim.overall, "pass");
    assert.ok(!("inter_frame_drift" in crossAnim.frames.walk_front_00.checks));

    await writeBoxFrame(path.join(tmp, "frames", "open_front_00.png"), 64, [4, 20, 20, 44], [220, 80, 80], [0, 255, 0, 255]);
    await writeBoxFrame(path.join(tmp, "frames", "open_front_01.png"), 64, [44, 20, 60, 44], [220, 80, 80], [0, 255, 0, 255]);
    const sameAnim = await runQaDisk(tmp, { frameNames: ["open_front_00", "open_front_01"], expectedSize: 64, skipVision: true, assetType: "object" });
    assert.equal(sameAnim.overall, "fail");
    assert.match(sameAnim.frames.open_front_01.repair_hint, /static object body/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("qa sequence: clean pass, duplicates, loop duplicate, no_motion, scale/pose drift, colour drift, edge contact & renamed JPEG sequence", async () => {
  const namesOf = (n, anim = "walk_front") => Array.from({ length: n }, (_, i) => `${anim}_${String(i).padStart(2, "0")}`);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-qaseq-test-"));
  try {
    const framesDir = path.join(tmp, "frames");
    await mkdir(framesDir, { recursive: true });
    const writeClean = async (names) => {
      for (let i = 0; i < names.length; i++) {
        await writeSwingingFrame(path.join(framesDir, `${names[i]}.png`), { phase: i });
      }
    };

    // 1. Clean 6-frame animation passes 100/100
    const names6 = namesOf(6);
    await writeClean(names6);
    let report = await runQaDisk(tmp, { frameNames: names6, expectedSize: 128, skipVision: true });
    assert.equal(report.overall, "pass");
    assert.equal(report.score, 100);
    assert.deepEqual(report.animations.walk_front, { score: 100, issues: [], hints: [] });

    // 2. Duplicate frame names copied frame (score 85)
    await writeSwingingFrame(path.join(framesDir, "walk_front_03.png"), { phase: 2 });
    report = await runQaDisk(tmp, { frameNames: names6, expectedSize: 128, skipVision: true });
    assert.equal(report.overall, "fail");
    assert.equal(report.frames.walk_front_03.checks.duplicate_frame.nearest, "walk_front_02");
    assert.match(report.frames.walk_front_03.repair_hint, /between walk_front_02 and walk_front_04; it duplicates walk_front_02/);
    assert.equal(report.animations.walk_front.score, 85);

    // 3. Last frame copying frame 0 gets loop hint
    const names5 = namesOf(5);
    await writeClean(names5);
    await writeSwingingFrame(path.join(framesDir, "walk_front_04.png"), { phase: 0 });
    report = await runQaDisk(tmp, { frameNames: names5, expectedSize: 128, skipVision: true });
    assert.match(report.frames.walk_front_04.repair_hint, /Redraw walk_front_04 as the step leading back into walk_front_00/);

    // 4. Static animation reported once as no_motion (score 40)
    const idle4 = namesOf(4, "idle_front");
    for (const n of idle4) await writeSwingingFrame(path.join(framesDir, `${n}.png`), { phase: 1 });
    report = await runQaDisk(tmp, { frameNames: idle4, expectedSize: 128, skipVision: true });
    assert.deepEqual(report.animations.idle_front.issues.map((i) => i.check), ["no_motion"]);
    assert.equal(report.animations.idle_front.score, 40);

    // 5. Rescaled subject is scale_drift; crouch with same area is NOT scale_drift
    await writeClean(names6);
    await writeSwingingFrame(path.join(framesDir, "walk_front_03.png"), { phase: 3, scale: 1.3 });
    report = await runQaDisk(tmp, { frameNames: names6, expectedSize: 128, skipVision: true });
    assert.equal(report.frames.walk_front_03.checks.scale_drift.pass, false);
    assert.match(report.frames.walk_front_03.repair_hint, /Redraw walk_front_03 at the scale of/);

    const jump6 = namesOf(6, "jump_front");
    await writeClean(jump6);
    await writeSwingingFrame(path.join(framesDir, "jump_front_02.png"), { phase: 1, body: [45, 37] });
    report = await runQaDisk(tmp, { frameNames: jump6, expectedSize: 128, skipVision: true });
    assert.ok(report.frames.jump_front_02.checks.scale_drift.height_ratio < 0.85);
    assert.equal(report.frames.jump_front_02.checks.scale_drift.pass, true);

    // 6. Recoloured subject is colour_drift with palette hint
    await writeClean(names6);
    await writeSwingingFrame(path.join(framesDir, "walk_front_02.png"), { phase: 2, colour: [60, 60, 210] });
    report = await runQaDisk(tmp, { frameNames: names6, expectedSize: 128, skipVision: true });
    assert.equal(report.frames.walk_front_02.checks.colour_drift.pass, false);
    assert.ok(report.frames.walk_front_02.checks.colour_drift.overlap < COLOUR_MIN_OVERLAP);
    assert.match(report.frames.walk_front_02.repair_hint, /Match walk_front_02's palette to walk_front_0\d: mostly red/);
    assert.match(report.frames.walk_front_02.repair_hint, /without the blue areas/);

    // 7. Cropped subject touches top edge (score 90)
    await writeSwingingFrame(path.join(framesDir, "crop_00.png"), { shift: [0, -45] });
    report = await runQaDisk(tmp, { frameNames: ["crop_00"], expectedSize: 128, skipVision: true });
    assert.deepEqual(report.frames.crop_00.checks.edge_contact.sides, ["top"]);
    assert.equal(report.animations.crop.score, 90);

    // 8. Renamed JPEG frames still get sequence checks (exists -60, colour_drift -10 -> score 30)
    const jpegNames = namesOf(5, "idle_loop");
    for (let i = 0; i < jpegNames.length; i++) {
      await writeSwingingFrame(path.join(framesDir, `${jpegNames[i]}.png`), {
        phase: i,
        colour: i === 3 ? [60, 60, 210] : [200, 60, 60],
        fmt: "JPEG",
      });
    }
    report = await runQaDisk(tmp, { frameNames: jpegNames, expectedSize: 128, skipVision: true, assetType: "effect" });
    assert.equal(report.frames.idle_loop_03.checks.exists.detail, "File is JPEG data, not PNG");
    assert.equal(report.frames.idle_loop_03.checks.colour_drift.pass, false);
    assert.ok(report.frames.idle_loop_03.repair_hint.startsWith("Re-export the frame as a real PNG"));
    assert.match(report.frames.idle_loop_03.repair_hint, /Match idle_loop_03's palette/);
    assert.deepEqual(report.animations.idle_loop.issues.map((i) => i.check), ["exists", "colour_drift"]);
    assert.equal(report.animations.idle_loop.score, 30);

    // 9. Penalty capping & floor at 0
    const names8 = namesOf(8);
    const mockReports = Object.fromEntries(names8.map((n, idx) => [
      n,
      {
        status: idx < 2 ? "fail" : "pass",
        checks: {
          exists: { pass: true },
          dimensions: { pass: true },
          ...(idx < 2 ? { alpha_coverage: { pass: false, detail: "alpha_coverage failed" } } : {}),
        },
      },
    ]));
    const findings = [
      ...names8.slice(2, 7).map((n) => ({ check: "colour_drift", frames: [n], detail: "d", hint: `hint ${n}` })),
      { check: "duplicate_frame", frames: ["walk_front_07"], detail: "d", hint: "hint dup" },
    ];
    const animSummary = _animationReport(names8, mockReports, findings, "character");
    assert.equal(animSummary.score, 100 - 20 - 30 - 15);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Output Policy & Pack Gate Tests (ported from test_output_policy.py & test_pack_gate.py)
// ---------------------------------------------------------------------------

test("output policy: failed serialization preserves previous report, symlink aliases are refused, and row frame limit fails early", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-policy-test-"));
  try {
    const asset = path.join(tmp, "hero");
    for (const d of ["frames", "output", "raw"]) await mkdir(path.join(asset, d), { recursive: true });
    const req = { frame_size: 64, animations: [{ action: "idle", frames: 1 }] };
    await writeBoxFrame(path.join(asset, "frames", "idle_00.png"), 64, [16, 16, 48, 48], [220, 40, 40], [0, 0, 0, 0]);
    await writeBoxFrame(path.join(asset, "raw", "idle.png"), 64, [16, 16, 48, 48], [220, 40, 40], [0, 0, 0, 0]);

    // Non-serializable report preserves previous qa-report.json
    const reportPath = path.join(asset, "qa-report.json");
    await writeFile(reportPath, "{}");
    await assert.rejects(writeQaReportDisk({ overall: () => {} }, reportPath), TypeError);
    assert.equal(await readFile(reportPath, "utf8"), "{}");

    // Symlink targets refused across all writers
    const backing = path.join(asset, "backing");
    await writeFile(backing, "{}");
    const cwebp = await findCwebp();
    const ops = [
      ["qa-report.json", () => writeQaReportDisk({ overall: "pass" }, reportPath)],
      ["raw/idle.guide.png", () => writeGuideDisk(asset, req, "idle")],
      ["raw/idle.json", () => extractRowDisk(asset, req, "idle", path.join(asset, "raw/idle.png"), { replace: true })],
      ["frames/idle_00.png", () => extractRowDisk(asset, req, "idle", path.join(asset, "raw/idle.png"), { replace: true })],
      ["output/hero.png", () => packAssetDisk(asset, req, { fresh: true })],
      ...(cwebp ? [["output/hero.webp", () => packAssetDisk(asset, req, { fresh: true })]] : []),
      ["output/atlas.json", () => packAssetDisk(asset, req, { fresh: true })],
    ];

    for (const [rel, op] of ops) {
      const target = path.join(asset, rel);
      const orig = await readFile(target).catch(() => null);
      await unlink(target).catch(() => {});
      await symlink(backing, target);
      try {
        await assert.rejects(op(), /symlink/i, `expected symlink rejection on ${rel}`);
        assert.equal((await lstat(target)).isSymbolicLink(), true);
      } finally {
        await unlink(target).catch(() => {});
        if (orig) await writeFile(target, orig);
      }
    }

    // Row > 24 frames fails before touching guide or raw image
    const overReq = { frame_size: 64, animations: [{ action: "idle", frames: 25 }] };
    await assert.rejects(writeGuideDisk(asset, overReq, "idle"), /1 to 24 frames/);
    await assert.rejects(extractRowDisk(asset, overReq, "idle", path.join(asset, "raw/idle.png"), { replace: true }), /1 to 24 frames/);

    // Sync rejects symlinked frames/ directory
    await rm(path.join(asset, "frames"), { recursive: true, force: true });
    await mkdir(path.join(asset, "sources"), { recursive: true });
    await writeFile(path.join(asset, "sources", "idle_1234567890123.png"), "");
    await symlink(path.join(asset, "sources"), path.join(asset, "frames"));
    await assert.rejects(syncFramesDisk(asset), OutputError);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("pack gate: enforces both overall='pass' and visual_qa.status='pass'", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-gate-test-"));
  try {
    const p = path.join(tmp, "qa-report.json");
    await writeFile(p, "[]");
    await assert.rejects(requirePackApproval(tmp), /QA report must be a JSON object/);

    await writeFile(p, JSON.stringify({ overall: "pass", visual_qa: "pass" }));
    await assert.rejects(requirePackApproval(tmp), /visual_qa must be a JSON object/);

    await writeFile(p, JSON.stringify({ overall: "pass", visual_qa: { status: "fail" } }));
    await assert.rejects(requirePackApproval(tmp), /visual_qa\.status/);

    await writeFile(p, JSON.stringify({ overall: "pass", visual_qa: { status: "pass" } }));
    await requirePackApproval(tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("security: rejects PNG decompression bombs, oversized PNG/JPEG headers, malformed JPEG segments, and previousAtlas prototype pollution", async () => {
  // 1. Oversized PNG IHDR header (16384x16384 = 1 GiB RGBA) rejected before decompressing IDAT
  const validSmallPng = await encodePng(4, 4, new Uint8Array(4 * 4 * 4));
  const oversizedPng = new Uint8Array(validSmallPng);
  // Mutate IHDR width & height to 16384x16384 and recompute IHDR CRC so detectImageFormat passes
  const ihdrView = new DataView(oversizedPng.buffer);
  ihdrView.setUint32(16, 16384, false);
  ihdrView.setUint32(20, 16384, false);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32Buf = (slice) => {
    let c = 0xffffffff;
    for (let i = 0; i < slice.length; i++) c = crcTable[(c ^ slice[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  ihdrView.setUint32(29, crc32Buf(oversizedPng.subarray(12, 29)), false);
  await assert.rejects(decodePng(oversizedPng), /exceed safety limit/);

  // 2. PNG zlib decompression bomb (declared 4x4, but IDAT expands to 2 MiB of zeros)
  const bombRaw = new Uint8Array(2 * 1024 * 1024);
  const cs = new CompressionStream("deflate");
  const w = cs.writable.getWriter();
  w.write(bombRaw).then(() => w.close());
  const compChunks = [];
  const r = cs.readable.getReader();
  while (true) {
    const { value, done } = await r.read();
    if (done) break;
    compChunks.push(value);
  }
  const compLen = compChunks.reduce((acc, c) => acc + c.byteLength, 0);
  const compData = new Uint8Array(compLen);
  let off = 0;
  for (const c of compChunks) { compData.set(c, off); off += c.byteLength; }

  const ihdrChunk = validSmallPng.subarray(0, 33); // 8 sig + 25 IHDR
  const idatChunk = new Uint8Array(12 + compData.length);
  const idatView = new DataView(idatChunk.buffer);
  idatView.setUint32(0, compData.length, false);
  idatChunk.set([73, 68, 65, 84], 4); // "IDAT"
  idatChunk.set(compData, 8);
  idatView.setUint32(8 + compData.length, crc32Buf(idatChunk.subarray(4, 8 + compData.length)), false);
  const iendChunk = validSmallPng.subarray(validSmallPng.length - 12);
  const bombPng = new Uint8Array(ihdrChunk.length + idatChunk.length + iendChunk.length);
  bombPng.set(ihdrChunk, 0);
  bombPng.set(idatChunk, ihdrChunk.length);
  bombPng.set(iendChunk, ihdrChunk.length + idatChunk.length);
  await assert.rejects(decodePng(bombPng), /decompressed stream exceeds/);

  // 3. Malformed JPEG segment length (segLen = 0) & oversized SOF0 dimensions
  const badSegJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xd9]);
  assert.throws(() => decodeJpeg(badSegJpeg), /Invalid JPEG segment length/);
  const bigSofJpeg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x40, 0x00, 0x40, 0x00, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  assert.throws(() => decodeJpeg(bigSofJpeg), /exceed safety limit/);

  // 4. packer.js previousAtlas prototype pollution resistance
  const frameRgba = new Uint8Array(32 * 32 * 4);
  frameRgba[16 * 32 * 4 + 16 * 4 + 3] = 255;
  const frameBytes = await encodePng(32, 32, frameRgba);
  const maliciousPrev = JSON.parse('{"__proto__":{"pollutedPacker":true},"constructor":{"bad":1},"customNote":"kept"}');
  const packed = await packFramesInMemory({
    assetName: "hero",
    request: {
      character: "hero",
      style: "pixel",
      frame_size: 32,
      asset_type: "character",
      background: "transparent",
      row_resolution: "1k",
      animations: [{ action: "idle", direction: "", frames: 1, fps: 8 }],
    },
    getFrameInput: () => frameBytes,
    previousAtlas: maliciousPrev,
    fresh: false,
  });
  assert.equal(({}).pollutedPacker, undefined);
  assert.equal(Object.getPrototypeOf(packed.atlas), Object.prototype);
  assert.equal(packed.atlas.customNote, "kept");
});
