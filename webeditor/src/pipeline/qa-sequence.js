// Per-animation sequence QA: duplicate frames, static motion, scale drift, colour drift & edge contact.
// Exact 1-to-1 port of tools/sprite_pipeline/qa_sequence.py.

import { percentile } from "./chroma.js";
import { COLOUR_FAMILIES, frameDifference, histogramOverlap } from "./image-ops.js";

export const DUPLICATE_MAX_DIFF = 0.015;
export const DUPLICATE_STEP_SHARE = 0.45;
export const SCALE_TOLERANCE = { character: 0.15, object: 0.15, effect: 0.20 };
export const COLOUR_MIN_OVERLAP = 0.50;
export const COLOUR_HINT_SHARE = 0.05;
export const MEDIAN_WINDOW = 7;
export const MIN_FRAMES_FOR_MEDIAN = 3;

export function subjectWord(assetType) {
  return { character: "character", object: "object", effect: "effect" }[assetType] ?? "subject";
}

function joinWords(words) {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function frameRange(names) {
  if (names.length <= 2) return joinWords(names);
  return `${names[0]} to ${names[names.length - 1]}`;
}

function windowBounds(index, count) {
  const half = Math.floor(MEDIAN_WINDOW / 2);
  const start = Math.min(Math.max(index - half, 0), Math.max(count - MEDIAN_WINDOW, 0));
  return [start, Math.min(start + MEDIAN_WINDOW, count)];
}

function localMedianScalar(values, index) {
  const [start, end] = windowBounds(index, values.length);
  return percentile(values.slice(start, end), 50);
}

function localMedianVector(vectors, index) {
  const [start, end] = windowBounds(index, vectors.length);
  const dim = vectors[0].length;
  const out = new Float64Array(dim);
  const col = new Float64Array(end - start);
  for (let d = 0; d < dim; d++) {
    for (let i = start; i < end; i++) col[i - start] = vectors[i][d];
    out[d] = percentile(col, 50);
  }
  return out;
}

function normalised(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i];
  const denom = Math.max(sum, 1e-9);
  const out = new Float64Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / denom;
  return out;
}

function checkEdgeContact(names, analyses, assetType) {
  const entries = {};
  const findings = [];
  for (const name of names) {
    const sides = [...analyses[name].edge_sides];
    let detail = "OK";
    if (sides.length > 0) {
      const edges = joinWords(sides);
      detail = `Subject touches the ${edges} edge`;
      findings.push({
        check: "edge_contact",
        frames: [name],
        detail: `${name} touches the ${edges} edge`,
        hint: `Reframe ${name} so the whole ${subjectWord(assetType)} stays inside the canvas with about 10% padding; it is cropped at the ${edges} edge.`,
      });
    }
    entries[name] = { edge_contact: { pass: sides.length === 0, sides, detail } };
  }
  return [entries, findings];
}

