// AI Sprite Studio — editor controller
//
// Wires the panels together. Responsibilities: load an atlas (served reimu, a
// dropped file, or the procedural mock), drive the PixiJS preview through the
// aispritejs runtime, expose loop/hold/return + duration tuning that reflects
// instantly, render the T-Pose panel, keep the JSON editor in sync both ways,
// and reload the spritesheet after an image agent regenerates it.
import { bus, EV } from './bus.js';
import { normaliseAtlas, getUnits, inferOnEnd, initialUnit, resolvePlayback, setOnEnd, setDuration, setAnchor, setAnchorAll, summariseFrameDurations } from './atlas-model.js';
import { createEditSession } from './edit-session.js';
import { createPreviewRuntime, exportableAtlas, validateAtlas } from './runtime.js';
import { generateMockSheet } from './mock.js';
import * as preview from './preview.js';
import { setupTimeline } from './timeline.js';
import { hasShortcutModifier, initKeyboard, isInteractiveTarget } from './keyboard.js';
import { createStudioHostBridge } from './host-bridge.js';
import { resolveStudioMode } from './mode.js';
import { configureAgentHandoff } from './agent-handoff.js?v=0.2.3';
import { configureBrowserPipeline } from './browser-pipeline.js?v=0.2.3';
import { writeClipboard } from './clipboard.js';
import { createPosePanels } from './pose-panels.js';
import { createPromptSource, demoFramePrompt, demoRowPrompt, frameStem, planDemoRow } from './prompts.js?v=0.2.3';
import { ANCHOR_DRAG_THROTTLE_MS, DEFAULT_ANCHOR, DEFAULT_SOURCE_SIZE, parseAnchorValue } from './constants.js';

// --- Utilities ---
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// --- DOM ---
const $ = (id) => document.getElementById(id);
const els = {
  canvas: $('canvas-container'), crosshair: $('crosshair'), json: $('json-editor'),
  unitList: $('unit-list'), tools: $('tools'), btnTools: $('btn-tools'), srStatus: $('sr-status'),
  bootError: $('boot-error'), jsonHint: $('json-hint'),
  sourceBadge: $('source-badge'), typeBadge: $('assettype-badge'),
  speed: $('speed-slider'), durationVal: $('duration-val'),
  endLoop: $('end-loop'), endHold: $('end-hold'), endReturn: $('end-return'), endTarget: $('end-return-target'),
  pivot: $('show-pivot'), apply: $('btn-apply'), exportBtn: $('btn-export'), reload: $('btn-reload'),
  characterSelect: $('character-select'),
  refPoseImg: $('reference-pose-img'),
  refPoseInfo: $('reference-pose-info'),
  refPoseFilename: $('ref-pose-filename'),
  refPosePlaceholder: $('reference-pose-placeholder'),
  tposeGenerated: $('tpose-generated'),
  tposeImg: $('tpose-img'),
  btnCopyTposeUrl: $('btn-copy-tpose-url'),
  tposePromptText: $('tpose-prompt-text'),
  btnCopyTposePrompt: $('btn-copy-tpose-prompt'),
  tposePlaceholder: $('tpose-placeholder'),
  // Animation prompt
  animModeRow: $('anim-mode-row'),
  animModeOutline: $('anim-mode-outline'),
  animPromptWarning: $('anim-prompt-warning'),
  animPromptText: $('anim-prompt-text'),
  btnCopyAnimPrompt: $('btn-copy-anim-prompt'),
  // Frame prompt
  framePromptDetails: $('frame-prompt-details'),
  framePromptIdx: $('frame-prompt-idx'),
  framePromptText: $('frame-prompt-text'),
  btnCopyFramePrompt: $('btn-copy-frame-prompt'),
  wasdCard: $('wasd-card'),
  wasdKeys: $('wasd-keys'),
  spaceKeyRow: $('space-key-row'),
  wasdHint: $('wasd-hint'),
  anchorX: $('anchor-x'),
  anchorY: $('anchor-y'),
  // Frame inspector
  frameBar: $('frame-bar'),
  framePrev: $('frame-prev'),
  framePlayPause: $('frame-playpause'),
  frameNext: $('frame-next'),
  frameLabel: $('frame-label'),
  frameRegen: $('frame-regen'),
  frameCopyPath: $('frame-copy-path'),
  btnSaveFramePrompt: $('btn-save-frame-prompt'),
  btnSaveAnimPrompt: $('btn-save-anim-prompt'),
  autoReload: $('auto-reload'),
  chromaToggle: $('chroma-toggle'),
  chromaSim: $('chroma-sim'),
  chromaSimVal: $('chroma-sim-val'),
  chromaKeyInfo: $('chroma-key-info'),
  btnExportSheet: $('btn-export-sheet'),
  previewLock: $('preview-lock'),
  btnSaveDisk: $('btn-save-disk'),
  onionSkin: $('onion-skin'),
  applyAllAnchors: $('btn-apply-all-anchors'),
  timelineList: $('timeline-list'),
};

let announceFlip = false;
/** Tell screen readers about a change they would otherwise miss (polite live region). */
function announce(message) {
  if (!els.srStatus || !message) return;
  const previous = (els.srStatus.textContent || '').replace(/\u200B/g, '');
  announceFlip = previous === message ? !announceFlip : false;
  els.srStatus.textContent = announceFlip ? `${message}\u200B` : message;
}

// --- State ---
let atlas = null;
let runtime = null; // runtime.js preview runtime (the playback clock), or null when nothing plays
let pinnedUnit = null; // the state the preview lock keeps looping: the one picked, or the start state
let currentUnit = null;
let currentChar = null; // current character folder name
let currentPb = null; // current active playback config
let reloadCount = 0;
const session = createEditSession(); // unsaved edits, and whether the atlas may be saved over assets/
const hasUnsavedWork = () => session.unsaved(JSON.stringify(atlas));
const confirmDiscard = () => !hasUnsavedWork() || window.confirm(`Discard unsaved changes to ${currentChar}?`);
let lastSheetMtime = 0; // for auto-reload polling
let lastAtlasMtime = 0;
let triedAtlasMtime = 0; // a changed atlas.json that does not load is tried once, not on every poll
let pollInFlight = false;
const CHANGED_ON_DISK = 'atlas.json changed on disk';
let assetLoadSeq = 0;
let animPromptSeq = 0;
let framePromptSeq = 0;
let jsonApplySeq = 0;
let animPromptMode = 'row'; // 'row' (4K whole-animation row task) | 'outline' (per-frame outline)
let hostBridge = null;
let bridgeReady = false;

