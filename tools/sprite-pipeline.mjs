#!/usr/bin/env node
// Pure Node.js disk wrapper & CLI for the isomorphic JS sprite pipeline.
// Replaces tools/sprite_pipeline/*.py completely — zero Python runtime required.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parse as parseYaml } from "yaml";

import { packFramesInMemory } from "../webeditor/src/pipeline/packer.js";
import { decodeImage, encodePng } from "../webeditor/src/pipeline/png.js";
import { runQaSuiteInMemory } from "../webeditor/src/pipeline/qa.js";
import {
  animationRowSpecs,
  canvasForResolution,
  drawGuide,
  extractPoses,
  planLayout,
  RowError,
  SAFE_MARGIN,
  upscaleFactor,
} from "../webeditor/src/pipeline/row.js";
import { frameSpecs, validateAtlasSchema, validateRequest } from "../webeditor/src/pipeline/spec.js";

const execFileAsync = promisify(execFile);

export class OutputError extends Error {
  constructor(message) {
    super(message);
    this.name = "OutputError";
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verify every directory segment from `baseDir` down to `targetDir` is a real directory (never a symlink),
 * creating missing directories when `create` is true.
 */
export async function ensureRealDirectory(baseDir, targetDir, { create = true } = {}) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetDir);
  const baseInfo = await lstat(resolvedBase);
  if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
    throw new OutputError(`Refusing to use symlink or non-directory base: ${resolvedBase}`);
  }
  if (resolvedTarget === resolvedBase) return resolvedBase;

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new OutputError(`Target directory escapes asset root: ${resolvedTarget}`);
  }

  let current = resolvedBase;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === ".") continue;
    current = path.join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new OutputError(`Refusing to follow directory symlink: ${current}`);
      }
      if (!info.isDirectory()) {
        throw new OutputError(`Expected a directory at ${current}`);
      }
    } catch (err) {
      if (err instanceof OutputError) throw err;
      if (err.code !== "ENOENT") throw err;
      if (!create) throw err;
      await mkdir(current);
    }
  }
  return current;
}

/**
 * Throw `OutputError` if `targetPath` exists as a symbolic link.
 */
export async function rejectSymlinkTarget(targetPath) {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new OutputError(`Refusing to overwrite symlink target: ${targetPath}`);
    }
  } catch (err) {
    if (err instanceof OutputError) throw err;
    if (err.code !== "ENOENT") throw err;
  }
}

/**
 * Stage one atomic write (`{ tempPath, targetPath }`) inside a verified real directory.
 */
async function stageAtomicFile(baseDir, targetPath, bytes) {
  const dir = path.dirname(targetPath);
  await ensureRealDirectory(baseDir, dir, { create: true });
  await rejectSymlinkTarget(targetPath);
  const tempPath = path.join(dir, `.tmp-${path.basename(targetPath)}-${process.pid}-${randomUUID()}`);
  await writeFile(tempPath, bytes, { flag: "wx" });
  return { tempPath, targetPath };
}

/**
 * Atomically write `bytes` to `targetPath` inside `baseDir`, rejecting symlinks along the path.
 */
export async function atomicWriteDisk(baseDir, targetPath, bytes) {
  const staged = await stageAtomicFile(baseDir, targetPath, bytes);
  try {
    await rejectSymlinkTarget(targetPath);
    await rename(staged.tempPath, staged.targetPath);
  } catch (err) {
    await unlink(staged.tempPath).catch(() => {});
    throw err;
  }
}

async function commitStagedFiles(stagedList) {
  try {
    for (const item of stagedList) {
      await rejectSymlinkTarget(item.targetPath);
    }
    for (const item of stagedList) {
      await rename(item.tempPath, item.targetPath);
    }
  } catch (err) {
    for (const item of stagedList) {
      await unlink(item.tempPath).catch(() => {});
    }
    throw err;
  }
}

