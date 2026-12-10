// Python names frames for QA and packing, the MCP server names them for generation and
// submission. Both must agree, or a submitted frame is invisible to QA.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { frameSpecs, loadRequest } from "../mcp-server/dist/workspace.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);

// `request` is a request object, or the path of a request.yml for Python to parse itself.
async function pythonFrames(request) {
  const script = [
    "import json, sys, yaml",
    "from tools.sprite_pipeline.spec import frame_specs",
    "arg = sys.argv[1]",
    "request = json.loads(arg) if arg.startswith('{') else yaml.safe_load(open(arg))",
    "print(json.dumps([[s['name'], s['animation']] for s in frame_specs(request)]))",
  ].join("\n");
  const argument = typeof request === "string" ? request : JSON.stringify(request);
  return JSON.parse((await run("python3", ["-c", script, argument], { cwd: ROOT })).stdout);
}

const tsFrames = (request) => frameSpecs(request).map((frame) => [frame.name, frame.animation]);

test("Python and the MCP server name the same frames", async () => {
  const request = {
    style: "test",
    frame_size: 64,
    asset_type: "character",
    animations: [
      { action: "idle", direction: "front", frames: 3 },
      { action: "swim", direction: "", frames: 2 },
      { action: "walk", direction: "left_up", frames: 12 },
    ],
  };
  assert.deepEqual(await pythonFrames(request), tsFrames(request));
});

test("every bundled request resolves to the same, existing frames in both", async () => {
  const assets = (await readdir(path.join(ROOT, "assets"), { withFileTypes: true })).filter((entry) => entry.isDirectory());
  assert.ok(assets.length > 0);
  for (const { name } of assets) {
    const expected = tsFrames(await loadRequest(ROOT, name));
    assert.deepEqual(await pythonFrames(path.join(ROOT, "assets", name, "request.yml")), expected, name);
    for (const [frame] of expected) {
      await access(path.join(ROOT, "assets", name, "frames", `${frame}.png`));
    }
  }
});

test("CLI and MCP enforce the same identifier alphabet, types and lengths", async () => {
  const { RequestSchema } = await import("../mcp-server/dist/request.js");
  const cases = [];
  for (const field of ["character", "action", "direction"]) {
    for (const value of ["Az_9-", "x".repeat(80), "", "x".repeat(81), "two words", "a/b", "a.b", "x\n", "é", null, 42]) {
      const request = { animations: [{ action: "idle" }] };
      (field === "character" ? request : request.animations[0])[field] = value;
      cases.push(request);
    }
  }
  for (const [field, values] of [
    ["asset_type", ["character", "object", "effect", "prop", "", null, 42, true]],
    ["frame_size", [16, 512, 4096, 15, 4097, 0, -64, 64.5, true, false, "64", null]],
    ["style", ["pixel art", "x".repeat(500), "", "x".repeat(501), null, 42]],
    ["background", ["transparent", "chroma", "green", "", null, 42]],
    ["row_resolution", ["1k", "2k", "4k", "8k", "4K", "", null, 4]],
  ]) {
    for (const value of values) {
      cases.push({ animations: [{ action: "idle" }], [field]: value });
    }
  }
  for (const animations of [
    [],
    Array.from({ length: 100 }, (_, i) => ({ action: `a${i}` })),
    Array.from({ length: 101 }, (_, i) => ({ action: `a${i}` })),
    [{ action: "idle", frames: 1 }],
    [{ action: "idle", frames: 240 }],
    [{ action: "idle", frames: 0 }],
    [{ action: "idle", frames: 241 }],
    [{ action: "idle", frames: 2.5 }],
    [{ action: "idle", frames: true }],
    [{ action: "idle", frames: false }],
    [{ action: "idle", frames: "4" }],
    [{ action: "idle", frames: null }],
    [{ action: "idle", fps: 1 }],
    [{ action: "idle", fps: 60 }],
    [{ action: "idle", fps: 0 }],
    [{ action: "idle", fps: 61 }],
    [{ action: "idle", fps: 8.5 }],
    [{ action: "idle", fps: true }],
    [{ action: "idle", fps: null }],
    [{ action: "idle", extra: 1 }],
  ]) {
    cases.push({ animations });
  }
  const script = `import json, sys, tempfile
from pathlib import Path
from tools.sprite_pipeline.cli import _load_request
results = []
with tempfile.TemporaryDirectory() as tmp:
    for request in json.loads(sys.argv[1]):
        (Path(tmp) / "request.yml").write_text(json.dumps(request))
        try:
            _load_request(Path(tmp))
            results.append(True)
        except (ValueError, SystemExit):
            results.append(False)
print(json.dumps(results))`;
  const result = await run("python3", ["-c", script, JSON.stringify(cases)], { cwd: ROOT });
  assert.deepEqual(JSON.parse(result.stdout), cases.map((request) => RequestSchema.safeParse(request).success));
});

test("TypeScript planRowLayout and rowUpscaleFactor match Python row.py across 1..24 frames and resolutions", async () => {
  const { planRowLayout, rowUpscaleFactor } = await import("../mcp-server/dist/workspace.js");
  const tsLayouts = [];
  for (const res of ["1k", "2k", "4k"]) {
    for (let n = 1; n <= 24; n++) {
      const layout = planRowLayout(n, res);
      tsLayouts.push([res, n, layout.columns, layout.rows, layout.slot, layout.canvas, Number(rowUpscaleFactor(layout, 1024).toFixed(4))]);
    }
  }
  const pyScript = [
    "import json",
    "from tools.sprite_pipeline.row import canvas_for_resolution, plan_layout, upscale_factor",
    "out = []",
    "for res in ('1k', '2k', '4k'):",
    "    canvas = canvas_for_resolution(res)",
    "    for n in range(1, 25):",
    "        l = plan_layout(n, canvas=canvas)",
    "        out.append([res, n, l.columns, l.rows, l.slot, list(l.canvas), round(upscale_factor(l, 1024), 4)])",
    "print(json.dumps(out))",
  ].join("\n");
  const pyLayouts = JSON.parse((await run("python3", ["-c", pyScript], { cwd: ROOT })).stdout);
  assert.deepEqual(tsLayouts, pyLayouts);
});