function studioContext() {
  return {
    mode: staticMode ? 'static' : 'local',
    asset: currentChar,
    unit: currentUnit,
    frameIndex: curFrameIdx,
    frameCount: curFrameTotal,
    readOnly: staticMode,
  };
}

function publishStudioContext(force = false) {
  if (bridgeReady || force) hostBridge?.context(studioContext());
}

function configureHostBridge() {
  hostBridge = createStudioHostBridge({
    onCommand(command) {
      if (command.type === 'request-context') return publishStudioContext(true);
      if (staticMode) return; // read-only demo: no asset reloads or switches
      if (command.type === 'reload-assets') return els.reload?.click();
      const option = Array.from(els.characterSelect?.options ?? [])
        .find((candidate) => candidate.value === command.asset && !candidate.disabled);
      if (!option) return;
      els.characterSelect.value = command.asset;
      els.characterSelect.dispatchEvent(new Event('change'));
    },
  });
}
let pollTimer = null;
let curFrameIdx = 0;
let curFrameTotal = 1;
let previewLock = true; // loop the pinned state for inspection; a trigger still plays once and returns
const studioMode = resolveStudioMode(window.location);
const staticMode = studioMode === 'static';
// The pose panels are hidden on a static host, where assets/ does not exist.
const posePanels = staticMode ? null : createPosePanels(els);

function configureStaticUi() {
  // Controls that need server.mjs or assets/ on disk are marked in index.html.
  for (const element of document.querySelectorAll('[data-local-only]')) element.style.display = 'none';
  if (els.autoReload) {
    els.autoReload.checked = false;
    els.autoReload.closest('label')?.remove();
  }
  if (els.jsonHint) els.jsonHint.textContent = 'Edits show live. Export to keep them.';
}

const assetTypeLabel = (assetType) => ({ object: 'Object / Icon', effect: 'Effect' })[assetType] ?? 'Character';

// --- Prompt loading ---
const prompts = createPromptSource({ staticMode });

/** Untrimmed size of the playing frames, for demo prompts. */
const frameSize = () => resolvePlayback(atlas, currentUnit)?.sourceSize ?? DEFAULT_SOURCE_SIZE;

function setAnimPromptMode(mode) {
  animPromptMode = mode === 'outline' ? 'outline' : 'row';
  const isRow = animPromptMode === 'row';
  els.animModeRow?.classList.toggle('active', isRow);
  els.animModeRow?.setAttribute('aria-pressed', String(isRow));
  els.animModeOutline?.classList.toggle('active', !isRow);
  els.animModeOutline?.setAttribute('aria-pressed', String(!isRow));
  if (currentChar && currentPb) loadAnimPrompt(currentChar, currentPb);
}

els.animModeRow?.addEventListener('click', () => setAnimPromptMode('row'));
els.animModeOutline?.addEventListener('click', () => setAnimPromptMode('outline'));

async function loadAnimPrompt(charName, pb) {
  if (!els.animPromptText || !pb) return;
  const seq = ++animPromptSeq;
  const result = animPromptMode === 'outline'
    ? await prompts.animOutlinePrompt(charName, pb.animation)
    : await prompts.rowAnimPrompt(charName, pb.animation, pb.frames, frameSize());
  if (seq !== animPromptSeq) return;
  els.animPromptText.textContent = result.text;
  if (els.animPromptWarning) {
    els.animPromptWarning.textContent = result.warning || '';
    els.animPromptWarning.hidden = !result.warning;
  }
}

async function loadFramePrompt(charName, pb, frameIdx) {
  if (!els.framePromptDetails || !pb) return;
  const seq = ++framePromptSeq;
  const stem = frameStem(pb, frameIdx);
  const text = await prompts.framePrompt(charName, pb.animation, frameIdx, curFrameTotal, frameSize(), stem);
  if (seq !== framePromptSeq) return;
  els.framePromptIdx.textContent = frameIdx;
  els.framePromptText.textContent = text;
  els.framePromptDetails.style.display = '';
}

// --- Boot ---
async function start() {
  configureHostBridge();
  if (staticMode) configureStaticUi(); // before the renderer, so a boot failure still shows the right controls
  await preview.initPreview(els.canvas, els.crosshair);
  preview.setClock((deltaMs) => {
    if (!runtime) return null;
    runtime.tick(deltaMs);
    return runtime.frameIndex;
  });

  setupBrowserPipeline();

  if (staticMode) {
    setupAgentHandoff();
    const m = generateMockSheet();
    els.characterSelect.innerHTML = '<option value="demo">Procedural demo</option>';
    els.characterSelect.disabled = true;
    await loadAtlas(m.atlas, m.imageUrl, 'Hosted demo', 'demo', 'demo');
    await hostBridge?.ready(studioContext());
    bridgeReady = true;
    return;
  }

  // Populate character dropdown from /api/assets
  try {
    const assetsRes = await fetch('/api/assets');
    if (assetsRes.ok) {
      const assets = await assetsRes.json();
      els.characterSelect.innerHTML = '';
      for (const a of assets) {
        const opt = document.createElement('option');
        opt.value = a.name;
        opt.textContent = a.name + (a.hasAtlas ? '' : ' (no atlas)');
        opt.disabled = !a.hasAtlas;
        opt.dataset.prefix = a.atlasPrefix || '';
        opt.dataset.input = a.hasInput ? '1' : '';
        els.characterSelect.appendChild(opt);
      }
      // Select first available
      const first = assets.find(a => a.hasAtlas);
      if (first) els.characterSelect.value = first.name;
    }
  } catch (e) {
    console.warn('Could not load asset list:', e);
  }

  const urlParams = new URLSearchParams(window.location.search);
  const requestedChar = urlParams.get('char');
  // Compare option values directly: the query value never becomes part of a CSS selector.
  if (requestedChar && Array.from(els.characterSelect.options).some((option) => option.value === requestedChar && !option.disabled)) {
    els.characterSelect.value = requestedChar;
  }

  const charName = els.characterSelect?.value || 'reimu';
  try {
    await loadAsset(charName);
  } catch (e) {
    console.warn('Falling back to procedural mock:', e);
    const m = generateMockSheet();
    await loadAtlas(m.atlas, m.imageUrl, `assets/${charName} did not load, showing the demo`, charName, 'demo');
    els.sourceBadge.title = String(e?.message ?? e);
  }
  startPolling();
  setupAgentHandoff();
  await hostBridge?.ready(studioContext());
  bridgeReady = true;
}