export async function findCwebp() {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "cwebp");
    try {
      await access(candidate);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export async function loadRequestDisk(assetDir) {
  const reqPath = path.join(assetDir, "request.yml");
  let rawText;
  try {
    const info = await lstat(reqPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Error: ${reqPath} must be a regular file`);
    }
    rawText = await readFile(reqPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") throw new Error(`Error: ${reqPath} not found`);
    throw err;
  }
  const parsed = parseYaml(rawText);
  if (!parsed) throw new Error(`Error: ${reqPath} is empty`);
  return validateRequest(parsed, reqPath);
}

export async function requirePackApproval(assetDir) {
  const reportPath = path.join(assetDir, "qa-report.json");
  let raw;
  try {
    const info = await lstat(reportPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Packing blocked: ${reportPath} is missing. Run QA first.`);
    }
    raw = await readFile(reportPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error(`Packing blocked: ${reportPath} is missing. Run QA first.`);
    }
    throw err;
  }

  let report;
  try {
    report = JSON.parse(raw);
  } catch (exc) {
    throw new Error(`Packing blocked: invalid QA report: ${exc.message}`);
  }

  if (!isPlainObject(report)) {
    throw new Error("Packing blocked: QA report must be a JSON object.");
  }
  if (report.overall !== "pass") {
    throw new Error(`Packing blocked: QA overall is '${report.overall ?? "missing"}', expected 'pass'.`);
  }
  if (!isPlainObject(report.visual_qa)) {
    throw new Error("Packing blocked: visual_qa must be a JSON object.");
  }
  if (report.visual_qa.status !== "pass") {
    throw new Error("Packing blocked: visual_qa.status must be 'pass'; deterministic checks alone are insufficient.");
  }
}

/**
 * Write `raw/<animation>.guide.png` and return layout metadata (replaces `row.py:write_guide`).
 */
export async function writeGuideDisk(assetDir, request, animation) {
  const specs = animationRowSpecs(request, animation);
  const resolution = String(request.row_resolution ?? "4k").toLowerCase();
  const background = String(request.background ?? "transparent").toLowerCase();
  const layout = planLayout(specs.length, canvasForResolution(resolution));
  const guidePath = path.join(assetDir, "raw", `${animation}.guide.png`);
  const guideImage = drawGuide(layout, request.asset_type ?? "character", background);
  const pngBytes = await encodePng(guideImage.width, guideImage.height, guideImage.data);
  await atomicWriteDisk(assetDir, guidePath, pngBytes);
  const frameSize = Number(request.frame_size ?? 512);
  return {
    guide: guidePath,
    layout,
    pose_px: Math.round(layout.slot * (1 - 2 * SAFE_MARGIN)),
    upscale: Number(upscaleFactor(layout, frameSize).toFixed(2)),
    background,
    resolution,
  };
}

/**
 * Cut `rawPath` into declared frames under `frames/`; all or nothing (replaces `row.py:extract_row`).
 */
