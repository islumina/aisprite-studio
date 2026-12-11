// AI Sprite Studio — generation prompts for the editor's panels
//
// Local mode shows the prompt an agent would get: a saved prompt file, else the task
// the local server builds with the MCP server's workspace module (defaulting to a 4K
// row task for whole animations up to 24 frames). A static host has neither, so it
// shows demo prompts instead.

const DEMO_ROW_CANVAS = Object.freeze([3840, 2560]);
const DEMO_SAFE_MARGIN = 0.08;
const DEMO_MAX_ROW_FRAMES = 24;
const DEMO_UPSCALE_LIMIT = 1.25;

/** Frame file stem, e.g. `idle_front_03`. */
export const frameName = (animName, frameIdx) => `${animName}_${String(frameIdx).padStart(2, '0')}`;

/**
 * Resolve the actual frame file stem from `resolvePlayback(...).frames[frameIdx]`,
 * stripping an optional `.png`/`.webp` suffix and falling back to `frameName`.
 * @param {{ animation?: string, frames?: string[] }|null|undefined} pb
 * @param {number} frameIdx
 * @returns {string}
 */
export function frameStem(pb, frameIdx) {
  const raw = pb?.frames?.[frameIdx];
  if (typeof raw === 'string' && raw.length > 0) {
    return raw.replace(/\.(?:png|webp)$/i, '');
  }
  return frameName(pb?.animation ?? 'frame', frameIdx);
}

/** Plan a square-slot row grid matching webeditor/src/pipeline/row.js:planLayout. */
export function planDemoRowLayout(frames, canvas = DEMO_ROW_CANVAS) {
  const count = Math.max(1, Math.trunc(frames));
  let best = null;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const slot = Math.min(Math.floor(canvas[0] / columns), Math.floor(canvas[1] / rows));
    if (!best || slot > best.slot) {
      best = { frames: count, columns, rows, slot, canvas: [canvas[0], canvas[1]] };
    }
  }
  return best;
}

/** Compute layout, upscale factor and warning for a 4K demo row task. */
export function planDemoRow(framesCount, size, canvas = DEMO_ROW_CANVAS) {
  const layout = planDemoRowLayout(framesCount, canvas);
  const target = Math.max(size?.w || 512, size?.h || 512);
  const posePx = Math.round(layout.slot * (1 - 2 * DEMO_SAFE_MARGIN));
  const upscale = Number((target / (layout.slot * (1 - 2 * DEMO_SAFE_MARGIN))).toFixed(2));
  const warning = upscale > DEMO_UPSCALE_LIMIT
    ? `Each pose is drawn at about ${posePx}px and enlarged ${upscale}x to ${target}px. Prefer per-frame tasks for this asset, or a smaller frame_size.`
    : framesCount > 6
      ? `Rows with more than 6 frames have smaller pose slots. At this frame_size the scale factor is ${upscale}x; larger outputs may require more than 1.25x enlargement.`
      : null;
  return { layout, posePx, upscale, warning };
}

/** Prompt text plus its reference files, as the panels and clipboard show it. */
export function taskText(task) {
  if (task.error) return `(no generation task: ${task.error})`;
  const references = task.references?.length ? `\n\nReferences:\n${task.references.map((reference) => `  ${reference}`).join('\n')}` : '';
  return `${task.prompt}${references}`;
}

export function demoAnimPrompt(animName) {
  return `Preview-only demo: create a coherent ${animName} animation for the same subject. Keep identity, scale, palette, framing, and baseline stable across every frame. Use a true transparent RGBA PNG background (never a drawn checkerboard) or a flat chroma backdrop, even lighting, no shadows, no scenery, and no detached effects. The hosted Playground cannot accept files; use the local MCP server for a real asset task.`;
}

/**
 * 4K Row Task demo prompt for static mode.
 * @param {string} animName
 * @param {string[]} frameKeys
 * @param {{ w: number, h: number }} size
 */
export function demoRowPrompt(animName, frameKeys, size) {
  const keys = frameKeys?.length ? frameKeys.map((k) => k.replace(/\.(?:png|webp)$/i, '')) : [frameName(animName, 0)];
  if (keys.length > DEMO_MAX_ROW_FRAMES) return demoAnimPrompt(animName);
  const { layout } = planDemoRow(keys.length, size);
  const order = layout.rows > 1 ? 'left to right, then top to bottom' : 'left to right';
  const poses = keys.map((stem, idx) => `  ${idx + 1}. ${stem}: ${demoPose(animName, idx, keys.length)}`).join('\n');
  return [
    `Preview-only demo (4K Row Task): draw all ${keys.length} frames of '${animName}' in ONE ${layout.canvas[0]}x${layout.canvas[1]} PNG (${layout.columns} per row, ${layout.rows} row(s), ${order}).`,
    `Poses:\n${poses}`,
    `Keep the whole ${layout.canvas[0]}x${layout.canvas[1]} canvas completely transparent (4-channel RGBA PNG; never draw a checkerboard or solid backdrop) with clear empty space between neighbouring poses, identical subject scale (targeting ${size.w}x${size.h} frames), flat even lighting, and no shadows. The hosted Playground cannot accept files; use the local MCP server for a validated row task and layout guide.`,
  ].join('\n');
}

/**
 * @param {string} animName
 * @param {number} frameIdx
 * @param {number} total
 * @param {{ w: number, h: number }} size  Untrimmed frame size.
 * @param {string} [actualStem]  Actual frame stem from atlas.animations, if different from `${animName}_${idx}`.
 */
