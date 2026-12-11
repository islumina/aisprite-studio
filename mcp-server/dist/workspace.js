import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import * as z from "zod/v4";
import { REFERENCE_WARNING, animationPrompt, framePrompt, poseFor, referencePrompt, rowPrompt } from "./prompts.js";
import { ASSET_ID, RequestSchema, frameName, frameSpecs } from "./request.js";
export { animationName, frameName, frameSpecs } from "./request.js";
export { poseFor } from "./prompts.js";
const FRAME_ID = /^[A-Za-z0-9_-]{1,160}$/;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function safeId(value, label, pattern = ASSET_ID) {
    if (!pattern.test(value))
        throw new Error(`${label} must contain only letters, numbers, underscore, or hyphen.`);
    return value;
}
async function isFile(filePath) {
    try {
        return (await lstat(filePath)).isFile();
    }
    catch {
        return false;
    }
}
async function isDirectory(directoryPath) {
    try {
        return (await lstat(directoryPath)).isDirectory();
    }
    catch {
        return false;
    }
}
async function ensureDirectory(directoryPath) {
    try {
        if (!(await lstat(directoryPath)).isDirectory())
            throw new Error(`${directoryPath} must be a real directory, not a symlink.`);
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        await mkdir(directoryPath, { recursive: true });
    }
}
async function assertDirectoryIfPresent(directoryPath, label) {
    try {
        if (!(await lstat(directoryPath)).isDirectory())
            throw new Error(`${label} must be a real directory, not a symlink.`);
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
}
export function assetDirectory(root, asset) {
    return path.join(root, "assets", safeId(asset, "asset"));
}
export async function loadRequest(root, asset) {
    const directory = assetDirectory(root, asset);
    if (!await isDirectory(directory))
        throw new Error(`Asset '${asset}' must be a real directory, not a symlink.`);
    const requestPath = path.join(directory, "request.yml");
    let source;
    try {
        const info = await lstat(requestPath);
        if (!info.isFile() || info.size > 256 * 1024)
            throw new Error("request.yml must be a regular file no larger than 256 KiB.");
        source = await readFile(requestPath, "utf8");
    }
    catch {
        throw new Error(`Asset '${asset}' has no readable request.yml.`);
    }
    return RequestSchema.parse(parse(source));
}
async function qaStatus(assetDir) {
    try {
        const reportPath = path.join(assetDir, "qa-report.json");
        if (!await isFile(reportPath))
            return "missing";
        const value = JSON.parse(await readFile(reportPath, "utf8"));
        if (value && typeof value === "object" && "overall" in value && typeof value.overall === "string") {
            return value.overall;
        }
        return "invalid";
    }
    catch {
        return "missing";
    }
}
export async function listAssets(root) {
    const entries = await readdir(path.join(root, "assets"), { withFileTypes: true });
    const assets = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || !ASSET_ID.test(entry.name))
            continue;
        try {
            const request = await loadRequest(root, entry.name);
            const specs = frameSpecs(request);
            const dir = assetDirectory(root, entry.name);
            const generated = await Promise.all(specs.map((frame) => isFile(path.join(dir, "frames", `${frame.name}.png`))));
            assets.push({
                name: entry.name,
                asset_type: request.asset_type,
                frame_size: request.frame_size,
                expected_frames: specs.length,
                generated_frames: generated.filter(Boolean).length,
                qa_status: await qaStatus(dir),
                has_reference: await isFile(path.join(dir, "tpose.png")) || await isFile(path.join(dir, "input.png")),
            });
        }
        catch {
            // Directories without a valid request are not generation workspaces.
        }
    }
    return assets;
}
export async function getReferenceTask(root, asset) {
    const request = await loadRequest(root, asset);
    const dir = assetDirectory(root, asset);
    const candidates = [path.join(dir, "input.png"), path.join(dir, "tpose.png")];
    const references = [];
    for (const candidate of candidates) {
        if (await isFile(candidate))
            references.push(candidate);
    }
    return {
        asset,
        request,
        known_asset_status: await qaStatus(dir),
        reference_warning: REFERENCE_WARNING,
        reference_paths: references,
        prompt: referencePrompt(asset, request),
    };
}
export async function getGenerationTask(root, asset, requestedFrame) {
    const request = await loadRequest(root, asset);
    const specs = frameSpecs(request);
    let frame;
    if (requestedFrame) {
        safeId(requestedFrame, "frame", FRAME_ID);
        frame = specs.find((candidate) => candidate.name === requestedFrame);
        if (!frame)
            throw new Error(`Frame '${requestedFrame}' is not declared in ${asset}/request.yml.`);
    }
    else {
        for (const candidate of specs) {
            if (!await isFile(path.join(assetDirectory(root, asset), "frames", `${candidate.name}.png`))) {
                frame = candidate;
                break;
            }
        }
    }
    if (!frame)
        throw new Error(`Asset '${asset}' has no missing frames. Specify a declared frame to repair it.`);
    const dir = assetDirectory(root, asset);
    const framesDir = path.join(dir, "frames");
    await assertDirectoryIfPresent(framesDir, `Asset '${asset}' frames path`);
    const candidates = [
        path.join(dir, "tpose.png"),
        path.join(dir, "input.png"),
        frame.index > 0 ? path.join(dir, "frames", `${frameName(frame.action, frame.direction, 0)}.png`) : "",
        frame.index > 0 ? path.join(dir, "frames", `${frameName(frame.action, frame.direction, frame.index - 1)}.png`) : "",
    ].filter(Boolean);
    const references = [];
    for (const candidate of candidates) {
        if (references.length === 3)
            break;
        if (await isFile(candidate) && !references.includes(candidate))
            references.push(candidate);
    }
    if (references.length === 0) {
        throw new Error(`Asset '${asset}' has no usable tpose.png, input.png, or continuity frame.`);
    }
    return { asset, frame, request, prompt: framePrompt(asset, request, frame), reference_paths: references };
}
export async function getAnimationOutline(root, asset, animation) {
    const request = await loadRequest(root, asset);
    const frames = frameSpecs(request).filter((frame) => frame.animation === animation);
    if (frames.length === 0)
        throw new Error(`Animation '${animation}' is not declared in ${asset}/request.yml.`);
    return {
        asset,
        animation,
        frames: frames.map((frame) => ({ name: frame.name, pose: poseFor(frame) })),
        prompt: animationPrompt(asset, request, frames),
    };
}
export async function getPendingTasks(root, asset) {
    const request = await loadRequest(root, asset);
    const tasks = [];
    for (const frame of frameSpecs(request)) {
        if (!await isFile(path.join(assetDirectory(root, asset), "frames", `${frame.name}.png`))) {
            tasks.push(await getGenerationTask(root, asset, frame.name));
        }
    }
    return tasks;
}
export function parsePng(buffer) {
    if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error("Submitted data is not a valid PNG file.");
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width < 1 || height < 1)
        throw new Error("PNG dimensions are invalid.");
    return { width, height };
}
export async function submitFrame(root, asset, frameName, encoded, replace) {
    const request = await loadRequest(root, asset);
    safeId(frameName, "frame", FRAME_ID);
    if (!frameSpecs(request).some((frame) => frame.name === frameName)) {
        throw new Error(`Frame '${frameName}' is not declared in ${asset}/request.yml.`);
    }
    const target = path.join(assetDirectory(root, asset), "frames", `${frameName}.png`);
    return savePng(root, target, encoded, request.frame_size, replace, `Frame '${frameName}'`);
}
// `frameSize` null accepts any size from 64 to 4096 px per side (a row picture).
async function savePng(root, target, encoded, frameSize, replace, label) {
    const payload = encoded.replace(/^data:image\/png;base64,/, "");
    if (payload.length > Math.ceil(MAX_PNG_BYTES * 4 / 3) + 8)
        throw new Error("PNG exceeds the 32 MiB limit.");
    if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
        throw new Error("PNG payload must be canonical base64 data.");
    }
    const buffer = Buffer.from(payload, "base64");
    if (buffer.length > MAX_PNG_BYTES)
        throw new Error("PNG exceeds the 32 MiB limit.");
    const dimensions = parsePng(buffer);
    if (frameSize === null) {
        if (Math.min(dimensions.width, dimensions.height) < 64 || Math.max(dimensions.width, dimensions.height) > 4096) {
            throw new Error(`Row PNG sides must be 64-4096 px; received ${dimensions.width}x${dimensions.height}.`);
        }
    }
    else if (dimensions.width !== frameSize || dimensions.height !== frameSize) {
        throw new Error(`PNG must be ${frameSize}x${frameSize}; received ${dimensions.width}x${dimensions.height}.`);
    }
    await ensureDirectory(path.dirname(target));
    if (!replace) {
        try {
            await writeFile(target, buffer, { flag: "wx" });
        }
        catch (error) {
            if (error.code === "EEXIST") {
                throw new Error(`${label} already exists. Set replace=true only for an intentional repair.`);
            }
            throw error;
        }
        return { path: path.relative(root, target), bytes: buffer.length, ...dimensions };
    }
    const temporary = `${target}.agent-${process.pid}-${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, buffer, { flag: "wx" });
        await rename(temporary, target);
    }
    catch (error) {
        await unlink(temporary).catch(() => { });
        throw error;
    }
    return { path: path.relative(root, target), bytes: buffer.length, ...dimensions };
}
export async function submitReference(root, asset, encoded, replace) {
    const request = await loadRequest(root, asset);
    const target = path.join(assetDirectory(root, asset), "tpose.png");
    return savePng(root, target, encoded, request.frame_size, replace, `Reference '${asset}/tpose.png'`);
}
const MAX_ROW_FRAMES = 24;
const ROW_UPSCALE_LIMIT = 1.25;
const ROW_SAFE_MARGIN = 0.08;
const ROW_CANVASES = {
    "1k": [1536, 1024],
    "2k": [2304, 1536],
    "4k": [3840, 2560],
};
export function planRowLayout(frames, resolution = "4k") {
    if (!Number.isInteger(frames) || frames < 1)
        throw new Error("an animation needs at least one frame");
    const canvas = ROW_CANVASES[resolution];
    let best = null;
    for (let columns = 1; columns <= frames; columns++) {
        const rows = Math.ceil(frames / columns);
        const slot = Math.min(Math.floor(canvas[0] / columns), Math.floor(canvas[1] / rows));
        if (!best || slot > best.slot) {
            best = { frames, columns, rows, slot, canvas: [canvas[0], canvas[1]] };
        }
    }
    return best;
}
export function rowUpscaleFactor(layout, frameSize) {
    return frameSize / (layout.slot * (1 - 2 * ROW_SAFE_MARGIN));
}
function rowWarning(framesCount, posePx, upscale, frameSize) {
    return upscale > ROW_UPSCALE_LIMIT
        ? `Each pose is drawn at about ${posePx}px and enlarged ${upscale}x to ${frameSize}px. Prefer per-frame tasks for this asset, or a smaller frame_size.`
        : framesCount > 6
            ? `Rows with more than 6 frames have smaller pose slots. At this frame_size the scale factor is ${upscale}x; larger outputs may require more than 1.25x enlargement.`
            : null;
}
function animationFrames(request, asset, animation) {
    const frames = frameSpecs(request).filter((frame) => frame.animation === animation);
    if (frames.length === 0)
        throw new Error(`Animation '${animation}' is not declared in ${asset}/request.yml.`);
    if (frames.length > MAX_ROW_FRAMES)
        throw new Error(`Row tasks support at most ${MAX_ROW_FRAMES} frames. Use frame tasks for longer animations.`);
    return frames;
}
async function resolveRowTarget(root, asset, requestedAnimation) {
    const request = await loadRequest(root, asset);
    const dir = assetDirectory(root, asset);
    let animation = requestedAnimation;
    if (animation) {
        safeId(animation, "animation", FRAME_ID);
    }
    else {
        for (const frame of frameSpecs(request)) {
            if (!await isFile(path.join(dir, "frames", `${frame.name}.png`))) {
                animation = frame.animation;
                break;
            }
        }
    }
    if (!animation)
        throw new Error(`Asset '${asset}' has no missing frames. Specify a declared animation to redo it.`);
    const frames = animationFrames(request, asset, animation);
    await assertDirectoryIfPresent(path.join(dir, "raw"), `Asset '${asset}' raw path`);
    let canonicalReference = "";
    for (const candidate of [path.join(dir, "tpose.png"), path.join(dir, "input.png")]) {
        if (await isFile(candidate)) {
            canonicalReference = candidate;
            break;
        }
    }
    if (!canonicalReference)
        throw new Error(`Asset '${asset}' has no usable tpose.png or input.png.`);
    return { request, dir, animation, frames, canonicalReference };
}
const PIPELINE_MODULE_URL = new URL("../../tools/sprite-pipeline.mjs", import.meta.url);
let cachedPipeline;
function getJsPipeline() {
    cachedPipeline ??= import(PIPELINE_MODULE_URL.href);
    return cachedPipeline;
}
/** Read-only row task preview: plans layout in memory without writing raw/<animation>.guide.png. */
export async function getRowTaskPreview(root, asset, requestedAnimation) {
    const { request, dir, animation, frames, canonicalReference } = await resolveRowTarget(root, asset, requestedAnimation);
    const layout = planRowLayout(frames.length, request.row_resolution);
    const posePx = Math.round(layout.slot * (1 - 2 * ROW_SAFE_MARGIN));
    const upscale = Number(rowUpscaleFactor(layout, request.frame_size).toFixed(2));
    const guidePath = path.join(dir, "raw", `${animation}.guide.png`);
    return {
        asset,
        animation,
        frames: frames.map((frame) => frame.name),
        layout,
        upscale,
        warning: rowWarning(frames.length, posePx, upscale, request.frame_size),
        prompt: rowPrompt(asset, request, frames, layout),
        reference_paths: [canonicalReference, guidePath],
    };
}
export async function getRowTask(root, asset, requestedAnimation) {
    const { request, dir, animation, frames, canonicalReference } = await resolveRowTarget(root, asset, requestedAnimation);
    const pipeline = await getJsPipeline();
    const guide = await pipeline.writeGuideDisk(dir, request, animation);
    return {
        asset,
        animation,
        frames: frames.map((frame) => frame.name),
        layout: guide.layout,
        upscale: guide.upscale,
        warning: rowWarning(frames.length, guide.pose_px, guide.upscale, request.frame_size),
        prompt: rowPrompt(asset, request, frames, guide.layout),
        reference_paths: [canonicalReference, guide.guide],
    };
}
export async function submitRow(root, asset, animation, encoded, replace) {
    const request = await loadRequest(root, asset);
    safeId(animation, "animation", FRAME_ID);
    animationFrames(request, asset, animation);
    const dir = assetDirectory(root, asset);
    const target = path.join(dir, "raw", `${animation}.png`);
    // The row picture is the source of truth for these frames, so it is always replaced.
    const saved = await savePng(root, target, encoded, null, true, `Row '${asset}/raw/${animation}.png'`);
    const pipeline = await getJsPipeline();
    let report;
    try {
        report = await pipeline.extractRowDisk(dir, request, animation, target, { replace });
    }
    catch (error) {
        throw new Error(`Row extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { raw: saved.path, frames: report.frames, scale: report.scale };
}
export async function runPipeline(root, args, timeoutMs) {
    const localCli = path.join(root, "tools", "sprite-pipeline.mjs");
    const cliPath = await isFile(localCli) ? localCli : fileURLToPath(PIPELINE_MODULE_URL);
    return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, ...args], {
            cwd: root,
            env: process.env,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const stdout = [];
        const stderr = [];
        let timedOut = false;
        let killTimer;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
            killTimer.unref?.();
        }, timeoutMs);
        child.stdout.on("data", (chunk) => stdout.push(chunk));
        child.stderr.on("data", (chunk) => stderr.push(chunk));
        child.once("error", (error) => {
            clearTimeout(timer);
            clearTimeout(killTimer);
            reject(error);
        });
        child.once("close", (code) => {
            clearTimeout(timer);
            clearTimeout(killTimer);
            const out = Buffer.concat(stdout).toString("utf8");
            const err = Buffer.concat(stderr).toString("utf8").slice(-4_000);
            if (timedOut) {
                const detail = (err || out).trim();
                resolve({
                    exit_code: code && code !== 0 ? code : 124,
                    output: detail ? `timed out after ${timeoutMs}ms: ${detail}` : `timed out after ${timeoutMs}ms`,
                });
                return;
            }
            resolve({ exit_code: code ?? 1, output: code === 0 ? out : err || out });
        });
    });
}
const QA_OUTPUT_CHARS = 25_000;
export async function runDeterministicQa(root, asset) {
    const request = await loadRequest(root, asset);
    const dir = assetDirectory(root, asset);
    await assertDirectoryIfPresent(path.join(dir, "frames"), `Asset '${asset}' frames path`);
    try {
        const pipeline = await getJsPipeline();
        const frameNames = frameSpecs(request).map((spec) => spec.name);
        const report = await pipeline.runQaDisk(dir, {
            frameNames,
            expectedSize: request.frame_size,
            skipVision: true,
            assetType: request.asset_type,
            background: request.background,
        });
        await pipeline.writeQaReportDisk(report, path.join(dir, "qa-report.json"));
        const output = pipeline.formatQaConsoleOutput(report, request.frame_size, frameNames.length);
        return { exit_code: 0, output: output.slice(0, QA_OUTPUT_CHARS) };
    }
    catch (error) {
        return {
            exit_code: 1,
            output: (error instanceof Error ? error.message : String(error)).slice(0, QA_OUTPUT_CHARS),
        };
    }
}
// Only the fields the summary reads; the rest of qa-report.json passes through untouched.
const QaReportSchema = z.object({
    overall: z.string(),
    score: z.number().optional(),
    animations: z.record(z.string(), z.object({
        score: z.number(),
        hints: z.array(z.string()).default([]),
    }).passthrough()).default({}),
    frames: z.record(z.string(), z.object({
        status: z.string(),
        repair_hint: z.string().nullable().optional(),
    }).passthrough()).default({}),
}).passthrough();
const SUMMARY_HINTS_PER_ANIMATION = 5;
const SUMMARY_FAILING_FRAMES = 40;
// Compact view of qa-report.json for an agent: what failed and what to redraw.
export function summariseQaReport(report) {
    const parsed = QaReportSchema.safeParse(report);
    if (!parsed.success)
        throw new Error(`qa-report.json has an unexpected shape: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    const { overall, score, animations, frames } = parsed.data;
    const failing = Object.entries(frames)
        .filter(([, frame]) => frame.status === "fail")
        .map(([frame, value]) => ({ frame, status: value.status, repair_hint: value.repair_hint ?? null }));
    return {
        overall,
        score: score ?? null,
        animations: Object.fromEntries(Object.entries(animations).map(([name, animation]) => [name, {
                score: animation.score,
                hints: animation.hints.slice(0, SUMMARY_HINTS_PER_ANIMATION),
                more_hints: Math.max(0, animation.hints.length - SUMMARY_HINTS_PER_ANIMATION),
            }])),
        failing_frames: failing.slice(0, SUMMARY_FAILING_FRAMES),
        failing_frame_count: failing.length,
        visual_review: "Not performed. The score covers deterministic checks only; packing still needs visual_qa.status 'pass'.",
    };
}
export async function readQaReport(root, asset) {
    await loadRequest(root, asset);
    try {
        const reportPath = path.join(assetDirectory(root, asset), "qa-report.json");
        if (!await isFile(reportPath))
            throw new Error("missing");
        return JSON.parse(await readFile(reportPath, "utf8"));
    }
    catch {
        throw new Error(`Asset '${asset}' has no valid qa-report.json. Run deterministic QA first.`);
    }
}
//# sourceMappingURL=workspace.js.map