export async function extractRowDisk(assetDir, request, animation, rawPath, { replace = false } = {}) {
  const specs = animationRowSpecs(request, animation);
  const framesDir = path.join(assetDir, "frames");
  const targets = specs.map((spec) => path.join(framesDir, `${spec.name}.png`));

  const existing = [];
  for (const target of targets) {
    try {
      await lstat(target);
      existing.push(path.basename(target));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  if (existing.length > 0 && !replace) {
    throw new RowError(
      `${existing.length} frame(s) of '${animation}' already exist, first: ${existing[0]}; pass replace to overwrite`,
    );
  }

  // Validate directory & target symlink safety before touching anything
  const metadataPath = path.join(assetDir, "raw", `${animation}.json`);
  await ensureRealDirectory(assetDir, path.join(assetDir, "raw"), { create: true });
  await ensureRealDirectory(assetDir, framesDir, { create: true });
  await rejectSymlinkTarget(metadataPath);
  for (const target of targets) await rejectSymlinkTarget(target);

  const rawBytes = await readFile(rawPath);
  const decoded = await decodeImage(rawBytes);
  const layout = planLayout(specs.length, canvasForResolution(request.row_resolution ?? "4k"));
  const { frames, report } = extractPoses(
    decoded,
    layout,
    Number(request.frame_size ?? 512),
    request.asset_type ?? "character",
  );

  report.animation = animation;
  report.raw = String(rawPath);
  report.frames = targets.map((t) => path.basename(t));

  const staged = [];
  try {
    staged.push(
      await stageAtomicFile(assetDir, metadataPath, Buffer.from(`${JSON.stringify(report, null, 2)}\n`, "utf8")),
    );
    for (let i = 0; i < frames.length; i++) {
      const pngBytes = await encodePng(frames[i].width, frames[i].height, frames[i].data);
      staged.push(await stageAtomicFile(assetDir, targets[i], pngBytes));
    }
    await commitStagedFiles(staged);
  } catch (err) {
    for (const item of staged) await unlink(item.tempPath).catch(() => {});
    throw err;
  }

  return report;
}

function assertStrictlyJsonSerializable(value, seen = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite number in JSON report");
    return;
  }
  if (typeof value !== "object") {
    throw new TypeError(`Cannot serialize value of type ${typeof value}`);
  }
  if (seen.has(value)) throw new TypeError("Circular structure in JSON report");
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertStrictlyJsonSerializable(item, seen);
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("Report contains non-plain object instance");
    }
    for (const val of Object.values(value)) {
      if (val !== undefined) assertStrictlyJsonSerializable(val, seen);
    }
  }
  seen.delete(value);
}

/**
 * Serialize and atomically write `qa-report.json` (replaces `qa.py:write_report`).
 */
export async function writeQaReportDisk(report, outPath) {
  assertStrictlyJsonSerializable(report);
  const encoded = Buffer.from(JSON.stringify(report, null, 2), "utf8");
  const baseDir = path.dirname(outPath);
  await atomicWriteDisk(baseDir, outPath, encoded);
}

/**
 * Run deterministic QA on `assetDir` and return the report object (replaces `qa.py:run_suite`).
 */
export async function runQaDisk(assetDir, {
  frameNames,
  expectedSize = 512,
  skipVision = false,
  assetType = "character",
  background = "transparent",
}) {
  const framesDir = path.join(assetDir, "frames");
  try {
    const info = await lstat(framesDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new OutputError(`Refusing to read symlinked frames directory: ${framesDir}`);
    }
  } catch (err) {
    if (err instanceof OutputError) throw err;
    if (err.code !== "ENOENT") throw err;
  }

  return await runQaSuiteInMemory({
    assetName: path.basename(path.resolve(assetDir)),
    frameNames,
    expectedSize,
    skipVision,
    assetType,
    background,
    getFrameInput: async (name) => {
      const framePath = path.join(framesDir, `${name}.png`);
      try {
        const info = await lstat(framePath);
        if (!info.isFile() || info.isSymbolicLink() || info.size === 0) return null;
        return new Uint8Array(await readFile(framePath));
      } catch {
        return null;
      }
    },
  });
}

export function formatQaConsoleOutput(report, expectedSize, frameCount) {
  const lines = [
    `Running QA on ${frameCount} frames (size=${expectedSize})...`,
    `Overall: ${report.overall}`,
    `Score: ${report.score}/100 (lowest animation; deterministic checks only)`,
  ];
  for (const [animation, summary] of Object.entries(report.animations ?? {})) {
    lines.push(`  ${animation}: ${summary.score}/100`);
    for (const hint of (summary.hints ?? []).slice(0, 3)) {
      lines.push(`    - ${hint}`);
    }
    if ((summary.hints ?? []).length > 3) {
      lines.push(`    - ...and ${summary.hints.length - 3} more in qa-report.json`);
    }
  }
  for (const [name, fr] of Object.entries(report.frames ?? {})) {
    if (fr.status !== "pass") lines.push(`  ${name}: ${fr.status}`);
  }
  return lines.join("\n");
}

/**
 * Pack an asset directory's declared frames into `output/<asset>.png` (+ `.webp` if `cwebp` is available)
 * and `output/atlas.json` (replaces `packer.py:pack`).
 */