let browserPipeline = null;
let exportedSheet = null; // file name of the last packed sheet download; the exported atlas.json points to it
function setupBrowserPipeline() {
  browserPipeline = configureBrowserPipeline({
    getActiveContext: () => ({
      asset: currentChar,
      unit: currentUnit,
      assetType: atlas?.assetType,
    }),
    onPackedAtlas: async ({ atlas: nextAtlas, imageUrl, badge, assetName }) => {
      if (session.origin === 'disk' && !confirmDiscard()) return false;
      if (!await loadAtlas(nextAtlas, imageUrl, badge, assetName, 'import')) return false;
      session.edit(); // an import exists only on this page until it is exported
      publishStudioContext();
      return true;
    },
    onSheetExport: (name) => { exportedSheet = name; },
    flashLabel,
    announce,
  });
}

// --- Asset loading (served assets/<name>) ---
const assetOption = (charName) => Array.from(els.characterSelect?.options ?? []).find((option) => option.value === charName);
const assetPrefix = (charName) => assetOption(charName)?.dataset.prefix || '';
/** Directory holding an asset's atlas.json: assets/<name>, or the prefix /api/assets reported (e.g. output). */
function assetBase(charName) {
  const prefix = assetPrefix(charName);
  return prefix ? `assets/${charName}/${prefix}` : `assets/${charName}`;
}

/** Fetch an asset's atlas.json and resolve the sheet image next to it. */
async function fetchAssetAtlas(charName) {
  const base = assetBase(charName);
  const response = await fetch(`${base}/atlas.json`);
  if (!response.ok) throw new Error(`${charName} atlas not reachable (HTTP ${response.status})`);
  const atlasData = await response.json();
  return { atlasData, imageUrl: `${base}/${atlasData.meta?.image || `${charName}.png`}` };
}

/**
 * Load an asset's atlas and sheet from disk. File times are read first, so a write that
 * lands in between still counts as a change. `isStale` drops the result before it is shown.
 */
async function loadFromDisk(charName, badge, isStale = () => false) {
  const seen = await fetchFileTimes(charName);
  const { atlasData, imageUrl } = await fetchAssetAtlas(charName);
  if (isStale() || !await loadAtlas(atlasData, imageUrl, badge, charName)) return false;
  lastSheetMtime = seen.sheetMtime;
  lastAtlasMtime = seen.atlasMtime;
  return true;
}

/** Load a served asset and refresh every panel that depends on it. */
async function loadAsset(charName) {
  const seq = ++assetLoadSeq;
  const isStale = () => seq !== assetLoadSeq;
  if (!await loadFromDisk(charName, `assets/${charName} Loaded`, isStale) || isStale()) return;
  posePanels?.showReferencePose(charName, assetOption(charName)?.dataset.input === '1');
  posePanels?.showTpose(charName);
}

/** The active frame's generation task for the Agent Handoff card, or why there is none. */
async function activeFrameTask() {
  if (!atlas || !currentUnit) return 'no active frame';
  const pb = resolvePlayback(atlas, currentUnit);
  if (!pb) return 'invalid state';
  const frame = frameStem(pb, curFrameIdx);
  if (staticMode) {
    return {
      asset: currentChar,
      frame,
      prompt: demoFramePrompt(pb.animation, curFrameIdx, curFrameTotal, frameSize(), frame),
      note: 'This hosted task is illustrative. Use Import or the local MCP server for validated submission.',
    };
  }
  const task = await prompts.fetchTask('frame-task', { char: currentChar, frame });
  if (task.error) return task.error;
  return {
    schema: 'https://github.com/islumina/aisprite-studio/tree/main/mcp-server',
    ...task,
    note: 'Same task as aisprite_studio_get_generation_task, which also returns the PNG references.',
  };
}

/** The active animation's 4K row generation task for the Agent Handoff card, or why there is none. */
async function activeRowTask() {
  if (!atlas || !currentUnit) return 'no active animation';
  const pb = resolvePlayback(atlas, currentUnit);
  if (!pb) return 'invalid state';
  if (staticMode) {
    if (pb.frames.length > 24) return 'over 24 frames — use frame tasks';
    const size = frameSize();
    const { layout, upscale, warning } = planDemoRow(pb.frames.length, size);
    return {
      asset: currentChar,
      animation: pb.animation,
      frames: pb.frames.map((k) => k.replace(/\.(?:png|webp)$/i, '')),
      layout,
      upscale,
      warning,
      prompt: demoRowPrompt(pb.animation, pb.frames, size),
      note: 'Download the Guide PNG and cut/QA/pack the generated 4K row with Import, or use the local MCP server.',
    };
  }
  const task = await prompts.materializeRowTask(currentChar, pb.animation);
  if (!task || task.error) return task?.error || 'local server unavailable';
  return {
    schema: 'https://github.com/islumina/aisprite-studio/tree/main/mcp-server',
    ...task,
    note: 'Same task as aisprite_studio_get_row_task; raw/<animation>.guide.png is materialized on disk.',
  };
}

function setupAgentHandoff() {
  configureAgentHandoff({ staticMode, flashLabel, activeFrameTask, activeRowTask });
}

/** Load a sheet image into the preview and show which chroma key it got. False when a newer load replaced it. */
async function loadSheetImage(imageUrl, atlasData) {
  const detection = await preview.loadSheet(imageUrl, atlasData);
  if (detection) reflectChromaKey(detection);
  return Boolean(detection);
}

