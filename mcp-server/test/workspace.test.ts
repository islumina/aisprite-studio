import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  getAnimationOutline,
  getGenerationTask,
  getPendingTasks,
  getReferenceTask,
  getRowTask,
  getRowTaskPreview,
  listAssets,
  parsePng,
  readQaReport,
  runDeterministicQa,
  runPipeline,
  submitFrame,
  submitReference,
  submitRow,
  summariseQaReport,
} from "../src/workspace.js";

function png(width: number, height: number): Buffer {
  const value = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(value);
  value.writeUInt32BE(width, 16);
  value.writeUInt32BE(height, 20);
  return value;
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "aisprite-studio-mcp-"));
  const dir = path.join(root, "assets", "hero");
  await mkdir(path.join(dir, "frames"), { recursive: true });
  await writeFile(path.join(dir, "request.yml"), [
    "character: hero",
    "style: pixel art",
    "frame_size: 64",
    "asset_type: character",
    "animations:",
    "  - action: idle",
    "    direction: front",
    "    frames: 2",
  ].join("\n"));
  await writeFile(path.join(dir, "tpose.png"), png(64, 64));
  return root;
}

test("lists valid generation assets", async () => {
  const root = await fixture();
  const assets = await listAssets(root);
  assert.equal(assets.length, 1);
  assert.deepEqual(assets[0], {
    name: "hero",
    asset_type: "character",
    frame_size: 64,
    expected_frames: 2,
    generated_frames: 0,
    qa_status: "missing",
    has_reference: true,
  });
});

test("returns the first missing frame with its canonical reference", async () => {
  const root = await fixture();
  const task = await getGenerationTask(root, "hero");
  assert.equal(task.frame.name, "idle_front_00");
  assert.equal(task.reference_paths.length, 1);
  assert.match(task.prompt, /64x64 PNG/);
});

test("marks existing generated references as unapproved and supports explicit repair", async () => {
  const root = await fixture();
  const task = await getReferenceTask(root, "hero");
  assert.match(task.reference_warning, /failure artifacts/);
  assert.equal(task.reference_paths.length, 1);
  await assert.rejects(submitReference(root, "hero", png(64, 64).toString("base64"), false), /already exists/);
  const result = await submitReference(root, "hero", png(64, 64).toString("base64"), true);
  assert.equal(result.path, "assets/hero/tpose.png");
});

test("validates dimensions and refuses accidental overwrite", async () => {
  const root = await fixture();
  await assert.rejects(
    submitFrame(root, "hero", "idle_front_00", png(32, 32).toString("base64"), false),
    /must be 64x64/,
  );
  const result = await submitFrame(root, "hero", "idle_front_00", png(64, 64).toString("base64"), false);
  assert.equal(result.width, 64);
  assert.deepEqual(parsePng(await readFile(path.join(root, result.path))), { width: 64, height: 64 });
  await assert.rejects(
    submitFrame(root, "hero", "idle_front_00", png(64, 64).toString("base64"), false),
    /already exists/,
  );
});

test("rejects undeclared frames and traversal identifiers", async () => {
  const root = await fixture();
  await assert.rejects(getGenerationTask(root, "../hero"), /asset must contain only/);
  await assert.rejects(
    submitFrame(root, "hero", "idle_front_99", png(64, 64).toString("base64"), false),
    /not declared/,
  );
  await assert.rejects(
    submitFrame(root, "hero", "idle_front_00", "not base64====", false),
    /canonical base64/,
  );
});

test("does not follow asset image or frames directory symlinks", async () => {
  const root = await fixture();
  const assetDir = path.join(root, "assets", "hero");
  await rename(path.join(assetDir, "tpose.png"), path.join(assetDir, "original-tpose.png"));
  await symlink("/etc/hosts", path.join(assetDir, "tpose.png"));
  await assert.rejects(getGenerationTask(root, "hero"), /no usable/);

  await rename(path.join(assetDir, "frames"), path.join(assetDir, "original-frames"));
  await symlink(tmpdir(), path.join(assetDir, "frames"));
  await assert.rejects(
    submitFrame(root, "hero", "idle_front_00", png(64, 64).toString("base64"), false),
    /real directory/,
  );
});