export async function packAssetDisk(assetDir, request, { fresh = false } = {}) {
  const assetName = path.basename(path.resolve(assetDir));
  const framesDir = path.join(assetDir, "frames");
  const outDir = path.join(assetDir, "output");
  const atlasPath = path.join(outDir, "atlas.json");
  const pngPath = path.join(outDir, `${assetName}.png`);
  const webpPath = path.join(outDir, `${assetName}.webp`);

  await ensureRealDirectory(assetDir, outDir, { create: true });
  await rejectSymlinkTarget(atlasPath);
  await rejectSymlinkTarget(pngPath);

  const cwebp = await findCwebp();
  if (cwebp) await rejectSymlinkTarget(webpPath);

  let previousAtlas = null;
  if (!fresh) {
    try {
      const prevRaw = await readFile(atlasPath, "utf8");
      const parsed = JSON.parse(prevRaw);
      if (isPlainObject(parsed)) previousAtlas = parsed;
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw new Error(`cannot merge into ${atlasPath}: ${err.message}`);
      }
    }
  }

  const packed = await packFramesInMemory({
    assetName,
    request,
    previousAtlas,
    fresh,
    imageExtension: ".png",
    getFrameInput: async (name) => {
      const framePath = path.join(framesDir, `${name}.png`);
      try {
        const info = await lstat(framePath);
        if (!info.isFile() || info.isSymbolicLink()) return null;
        return new Uint8Array(await readFile(framePath));
      } catch {
        return null;
      }
    },
  });

  await atomicWriteDisk(assetDir, pngPath, packed.sheetPngBytes);

  if (cwebp) {
    const tempWebp = path.join(outDir, `.tmp-${assetName}.webp-${process.pid}-${randomUUID()}`);
    try {
      await rejectSymlinkTarget(webpPath);
      await execFileAsync(cwebp, ["-q", "90", pngPath, "-o", tempWebp], { timeout: 60_000 });
      await rename(tempWebp, webpPath);
      packed.atlas.meta.image = `${assetName}.webp`;
    } catch {
      await unlink(tempWebp).catch(() => {});
    }
  }

  await atomicWriteDisk(assetDir, atlasPath, Buffer.from(`${JSON.stringify(packed.atlas, null, 2)}\n`, "utf8"));
  return packed.atlas;
}

/**
 * Strip `_<13+ digit timestamp>` suffixes from filenames in `assets/<name>/frames/` (replaces `cli.py:_cmd_sync`).
 */