function reflectChromaKey(detection) {
  if (!els.chromaKeyInfo) return;
  els.chromaKeyInfo.textContent = detection?.key
    ? `Sheet key: rgb(${detection.key.join(', ')}), from its border`
    : detection?.reason === 'alpha'
      ? 'Sheet already has transparency, so it is not keyed.'
      : detection?.reason === 'achromatic'
        ? 'Border is neutral (white/grey/black or checkerboard), so it is not keyed.'
        : 'No flat background colour found, so the sheet is not keyed.';
}

/**
 * Load an atlas object + its sheet image, then render every panel. False when a newer load replaced it.
 * @param {import('./edit-session.js').AtlasOrigin} [origin]
 */
async function loadAtlas(atlasObj, imageUrl, badge, charName, origin = 'disk') {
  const next = normaliseAtlas(atlasObj);
  validateAtlas(next); // before touching the preview, so a bad atlas leaves the current one playing
  // Before anything else changes, so a sheet that fails to load leaves the current atlas in place.
  if (!await loadSheetImage(imageUrl, atlasObj)) return false;
  atlas = next;
  currentChar = charName; // before the first playState, which loads this asset's prompts
  exportedSheet = null;
  session.open(origin);
  if (assetOption(charName)) els.characterSelect.value = charName; // the select always names the atlas on screen
  $('bp-export-row').hidden = origin !== 'import';

  els.sourceBadge.textContent = badge;
  els.sourceBadge.title = '';
  els.sourceBadge.classList.add('active');
  els.typeBadge.textContent = assetTypeLabel(atlas.assetType);

  writeJson();
  renderUnitList();

  pinnedUnit = initialUnit(atlas);
  restartRuntime(pinnedUnit);
  return true;
}

/** (Re)start the preview runtime in `startState`; the pinned unit loops while the lock is on. */
function restartRuntime(startState) {
  runtime?.dispose();
  runtime = null;
  runtime = createPreviewRuntime(atlas, {
    onState: playState,
    initialState: startState ?? undefined,
    loopState: previewLock ? pinnedUnit : null,
  });
  kbHandler?.updateFsm(runtime);
  reflectControls(runtime?.controls);
}

/** Show the keyboard card only for the inputs this graph declares. */
function reflectControls({ move = null, trigger = null } = {}) {
  if (!els.wasdCard) return;
  els.wasdCard.style.display = move || trigger ? '' : 'none';
  if (els.wasdKeys) els.wasdKeys.style.display = move ? '' : 'none';
  if (els.spaceKeyRow) els.spaceKeyRow.style.display = trigger ? '' : 'none';
  if (els.wasdHint) {
    els.wasdHint.textContent = [move && `WASD = ${move}`, trigger && `Space = ${trigger}`].filter(Boolean).join(' · ');
  }
}

// --- Playback ---
/** Play one unit's animation and reflect it in the controls. Single render path. */
function playState(name) {
  const pb = resolvePlayback(atlas, name);
  if (!pb) return;
  currentUnit = name;
  currentPb = pb;

  // Render timeline scrubber
  renderTimeline(pb);

  // Pass animation name — preview.js resolves textures from the parsed Spritesheet;
  // the runtime decides which frame shows and when the clip ends.
  preview.playUnit(
    { animName: pb.animation, anchor: pb.anchor, sourceSize: pb.sourceSize },
    { onFrameChange: (idx, total) => {
      curFrameIdx = idx; curFrameTotal = total;
      updateFrameLabel(idx, total);
      if (preview.isPaused()) announce(`Frame ${idx + 1} of ${total}`);
      highlightTimelineFrame(idx);
      // Only refresh the per-frame prompt when its panel is open (avoid per-frame spam during playback).
      if (currentChar && els.framePromptDetails?.open) loadFramePrompt(currentChar, pb, idx);
    }},
  );
  updatePlayPauseBtn(true);
  reflectUnitUI(name, pb);
  browserPipeline?.syncDefaults({
    unit: name,
    frameCount: pb.frames.length,
    frameSize: pb.sourceSize?.w,
    assetType: atlas?.assetType,
  });
  // Load animation-level prompt
  if (currentChar) loadAnimPrompt(currentChar, pb);
  publishStudioContext();
}

// --- Frame inspector helpers ---

const timeline = setupTimeline(
  els,
  () => atlas,
  () => curFrameIdx,
  () => updatePlayPauseBtn(false),
  () => currentUnit,
);

function renderTimeline(pb) {
  timeline.render(pb);
}

function highlightTimelineFrame(idx) {
  timeline.highlight(idx);
}

function updateFrameLabel(current, total) {
  if (els.frameLabel) {
    els.frameLabel.innerHTML = `<strong>${current + 1}</strong> / ${total}`;
  }
}

function updatePlayPauseBtn(playing) {
  if (!els.framePlayPause) return;
  // The icon shows the action (pause while playing); aria-pressed carries the state.
  els.framePlayPause.querySelector('use')?.setAttribute('href', playing ? '#icon-pause' : '#icon-play');
  els.framePlayPause.setAttribute('aria-pressed', String(playing));
  els.framePlayPause.classList.toggle('active', playing);
}

/** Jump straight to a unit for inspection: it becomes the pinned state and the runtime restarts there. */
function seekUnit(name) {
  pinnedUnit = name;
  restartRuntime(name);
}

// --- UI rendering ---
function renderUnitList() {
  els.unitList.replaceChildren(...getUnits(atlas).map(({ name }) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'btn';
    chip.textContent = name;
    chip.title = name;
    chip.addEventListener('click', () => seekUnit(name));
    return chip;
  }));
}

// After a pointer click, hand the keyboard back to the graph: WASD and Space work without a click on the stage.
document.addEventListener('click', (e) => {
  if (e.detail) e.target.closest?.('button, input[type="checkbox"]')?.blur();
});

els.btnTools.addEventListener('click', (e) => {
  els.tools.hidden = !els.tools.hidden;
  els.btnTools.setAttribute('aria-expanded', String(!els.tools.hidden));
  if (!els.tools.hidden && !e.detail) els.tools.querySelector('summary').focus(); // opened from the keyboard
});