function checkDuplicateFrames(names, analyses, action) {
  const count = names.length;
  const thumbs = names.map((n) => analyses[n].thumbnail);
  const diff = Array.from({ length: count }, () => new Float64Array(count));
  let largest = 0;

  for (let i = 0; i < count; i++) {
    for (let j = 0; j < i; j++) {
      const d = frameDifference(thumbs[i], thumbs[j]);
      diff[i][j] = d;
      diff[j][i] = d;
      if (d > largest) largest = d;
    }
  }

  const entries = {};
  if (largest < DUPLICATE_MAX_DIFF) {
    const detail = `No motion: all ${count} frames are near-identical (largest difference ${largest.toFixed(4)} < ${DUPLICATE_MAX_DIFF})`;
    for (let i = 1; i < count; i++) {
      entries[names[i]] = {
        duplicate_frame: {
          pass: false,
          nearest: names[0],
          diff: Number(diff[i][0].toFixed(4)),
          limit: DUPLICATE_MAX_DIFF,
          detail,
        },
      };
    }
    const hint = `Regenerate ${frameRange(names.slice(1))} as successive phases of the ${action} motion: all ${count} frames are near-identical to ${names[0]}. Keep ${names[0]} and make every later frame visibly different.`;
    return [entries, [{ check: "no_motion", frames: names.slice(1), detail, hint }]];
  }

  const steps = [];
  for (let i = 0; i < count - 1; i++) steps.push(diff[i + 1][i]);
  const limit = Math.min(DUPLICATE_MAX_DIFF, DUPLICATE_STEP_SHARE * percentile(steps, 75));
  const findings = [];

  for (let i = 1; i < count; i++) {
    let bestJ = 0;
    let bestVal = diff[i][0];
    for (let j = 1; j < i; j++) {
      if (diff[i][j] < bestVal) {
        bestVal = diff[i][j];
        bestJ = j;
      }
    }
    const ok = bestVal >= limit;
    const name = names[i];
    const original = names[bestJ];
    const detail = ok ? "OK" : `Near-identical to ${original} (difference ${bestVal.toFixed(4)} < ${limit.toFixed(4)})`;
    entries[name] = {
      duplicate_frame: {
        pass: ok,
        nearest: original,
        diff: Number(bestVal.toFixed(4)),
        limit: Number(limit.toFixed(4)),
        detail,
      },
    };
    if (ok) continue;

    let hint;
    if (i === count - 1 && bestJ === 0 && count >= MIN_FRAMES_FOR_MEDIAN) {
      hint = `Redraw ${name} as the step leading back into ${original}, not a copy of it; when the animation loops, the copy shows the same pose twice.`;
    } else {
      const neighbours = i + 1 < count ? `between ${names[i - 1]} and ${names[i + 1]}` : `after ${names[i - 1]}`;
      hint = `Redraw ${name} as a distinct ${action} phase ${neighbours}; it duplicates ${original}.`;
    }
    findings.push({ check: "duplicate_frame", frames: [name], detail: `${name} duplicates ${original}`, hint });
  }
  return [entries, findings];
}

function checkScaleDrift(names, analyses, assetType) {
  const tolerance = SCALE_TOLERANCE[assetType] ?? SCALE_TOLERANCE.character;
  const heights = names.map((n) => {
    const b = analyses[n].bbox;
    return (b[3] - b[1]) / analyses[n].height;
  });
  const widths = names.map((n) => {
    const b = analyses[n].bbox;
    return (b[2] - b[0]) / analyses[n].width;
  });
  const areas = names.map((n) => analyses[n].coverage);

  const entries = {};
  const findings = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const medH = localMedianScalar(heights, i);
    const medW = localMedianScalar(widths, i);
    const medA = localMedianScalar(areas, i);
    const heightRatio = heights[i] / medH;
    const widthRatio = widths[i] / medW;
    const areaRatio = Math.sqrt(areas[i] / medA);
    const box = assetType === "effect" && Math.abs(widthRatio - 1) > Math.abs(heightRatio - 1) ? widthRatio : heightRatio;
    const drifted = Math.abs(box - 1) > tolerance && Math.abs(areaRatio - 1) > tolerance && (box - 1) * (areaRatio - 1) > 0;

    const entry = {
      pass: !drifted,
      height_ratio: Number(heightRatio.toFixed(3)),
      area_ratio: Number(areaRatio.toFixed(3)),
      tolerance,
      ...(assetType === "effect" ? { width_ratio: Number(widthRatio.toFixed(3)) } : {}),
    };
    let detail = "OK";
    if (drifted) {
      const pct = Math.round(Math.abs(areaRatio - 1) * 100);
      const change = `${pct}% ${areaRatio > 1 ? "larger" : "smaller"}`;
      detail = `Subject ${change} than the median frame (box ${box.toFixed(2)}x, area ${areaRatio.toFixed(2)}x; tolerance ${Math.round(tolerance * 100)}%)`;
      const [wStart, wEnd] = windowBounds(i, names.length);
      let nearest = wStart;
      let bestDist = Infinity;
      for (let j = wStart; j < wEnd; j++) {
        const d = Math.abs(areas[j] / medA - 1);
        if (d < bestDist) { bestDist = d; nearest = j; }
      }
      const keep = assetType === "effect"
        ? "the effect's bounding box and centre"
        : "the same camera distance, framing and proportions";
      findings.push({
        check: "scale_drift",
        frames: [name],
        detail: `${name}: ${detail}`,
        hint: `Redraw ${name} at the scale of ${names[nearest]}: its ${subjectWord(assetType)} is drawn ${change} than the rest of the animation. Keep ${keep}.`,
      });
    }
    entry.detail = detail;
    entries[name] = { scale_drift: entry };
  }
  return [entries, findings];
}