export async function syncFramesDisk(assetDir) {
  const framesDir = path.join(assetDir, "frames");
  try {
    await ensureRealDirectory(assetDir, framesDir, { create: false });
  } catch (err) {
    if (err instanceof OutputError) throw err;
    if (err.code === "ENOENT") return { synced: [], missing: true };
    throw err;
  }

  const pattern = /^(.*?)_\d{13,}\.png$/;
  const entries = await readdir(framesDir);
  const synced = [];
  for (const name of entries) {
    const match = pattern.exec(name);
    if (!match) continue;
    const cleanName = `${match[1]}.png`;
    const srcPath = path.join(framesDir, name);
    const dstPath = path.join(framesDir, cleanName);
    await rejectSymlinkTarget(srcPath);
    await rejectSymlinkTarget(dstPath);
    await rename(srcPath, dstPath);
    synced.push([name, cleanName]);
  }
  return { synced, missing: false };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint (`node tools/sprite-pipeline.mjs <cmd> ...`)
// ---------------------------------------------------------------------------

async function runCli(argv) {
  const args = argv.filter((a) => a !== "-v" && a !== "--verbose");
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(
      "Usage: node tools/sprite-pipeline.mjs <row-guide|extract-row|sync|qa|pack|validate> ...",
    );
    return;
  }

  if (cmd === "row-guide") {
    const [, assetDir, animation] = args;
    if (!assetDir || !animation) throw new Error("Usage: row-guide <asset_dir> <animation>");
    try {
      const request = await loadRequestDisk(assetDir);
      const result = await writeGuideDisk(assetDir, request, animation);
      console.log(JSON.stringify(result));
    } catch (err) {
      if (err instanceof RowError) throw new Error(`Row guide failed: ${err.message}`);
      throw err;
    }
    return;
  }

  if (cmd === "extract-row") {
    const [, assetDir, animation, ...rest] = args;
    if (!assetDir || !animation) throw new Error("Usage: extract-row <asset_dir> <animation> [--raw PATH] [--replace]");
    let rawPath = path.join(assetDir, "raw", `${animation}.png`);
    let replace = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--replace") replace = true;
      else if (rest[i] === "--raw" && rest[i + 1]) rawPath = rest[++i];
    }
    try {
      const request = await loadRequestDisk(assetDir);
      const report = await extractRowDisk(assetDir, request, animation, rawPath, { replace });
      console.log(JSON.stringify(report));
    } catch (err) {
      if (err instanceof RowError) throw new Error(`Row extraction failed: ${err.message}`);
      throw err;
    }
    return;
  }

  if (cmd === "sync") {
    const [, assetDir] = args;
    if (!assetDir) throw new Error("Usage: sync <asset_dir>");
    const res = await syncFramesDisk(assetDir);
    if (res.missing) {
      console.log(`Error: ${path.join(assetDir, "frames")} not found.`);
      return;
    }
    for (const [from, to] of res.synced) console.log(`Synced: ${from} -> ${to}`);
    console.log(res.synced.length === 0 ? "No files needed syncing." : `Synced ${res.synced.length} files.`);
    return;
  }

  if (cmd === "qa") {
    const [, assetDir, ...rest] = args;
    if (!assetDir) throw new Error("Usage: qa <asset_dir> [--size N] [--skip-vision]");
    let fallbackSize = 512;
    let skipVision = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--skip-vision") skipVision = true;
      else if (rest[i] === "--size" && rest[i + 1]) fallbackSize = Number(rest[++i]);
    }
    const request = await loadRequestDisk(assetDir);
    const specs = frameSpecs(request);
    const frameNames = specs.map((s) => s.name);
    const expectedSize = request.frame_size ?? fallbackSize;
    const report = await runQaDisk(assetDir, {
      frameNames,
      expectedSize,
      skipVision,
      assetType: request.asset_type,
      background: request.background,
    });
    await writeQaReportDisk(report, path.join(assetDir, "qa-report.json"));
    console.log(formatQaConsoleOutput(report, expectedSize, frameNames.length));
    return;
  }

  if (cmd === "pack") {
    const [, assetDir, ...rest] = args;
    if (!assetDir) throw new Error("Usage: pack <asset_dir> [--size N] [--fresh]");
    let fresh = false;
    let fallbackSize = 512;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--fresh") fresh = true;
      else if (rest[i] === "--size" && rest[i + 1]) fallbackSize = Number(rest[++i]);
    }
    await requirePackApproval(assetDir);
    const request = await loadRequestDisk(assetDir);
    if (!request.frame_size) request.frame_size = fallbackSize;
    console.log(`Packing ${assetDir} (size=${request.frame_size})...`);
    let atlas;
    try {
      atlas = await packAssetDisk(assetDir, request, { fresh });
    } catch (err) {
      throw new Error(`Packing failed: ${err.message}`);
    }
    const errors = validateAtlasSchema(atlas);
    if (errors.length > 0) {
      console.log("Atlas validation warnings:");
      for (const e of errors) console.log(`  ${e}`);
    } else {
      console.log("Atlas validates OK");
    }
    console.log(`Output: ${path.join(assetDir, "output")}`);
    return;
  }

  if (cmd === "validate") {
    const [, atlasPath] = args;
    if (!atlasPath) throw new Error("Usage: validate <atlas_path>");
    const atlas = JSON.parse(await readFile(atlasPath, "utf8"));
    const errors = validateAtlasSchema(atlas);
    if (errors.length > 0) {
      console.log(`Validation failed (${errors.length} errors):`);
      for (const e of errors) console.log(`  ${e}`);
      process.exitCode = 1;
    } else {
      console.log("Valid ✓");
    }
    return;
  }

  throw new Error(`Unknown command '${cmd}'`);
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
