// The browser/CLI pipeline (`webeditor/src/pipeline/*` + `tools/sprite-pipeline.mjs`) and the
// MCP server (`mcp-server/src/*`) share one specification contract for request.yml, frame naming,
// and 4K/2K/1K row layouts. Both must agree identically.
import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { frameSpecs as mcpFrameSpecs, loadRequest, planRowLayout, rowUpscaleFactor } from "../mcp-server/dist/workspace.js";
import { RequestSchema } from "../mcp-server/dist/request.js";
import { loadRequestDisk } from "../tools/sprite-pipeline.mjs";
import { canvasForResolution, planLayout, upscaleFactor } from "../webeditor/src/pipeline/row.js";
import { frameSpecs as jsFrameSpecs, validateRequest } from "../webeditor/src/pipeline/spec.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const pipelineFrames = (request) => jsFrameSpecs(request).map((f) => [f.name, f.animation]);
const mcpFrames = (request) => mcpFrameSpecs(request).map((f) => [f.name, f.animation]);

test("JS pipeline and MCP server name the same frames", () => {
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
  assert.deepEqual(pipelineFrames(request), mcpFrames(request));
});

test("every bundled request resolves to the same, existing frames in both", async () => {
  const assets = (await readdir(path.join(ROOT, "assets"), { withFileTypes: true })).filter((entry) => entry.isDirectory());
  assert.ok(assets.length > 0);
  for (const { name } of assets) {
    const assetDir = path.join(ROOT, "assets", name);
    const expected = mcpFrames(await loadRequest(ROOT, name));
    const diskReq = await loadRequestDisk(assetDir);
    assert.deepEqual(pipelineFrames(diskReq), expected, name);
    for (const [frame] of expected) {
      await access(path.join(assetDir, "frames", `${frame}.png`));
    }
  }
});

test("CLI/browser validateRequest and MCP RequestSchema enforce the exact same alphabet, types and lengths", async () => {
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

  const tmp = await mkdtemp(path.join(os.tmpdir(), "aisprite-parity-"));
  try {
    for (const request of cases) {
      const mcpOk = RequestSchema.safeParse(request).success;
      let jsOk = true;
      try {
        validateRequest(request);
      } catch {
        jsOk = false;
      }
      assert.equal(jsOk, mcpOk, `validateRequest mismatch on ${JSON.stringify(request)}`);

      await writeFile(path.join(tmp, "request.yml"), JSON.stringify(request));
      let diskOk = true;
      try {
        await loadRequestDisk(tmp);
      } catch {
        diskOk = false;
      }
      assert.equal(diskOk, mcpOk, `loadRequestDisk mismatch on ${JSON.stringify(request)}`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("MCP planRowLayout and browser/CLI planLayout match across 1..24 frames and resolutions", () => {
  for (const res of ["1k", "2k", "4k"]) {
    const canvas = canvasForResolution(res);
    for (let n = 1; n <= 24; n++) {
      const mcp = planRowLayout(n, res);
      const js = planLayout(n, canvas);
      assert.deepEqual(
        [mcp.columns, mcp.rows, mcp.slot, mcp.canvas, Number(rowUpscaleFactor(mcp, 1024).toFixed(4))],
        [js.columns, js.rows, js.slot, js.canvas, Number(upscaleFactor(js, 1024).toFixed(4))],
      );
    }
  }
});