function paletteHint(name, reference, shares, medianShares, referenceShares) {
  const delta = new Float64Array(COLOUR_FAMILIES.length);
  for (let i = 0; i < delta.length; i++) delta[i] = shares[i] - medianShares[i];

  const indicesDesc = Array.from({ length: COLOUR_FAMILIES.length }, (_, i) => i).sort((a, b) => delta[b] - delta[a]);
  const indicesAsc = Array.from({ length: COLOUR_FAMILIES.length }, (_, i) => i).sort((a, b) => delta[a] - delta[b]);
  const refDesc = Array.from({ length: COLOUR_FAMILIES.length }, (_, i) => i).sort((a, b) => referenceShares[b] - referenceShares[a]);

  const gained = indicesDesc.filter((i) => delta[i] >= COLOUR_HINT_SHARE);
  const foreign = gained.filter((i) => referenceShares[i] < COLOUR_HINT_SHARE);
  const foreignSet = new Set(foreign);
  const stronger = gained.filter((i) => !foreignSet.has(i)).map((i) => COLOUR_FAMILIES[i]);
  const weaker = indicesAsc.filter((i) => -delta[i] >= COLOUR_HINT_SHARE).map((i) => COLOUR_FAMILIES[i]);
  const main = refDesc.slice(0, 3).filter((i) => referenceShares[i] >= 0.15).map((i) => COLOUR_FAMILIES[i]);

  let text = `Match ${name}'s palette to ${reference}`;
  if (main.length > 0) text += `: mostly ${joinWords(main)}`;

  let change = "";
  if (foreign.length > 0) {
    let share = 0;
    for (const i of foreign) share += delta[i];
    change = `without the ${joinWords(foreign.map((i) => COLOUR_FAMILIES[i]))} areas (${Math.round(share * 100)}% of the subject)`;
  } else {
    const parts = [];
    if (weaker.length > 0) parts.push(`more ${joinWords(weaker)}`);
    if (stronger.length > 0) parts.push(`less ${joinWords(stronger)}`);
    change = parts.join(" and ");
  }

  if (change) text += (main.length > 0 ? ", " : ": ") + change;
  else if (main.length === 0) text += ": same hues and brightness as the rest of the animation";
  return `${text}.`;
}

function checkColourDrift(names, analyses) {
  const histograms = names.map((n) => analyses[n].histogram);
  const families = names.map((n) => analyses[n].colour_families);
  const entries = {};
  const findings = [];

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const median = normalised(localMedianVector(histograms, i));
    const overlap = histogramOverlap(histograms[i], median);
    const ok = overlap >= COLOUR_MIN_OVERLAP;
    const detail = ok
      ? "OK"
      : `Palette overlaps the median palette by ${overlap.toFixed(2)} (minimum ${COLOUR_MIN_OVERLAP})`;
    entries[name] = { colour_drift: { pass: ok, overlap: Number(overlap.toFixed(3)), detail } };
    if (ok) continue;

    const [wStart, wEnd] = windowBounds(i, names.length);
    let best = -1;
    let bestOverlap = -Infinity;
    for (let j = wStart; j < wEnd; j++) {
      if (j === i) continue;
      const ov = histogramOverlap(histograms[j], median);
      if (ov > bestOverlap) { bestOverlap = ov; best = j; }
    }
    const hint = paletteHint(
      name,
      names[best],
      families[i],
      normalised(localMedianVector(families, i)),
      families[best],
    );
    findings.push({ check: "colour_drift", frames: [name], detail: `${name}: ${detail}`, hint });
  }
  return [entries, findings];
}

/**
 * Run all sequence checks on one animation's measured frames.
 * Returns `[entries, findings]`.
 */
export function sequenceChecks(names, analyses, action, assetType) {
  const measured = names.filter((n) => n in analyses);
  const entries = Object.fromEntries(measured.map((n) => [n, {}]));
  const findings = [];

  const suites = [checkEdgeContact(measured, analyses, assetType)];
  if (measured.length >= 2) suites.push(checkDuplicateFrames(measured, analyses, action));
  if (measured.length >= MIN_FRAMES_FOR_MEDIAN) {
    suites.push(checkScaleDrift(measured, analyses, assetType));
    suites.push(checkColourDrift(measured, analyses));
  }

  for (const [suiteEntries, suiteFindings] of suites) {
    for (const [name, entry] of Object.entries(suiteEntries)) {
      Object.assign(entries[name], entry);
    }
    findings.push(...suiteFindings);
  }
  return [entries, findings];
}