function reflectUnitUI(name, pb) {
  for (const chip of els.unitList.children) {
    const on = chip.textContent === name;
    if (on && chip.getAttribute('aria-pressed') !== 'true') announce(`State: ${name}`);
    chip.setAttribute('aria-pressed', String(on));
    chip.classList.toggle('active', on);
  }
  const others = getUnits(atlas).map((u) => u.name).filter((n) => n !== name);
  const validReturn = pb.onEnd !== 'loop' && pb.onEnd !== 'hold' && others.includes(pb.onEnd);
  const effectiveOnEnd = pb.onEnd === 'loop' || pb.onEnd === 'hold'
    ? pb.onEnd
    : (validReturn ? pb.onEnd : inferOnEnd(name));
  // End-behaviour segmented control
  const isLoop = effectiveOnEnd === 'loop';
  const isHold = effectiveOnEnd === 'hold';
  const isReturn = !isLoop && !isHold;
  const segments = [[els.endLoop, isLoop], [els.endHold, isHold], [els.endReturn, isReturn]];
  for (const [button, on] of segments) {
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  }
  populateReturnTargets(name, isReturn ? effectiveOnEnd : null);
  els.endTarget.style.display = isReturn && others.length > 0 ? '' : 'none';
  reflectDuration(pb);
  // Anchor
  if (els.anchorX) els.anchorX.value = (pb.anchor?.x ?? DEFAULT_ANCHOR.x).toFixed(2);
  if (els.anchorY) els.anchorY.value = (pb.anchor?.y ?? DEFAULT_ANCHOR.y).toFixed(2);
}

/** Show the per-frame duration that actually plays (the mean when frames differ). */
function reflectDuration(pb) {
  const { ms, uniform } = summariseFrameDurations(pb.frameDurations);
  els.speed.value = ms;
  els.durationVal.textContent = uniform ? `${ms}ms` : `avg ${ms}ms`;
}

/** Fill the "Return to…" dropdown with the other states (character mode). */
function populateReturnTargets(current, selected) {
  els.endTarget.innerHTML = '';
  const others = getUnits(atlas).map((u) => u.name).filter((n) => n !== current);
  const hasOthers = others.length > 0;
  els.endReturn.disabled = !hasOthers;
  els.endTarget.disabled = !hasOthers;
  for (const n of others) {
    const opt = document.createElement('option');
    opt.value = n;
    opt.textContent = `→ ${n}`;
    if (n === selected) opt.selected = true;
    els.endTarget.appendChild(opt);
  }
  if (!hasOthers) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '(no other state)';
    els.endTarget.appendChild(opt);
  }
}

// Write in-memory state back to JSON editor
function writeJson() {
  if (document.activeElement === els.json) return; // don't fight the user's cursor
  els.json.value = JSON.stringify(atlas, null, 2);
}
const debouncedWriteJson = debounce(writeJson, 250);

// --- Controls ---
els.endLoop.onclick = () => currentUnit && setOnEnd(atlas, currentUnit, 'loop');
els.endHold.onclick = () => currentUnit && setOnEnd(atlas, currentUnit, 'hold');
els.endReturn.onclick = () => {
  if (!currentUnit) return;
  const target = els.endTarget.value || getUnits(atlas).map((u) => u.name).find((n) => n !== currentUnit);
  if (target) setOnEnd(atlas, currentUnit, target);
};
els.endTarget.onchange = () => currentUnit && els.endTarget.value && setOnEnd(atlas, currentUnit, els.endTarget.value);

// Preview lock: when checked, the pinned state loops; when unchecked, its end behaviour applies.
els.previewLock?.addEventListener('change', () => {
  previewLock = els.previewLock.checked;
  if (!atlas) return;
  if (previewLock && currentUnit) pinnedUnit = currentUnit;
  restartRuntime(currentUnit);
});

// Writes every frame's duration through the model; the ATLAS_CHANGED handler
// restarts the runtime with the new per-frame times.
els.speed.oninput = (e) => {
  const ms = parseInt(e.target.value, 10);
  if (currentUnit && ms > 0) setDuration(atlas, currentUnit, ms);
};

els.pivot.onchange = () => {
  const pb = currentUnit && resolvePlayback(atlas, currentUnit);
  preview.positionCrosshair(pb ? pb.anchor : DEFAULT_ANCHOR, els.pivot.checked);
};

// Anchor inputs
function onAnchorInput() {
  const x = parseAnchorValue(els.anchorX.value, DEFAULT_ANCHOR.x);
  const y = parseAnchorValue(els.anchorY.value, DEFAULT_ANCHOR.y);
  preview.setAnchor(x, y);
  if (currentUnit) setAnchor(atlas, currentUnit, { x, y });
}
els.anchorX?.addEventListener('change', onAnchorInput);
els.anchorY?.addEventListener('change', onAnchorInput);

els.apply.onclick = () => applyJsonText(true);
els.json.addEventListener('input', debounce(() => applyJsonText(false), 400));

/** Parse the JSON textarea and rebuild. `rewrite`=true echoes formatted JSON back. */
async function applyJsonText(rewrite) {
  let parsed;
  const errEl = $('json-error-msg');
  const seq = ++jsonApplySeq;
  try {
    parsed = JSON.parse(els.json.value);
    parsed = normaliseAtlas(parsed);
    validateAtlas(parsed);
    await preview.rebuildSpritesheet(parsed);
  } catch (err) {
    if (seq !== jsonApplySeq) return;
    els.json.classList.add('json-invalid');
    els.json.setAttribute('aria-invalid', 'true');
    if (errEl) {
      errEl.style.display = 'block';
      // role="alert" re-announces on every write; only write when the message changes.
      if (errEl.textContent !== err.message) errEl.textContent = err.message;
    }
    return;
  }
  if (seq !== jsonApplySeq) return;
  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }
  els.json.classList.remove('json-invalid');
  els.json.removeAttribute('aria-invalid');
  session.edit(); // auto-reload must not clobber it
  atlas = parsed;
  if (pinnedUnit && !getUnits(parsed).some((u) => u.name === pinnedUnit)) {
    pinnedUnit = initialUnit(parsed);
  }
  renderUnitList();
  els.typeBadge.textContent = assetTypeLabel(atlas.assetType);
  restartRuntime(currentUnit);
  if (rewrite) {
    writeJson();
  }
  publishStudioContext();
}