export function demoFramePrompt(animName, frameIdx, total, size, actualStem) {
  const stem = actualStem || frameName(animName, frameIdx);
  return `Preview-only demo: generate ${stem}.png, frame ${frameIdx + 1} of ${total}. ${demoPose(animName, frameIdx, total)} Output exactly ${size.w}x${size.h} PNG (4-channel RGBA with a true transparent background, never a drawn checkerboard) with even lighting, no shadows, no scenery, and no detached effects. Keep identity, scale, palette, framing, and baseline stable. The hosted Playground cannot accept files; use the local MCP server for a validated task.`;
}

function demoPose(animName, frameIdx, total) {
  if (animName === 'idle') return 'Show a subtle breathing or bobbing phase that loops cleanly.';
  if (animName === 'run') return 'Show a distinct running stride phase with continuous forward motion.';
  if (animName === 'hit') return 'Show a readable impact reaction without changing the subject identity.';
  return `Show the intended ${animName} motion at phase ${frameIdx + 1} of ${total}.`;
}

/**
 * Prompt sources for one editor session.
 * @param {{ staticMode: boolean }} options
 */
export function createPromptSource({ staticMode }) {
  /**
    * A generation task from the local server; `{ error }` when it has none, null on a static host.
    * @param {'frame-task'|'animation-task'|'row-task'|'reference-task'} kind
    * @param {Record<string, string>} params
    * @returns {Promise<any>}
    */
  async function fetchTask(kind, params) {
    if (staticMode) return null;
    try {
      const response = await fetch(`/api/${kind}?${new URLSearchParams(params)}`);
      const payload = await response.json();
      return response.ok ? payload : { error: payload.error || `HTTP ${response.status}` };
    } catch {
      return { error: 'local server unavailable' };
    }
  }

  /** Materialize raw/<animation>.guide.png on disk and return the full local row task. */
  async function materializeRowTask(charName, animName) {
    if (staticMode) return null;
    try {
      const response = await fetch('/api/row-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ char: charName, animation: animName }),
      });
      const payload = await response.json();
      return response.ok ? payload : { error: payload.error || `HTTP ${response.status}` };
    } catch {
      return { error: 'local server unavailable' };
    }
  }

  /** A saved prompt file via the dev-server API (always 200, so no console 404). */
  async function fetchSaved(charName, name) {
    if (staticMode) return null;
    try {
      const response = await fetch(`/api/prompt?char=${encodeURIComponent(charName)}&name=${encodeURIComponent(name)}`);
      if (response.ok) {
        const saved = await response.json();
        if (saved.exists) return saved.text.trim();
      }
    } catch { /* no API: fall through to the task or demo prompt */ }
    return null;
  }

  async function animOutlinePrompt(charName, animName) {
    const saved = await fetchSaved(charName, animName);
    if (saved) return { text: saved, warning: null, mode: 'outline' };
    const task = await fetchTask('animation-task', { char: charName, animation: animName });
    return { text: task ? taskText(task) : demoAnimPrompt(animName), warning: null, mode: 'outline' };
  }

  /**
   * 4K Row Task prompt (falling back to per-frame outline with a warning when >24 frames).
   * @param {string} charName
   * @param {string} animName
   * @param {string[]} [frameKeys]
   * @param {{ w: number, h: number }} [size]
   */
  async function rowAnimPrompt(charName, animName, frameKeys = [], size = { w: 512, h: 512 }) {
    const saved = await fetchSaved(charName, animName);
    if (saved) return { text: saved, warning: null, mode: 'row' };
    if (staticMode) {
      if (frameKeys.length > DEMO_MAX_ROW_FRAMES) {
        return {
          text: demoAnimPrompt(animName),
          warning: `Row tasks cap at ${DEMO_MAX_ROW_FRAMES} frames (${frameKeys.length} frames here); showing per-frame outline.`,
          mode: 'outline',
        };
      }
      const { warning } = planDemoRow(Math.max(1, frameKeys.length), size);
      return { text: demoRowPrompt(animName, frameKeys, size), warning, mode: 'row' };
    }
    const task = await fetchTask('row-task', { char: charName, animation: animName });
    if (task?.error && /at most \d+ frames/i.test(task.error)) {
      const outline = await fetchTask('animation-task', { char: charName, animation: animName });
      return {
        text: outline ? taskText(outline) : demoAnimPrompt(animName),
        warning: `${task.error} Showing per-frame animation outline instead.`,
        mode: 'outline',
      };
    }
    return {
      text: task ? taskText(task) : demoRowPrompt(animName, frameKeys, size),
      warning: task?.warning ?? null,
      mode: 'row',
    };
  }

  async function animPrompt(charName, animName, frameKeys = [], size = { w: 512, h: 512 }) {
    return (await rowAnimPrompt(charName, animName, frameKeys, size)).text;
  }

  /** @param {{ w: number, h: number }} size  Untrimmed frame size, for the demo prompt. */
  async function framePrompt(charName, animName, frameIdx, total, size, actualStem) {
    const stem = actualStem || frameName(animName, frameIdx);
    const saved = await fetchSaved(charName, stem);
    if (saved) return saved;
    const task = await fetchTask('frame-task', { char: charName, frame: stem });
    return task ? taskText(task) : demoFramePrompt(animName, frameIdx, total, size, stem);
  }

  return { fetchTask, materializeRowTask, animPrompt, animOutlinePrompt, rowAnimPrompt, framePrompt };
}
