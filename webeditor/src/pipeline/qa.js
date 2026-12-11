// Deterministic QA suite runner, scoring & repair hints (Browser, Web Worker & Node).
// Exact 1-to-1 port of tools/sprite_pipeline/qa.py operating on in-memory byte maps or decoded RGBA.

import { keyFamily } from "./chroma.js";
import { analyseFrameBytes, analyseFrameRgba, centroidDrift, getDimensions, imageFormat } from "./image-ops.js";
import { sequenceChecks, subjectWord } from "./qa-sequence.js";

export const FRAME_CHECKS = ["exists", "dimensions", "chroma_key", "alpha_coverage", "inter_frame_drift"];

export const SCORE_PENALTIES = {
  exists: [20, 60],
  dimensions: [20, 60],
  chroma_key: [20, 60],
  alpha_coverage: [10, 40],
  inter_frame_drift: [10, 30],
  no_motion: [60, 60],
  duplicate_frame: [15, 45],
  scale_drift: [10, 30],
  colour_drift: [10, 30],
  edge_contact: [10, 30],
};

function overallStatus(frameReports) {
  let sawWarn = false;
  for (const fr of Object.values(frameReports)) {
    if (fr.status === "fail") return "fail";
    if (fr.status === "warn") sawWarn = true;
  }
  return sawWarn ? "warn" : "pass";
}

function frameStatus(checks) {
  let hasPending = false;
  for (const c of Object.values(checks)) {
    if (c && typeof c === "object") {
      if ("pass" in c && !c.pass) return "fail";
      if (c.status === "pending") hasPending = true;
    }
  }
  return hasPending ? "warn" : "pass";
}

export function checkHint(name, check, assetType, background = "transparent") {
  if (name === "exists") {
    if (check?.detail) {
      return "Re-export the frame as a real PNG; a renamed JPEG has no alpha and adds compression fringes.";
    }
    return "Regenerate the missing or invalid PNG frame.";
  }
  if (name === "dimensions") {
    return "Regenerate at the exact square frame_size declared in request.yml.";
  }
  if (name === "chroma_key") {
    if (String(check?.detail ?? "").toLowerCase().includes("checkerboard")) {
      return "The background looks like a drawn checkerboard instead of real alpha; regenerate as a true 4-channel RGBA PNG with a transparent background (never draw a checkerboard).";
    }
    if (background === "transparent") {
      return "Regenerate as a 4-channel RGBA PNG with a true transparent background (e.g. background: TRANSPARENT) and no backdrop, shadow, floor or drawn checkerboard.";
    }
    return "Regenerate on one flat, solid chroma-key colour with no gradient, shadow, floor or scenery.";
  }
  if (name === "alpha_coverage") {
    const area = background === "transparent" ? "opaque subject" : "non-chroma area";
    return `Reframe the ${subjectWord(assetType)} so its ${area} covers 5-95% of the canvas.`;
  }
  if (name === "inter_frame_drift") {
    if (assetType === "object") {
      return "Realign the static object body to the previous frame; change only dynamic parts.";
    }
    if (assetType === "effect") {
      return "Restore the effect's shared bounding box and centre while preserving particle variation.";
    }
    return "Realign the character scale, baseline, and body centre to the previous frame.";
  }
  return null;
}

function repairHint(checks, assetType, background = "transparent") {
  for (const name of FRAME_CHECKS) {
    if (checks[name] && checks[name].pass === false) {
      return checkHint(name, checks[name], assetType, background);
    }
  }
  return null;
}