els.exportBtn.onclick = () => {
  const forGame = exportableAtlas(atlas);
  const blob = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(
    exportedSheet ? { ...forGame, meta: { ...forGame.meta, image: exportedSheet } } : forGame, null, 2));
  const a = document.createElement('a');
  a.href = blob;
  a.download = 'atlas.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (session.origin !== 'import' || exportedSheet) session.exported(JSON.stringify(atlas)); // an import also needs its sheet
};

// --- Chroma key (GPU filter: settings only update uniforms, nothing reloads) ---
els.chromaToggle?.addEventListener('change', () => {
  preview.setChroma({ enabled: els.chromaToggle.checked });
  if (currentChar) posePanels?.showTpose(currentChar);
});
els.chromaSim?.addEventListener('input', () => {
  const similarity = parseFloat(els.chromaSim.value);
  els.chromaSimVal.textContent = similarity.toFixed(2);
  preview.setChroma({ similarity });
});
els.chromaSim?.addEventListener('change', () => { if (currentChar) posePanels?.showTpose(currentChar); });

els.btnExportSheet?.addEventListener('click', () => {
  const cv = preview.getKeyedSheetCanvas();
  if (!cv) {
    flashLabel(els.btnExportSheet, '✗ nothing to key', false);
    return;
  }
  cv.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'sheet.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  }, 'image/png');
});

// Reload from disk after regeneration. Edits to a character on disk are kept and only the sheet is swapped.
els.reload.onclick = async () => {
  if (staticMode || !currentChar) return;
  const keepJson = session.dirty && session.origin === 'disk';
  if (!keepJson && !confirmDiscard()) return;
  els.reload.classList.add('busy');
  try {
    if (keepJson) await swapSheet(`Reloaded ×${++reloadCount} (JSON kept)`);
    else await loadFromDisk(currentChar, `Reloaded ×${++reloadCount}`);
    posePanels?.showTpose(currentChar);
    publishStudioContext();
  } catch (err) {
    console.warn('Reload assets failed:', err);
    flashLabel(els.reload, '✗ Reload failed', false);
  } finally {
    els.reload.classList.remove('busy');
  }
};

/** Show the sheet that is on disk now under the edited atlas. */
async function swapSheet(badge) {
  const seen = await fetchFileTimes(currentChar);
  if (!await loadSheetImage(`${assetBase(currentChar)}/${atlas.meta?.image || `${currentChar}.png`}`, atlas)) return;
  lastSheetMtime = seen.sheetMtime;
  if (currentUnit) playState(currentUnit);
  els.sourceBadge.textContent = badge;
}

// Leaving the page drops edits that were neither saved nor exported.
window.addEventListener('beforeunload', (e) => {
  if (hasUnsavedWork()) e.preventDefault();
});

// --- Bus: model changes reflect everywhere ---
// The animator compiles frame times when it is built, so timing edits restart it.
// Debounced: a slider drag would otherwise restart the clip on every input event.
const restartAfterTimingEdit = debounce(() => {
  if (!currentUnit) return;
  const pausedAt = preview.isPaused() ? curFrameIdx : null;
  restartRuntime(currentUnit);
  if (pausedAt !== null) { // stay paused on the frame being inspected
    preview.gotoFrame(pausedAt);
    updatePlayPauseBtn(false);
  }
}, 150);

bus.on(EV.ATLAS_CHANGED, ({ reason }) => {
  session.edit(); // tuning diverges from disk; auto-reload keeps it

  const timing = reason.startsWith('duration:') || reason.startsWith('frame-duration:');
  // Debounce writing back to textarea for high-frequency events to maintain 60 FPS performance
  if (reason.startsWith('anchor:') || timing) {
    debouncedWriteJson();
  } else {
    writeJson();
  }

  if (timing) {
    const pb = currentUnit && resolvePlayback(atlas, currentUnit);
    if (pb) {
      reflectDuration(pb);
      if (reason.startsWith('duration:')) renderTimeline(pb); // slider rewrote every frame
      restartAfterTimingEdit();
    }
  } else if (reason.startsWith('onEnd') && currentUnit) {
    restartRuntime(currentUnit);
  } else if (reason === 'anchor:all' && currentUnit) {
    const pb = resolvePlayback(atlas, currentUnit);
    if (pb) {
      currentPb = pb;
      const x = pb.anchor?.x ?? DEFAULT_ANCHOR.x;
      const y = pb.anchor?.y ?? DEFAULT_ANCHOR.y;
      preview.setAnchor(x, y);
      if (els.anchorX) els.anchorX.value = x.toFixed(2);
      if (els.anchorY) els.anchorY.value = y.toFixed(2);
    }
  }
});
// Pivot drag: mirror the crosshair into the inputs on every move (cheap). Writing
// the anchor rewrites every frame of the clip, so live writes are throttled, and
// the drop commits the final position, which the throttle may have skipped.
function commitAnchor({ x, y }) {
  if (currentUnit) setAnchor(atlas, currentUnit, { x, y });
}
bus.on(EV.ANCHOR_DRAG, ({ x, y }) => {
  if (els.anchorX) els.anchorX.value = x.toFixed(2);
  if (els.anchorY) els.anchorY.value = y.toFixed(2);
});
bus.on(EV.ANCHOR_DRAG, commitAnchor, { throttleMs: ANCHOR_DRAG_THROTTLE_MS });
bus.on(EV.ANCHOR_DROP, (anchor) => {
  commitAnchor(anchor);
  preview.setAnchor(anchor.x, anchor.y); // the chosen point becomes the pivot, like typing it
});

// --- Character switch ---
els.characterSelect?.addEventListener('change', async () => {
  const charName = els.characterSelect.value;
  if (!charName) return;
  if (!confirmDiscard()) {
    els.characterSelect.value = currentChar;
    return;
  }
  try {
    await loadAsset(charName);
    publishStudioContext();
  } catch (e) {
    console.warn('Failed to load character:', charName, e);
    if (els.characterSelect.value === charName) els.characterSelect.value = currentChar;
    els.sourceBadge.textContent = `assets/${charName} did not load`;
    els.sourceBadge.title = String(e?.message ?? e);
    announce(els.sourceBadge.textContent);
  }
});

