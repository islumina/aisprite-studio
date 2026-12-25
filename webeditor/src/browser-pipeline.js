// Browser-native 4K Row / Frame -> QA -> Packer controller (runs inside a Web Worker).
// Lets artists and developers generate a 4K layout guide, drop in a 4K transparent (or chroma)
// row PNG or per-frame PNGs, run deterministic 0-100 QA, pack the spritesheet, preview/tune
// live in PixiJS, and export .webp / .png + atlas.json 100% in the browser with zero backend.

function bytesToBase64DataUrl(bytes, mime = "image/png") {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function pngBytesToWebpBlob(pngBytes) {
  if (typeof createImageBitmap !== "function") return null;
  const bitmap = await createImageBitmap(new Blob([pngBytes], { type: "image/png" }));
  try {
    if (typeof OffscreenCanvas === "function") {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
      if (blob && blob.type === "image/webp") return blob;
    }
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob && blob.type === "image/webp" ? blob : null), "image/webp", 0.9);
    });
  } catch {
    return null;
  } finally {
    bitmap.close();
  }
}

export function sanitiseIdentifier(raw, fallback = "idle") {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

export function configureBrowserPipeline({
  getActiveContext,
  onPackedAtlas,
  onSheetExport,
  flashLabel,
  announce,
}) {
  const actionInput = document.getElementById("bp-action");
  const framesInput = document.getElementById("bp-frames");
  const sizeSelect = document.getElementById("bp-frame-size");
  const resSelect = document.getElementById("bp-resolution");
  const bgSelect = document.getElementById("bp-background");
  const typeSelect = document.getElementById("bp-asset-type");
  const btnGuide = document.getElementById("btn-bp-guide");
  const btnImport = document.getElementById("btn-bp-import");
  const fileInput = document.getElementById("bp-file-input");
  const dropZone = document.getElementById("bp-dropzone");
  const statusEl = document.getElementById("bp-status");
  const btnExportWebp = document.getElementById("btn-bp-export-webp");
  const btnExportPng = document.getElementById("btn-bp-export-png");

  if (!btnGuide || !btnImport || !fileInput) return null;

  for (const el of [actionInput, framesInput, sizeSelect, typeSelect]) {
    el?.addEventListener("input", () => { el.dataset.touched = "1"; });
    el?.addEventListener("change", () => { el.dataset.touched = "1"; });
  }

  let worker = null;
  let reqId = 0;
  const pending = new Map();
  let lastSheetPngBytes = null;
  let lastAssetName = "custom_sprite";
  let importSeq = 0; // the newest import wins

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(new URL("./pipeline/worker.js", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event) => {
      const { id, ok, result, error } = event.data ?? {};
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || "Pipeline worker failed"));
    });
    worker.addEventListener("error", (event) => {
      const err = new Error(event.message || "Pipeline worker crashed");
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
      worker?.terminate(); // a worker that failed to load never answers; the next import starts a new one
      worker = null;
    });
    return worker;
  }

  function callWorker(type, payload, transfer = []) {
    const w = ensureWorker();
    const id = ++reqId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ id, type, payload }, transfer);
    });
  }

  function setStatus(text, tone = "muted") {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  }

  function currentSpec(frameCountOverride = null) {
    const ctx = getActiveContext?.() ?? {};
    const assetName = sanitiseIdentifier(ctx.asset || "custom_sprite", "custom_sprite");
    const action = sanitiseIdentifier(actionInput?.value || ctx.unit || "idle", "idle");
    const frames = Math.max(1, Math.min(240, Number(frameCountOverride ?? framesInput?.value ?? 4) || 4));
    const frameSize = Number(sizeSelect?.value ?? 512) || 512;
    const rowResolution = resSelect?.value || "4k";
    const background = bgSelect?.value || "transparent";
    const assetType = typeSelect?.value || ctx.assetType || "character";
    return {
      assetName,
      request: {
        character: assetName,
        style: "game sprite",
        frame_size: frameSize,
        asset_type: assetType,
        background,
        row_resolution: rowResolution,
        animations: [{ action, direction: "", frames, fps: 8 }],
      },
    };
  }

  btnGuide.addEventListener("click", async () => {
    const { request } = currentSpec();
    const anim = request.animations[0];
    if (anim.frames > 24) {
      setStatus("Row layout guides support 1–24 frames.", "error");
      return;
    }
    btnGuide.classList.add("busy");
    try {
      setStatus(`Rendering ${request.row_resolution.toUpperCase()} layout guide…`, "muted");
      const res = await callWorker("draw-guide", {
        frames: anim.frames,
        rowResolution: request.row_resolution,
        background: request.background,
        assetType: request.asset_type,
        frameSize: request.frame_size,
      });
      const blob = new Blob([res.pngBytes], { type: "image/png" });
      downloadBlob(blob, `${anim.action}.guide.png`);
      const [cw, ch] = res.layout.canvas;
      setStatus(
        `Downloaded ${anim.action}.guide.png (${cw}×${ch}, ${res.layout.columns}×${res.layout.rows} slots).`,
        "ok",
      );
      flashLabel?.(btnGuide, "✓ Guide downloaded", true);
    } catch (err) {
      setStatus(`Guide failed: ${err.message}`, "error");
      flashLabel?.(btnGuide, "✗ Failed", false);
    } finally {
      btnGuide.classList.remove("busy");
    }
  });

  const MAX_BROWSER_FILES = 240;
  const MAX_BROWSER_FILE_BYTES = 32 * 1024 * 1024;

  async function handleFiles(fileList) {
    const files = Array.from(fileList ?? []).filter((f) => f && f.size > 0);
    if (files.length === 0) {
      if (fileList?.length) setStatus("Pipeline error: the file is empty (0 bytes)", "error");
      return;
    }
    const seq = ++importSeq;

    btnImport.classList.add("busy");
    try {
      if (files.length > MAX_BROWSER_FILES) {
        throw new Error(`Too many files (${files.length}); select at most ${MAX_BROWSER_FILES} frame PNGs.`);
      }
      const oversized = files.find((f) => f.size > MAX_BROWSER_FILE_BYTES);
      if (oversized) {
        throw new Error(`File '${oversized.name}' exceeds the 32 MiB browser safety limit.`);
      }
      let result;
      let spec;
      if (files.length === 1) {
        spec = currentSpec();
        const anim = spec.request.animations[0];
        if (anim.frames > 24) {
          throw new Error("Single row PNG extraction supports 1–24 frames; select multiple frame PNGs for longer clips.");
        }
        setStatus(`Cutting ${anim.frames} pose(s), running QA & packing in browser…`, "muted");
        const buf = await files[0].arrayBuffer();
        const rowBytes = new Uint8Array(buf);
        result = await callWorker(
          "process-row",
          {
            assetName: spec.assetName,
            request: spec.request,
            rowBytes,
            previousAtlas: null,
            fresh: true,
          },
          [rowBytes.buffer],
        );
      } else {
        const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        if (framesInput) framesInput.value = String(sorted.length);
        spec = currentSpec(sorted.length);
        setStatus(`Running QA & packing ${sorted.length} frame PNGs in browser…`, "muted");
        const payloads = [];
        const transfers = [];
        for (const f of sorted) {
          const bytes = new Uint8Array(await f.arrayBuffer());
          payloads.push({ name: f.name, bytes });
          transfers.push(bytes.buffer);
        }
        result = await callWorker(
          "process-frames",
          {
            assetName: spec.assetName,
            request: spec.request,
            files: payloads,
            previousAtlas: null,
            fresh: true,
          },
          transfers,
        );
      }

      if (seq !== importSeq) return;

      const qa = result.qaReport;
      const animKey = Object.keys(qa.animations ?? {})[0];
      const hints = animKey ? (qa.animations[animKey]?.hints ?? []) : [];
      const firstHint = hints[0] ? ` — ${hints[0]}` : "";
      const tone = qa.overall === "pass" ? "ok" : "warn";
      const summary = `QA ${qa.score}/100 (${qa.overall}) · Packed ${result.atlas.meta.size.w}×${result.atlas.meta.size.h}px${firstHint}`;
      const accepted = await onPackedAtlas?.({
        atlas: result.atlas,
        imageUrl: bytesToBase64DataUrl(result.sheetPngBytes, "image/png"),
        badge: `Browser Packed · QA ${qa.score}/100`,
        assetName: spec.assetName,
      });
      if (seq !== importSeq) return;
      if (!accepted) {
        setStatus("Import cancelled");
        return;
      }
      lastSheetPngBytes = result.sheetPngBytes;
      lastAssetName = spec.assetName;
      setStatus(summary, tone);
      announce?.(summary);
    } catch (err) {
      if (seq !== importSeq) return;
      setStatus(`Pipeline error: ${err.message}`, "error");
      announce?.(`Pipeline error: ${err.message}`);
    } finally {
      if (seq === importSeq) {
        btnImport.classList.remove("busy");
        fileInput.value = "";
      }
    }
  }

  btnImport.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => handleFiles(fileInput.files));

  if (dropZone) {
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    dropZone.addEventListener("dragenter", (e) => { stop(e); dropZone.classList.add("drag-over"); });
    dropZone.addEventListener("dragover", (e) => { stop(e); dropZone.classList.add("drag-over"); });
    dropZone.addEventListener("dragleave", (e) => { stop(e); dropZone.classList.remove("drag-over"); });
    dropZone.addEventListener("drop", (e) => {
      stop(e);
      dropZone.classList.remove("drag-over");
      document.getElementById("import-panel")?.togglePopover(true); // shows progress and the QA result
      handleFiles(e.dataTransfer?.files);
    });
  }

  function saveSheet(blob, extension) {
    const name = `${lastAssetName}.${extension}`;
    downloadBlob(blob, name);
    onSheetExport?.(name);
  }

  btnExportPng?.addEventListener("click", () => {
    if (!lastSheetPngBytes) return;
    saveSheet(new Blob([lastSheetPngBytes], { type: "image/png" }), "png");
    flashLabel?.(btnExportPng, "✓ PNG saved", true);
  });

  btnExportWebp?.addEventListener("click", async () => {
    if (!lastSheetPngBytes) return;
    const webp = await pngBytesToWebpBlob(lastSheetPngBytes);
    if (!webp) {
      saveSheet(new Blob([lastSheetPngBytes], { type: "image/png" }), "png");
      flashLabel?.(btnExportWebp, "✓ PNG fallback", true);
      return;
    }
    saveSheet(webp, "webp");
    flashLabel?.(btnExportWebp, "✓ WebP saved", true);
  });

  return {
    syncDefaults({ unit, frameCount, frameSize, assetType } = {}) {
      if (actionInput && unit && !actionInput.dataset.touched) actionInput.value = unit;
      if (framesInput && frameCount && !framesInput.dataset.touched) {
        framesInput.value = String(Math.min(24, Math.max(1, frameCount)));
      }
      if (sizeSelect && frameSize && !sizeSelect.dataset.touched) {
        const match = Array.from(sizeSelect.options).find((o) => Number(o.value) === frameSize);
        if (match) sizeSelect.value = match.value;
      }
      if (typeSelect && assetType && !typeSelect.dataset.touched) {
        typeSelect.value = assetType;
      }
    },
  };
}