function checkKeyEntry(analysis) {
  if (!analysis) return { pass: false, detail: "Unreadable image" };
  if (analysis.key_error) return { pass: false, detail: `Cannot key background: ${analysis.key_error}` };
  if (analysis.key === null) return { pass: true, key: null, detail: "Already transparent" };
  const hex = `#${analysis.key.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  return { pass: true, key: hex, family: keyFamily(analysis.key), detail: "OK" };
}

function checkAlphaEntry(analysis) {
  const coverage = analysis.coverage;
  const ok = coverage >= 0.05 && coverage <= 0.95;
  return {
    ratio: Number(coverage.toFixed(3)),
    pass: ok,
    detail: ok ? "OK" : `Coverage ${(coverage * 100).toFixed(1)}% outside 5-95% range`,
  };
}

/**
 * Check one frame from raw bytes (`Uint8Array | null`) or pre-decoded RGBA `{ width, height, data }`.
 */
export async function checkFrameInput(input, {
  expectedSize = 512,
  skipVision = false,
  assetType = "character",
  background = "transparent",
} = {}) {
  const checks = {};

  // Pre-decoded RGBA object (e.g. straight from in-browser extractPoses)
  if (input && typeof input === "object" && !(input instanceof Uint8Array) && input.data instanceof Uint8Array) {
    checks.exists = { exists: true, valid_png: true, pass: true };
    checks.dimensions = {
      w: input.width,
      h: input.height,
      pass: input.width === expectedSize && input.height === expectedSize,
    };
    const analysis = analyseFrameRgba(input);
    checks.chroma_key = checkKeyEntry(analysis);
    let centroid = null;
    if (checks.chroma_key.pass) {
      checks.alpha_coverage = checkAlphaEntry(analysis);
      centroid = analysis.centroid;
    }
    const criticalFail = !checks.dimensions.pass || !checks.chroma_key.pass || !(checks.alpha_coverage?.pass ?? true);
    if (!criticalFail && !skipVision) {
      checks.vision_qa = { status: "pending", detail: "Pending visual review by the AI assistant" };
    }
    const result = { status: frameStatus(checks), checks };
    const hint = repairHint(checks, assetType, background);
    if (hint) result.repair_hint = hint;
    result._centroid = centroid;
    result._analysis = analysis;
    return result;
  }

  // Raw file bytes (or null if missing)
  const exists = input instanceof Uint8Array;
  const found = exists ? imageFormat(input) : null;
  const validPng = found === "PNG";
  checks.exists = { exists, valid_png: validPng, pass: validPng };
  if (found && !validPng) checks.exists.detail = `File is ${found} data, not PNG`;

  if (!checks.exists.pass) {
    const result = { status: "fail", checks };
    result.repair_hint = repairHint(checks, assetType, background);
    if (checks.exists.detail && exists) {
      result._analysis = await analyseFrameBytes(input);
    }
    return result;
  }

  const dims = getDimensions(input);
  checks.dimensions = dims
    ? { w: dims.width, h: dims.height, pass: dims.width === expectedSize && dims.height === expectedSize }
    : { w: null, h: null, pass: false };

  const analysis = await analyseFrameBytes(input);
  checks.chroma_key = checkKeyEntry(analysis);
  let centroid = null;
  if (checks.chroma_key.pass) {
    checks.alpha_coverage = checkAlphaEntry(analysis);
    centroid = analysis.centroid;
  }

  const criticalFail = !checks.dimensions.pass || !checks.chroma_key.pass || !(checks.alpha_coverage?.pass ?? true);
  if (!criticalFail && !skipVision) {
    checks.vision_qa = { status: "pending", detail: "Pending visual review by the AI assistant" };
  }

  const result = { status: frameStatus(checks), checks };
  const hint = repairHint(checks, assetType, background);
  if (hint) result.repair_hint = hint;
  result._centroid = centroid;
  result._analysis = analysis;
  return result;
}

function frameCheckDetail(check, entry) {
  if (entry?.detail) return String(entry.detail);
  if (check === "dimensions") return `Frame is ${entry?.w}x${entry?.h}`;
  if (check === "exists") return "Missing or unreadable PNG";
  return "Failed";
}

function summariseDetails(details, limit = 3) {
  const shown = details.slice(0, limit).join("; ");
  return details.length <= limit ? shown : `${shown}; and ${details.length - limit} more`;
}

function uniqueStrings(list) {
  return [...new Set(list)];
}

export function _animationReport(names, frameReports, findings, assetType, background = "transparent") {
  const issues = [];
  const hints = [];
  const affected = new Map();

  for (const check of FRAME_CHECKS) {
    const failed = names.filter((n) => frameReports[n].checks[check]?.pass === false);
    if (failed.length === 0) continue;
    affected.set(check, new Set(failed));
    const details = uniqueStrings(failed.map((n) => frameCheckDetail(check, frameReports[n].checks[check])));
    issues.push({ check, frames: failed, detail: summariseDetails(details) });
    const byHint = new Map();
    for (const n of failed) {
      const hint = checkHint(check, frameReports[n].checks[check], assetType, background);
      if (hint) {
        if (!byHint.has(hint)) byHint.set(hint, []);
        byHint.get(hint).push(n);
      }
    }
    for (const [hint, frames] of byHint.entries()) {
      hints.push(`${frames.join(", ")}: ${hint}`);
    }
  }

  for (const check of Object.keys(SCORE_PENALTIES)) {
    const own = findings.filter((f) => f.check === check);
    if (own.length === 0) continue;
    const frames = uniqueStrings(own.flatMap((f) => f.frames));
    affected.set(check, new Set(frames));
    issues.push({ check, frames, detail: summariseDetails(own.map((f) => f.detail)) });
    for (const f of own) hints.push(f.hint);
  }

  let lost = 0;
  for (const [check, [perFrame, cap]] of Object.entries(SCORE_PENALTIES)) {
    if (affected.has(check)) {
      lost += Math.min(cap, perFrame * affected.get(check).size);
    }
  }

  return {
    score: Math.max(0, 100 - lost),
    issues,
    hints: uniqueStrings(hints),
  };
}

function parseFrameName(name) {
  const lastIdx = name.lastIndexOf("_");
  let animation = name;
  if (lastIdx > 0) {
    const prefix = name.slice(0, lastIdx);
    const suffix = name.slice(lastIdx + 1);
    if (/^\d+$/.test(suffix)) animation = prefix;
  }
  const action = animation.split("_")[0];
  return [animation, action];
}

function applyFindings(frameReports, findings, assetType, background = "transparent") {
  const hintsByFrame = new Map();
  for (const finding of findings) {
    for (const name of finding.frames) {
      if (!hintsByFrame.has(name)) hintsByFrame.set(name, []);
      hintsByFrame.get(name).push(finding.hint);
    }
  }
  for (const [name, frameHints] of hintsByFrame.entries()) {
    const report = frameReports[name];
    report.status = frameStatus(report.checks);
    const base = repairHint(report.checks, assetType, background);
    const all = uniqueStrings([...(base ? [base] : []), ...frameHints]);
    report.repair_hint = all.join(" ");
  }
}

/**
 * Run the full deterministic QA suite on an ordered list of frame names using `getFrameInput(name)`.
 * `getFrameInput(name)` may return `Uint8Array | { width, height, data } | null | Promise<...>`.
 */
export async function runQaSuiteInMemory({
  assetName,
  frameNames,
  getFrameInput,
  expectedSize = 512,
  skipVision = false,
  assetType = "character",
  background = "transparent",
}) {
  const frameReports = {};
  const analyses = {};
  const animations = {};
  const actions = {};
  let prevCentroid = null;
  let prevAnimation = null;

  for (const name of frameNames) {
    const [animation, action] = parseFrameName(name);
    if (!animations[animation]) animations[animation] = [];
    animations[animation].push(name);
    if (!(animation in actions)) actions[animation] = action;

    const input = await getFrameInput(name);
    const report = await checkFrameInput(input, {
      expectedSize,
      skipVision,
      assetType,
      background,
    });

    const centroid = report._centroid ?? null;
    const analysis = report._analysis ?? null;
    delete report._centroid;
    delete report._analysis;

    const usable = report.checks.alpha_coverage?.pass ?? true;
    if (analysis !== null && analysis.bbox !== null && usable) {
      analyses[name] = analysis;
    }

    if (centroid !== null && prevCentroid !== null && prevAnimation === animation) {
      const drift = centroidDrift(prevCentroid, centroid, expectedSize);
      report.checks.inter_frame_drift = drift;
      if (!drift.pass) {
        report.status = "fail";
        report.repair_hint = repairHint(report.checks, assetType, background);
      }
    }

    frameReports[name] = report;

    if (centroid !== null) {
      prevCentroid = centroid;
      prevAnimation = animation;
    }
  }

  const animationReports = {};
  for (const [animation, names] of Object.entries(animations)) {
    const [entries, findings] = sequenceChecks(names, analyses, actions[animation], assetType);
    for (const [name, checks] of Object.entries(entries)) {
      Object.assign(frameReports[name].checks, checks);
    }
    applyFindings(frameReports, findings, assetType, background);
    animationReports[animation] = _animationReport(names, frameReports, findings, assetType, background);
  }

  const scores = Object.values(animationReports).map((a) => a.score);
  return {
    asset: assetName,
    asset_type: assetType,
    timestamp: new Date().toISOString(),
    overall: overallStatus(frameReports),
    score: scores.length > 0 ? Math.min(...scores) : 0,
    animations: animationReports,
    frames: frameReports,
  };
}