test("names frames without a direction and outlines the animation", async () => {
  const root = await fixture();
  const dir = path.join(root, "assets", "fish");
  await mkdir(path.join(dir, "frames"), { recursive: true });
  await writeFile(path.join(dir, "request.yml"), [
    "style: flat",
    "frame_size: 64",
    "asset_type: character",
    "animations:",
    "  - action: swim",
    "    direction: \"\"",
    "    frames: 2",
  ].join("\n"));
  await writeFile(path.join(dir, "tpose.png"), png(64, 64));
  await writeFile(path.join(dir, "frames", "swim_00.png"), png(64, 64));

  const pending = await getPendingTasks(root, "fish");
  assert.deepEqual(pending.map((task) => task.frame.name), ["swim_01"]);
  assert.match(pending[0]!.prompt, /Continue motion from swim_00\.png/);
  assert.equal(pending[0]!.reference_paths.length, 2);

  const outline = await getAnimationOutline(root, "fish", "swim");
  assert.deepEqual(outline.frames.map((frame) => frame.name), ["swim_00", "swim_01"]);
  await assert.rejects(getAnimationOutline(root, "fish", "walk"), /not declared/);
});

test("frame prompts carry the pose and facing for known actions", async () => {
  const root = await fixture();
  const task = await getGenerationTask(root, "hero", "idle_front_01");
  assert.match(task.prompt, /facing the viewer/);
  assert.match(task.prompt, /Pose: slight inhale/);
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Row tasks run the Python pipeline from the workspace root, so the fixture links it in.
async function rowFixture(): Promise<string> {
  const root = await fixture();
  await symlink(path.join(REPO, "tools"), path.join(root, "tools"));
  return root;
}

function drawRow(root: string, poses: number, slots = 2, resolution = "1k", background = "transparent"): string {
  const script = [
    "import base64, io, sys",
    "import numpy as np",
    "from PIL import Image, ImageDraw",
    "from tools.sprite_pipeline import row",
    "canvas = row.canvas_for_resolution(sys.argv[3])",
    "layout = row.plan_layout(int(sys.argv[1]), canvas=canvas)",
    "bg = sys.argv[4]",
    "if bg == 'chroma':",
    "    image = row.draw_guide(layout, 'character', background='chroma')",
    "    fill = (200, 40, 40)",
    "else:",
    "    image = Image.new('RGBA', layout.canvas, (0, 0, 0, 0))",
    "    fill = (200, 40, 40, 255)",
    "draw = ImageDraw.Draw(image)",
    "x0, y0 = layout.origin",
    "for i in range(int(sys.argv[2])):",
    "    left = x0 + (i % layout.columns) * layout.slot + layout.slot // 3",
    "    top = y0 + (i // layout.columns) * layout.slot + layout.slot // 4",
    "    draw.rectangle((left, top, left + layout.slot // 3, top + layout.slot // 2), fill=fill)",
    "buffer = io.BytesIO(); image.save(buffer, 'PNG'); print(base64.b64encode(buffer.getvalue()).decode())",
  ].join("\n");
  return execFileSync("python3", ["-c", script, String(slots), String(poses), resolution, background], { cwd: root, encoding: "utf8" }).trim();
}

test("returns a row task with 4K transparent defaults and supports chroma fallback", async () => {
  const root = await rowFixture();
  const task = await getRowTask(root, "hero");
  assert.equal(task.animation, "idle_front");
  assert.deepEqual(task.frames, ["idle_front_00", "idle_front_01"]);
  assert.deepEqual([task.layout.columns, task.layout.rows], [2, 1]);
  assert.deepEqual(task.layout.canvas, [3840, 2560]);
  assert.equal(task.warning, null);
  assert.match(task.prompt, /Draw all 2 frames of the 'idle' animation/);
  assert.match(task.prompt, /3840x2560/);
  assert.match(task.prompt, /transparent/i);
  assert.match(task.prompt, /1\. idle_front_00: neutral resting pose/);
  assert.equal(task.reference_paths.length, 2);
  await access(task.reference_paths[1]!);

  await writeFile(
    path.join(root, "assets", "hero", "request.yml"),
    JSON.stringify({ frame_size: 64, background: "chroma", row_resolution: "1k", animations: [{ action: "idle", direction: "front", frames: 2 }] }),
  );
  const chromaTask = await getRowTask(root, "hero");
  assert.deepEqual(chromaTask.layout.canvas, [1536, 1024]);
  assert.match(chromaTask.prompt, /green screen/);
});

test("writes a submitted row as frames, and names the mismatch when it cannot", async () => {
  const root = await rowFixture();
  await assert.rejects(submitRow(root, "hero", "idle_front", drawRow(root, 1), false), /found 1 pose\(s\), expected 2/);
  await assert.rejects(readdir(path.join(root, "assets", "hero", "frames")).then((files) => {
    if (files.length) throw new Error("frames written");
    throw new Error("empty");
  }), /empty/);

  const result = await submitRow(root, "hero", "idle_front", drawRow(root, 2), false);
  assert.deepEqual(result.frames, ["idle_front_00.png", "idle_front_01.png"]);
  const frame = parsePng(await readFile(path.join(root, "assets", "hero", "frames", "idle_front_01.png")));
  assert.deepEqual(frame, { width: 64, height: 64 });
  await assert.rejects(submitRow(root, "hero", "idle_front", drawRow(root, 2), false), /already exist/);
  await assert.rejects(submitRow(root, "hero", "walk_front", drawRow(root, 2), false), /not declared/);
});

test("supports concurrent replace writes without temp filename collision", async () => {
  const root = await fixture();
  const encoded = png(64, 64).toString("base64");
  const results = await Promise.all([
    submitFrame(root, "hero", "idle_front_00", encoded, true),
    submitFrame(root, "hero", "idle_front_00", encoded, true),
    submitFrame(root, "hero", "idle_front_00", encoded, true),
  ]);
  assert.equal(results.length, 3);
  const files = await readdir(path.join(root, "assets", "hero", "frames"));
  assert.deepEqual(files, ["idle_front_00.png"]);
});

test("summarises a QA report into scores, hints and failing frames", () => {
  const hints = Array.from({ length: 7 }, (_, index) => `hint ${index}`);
  const summary = summariseQaReport({
    asset: "hero",
    overall: "fail",
    score: 30,
    animations: {
      idle_front: { score: 30, issues: [{ check: "colour_drift", frames: ["idle_front_01"], detail: "x" }], hints },
      walk_front: { score: 100, issues: [], hints: [] },
    },
    frames: {
      idle_front_00: { status: "pass", checks: {} },
      idle_front_01: { status: "fail", checks: {}, repair_hint: "Match idle_front_01's palette to idle_front_00." },
      walk_front_00: { status: "fail", checks: {} },
    },
  });
  assert.equal(summary.overall, "fail");
  assert.equal(summary.score, 30);
  assert.deepEqual(summary.animations.idle_front, { score: 30, hints: hints.slice(0, 5), more_hints: 2 });
  assert.deepEqual(summary.animations.walk_front, { score: 100, hints: [], more_hints: 0 });
  assert.deepEqual(summary.failing_frames, [
    { frame: "idle_front_01", status: "fail", repair_hint: "Match idle_front_01's palette to idle_front_00." },
    { frame: "walk_front_00", status: "fail", repair_hint: null },
  ]);
  assert.equal(summary.failing_frame_count, 2);
  assert.match(summary.visual_review, /Not performed/);
});

test("summarises reports written before scores existed, and rejects other JSON", () => {
  const summary = summariseQaReport({ overall: "pass", frames: { idle_front_00: { status: "pass" } } });
  assert.equal(summary.score, null);
  assert.deepEqual(summary.animations, {});
  assert.throws(() => summariseQaReport([]), /unexpected shape/);
  assert.throws(() => summariseQaReport({ overall: "pass", animations: { idle: { hints: [] } } }), /unexpected shape/);
});

test("runs deterministic QA and summarises the report it wrote", async () => {
  const root = await rowFixture();
  const script = [
    "import sys",
    "from PIL import Image, ImageDraw",
    "for name in sys.argv[1:]:",
    "    image = Image.new('RGB', (64, 64), (0, 255, 0))",
    "    ImageDraw.Draw(image).rectangle((24, 12, 40, 52), fill=(200, 40, 40))",
    "    image.save(f'assets/hero/frames/{name}.png')",
  ].join("\n");
  execFileSync("python3", ["-c", script, "idle_front_00", "idle_front_01"], { cwd: root });

  const result = await runDeterministicQa(root, "hero");
  assert.equal(result.exit_code, 0, result.output);
  assert.match(result.output, /Score: 40\/100/);
  const summary = summariseQaReport(await readQaReport(root, "hero"));
  assert.equal(summary.overall, "fail");
  assert.equal(summary.score, 40);
  assert.match(summary.animations.idle_front!.hints[0]!, /near-identical to idle_front_00/);
  assert.deepEqual(summary.failing_frames.map((frame) => frame.frame), ["idle_front_01"]);
});

test("warns at 7 frames, warns on upscale at 4K/1024px, and accepts a full 24-frame row", async () => {
  const root = await rowFixture();
  const request = path.join(root, "assets", "hero", "request.yml");
  for (const [frames, frame_size] of [[6, 1024], [7, 64], [7, 1024], [24, 64]] as const) {
    await writeFile(request, JSON.stringify({ frame_size, animations: [{ action: "idle", frames }] }));
    const task = await getRowTask(root, "hero");
    assert.equal(task.frames.length, frames);
    if (frames === 6) assert.equal(task.warning, null);
    else if (frame_size === 1024) assert.match(task.warning ?? "", /enlarged .*x to 1024px/);
    else assert.match(task.warning ?? "", /more than 6 frames/);
    if (frames === 24) {
      const result = await submitRow(root, "hero", "idle", drawRow(root, frames, frames), false);
      assert.deepEqual(result.frames, task.frames.map((name) => name + ".png"));
    }
  }
});

for (const entry of ["get", "submit"] as const) {
  test(`row ${entry} rejects long animations that remain valid for frame tasks`, async () => {
    const root = await rowFixture();
    const dir = path.join(root, "assets", "hero");
    for (const frames of [25, 240]) {
      await writeFile(path.join(dir, "request.yml"), JSON.stringify({ animations: [{ action: "idle", frames }] }));
      const last = `idle_${String(frames - 1).padStart(2, "0")}`;
      assert.equal((await getGenerationTask(root, "hero", last)).frame.total, frames);
      const task = entry === "get" ? getRowTask(root, "hero") : submitRow(root, "hero", "idle", "", true);
      await assert.rejects(task, /at most 24 frames/);
      await assert.rejects(access(path.join(dir, "raw")), { code: "ENOENT" });
    }
  });
}

test("getRowTaskPreview matches getRowTask without spawning Python or writing raw/", async () => {
  const plainRoot = await fixture(); // no Python tools symlink!
  const preview = await getRowTaskPreview(plainRoot, "hero", "idle_front");
  await assert.rejects(access(path.join(plainRoot, "assets", "hero", "raw")), { code: "ENOENT" });

  const pythonRoot = await rowFixture();
  const previewWithTools = await getRowTaskPreview(pythonRoot, "hero", "idle_front");
  await assert.rejects(access(path.join(pythonRoot, "assets", "hero", "raw")), { code: "ENOENT" });
  const materialized = await getRowTask(pythonRoot, "hero", "idle_front");
  await access(materialized.reference_paths[1]!);
  assert.deepEqual(previewWithTools, materialized);
  assert.equal(preview.prompt, materialized.prompt);
});

test("runPipeline reports an explicit timeout message instead of exited 1", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aisprite-studio-timeout-"));
  await mkdir(path.join(root, "tools", "sprite_pipeline"), { recursive: true });
  await writeFile(path.join(root, "tools", "sprite_pipeline", "cli.py"), "import time\ntime.sleep(10)\n");
  const result = await runPipeline(root, ["qa", "assets/hero"], 80);
  assert.notEqual(result.exit_code, 0);
  assert.match(result.output, /timed out after 80ms/);
});