// --- Copy + interaction handlers ---
async function copyToClipboard(text, btn, okLabel = '✓ Copied') {
  if (!text) { flashLabel(btn, '✗ Nothing to copy', false); return false; }
  const ok = await writeClipboard(text);
  flashLabel(btn, ok ? okLabel : '✗ Copy failed', ok);
  return ok;
}
els.btnCopyTposeUrl?.addEventListener('click', (e) => {
  copyToClipboard(e.currentTarget.dataset.url || '', e.currentTarget);
});
els.btnCopyTposePrompt?.addEventListener('click', (e) => {
  copyToClipboard(els.tposePromptText?.textContent || '', e.currentTarget);
});
els.btnCopyAnimPrompt?.addEventListener('click', (e) => {
  const btn = e.currentTarget;
  if (!staticMode && animPromptMode === 'row' && currentChar && currentPb) {
    prompts.materializeRowTask(currentChar, currentPb.animation).catch(() => {});
  }
  copyToClipboard(els.animPromptText?.textContent || '', btn);
});
els.btnCopyFramePrompt?.addEventListener('click', (e) => {
  copyToClipboard(els.framePromptText?.textContent || '', e.currentTarget);
});
els.refPoseImg?.addEventListener('click', () => {
  if (els.refPoseImg.getAttribute('src')) window.open(els.refPoseImg.src, '_blank', 'noopener,noreferrer');
});
els.tposeImg?.addEventListener('click', () => {
  if (els.tposeImg.getAttribute('src')) window.open(els.tposeImg.src, '_blank', 'noopener,noreferrer');
});

// --- Keyboard (graph inputs: WASD → movement number input, Space → trigger) ---
function highlightKey(k, on) {
  const map = { w: 'key-w', a: 'key-a', s: 'key-s', d: 'key-d', ' ': 'key-space' };
  const el = $(map[k]);
  if (el) el.classList.toggle('key-active', on);
}
const kbHandler = initKeyboard(null, highlightKey);


// --- Frame inspector bar ---
els.framePrev?.addEventListener('click', () => {
  preview.prevFrame();
  updatePlayPauseBtn(false);
});
els.frameNext?.addEventListener('click', () => {
  preview.nextFrame();
  updatePlayPauseBtn(false);
});
els.framePlayPause?.addEventListener('click', () => {
  const playing = preview.togglePlayPause();
  updatePlayPauseBtn(playing);
});

// Arrow keys for frame stepping (only when not modified or inside an interactive control)
document.addEventListener('keydown', (e) => {
  if (hasShortcutModifier(e) || isInteractiveTarget(e.target)) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); preview.prevFrame(); updatePlayPauseBtn(false); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); preview.nextFrame(); updatePlayPauseBtn(false); }
  else if (e.key === ',') { const p = preview.togglePlayPause(); updatePlayPauseBtn(p); }
});

// --- Changes on disk ---
/** Modification times of an asset's atlas.json and sheet; null when the server cannot tell. */
async function fetchFileTimes(charName) {
  try {
    const r = await fetch(`/api/status?char=${encodeURIComponent(charName)}`);
    if (r.ok) return await r.json();
  } catch { /* no API server */ }
  return { sheetMtime: null, atlasMtime: null };
}

function startPolling() {
  if (pollTimer || staticMode) return;
  pollTimer = setInterval(checkForUpdates, 2000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// Pause polling entirely when the tab is hidden to save CPU/network
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling();
  else if (currentChar) startPolling();
});

async function checkForUpdates() {
  // An import is not on disk, so nothing there replaces it.
  if (pollInFlight || !els.autoReload?.checked || !currentChar || session.origin === 'import') return;
  pollInFlight = true;
  const targetChar = currentChar;
  try {
    const seen = await fetchFileTimes(targetChar);
    if (targetChar !== currentChar) return;
    const sheetChanged = Boolean(seen.sheetMtime && seen.sheetMtime !== lastSheetMtime);
    const atlasChanged = Boolean(seen.atlasMtime && seen.atlasMtime !== lastAtlasMtime);
    if (sheetChanged) lastSheetMtime = seen.sheetMtime; // even if the reload fails: retry on the next change only
    if (session.dirty && session.origin === 'disk') {
      if (sheetChanged) await swapSheet('↻ sheet updated (JSON kept)');
      // lastAtlasMtime stays, so Save to disk asks before it overwrites the other version.
      if (atlasChanged && els.sourceBadge.textContent !== CHANGED_ON_DISK) {
        els.sourceBadge.textContent = CHANGED_ON_DISK;
        announce(CHANGED_ON_DISK);
      }
    } else if (sheetChanged || (atlasChanged && seen.atlasMtime !== triedAtlasMtime)) {
      triedAtlasMtime = seen.atlasMtime;
      await loadFromDisk(targetChar, '↻ auto-reloaded', () => targetChar !== currentChar || (session.dirty && session.origin === 'disk'));
      posePanels?.showTpose(currentChar);
    } else {
      return;
    }
    publishStudioContext();
  } catch (error) {
    console.warn('Auto-reload failed:', error);
  } finally {
    pollInFlight = false;
  }
}

// --- Regenerate + save prompt handlers ---
const flashes = new WeakMap(); // button → { original: Node[], timer }

/** Briefly swap a button's label, keeping its icon, then restore the original nodes. */
function flashLabel(btn, label, ok = true) {
  if (!btn) return;
  const pending = flashes.get(btn);
  if (pending) clearTimeout(pending.timer);
  const original = pending?.original ?? [...btn.childNodes];
  const icon = original.find((node) => node instanceof Element && node.matches('svg'));
  btn.replaceChildren(...(icon ? [icon, ` ${label}`] : [label]));
  btn.classList.toggle('copied', ok);
  announce(label.replace(/^[✓✗]\s*/, ''));
  const timer = setTimeout(() => {
    btn.replaceChildren(...original);
    btn.classList.remove('copied');
    flashes.delete(btn);
  }, ok ? 1600 : 4000); // a reason takes longer to read
  flashes.set(btn, { original, timer });
}

