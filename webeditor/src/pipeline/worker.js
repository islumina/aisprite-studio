// Web Worker entrypoint for zero-server in-browser sprite pipeline execution.
// Handles 4K layout guide generation, 4K row pose extraction, deterministic QA, and spritesheet packing.

import { packFramesInMemory } from "./packer.js";
import { decodeImage, encodePng } from "./png.js";
import { runQaSuiteInMemory } from "./qa.js";
import { canvasForResolution, drawGuide, extractPoses, planLayout, upscaleFactor } from "./row.js";
import { frameSpecs, validateRequest } from "./spec.js";

globalThis.addEventListener("message", async (event) => {
  const { id, type, payload } = event.data ?? {};
  try {
    if (type === "draw-guide") {
      const frames = Number(payload.frames ?? 4);
      const resolution = payload.rowResolution ?? "4k";
      const background = payload.background ?? "transparent";
      const assetType = payload.assetType ?? "character";
      const frameSize = Number(payload.frameSize ?? 512);
      const layout = planLayout(frames, canvasForResolution(resolution));
      const guide = drawGuide(layout, assetType, background);
      const pngBytes = await encodePng(guide.width, guide.height, guide.data);
      globalThis.postMessage(
        {
          id,
          ok: true,
          result: {
            pngBytes,
            layout,
            upscale: Number(upscaleFactor(layout, frameSize).toFixed(2)),
          },
        },
        [pngBytes.buffer],
      );
      return;
    }

    if (type === "process-row") {
      const request = validateRequest(payload.request, "browser request");
      const assetName = request.character ?? payload.assetName ?? "custom_sprite";
      const specs = frameSpecs(request);
      const layout = planLayout(specs.length, canvasForResolution(request.row_resolution));
      const rawBytes = payload.rowBytes instanceof Uint8Array ? payload.rowBytes : new Uint8Array(payload.rowBytes);
      const decodedRow = await decodeImage(rawBytes);
      const { frames, report: rowReport } = extractPoses(
        decodedRow,
        layout,
        request.frame_size,
        request.asset_type,
      );

      const frameMap = new Map();
      specs.forEach((spec, idx) => frameMap.set(spec.name, frames[idx]));

      const qaReport = await runQaSuiteInMemory({
        assetName,
        frameNames: specs.map((s) => s.name),
        getFrameInput: (name) => frameMap.get(name) ?? null,
        expectedSize: request.frame_size,
        skipVision: true,
        assetType: request.asset_type,
        background: request.background,
      });

      const packed = await packFramesInMemory({
        assetName,
        request,
        getFrameInput: (name) => frameMap.get(name) ?? null,
        previousAtlas: payload.previousAtlas ?? null,
        fresh: Boolean(payload.fresh),
        imageExtension: ".png",
      });

      globalThis.postMessage(
        {
          id,
          ok: true,
          result: {
            atlas: packed.atlas,
            sheetPngBytes: packed.sheetPngBytes,
            qaReport,
            rowReport,
          },
        },
        [packed.sheetPngBytes.buffer],
      );
      return;
    }

    if (type === "process-frames") {
      const request = validateRequest(payload.request, "browser request");
      const assetName = request.character ?? payload.assetName ?? "custom_sprite";
      const files = payload.files ?? [];
      const specs = frameSpecs(request);
      const frameMap = new Map();
      specs.forEach((spec, idx) => {
        if (idx < files.length) {
          const b = files[idx].bytes;
          frameMap.set(spec.name, b instanceof Uint8Array ? b : new Uint8Array(b));
        }
      });

      const qaReport = await runQaSuiteInMemory({
        assetName,
        frameNames: specs.map((s) => s.name),
        getFrameInput: (name) => frameMap.get(name) ?? null,
        expectedSize: request.frame_size,
        skipVision: true,
        assetType: request.asset_type,
        background: request.background,
      });

      const packed = await packFramesInMemory({
        assetName,
        request,
        getFrameInput: (name) => frameMap.get(name) ?? null,
        previousAtlas: payload.previousAtlas ?? null,
        fresh: Boolean(payload.fresh),
        imageExtension: ".png",
      });

      globalThis.postMessage(
        {
          id,
          ok: true,
          result: {
            atlas: packed.atlas,
            sheetPngBytes: packed.sheetPngBytes,
            qaReport,
          },
        },
        [packed.sheetPngBytes.buffer],
      );
      return;
    }

    throw new Error(`Unknown pipeline worker command '${String(type)}'`);
  } catch (err) {
    globalThis.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