els.frameRegen?.addEventListener('click', async () => {
  if (!currentUnit) return;
  const pb = resolvePlayback(atlas, currentUnit);
  if (!pb) return;
  preview.pauseAnimation?.();
  updatePlayPauseBtn(false);
  const seq = ++framePromptSeq;
  const stem = frameStem(pb, curFrameIdx);
  const prompt = await prompts.framePrompt(currentChar, pb.animation, curFrameIdx, curFrameTotal, frameSize(), stem);
  if (seq !== framePromptSeq) return;
  if (els.framePromptDetails) { els.framePromptDetails.style.display = ''; els.framePromptDetails.open = true; }
  if (els.framePromptText) els.framePromptText.textContent = prompt;
  if (els.framePromptIdx) els.framePromptIdx.textContent = curFrameIdx;
  const ok = await writeClipboard(prompt);
  flashLabel(els.frameRegen, ok ? '✓ Copied — send to image agent' : '✗ Copy failed', ok);
});

els.frameCopyPath?.addEventListener('click', async () => {
  if (!currentUnit || !currentChar) return;
  const pb = resolvePlayback(atlas, currentUnit);
  if (!pb) return;
  const file = `${frameStem(pb, curFrameIdx)}.png`;
  const filePath = `assets/${currentChar}/frames/${file}`;
  const ok = await writeClipboard(filePath);
  flashLabel(els.frameCopyPath, ok ? `✓ ${file}` : '✗ Copy failed', ok);
});

async function savePrompt(name, text, btn) {
  if (!currentChar) { flashLabel(btn, '✗ no character', false); return; }
  try {
    const r = await fetch('/api/prompt', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ char: currentChar, name, text }),
    });
    const j = await r.json();
    flashLabel(btn, j.ok ? '✓ Saved' : '✗ ' + (j.error || 'failed'), j.ok);
  } catch { flashLabel(btn, '✗ no dev server', false); }
}

els.btnSaveFramePrompt?.addEventListener('click', (e) => {
  const pb = currentUnit && resolvePlayback(atlas, currentUnit);
  if (!pb) return;
  savePrompt(frameStem(pb, curFrameIdx), els.framePromptText?.textContent || '', e.currentTarget);
});
els.btnSaveAnimPrompt?.addEventListener('click', (e) => {
  const pb = currentUnit && resolvePlayback(atlas, currentUnit);
  if (!pb) return;
  savePrompt(pb.animation, els.animPromptText?.textContent || '', e.currentTarget);
});

// Populate the frame prompt the moment its panel is opened.
els.framePromptDetails?.addEventListener('toggle', () => {
  if (els.framePromptDetails.open && currentChar && currentUnit) {
    const pb = resolvePlayback(atlas, currentUnit);
    if (pb) loadFramePrompt(currentChar, pb, curFrameIdx);
  }
});

async function postSave(payload) {
  const r = await fetch('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { ...await r.json(), changedOnDisk: r.status === 412 };
}

els.btnSaveDisk?.addEventListener('click', async () => {
  const blocked = currentChar ? session.saveBlocker() : 'no character';
  if (blocked) { flashLabel(els.btnSaveDisk, `✗ ${blocked}`, false); return; }
  els.btnSaveDisk.classList.add('busy');

  const payload = { char: currentChar, prefix: assetPrefix(currentChar), atlas };
  if (lastAtlasMtime) payload.atlasMtime = lastAtlasMtime; // the server refuses if the file is another version
  // A keyed copy only when the editor keyed the sheet; pre-keyed sheets need none.
  const keyed = preview.getKeyedSheetCanvas();
  if (keyed) payload.keyedImage = keyed.toDataURL('image/png');
  const settle = session.beginSave(JSON.stringify(atlas));

  try {
    let result = await postSave(payload);
    if (result.changedOnDisk && window.confirm(`${payload.char}/atlas.json was changed by another program. Overwrite it?`)) {
      delete payload.atlasMtime;
      payload.atlas = atlas;
      result = await postSave(payload);
    }
    flashLabel(els.btnSaveDisk, result.ok ? '✓ Saved to disk' : `✗ ${result.error || 'failed'}`, Boolean(result.ok));
    if (result.ok && settle(JSON.stringify(atlas))) {
      lastAtlasMtime = result.atlasMtime;
      els.sourceBadge.textContent = `assets/${currentChar} saved`;
    }
  } catch {
    flashLabel(els.btnSaveDisk, '✗ save failed', false);
  } finally {
    els.btnSaveDisk.classList.remove('busy');
  }
});

// Onion Skin toggle
els.onionSkin?.addEventListener('change', () => {
  preview.setOnionSkin(els.onionSkin.checked);
});

// Apply anchor to all animations
els.applyAllAnchors?.addEventListener('click', () => {
  const x = parseAnchorValue(els.anchorX.value, DEFAULT_ANCHOR.x);
  const y = parseAnchorValue(els.anchorY.value, DEFAULT_ANCHOR.y);
  setAnchorAll(atlas, { x, y });
  flashLabel(els.applyAllAnchors, '✓ Applied to all');
});

// Anchor inputs keyboard nudge
const nudge = (el, amount) => {
  let val = parseFloat(el.value) || 0;
  val = Math.max(0, Math.min(1, val + amount));
  el.value = val.toFixed(2);
  onAnchorInput();
};
els.anchorX?.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); nudge(els.anchorX, 0.01); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); nudge(els.anchorX, -0.01); }
});
els.anchorY?.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); nudge(els.anchorY, 0.01); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); nudge(els.anchorY, -0.01); }
});

/** Replace the "Loading…" state with a visible error and tell the host page. */
function reportBootError(error) {
  console.error('AI Sprite Studio failed to start:', error);
  const message = error instanceof Error ? error.message : String(error);
  if (els.bootError) {
    els.bootError.textContent = `Preview failed to start: ${message}`;
    els.bootError.hidden = false;
  }
  els.sourceBadge.textContent = 'Failed to load';
  hostBridge?.error({ mode: studioMode, message });
}

start().catch(reportBootError);
