import assert from "node:assert/strict";
import { access, appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  initialUnit,
  normaliseAtlas,
  resolvePlayback,
  setDuration,
  setFrameDuration,
  setOnEnd,
  summariseFrameDurations,
} from "../webeditor/src/atlas-model.js";
import { bus, EV } from "../webeditor/src/bus.js";
import { detectKeyColor, spillMask } from "../webeditor/src/chroma.js";
import { writeClipboard } from "../webeditor/src/clipboard.js";
import {
  DEFAULT_ANCHOR,
  DEFAULT_FRAME_DURATION_MS,
  DEFAULT_SOURCE_SIZE,
  parseAnchorValue,
} from "../webeditor/src/constants.js";
import { createMockAdapter } from "aibridgejs/mock";
import { createEditSession } from "../webeditor/src/edit-session.js";
import { allowedParentOrigin, createStudioHostBridge } from "../webeditor/src/host-bridge.js";
import { hasShortcutModifier, initKeyboard, isInteractiveTarget } from "../webeditor/src/keyboard.js";
import { mockAtlas } from "../webeditor/src/mock.js";
import { resolveStudioMode } from "../webeditor/src/mode.js";
import { createPreviewRuntime, exportableAtlas, previewControls, toSpriteGraph, validateAtlas } from "../webeditor/src/runtime.js";
import { clampPivotDrag, nextZoomScale, setupViewportInteraction, zoomAround, ZOOM } from "../webeditor/src/viewport.js";
import { checkVendor, updateVendor } from "../tools/vendor-update.mjs";

// An aispritejs graph whose animationConfig fps implies 167 ms while every frame stores 150 ms.
function demoAtlas() {
  const cell = () => ({ frame: { x: 0, y: 0, w: 128, h: 128 }, duration: 150 });
  return normaliseAtlas({
    assetType: "character",
    frames: { idle_00: cell(), idle_01: cell(), hit_00: cell() },
    animations: { idle: ["idle_00", "idle_01"], hit: ["hit_00"] },
    animationConfig: { idle: { onEnd: "loop", fps: 6 }, hit: { onEnd: "idle", fps: 8 } },
    inputs: { hit: { type: "trigger" } },
    initial: "idle",
    states: {
      idle: { animation: "idle", loop: true },
      hit: { animation: "hit", loop: false, onEnd: "idle" },
    },
    transitions: [{ from: "*", to: "hit", when: [{ input: "hit", op: "Trigger" }] }],
  });
}

/** Start a runtime and record every state it enters. */
function recordRuntime(atlas, options) {
  const states = [];
  const runtime = createPreviewRuntime(atlas, { ...options, onState: (state) => states.push(state) });
  return { runtime, states };
}

/** Advance a runtime in 16 ms steps, like the preview ticker. */
function play(runtime, ms) {
  for (let elapsed = 0; elapsed < ms; elapsed += 16) runtime.tick(16);
}

function captureReasons(run) {
  const reasons = [];
  const off = bus.on(EV.ATLAS_CHANGED, ({ reason }) => reasons.push(reason));
  try {
    run();
  } finally {
    off();
  }
  return reasons;
}

const WEBEDITOR = new URL("../webeditor/", import.meta.url);
const readWebeditor = (file) => readFile(new URL(file, WEBEDITOR), "utf8");

test("defaults to local mode only on a loopback host", () => {
  for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(resolveStudioMode({ hostname, search: "" }), "local", hostname);
    assert.equal(resolveStudioMode({ hostname, search: "?char=reimu" }), "local", hostname);
    assert.equal(resolveStudioMode({ hostname, search: "?mode=static" }), "static", hostname);
  }
  for (const hostname of ["islumina.org", "www.islumina.org", "localhost.example.com", "192.168.1.20", "0.0.0.0", ""]) {
    assert.equal(resolveStudioMode({ hostname, search: "" }), "static", hostname);
    assert.equal(resolveStudioMode({ hostname, search: "?mode=static" }), "static", hostname);
  }
});

test("?mode=local opts into local mode on any host, e.g. a LAN address", () => {
  for (const hostname of ["192.168.1.20", "10.0.0.5", "studio.local", "0.0.0.0", "localhost", "[::1]"]) {
    assert.equal(resolveStudioMode({ hostname, search: "?mode=local" }), "local", hostname);
    assert.equal(resolveStudioMode({ hostname, search: "?char=reimu&mode=local" }), "local", hostname);
  }
  // Exact values only; anything else falls back to the host default.
  for (const search of ["?mode=LOCAL", "?mode=", "?mode=local1", "?modes=local"]) {
    assert.equal(resolveStudioMode({ hostname: "192.168.1.20", search }), "static", search);
  }
  // The first value wins (URLSearchParams.get), so an appended ?mode=local cannot flip the hosted iframe URL.
  assert.equal(resolveStudioMode({ hostname: "islumina.org", search: "?mode=static&mode=local" }), "static");
});

/** Every file under webeditor/ except vendor/, as posix paths relative to it. */
async function listWebeditor(prefix = "") {
  const files = [];
  for (const entry of await readdir(new URL(prefix || ".", WEBEDITOR), { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      if (relative !== "vendor") files.push(...await listWebeditor(`${relative}/`));
    } else {
      files.push(relative);
    }
  }
  return files;
}

// Absolute URLs that appear in editor code as data, never fetched or loaded.
const NON_FETCHED_URLS = new Set([
  "https://github.com/islumina/aisprite-studio/tree/main/mcp-server", // `schema` id in the copied frame task
]);

test("no HTML, CSS or JS file under webeditor/ loads from a third-party origin", async () => {
  const files = (await listWebeditor()).filter((file) => /\.(?:html|css|m?js)$/.test(file));
  assert.ok(["index.html", "style.css", "src/editor.js", "src/preview.js"].every((file) => files.includes(file)), files.join(", "));
  const absolute = /^(?:[a-z][a-z\d+.-]*:)?\/\//i;
  let fonts = 0;
  for (const file of files) {
    const text = await readWebeditor(file);
    if (file.endsWith("js")) {
      // Quoted absolute or protocol-relative URLs: fetch(), import(), src assignments, new URL().
      const urls = [...text.matchAll(/(['"`])((?:[a-z][a-z\d+.-]*:)?\/\/[^'"`\s]*)\1/gi)]
        .map((match) => match[2])
        .filter((url) => !NON_FETCHED_URLS.has(url));
      assert.deepEqual(urls, [], `${file}: absolute URLs`);
      continue;
    }
    const withoutComments = text.replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const refs = [...withoutComments.matchAll(/(?:\b(?:src|href)\s*=\s*["']|url\(\s*["']?|@import\s+["'])([^"')\s]+)/g)]
      .map((match) => match[1]);
    assert.deepEqual(refs.filter((ref) => absolute.test(ref)), [], `${file}: absolute or protocol-relative URLs`);
    for (const ref of refs.filter((candidate) => !candidate.startsWith("#") && !candidate.startsWith("data:"))) {
      await access(new URL(ref, new URL(file, WEBEDITOR))); // every local reference resolves to a vendored file
      if (ref.endsWith(".woff2")) fonts++;
    }
  }
  assert.ok(fonts > 0, "fonts are referenced");
});

test("every icon reference has an inline symbol", async () => {
  const html = (await readWebeditor("index.html")).replace(/<!--[\s\S]*?-->/g, "");
  const symbols = new Set([...html.matchAll(/<symbol id="(icon-[a-z-]+)"/g)].map((match) => match[1]));
  const sources = html + await readWebeditor("src/editor.js");
  const used = new Set([...sources.matchAll(/#(icon-[a-z-]+)/g)].map((match) => match[1]));
  assert.ok(used.size >= 9);
  assert.deepEqual([...used].filter((id) => !symbols.has(id)), []);
});

test("every form control in index.html has an accessible name", async () => {
  const html = await readWebeditor("index.html");
  const labelled = new Set([...html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)].map((match) => match[1]));
  const controls = [...html.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)].map((match) => match[0]);
  assert.ok(controls.length >= 15);
  for (const tag of controls) {
    const id = tag.match(/\bid="([^"]+)"/)?.[1];
    assert.ok(/\baria-label(?:ledby)?="[^"]+"/.test(tag) || (id !== undefined && labelled.has(id)), tag);
  }
});

test("reports the frame duration that actually plays", () => {
  const atlas = demoAtlas();
  const pb = resolvePlayback(atlas, "idle");
  assert.equal(pb.durationMs, 167); // fps-derived fallback, not what plays
  assert.deepEqual(pb.frameDurations, [150, 150]);
  assert.deepEqual(summariseFrameDurations(pb.frameDurations), { ms: 150, uniform: true });
  assert.deepEqual(summariseFrameDurations([100, 200, 301]), { ms: 200, uniform: false });
  assert.deepEqual(summariseFrameDurations([]), { ms: 0, uniform: true });
});

test("the Frame Duration value becomes every frame's playback time", () => {
  const atlas = demoAtlas();
  const reasons = captureReasons(() => setDuration(atlas, "idle", 300));
  assert.deepEqual(reasons, ["duration:idle"]);
  assert.deepEqual(resolvePlayback(atlas, "idle").frameDurations, [300, 300]);
  assert.deepEqual(resolvePlayback(atlas, "hit").frameDurations, [150], "other animations are untouched");

  // aispritejs graphs scale playback by state.speed: stored time is ms × speed, playback is ms.
  const graph = normaliseAtlas({
    assetType: "character",
    frames: { run_00: { duration: 100 }, run_01: { duration: 100 } },
    animations: { run: ["run_00", "run_01"] },
    states: { run: { animation: "run", loop: true, speed: 2 } },
  });
  assert.deepEqual(resolvePlayback(graph, "run").frameDurations, [50, 50]);
  setDuration(graph, "run", 120);
  assert.equal(graph.frames.run_00.duration, 240);
  assert.deepEqual(resolvePlayback(graph, "run").frameDurations, [120, 120]);
});

test("timeline edits go through the atlas model", () => {
  const atlas = demoAtlas();
  const reasons = captureReasons(() => setFrameDuration(atlas, "idle_01", 450.4));
  assert.deepEqual(reasons, ["frame-duration:idle_01"]);
  assert.deepEqual(resolvePlayback(atlas, "idle").frameDurations, [150, 450]);
  assert.deepEqual(summariseFrameDurations(resolvePlayback(atlas, "idle").frameDurations), { ms: 300, uniform: false });
  assert.deepEqual(captureReasons(() => setFrameDuration(atlas, "missing", 100)), []);
});

test("trusts only a same-origin parent as the bridge target", () => {
  assert.equal(allowedParentOrigin("https://islumina.org", () => "https://islumina.org"), "https://islumina.org");
  assert.equal(allowedParentOrigin("https://islumina.org", () => "https://evil.example"), null);
  assert.equal(allowedParentOrigin("https://islumina.org", () => {
    throw new DOMException("Blocked a frame with origin", "SecurityError");
  }), null);
  assert.equal(allowedParentOrigin("null", () => "null"), null);
  assert.equal(allowedParentOrigin("", () => ""), null);
});

test("Space fires the graph's declared trigger, whatever its name", async () => {
  assert.deepEqual(previewControls(toSpriteGraph(mockAtlas())), { move: "speed", trigger: "hit" });
  assert.deepEqual(previewControls({ inputs: { boom: { type: "trigger" }, health: { type: "number" } } }), { move: null, trigger: "boom" });
  // reimu declares only a speed input: WASD moves it, Space has nothing to fire (the card hides it).
  const reimu = JSON.parse(await readFile(new URL("../assets/reimu/output/atlas.json", import.meta.url), "utf8"));
  assert.deepEqual(previewControls(toSpriteGraph(normaliseAtlas(reimu))), { move: "speed", trigger: null });
  const { runtime } = recordRuntime(normaliseAtlas(reimu));
  assert.equal(runtime.can("ATTACK"), false);
  runtime.send("MOVE");
  assert.equal(runtime.state, "walk");
  runtime.send("STOP");
  assert.equal(runtime.state, "idle");
  runtime.dispose();
});

test("a trigger plays once and returns, even with the preview lock on", () => {
  const atlas = normaliseAtlas(mockAtlas());
  // Lock on, idle pinned: Space plays hit once, then idle stays.
  const locked = recordRuntime(atlas, { initialState: "idle", loopState: "idle" });
  locked.runtime.send("ATTACK");
  play(locked.runtime, 2000);
  assert.deepEqual(locked.states, ["idle", "hit", "idle"]);
  locked.runtime.dispose();

  // Lock on, hit picked: it loops for inspection until Space releases the pin.
  const pinned = recordRuntime(atlas, { initialState: "hit", loopState: "hit" });
  play(pinned.runtime, 2000);
  assert.deepEqual(pinned.states, ["hit"]);
  pinned.runtime.send("ATTACK");
  play(pinned.runtime, 2000);
  assert.deepEqual(pinned.states, ["hit", "idle"]);
  pinned.runtime.dispose();

  // Lock on, run picked while speed is 0: it stays until the keyboard drives the graph.
  const running = recordRuntime(atlas, { initialState: "run", loopState: "run" });
  play(running.runtime, 2000);
  assert.deepEqual(running.states, ["run"]);
  running.runtime.send("MOVE_RIGHT");
  running.runtime.send("STOP");
  assert.deepEqual(running.states, ["run", "idle"]);
  running.runtime.dispose();

  // Lock off: the picked one-shot follows its onEnd.
  const unlocked = recordRuntime(atlas, { initialState: "hit" });
  play(unlocked.runtime, 2000);
  assert.deepEqual(unlocked.states, ["hit", "idle"]);
  unlocked.runtime.dispose();
});

test("the animator's frame index drives playback, including state speed", () => {
  const atlas = normaliseAtlas({
    frames: { run_00: { duration: 100 }, run_01: { duration: 100 } },
    animations: { run: ["run_00", "run_01"] },
    inputs: {},
    states: { run: { animation: "run", loop: true, speed: 2 } },
    transitions: [],
  });
  const { runtime } = recordRuntime(atlas);
  assert.equal(runtime.frameIndex, 0);
  runtime.tick(49);
  assert.equal(runtime.frameIndex, 0);
  runtime.tick(2); // 51 ms × speed 2 = 102 ms into the clip
  assert.equal(runtime.frameIndex, 1);
  runtime.dispose();
});

test("an atlas without a graph plays its animations with loop / hold / return", () => {
  const atlas = normaliseAtlas({
    assetType: "object",
    frames: { open_00: { duration: 100 }, open_01: { duration: 100 }, shine_00: { duration: 100 } },
    animations: { open: ["open_00", "open_01"], shine: ["shine_00"] },
    animationConfig: { open: { onEnd: "shine" }, shine: { onEnd: "loop" } },
  });
  assert.equal(initialUnit(atlas), "open");
  const { runtime, states } = recordRuntime(atlas);
  assert.deepEqual(runtime.controls, { move: null, trigger: null });
  play(runtime, 1000);
  assert.deepEqual(states, ["open", "shine"]);
  runtime.dispose();
  assert.equal(createPreviewRuntime(normaliseAtlas({ frames: {}, animations: {} })), null, "nothing to play");
});

test("the demo atlas is a valid aispritejs graph that fits the atlas schema", async () => {
  const atlas = mockAtlas();
  validateAtlas(normaliseAtlas(mockAtlas()));
  const schema = JSON.parse(await readFile(new URL("../schemas/atlas.schema.json", import.meta.url), "utf8"));
  for (const key of schema.required) assert.ok(key in atlas, `required ${key}`);
  assert.deepEqual(Object.keys(atlas).filter((key) => !(key in schema.properties)), [], "top-level keys the schema rejects");
  for (const [name, frame] of Object.entries(atlas.frames)) {
    for (const key of schema.properties.frames.additionalProperties.required) assert.ok(key in frame, `${name}.${key}`);
  }
  assert.equal(initialUnit(normaliseAtlas(atlas)), "idle");
});

test("the removed states.definitions shape fails with aispritejs's message", () => {
  const legacy = normaliseAtlas({
    frames: { idle_00: { duration: 100 } },
    animations: { idle: ["idle_00"] },
    states: { initial: "idle", definitions: { idle: { animation: "idle" } } },
  });
  assert.throws(() => validateAtlas(legacy), /event-driven/);
});

test("a throwing bus handler is logged and does not stop the others", () => {
  const seen = [];
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  const offThrowing = bus.on(EV.ATLAS_CHANGED, () => { throw new Error("boom"); });
  const offRecording = bus.on(EV.ATLAS_CHANGED, ({ reason }) => seen.push(reason));
  try {
    bus.emit(EV.ATLAS_CHANGED, { reason: "test" });
  } finally {
    offThrowing();
    offRecording();
    console.error = original;
  }
  assert.deepEqual(seen, ["test"]);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][0]), /atlas:changed/);
});

test("every bus event is named ns:verb and is both emitted and handled", async () => {
  const files = (await readdir(new URL("src/", WEBEDITOR))).filter((file) => file.endsWith(".js"));
  const source = (await Promise.all(files.map((file) => readWebeditor(`src/${file}`)))).join("\n");
  for (const [key, name] of Object.entries(EV)) {
    assert.match(name, /^[a-z]+:[a-z]+$/, key);
    assert.match(source, new RegExp(`bus\\.emit\\(EV\\.${key}\\b`), `${key} is emitted`);
    assert.match(source, new RegExp(`bus\\.on\\(EV\\.${key}\\b`), `${key} is handled`);
  }
});

/** RGBA border bytes: `count` pixels per [r, g, b, a] entry. */
function border(...runs) {
  return Uint8ClampedArray.from(runs.flatMap(([count, rgba]) => Array.from({ length: count }, () => rgba).flat()));
}

test("the chroma key colour comes from the image border", () => {
  assert.deepEqual(detectKeyColor(border([400, [0, 255, 0, 255]], [40, [200, 30, 30, 255]])), { key: [0, 255, 0] });
  // reimu's tpose: a noisy blue that straddles histogram bins, around rgb(20, 62, 182).
  const blue = [];
  for (let i = 0; i < 300; i++) blue.push([1, [18 + (i % 5), 58 + (i % 9), 178 + (i % 8), 255]]);
  const { key } = detectKeyColor(border(...blue, [60, [240, 240, 240, 255]]));
  assert.ok(key.every((channel, i) => Math.abs(channel - [20, 62, 182][i]) <= 4), String(key));
});

test("images that already have alpha, or no flat background, are not keyed", () => {
  // Packed sheets are pre-keyed: a transparent border.
  assert.deepEqual(detectKeyColor(border([300, [0, 0, 0, 0]], [100, [0, 255, 0, 255]])), { key: null, reason: "alpha" });
  assert.deepEqual(detectKeyColor(border([100, [0, 0, 0, 0]])), { key: null, reason: "alpha" });
  assert.deepEqual(
    detectKeyColor(border([100, [255, 0, 0, 255]], [100, [0, 255, 0, 255]], [100, [0, 0, 255, 255]])),
    { key: null, reason: "mixed" },
  );
  assert.deepEqual(detectKeyColor(new Uint8ClampedArray(0)), { key: null, reason: "empty" });
});

test("spill suppression targets the key's dominant channel only", () => {
  assert.deepEqual(spillMask([0, 255, 0]), [0, 1, 0]);
  assert.deepEqual(spillMask([20, 62, 182]), [0, 0, 1]);
  assert.deepEqual(spillMask([128, 128, 128]), [0, 0, 0]);
  assert.deepEqual(spillMask([200, 180, 60]), [0, 0, 0]);
});

test("anchor, size and frame-duration fallbacks come from constants.js", () => {
  const atlas = normaliseAtlas({ frames: { blink_00: {}, blink_01: {} }, animations: { blink: ["blink_00", "blink_01"] } });
  const pb = resolvePlayback(atlas, "blink");
  assert.deepEqual(pb.anchor, DEFAULT_ANCHOR);
  assert.deepEqual(pb.sourceSize, DEFAULT_SOURCE_SIZE);
  assert.deepEqual(pb.frameDurations, [DEFAULT_FRAME_DURATION_MS, DEFAULT_FRAME_DURATION_MS]);
  // The animator falls back to the same duration, so what plays matches what the UI shows.
  assert.equal(toSpriteGraph(atlas).defaultFrameDuration, DEFAULT_FRAME_DURATION_MS);
  const { runtime } = recordRuntime(atlas);
  runtime.tick(DEFAULT_FRAME_DURATION_MS - 1);
  assert.equal(runtime.frameIndex, 0);
  runtime.tick(1);
  assert.equal(runtime.frameIndex, 1);
  runtime.dispose();
  for (const frame of Object.values(mockAtlas().frames)) assert.deepEqual(frame.anchor, { x: 0.5, y: 180 / 192 });

  assert.equal(parseAnchorValue("0", 0.5), 0, "0 is a valid anchor");
  assert.equal(parseAnchorValue("1.4", 0.5), 1);
  assert.equal(parseAnchorValue("", 0.5), 0.5);
  assert.equal(parseAnchorValue("abc", 0.25), 0.25);
});

test("wheel zoom keeps the world point under the cursor and stays within limits", () => {
  const view = { x: 40, y: -20, scale: 1.5 };
  const cursor = { x: 300, y: 210 };
  const world = (v) => [(cursor.x - v.x) / v.scale, (cursor.y - v.y) / v.scale];
  for (const deltaY of [-120, 120]) {
    const next = zoomAround(view, cursor, nextZoomScale(view.scale, deltaY));
    assert.notEqual(next.scale, view.scale);
    world(next).forEach((value, axis) => assert.ok(Math.abs(value - world(view)[axis]) < 1e-9));
  }
  assert.equal(nextZoomScale(ZOOM.max, -1), ZOOM.max);
  assert.equal(nextZoomScale(ZOOM.min, 1), ZOOM.min);
});

test("the host bridge announces studio state and accepts only valid commands (aibridgejs/mock)", async () => {
  const adapter = createMockAdapter();
  const outbound = [];
  adapter.subscribe((envelope) => {
    if (envelope.kind === "event" && envelope.event !== "studio/command") outbound.push([envelope.event, envelope.payload]);
  });
  const commands = [];
  const host = createStudioHostBridge({ adapter, onCommand: (command) => commands.push(command) });

  await host.ready({ mode: "static", asset: "demo" });
  await host.context({ mode: "static", unit: "idle" });
  await host.error({ mode: "static", message: "boom" });
  assert.deepEqual(outbound, [
    ["studio/ready", { mode: "static", asset: "demo" }],
    ["studio/context", { mode: "static", unit: "idle" }],
    ["studio/error", { mode: "static", message: "boom" }],
  ]);

  const command = (payload) => adapter.receive({ kind: "event", event: "studio/command", payload, timestamp: Date.now() });
  command({ type: "select-asset", asset: "reimu" });
  command({ type: "select-asset", asset: "../server.mjs" });
  command({ type: "reload-assets", extra: true });
  command({ type: "delete-everything" });
  command(["select-asset"]);
  command({ type: "request-context" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(commands, [{ type: "select-asset", asset: "reimu" }, { type: "reload-assets" }, { type: "request-context" }]);

  host.dispose();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    await host.context({ mode: "static" }); // a failed emit is logged, never thrown into the editor
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /studio\/context/);
  command({ type: "reload-assets" });
  assert.equal(commands.length, 3, "no commands after dispose");
});

test("there is no host bridge without an embedding page", () => {
  assert.equal(createStudioHostBridge({ onCommand() {} }), null);
});

test("vendor:check compares the exact vendored file set and bytes, and updates replace packages wholesale", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aisprite-vendor-"));
  const vendor = path.join(directory, "vendor");
  const quiet = { vendorDirectory: vendor, log: () => {} };
  try {
    const { files } = await updateVendor(quiet);
    assert.ok(files > 10);
    await checkVendor(vendor);

    await writeFile(path.join(vendor, "aispritejs", "chunk-STALE.js"), "export {};\n");
    await assert.rejects(checkVendor(vendor), /stale vendor\/aispritejs\/chunk-STALE\.js/);
    await updateVendor({ ...quiet, packages: ["aispritejs"] });
    await checkVendor(vendor);

    await appendFile(path.join(vendor, "pixi.min.mjs"), "\n");
    await assert.rejects(checkVendor(vendor), /vendor\/pixi\.min\.mjs differs/);
    await updateVendor({ ...quiet, packages: ["pixi.js"] });

    await mkdir(path.join(vendor, "aifsmjs"));
    await assert.rejects(checkVendor(vendor), /unexpected vendor\/aifsmjs/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("every import map entry and bare import in the editor resolves to a vendored file", async () => {
  const html = await readWebeditor("index.html");
  const imports = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]).imports;
  for (const target of Object.values(imports)) await access(new URL(target, WEBEDITOR));
  const files = (await readdir(new URL("src/", WEBEDITOR))).filter((file) => file.endsWith(".js"));
  for (const file of files) {
    const source = await readWebeditor(`src/${file}`);
    for (const [, specifier] of source.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      if (!specifier.startsWith(".")) assert.ok(specifier in imports, `${file} imports unmapped ${specifier}`);
    }
  }
});

test("prompt panels name frames, resolve actual frame stems, and build 4K row tasks", async () => {
  const {
    createPromptSource,
    demoFramePrompt,
    demoRowPrompt,
    frameName,
    frameStem,
    planDemoRow,
    taskText,
  } = await import("../webeditor/src/prompts.js");
  assert.equal(frameName("swim", 3), "swim_03");
  assert.equal(frameStem({ animation: "hurt", frames: ["hit_front_00.png", "hit_front_01"] }, 0), "hit_front_00");
  assert.equal(frameStem({ animation: "hurt", frames: ["hit_front_00.png", "hit_front_01"] }, 1), "hit_front_01");
  assert.equal(frameStem({ animation: "swim", frames: [] }, 2), "swim_02");
  assert.equal(taskText({ prompt: "Draw it.", references: ["assets/hero/tpose.png"] }), "Draw it.\n\nReferences:\n  assets/hero/tpose.png");
  assert.equal(taskText({ error: "not declared" }), "(no generation task: not declared)");
  assert.match(demoFramePrompt("idle", 0, 4, { w: 64, h: 64 }), /idle_00\.png, frame 1 of 4\..*64x64 PNG/);
  assert.match(demoFramePrompt("hurt", 0, 2, { w: 64, h: 64 }, "hit_front_00"), /hit_front_00\.png, frame 1 of 2/);

  const rowText = demoRowPrompt("idle", ["idle_front_00", "idle_front_01"], { w: 512, h: 512 });
  assert.match(rowText, /3840x2560 PNG/);
  assert.match(rowText, /1\. idle_front_00:/);
  assert.equal(planDemoRow(4, { w: 512, h: 512 }).warning, null);
  assert.match(planDemoRow(8, { w: 1024, h: 1024 }).warning ?? "", /enlarged .*x to 1024px/);

  const staticPrompts = createPromptSource({ staticMode: true });
  const staticRow = await staticPrompts.rowAnimPrompt("demo", "idle", ["idle_00", "idle_01"], { w: 128, h: 128 });
  assert.equal(staticRow.mode, "row");
  assert.match(staticRow.text, /3840x2560/);
  const longFrames = Array.from({ length: 25 }, (_, i) => `idle_${String(i).padStart(2, "0")}`);
  const fallbackOutline = await staticPrompts.rowAnimPrompt("demo", "idle", longFrames, { w: 128, h: 128 });
  assert.equal(fallbackOutline.mode, "outline");
  assert.match(fallbackOutline.warning ?? "", /24 frames/);
});

test("setOnEnd ignores empty, self or non-existent return targets and setFrameDuration scales by state.speed", () => {
  const single = normaliseAtlas({
    assetType: "object",
    frames: { burn_00: { duration: 100 } },
    animations: { burn: ["burn_00"] },
  });
  assert.deepEqual(captureReasons(() => setOnEnd(single, "burn", "")), []);
  assert.deepEqual(captureReasons(() => setOnEnd(single, "burn", "(no other state)")), []);
  assert.deepEqual(captureReasons(() => setOnEnd(single, "burn", "burn")), []);
  assert.equal(single.animationConfig.burn.onEnd, "loop");
  assert.deepEqual(captureReasons(() => setOnEnd(single, "burn", "hold")), ["onEnd:burn"]);
  assert.equal(single.animationConfig.burn.onEnd, "hold");

  const multi = demoAtlas();
  assert.deepEqual(captureReasons(() => setOnEnd(multi, "hit", "missing")), []);
  assert.equal(multi.states.hit.onEnd, "idle");
  assert.deepEqual(captureReasons(() => setOnEnd(multi, "idle", "hit")), ["onEnd:idle"]);
  assert.equal(multi.states.idle.onEnd, "hit");
  assert.equal(multi.states.idle.loop, false);

  const fastGraph = normaliseAtlas({
    frames: { run_00: { duration: 200 }, run_01: { duration: 200 } },
    animations: { run: ["run_00", "run_01"] },
    states: { run: { animation: "run", loop: true, speed: 2 } },
  });
  setFrameDuration(fastGraph, "run_01", 120, "run");
  assert.equal(fastGraph.frames.run_01.duration, 240);
  assert.deepEqual(resolvePlayback(fastGraph, "run").frameDurations, [100, 120]);
});

test("chroma detection protects partial-alpha native RGBA sheets and rejects neutral/checkerboard borders", () => {
  // Partial-alpha native RGBA (e.g. a bright effect touching 85% of the border while 15% is transparent).
  assert.deepEqual(
    detectKeyColor(border([340, [255, 110, 0, 255]], [60, [0, 0, 0, 0]])),
    { key: null, reason: "alpha" },
  );
  // White, grey, black, light grey/white checkerboard, and dark-mode grey checkerboard are rejected.
  assert.deepEqual(detectKeyColor(border([400, [255, 255, 255, 255]])), { key: null, reason: "achromatic" });
  assert.deepEqual(detectKeyColor(border([400, [128, 128, 128, 255]])), { key: null, reason: "achromatic" });
  assert.deepEqual(detectKeyColor(border([400, [16, 16, 16, 255]])), { key: null, reason: "achromatic" });
  assert.deepEqual(
    detectKeyColor(border([200, [255, 255, 255, 255]], [200, [204, 204, 204, 255]])),
    { key: null, reason: "achromatic" },
  );
  assert.deepEqual(
    detectKeyColor(border([200, [0x66, 0x66, 0x66, 255]], [200, [0x33, 0x33, 0x33, 255]])),
    { key: null, reason: "achromatic" },
  );
});

test("writeClipboard uses navigator.clipboard when available, falls back to execCommand on LAN HTTP, and never throws", async () => {
  let written = null;
  const okDirect = await writeClipboard("hello", {
    navigator: { clipboard: { writeText: async (value) => { written = value; } } },
  });
  assert.equal(okDirect, true);
  assert.equal(written, "hello");

  let appended = null;
  let removed = false;
  const fakeDoc = {
    activeElement: null,
    body: { appendChild: (el) => { appended = el; } },
    createElement: () => ({
      value: "",
      style: {},
      setAttribute() {},
      focus() {},
      select() {},
      remove() { removed = true; },
    }),
    execCommand: (cmd) => cmd === "copy" && appended?.value === "lan-fallback",
  };
  const okFallback = await writeClipboard("lan-fallback", {
    navigator: { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } },
    document: fakeDoc,
  });
  assert.equal(okFallback, true);
  assert.equal(removed, true);

  const failed = await writeClipboard("no-clipboard", { navigator: {}, document: {} });
  assert.equal(failed, false);
});

test("keyboard handler ignores shortcut modifiers and releases held movement keys on blur / hidden tab", () => {
  assert.equal(hasShortcutModifier({ metaKey: true }), true);
  assert.equal(hasShortcutModifier({ ctrlKey: true }), true);
  assert.equal(hasShortcutModifier({ altKey: true }), true);
  assert.equal(hasShortcutModifier({ shiftKey: true }), false);
  assert.equal(isInteractiveTarget({ closest: (sel) => (sel.includes("select") ? {} : null) }), true);
  assert.equal(isInteractiveTarget({ closest: () => null }), false);

  const doc = new EventTarget();
  doc.hidden = false;
  const win = new EventTarget();
  const sent = [];
  const highlights = [];
  const fsm = { can: () => true, send: (ev) => sent.push(ev) };
  const kb = initKeyboard(fsm, (key, on) => highlights.push([key, on]), { document: doc, window: win });

  // Cmd+S / Ctrl+W / Alt+A must not trigger movement.
  const keyEvent = (type, init) => Object.assign(new Event(type), init);
  doc.dispatchEvent(keyEvent("keydown", { key: "s", metaKey: true }));
  doc.dispatchEvent(keyEvent("keydown", { key: "w", ctrlKey: true }));
  doc.dispatchEvent(keyEvent("keydown", { key: "a", altKey: true }));
  assert.deepEqual(sent, []);

  // Holding W starts movement; window blur releases W, clears highlight, and sends STOP.
  doc.dispatchEvent(keyEvent("keydown", { key: "w" }));
  assert.deepEqual(sent, ["MOVE_UP"]);
  win.dispatchEvent(new Event("blur"));
  assert.deepEqual(sent, ["MOVE_UP", "STOP"]);
  assert.deepEqual(highlights, [["w", true], ["w", false]]);

  // Hidden tab also releases held movement keys.
  doc.dispatchEvent(keyEvent("keydown", { key: "d" }));
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(sent, ["MOVE_UP", "STOP", "MOVE_RIGHT", "STOP"]);
  kb.destroy();
});

test("clampPivotDrag bounds the crosshair to [0, 1] and viewport panning tracks window pointer events", () => {
  const inside = clampPivotDrag({ x: 260, y: 310 }, { x: 250, y: 300 }, { x: 0.5, y: 0.5 }, { w: 100, h: 100 }, 2);
  assert.deepEqual(inside, { anchor: { x: 0.55, y: 0.55 }, position: { x: 260, y: 310 } });

  const outside = clampPivotDrag({ x: -500, y: 900 }, { x: 250, y: 300 }, { x: 0.5, y: 0.5 }, { w: 100, h: 100 }, 2);
  assert.deepEqual(outside.anchor, { x: 0, y: 1 });
  assert.deepEqual(outside.position, { x: 150, y: 400 });

  const canvas = new EventTarget();
  canvas.style = { cursor: "default" };
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0 });
  const win = new EventTarget();
  const viewport = { x: 10, y: 20, scale: { x: 1, set(v) { this.x = v; } } };
  const ac = new AbortController();
  setupViewportInteraction(canvas, viewport, ac.signal, win);

  canvas.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 1, pointerId: 7, clientX: 100, clientY: 100 }));
  assert.equal(canvas.style.cursor, "grabbing");
  // Pointer moves past the canvas edge on window:
  win.dispatchEvent(Object.assign(new Event("pointermove"), { pointerId: 7, clientX: 145, clientY: 70 }));
  assert.deepEqual([viewport.x, viewport.y], [55, -10]);
  win.dispatchEvent(Object.assign(new Event("pointercancel"), { pointerId: 7 }));
  assert.equal(canvas.style.cursor, "default");
  win.dispatchEvent(Object.assign(new Event("pointermove"), { pointerId: 7, clientX: 200, clientY: 200 }));
  assert.deepEqual([viewport.x, viewport.y], [55, -10]);
  ac.abort();
});

test("unitControl sets an explicit initial state (ready for aispritejs 0.7.x integer-like state names) and HTML/CSS polish holds", async () => {
  const numericAnimAtlas = normaliseAtlas({
    assetType: "object",
    frames: { f0: { duration: 100 } },
    animations: { "0": ["f0"] },
  });
  const graph = toSpriteGraph(numericAnimAtlas);
  assert.equal(graph.initial, "0");
  validateAtlas(numericAnimAtlas);

  const html = await readWebeditor("index.html");
  assert.equal(/\<img\b[^>]*\bsrc=""/.test(html), false, "no img element has an invalid empty src attribute");
  assert.match(html, /id="btn-copy-agent-row-task"/);

  const css = await readWebeditor("style.css");
  assert.match(css, /#frame-regen,\s*#frame-copy-path\s*\{[^}]*width:\s*auto\s*!important/);
  assert.match(css, /\.btn\.copied/);
  assert.match(css, /\.slider::-moz-range-thumb/);
});

test("start() initializes Browser Pipeline before staticMode early return so hosted Playground is interactive", async () => {
  const editorJs = await readWebeditor("src/editor.js");
  const startMatch = editorJs.match(/async function start\(\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(startMatch, "start() exists in editor.js");
  const body = startMatch[1];
  const pipelinePos = body.indexOf("setupBrowserPipeline();");
  const staticBranchPos = body.indexOf("if (staticMode) {\n    setupAgentHandoff();");
  assert.ok(pipelinePos !== -1 && staticBranchPos !== -1 && pipelinePos < staticBranchPos,
    "setupBrowserPipeline() must run before the staticMode early-return branch");

  const { sanitiseIdentifier } = await import("../webeditor/src/browser-pipeline.js");
  assert.equal(sanitiseIdentifier("  walk front!@#  ", "idle"), "walk_front");
  assert.equal(sanitiseIdentifier("___", "idle"), "idle");
});

test("normaliseAtlas and atlas mutators block __proto__, constructor, and prototype pollution", async () => {
  const { getUnits } = await import("../webeditor/src/atlas-model.js");
  const malicious = JSON.parse(
    '{"animations":{"__proto__":["f0"],"constructor":["f0"],"idle":["f0"]},"frames":{"f0":{"duration":100},"__proto__":{"pollutedFrame":true}}}',
  );
  const clean = normaliseAtlas(malicious);
  assert.equal(({}).onEnd, undefined, "Object.prototype.onEnd must remain unpolluted");
  assert.equal(({}).loop, undefined, "Object.prototype.loop must remain unpolluted");
  assert.equal(({}).pollutedFrame, undefined, "Object.prototype.pollutedFrame must remain unpolluted");
  assert.deepEqual(getUnits(clean).map((u) => u.name), ["idle"]);
  setOnEnd(clean, "__proto__", "hold");
  assert.equal(({}).onEnd, undefined);
});

test("Save to disk is refused for an import and for the demo", () => {
  const session = createEditSession();
  session.open("disk");
  assert.equal(session.saveBlocker(), null);
  session.open("import");
  assert.match(session.saveBlocker(), /use Export/);
  session.open("demo");
  assert.match(session.saveBlocker(), /demo/);
});

test("unsaved work is an edit that was neither saved nor exported", () => {
  const session = createEditSession();
  session.open("disk");
  assert.equal(session.unsaved("a"), false);
  session.edit();
  assert.equal(session.unsaved("b"), true);
  session.exported("b");
  assert.equal(session.unsaved("b"), false);
  assert.equal(session.unsaved("c"), true, "edited again after the export");
  session.beginSave("c")("c");
  assert.equal(session.unsaved("c"), false);

  session.open("demo");
  session.edit();
  assert.equal(session.unsaved("d"), false, "nobody loses the demo");
});

test("a save that finishes late clears neither a newer edit nor another character", () => {
  const session = createEditSession();
  session.open("disk");
  session.edit();
  assert.equal(session.beginSave("a")("b"), true);
  assert.equal(session.dirty, true, "edited while the save ran");

  const settle = session.beginSave("b");
  session.open("disk"); // switched character
  session.edit();
  assert.equal(settle("b"), false);
  assert.equal(session.dirty, true);
});

test("the editor asks before it drops unsaved work and before it overwrites a changed file", async () => {
  const editor = await readWebeditor("src/editor.js");
  assert.match(editor, /addEventListener\('beforeunload',[^;]*hasUnsavedWork\(\)/);
  const change = editor.slice(editor.indexOf("els.characterSelect?.addEventListener('change'"));
  assert.ok(change.indexOf("confirmDiscard()") < change.indexOf("loadAsset(charName)"), "asks before it switches");
  const save = editor.slice(editor.indexOf("els.btnSaveDisk?.addEventListener('click'"));
  assert.ok(save.indexOf("session.saveBlocker()") < save.indexOf("postSave(payload)"), "refuses before it sends");
  assert.match(save, /changedOnDisk && window\.confirm/);
});

test("an exported animations-only atlas loads in a game with aispritejs", async () => {
  const { loadAtlas } = await import("aispritejs/atlas");
  const cell = (x) => ({ frame: { x, y: 0, w: 8, h: 8 }, sourceSize: { w: 8, h: 8 }, duration: 100 });
  const exported = exportableAtlas({
    meta: { image: "demo.png", size: { w: 16, h: 8 } },
    frames: { attack_00: cell(0), attack_01: cell(8), idle_00: cell(0) },
    animations: { attack: ["attack_00", "attack_01"], idle: ["idle_00"] },
    animationConfig: { attack: { onEnd: "hold" } },
  });
  const animator = loadAtlas(exported);
  assert.equal(animator.activeState, "attack");
  animator.dispose();
  assert.equal(exported.states.attack.loop, false);
  assert.equal(exported.states.idle.loop, true);
  assert.equal(exportableAtlas(exported), exported, "an atlas with its own states is left alone");
});

test("an anchor of the wrong type falls back to the default", () => {
  const atlas = demoAtlas();
  atlas.frames.idle_00.anchor = { x: "left", y: 0.9 };
  assert.deepEqual(resolvePlayback(atlas, "idle").anchor, { x: DEFAULT_ANCHOR.x, y: 0.9 });
});

/** configureBrowserPipeline() on stand-in elements and workers; `replies` holds one function per worker. */
async function withBrowserPipeline(replies, onPackedAtlas, run) {
  const { configureBrowserPipeline } = await import("../webeditor/src/browser-pipeline.js");
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, Object.assign(new EventTarget(), {
        value: "", dataset: {}, textContent: "", files: null, click() {},
        classList: { add() {}, remove() {}, toggle() {} },
      }));
    }
    return elements.get(id);
  };
  const saved = { document: globalThis.document, Worker: globalThis.Worker };
  const workers = [];
  globalThis.document = { getElementById: element };
  globalThis.Worker = class extends EventTarget {
    constructor() { super(); this.reply = replies[workers.length]; workers.push(this); }
    terminate() { this.terminated = true; }
    postMessage(message) { this.reply(this, message); }
  };
  try {
    configureBrowserPipeline({ getActiveContext: () => ({ asset: "hero" }), onPackedAtlas });
    const choose = async (...files) => {
      const input = element("bp-file-input");
      input.files = files;
      input.dispatchEvent(new Event("change"));
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await run({ choose, status: element("bp-status"), workers });
  } finally {
    Object.assign(globalThis, saved);
  }
}
const pngFile = (name, size = 8) => ({ name, size, arrayBuffer: async () => new ArrayBuffer(size) });
const packed = (worker, { id }, score = 100) => worker.dispatchEvent(Object.assign(new Event("message"), {
  data: {
    id, ok: true,
    result: { sheetPngBytes: new Uint8Array(1), atlas: { meta: { size: { w: 1, h: 1 } } }, qaReport: { score, overall: "pass" } },
  },
}));

test("a 0-byte image reports an error", async () => {
  await withBrowserPipeline([], async () => true, async ({ choose, status, workers }) => {
    await choose(pngFile("empty.png", 0));
    assert.equal(status.dataset.tone, "error");
    assert.match(status.textContent, /empty/);
    assert.equal(workers.length, 0);
  });
});

test("after the pipeline worker crashes, the next import starts a new one", async () => {
  const crash = (worker) => worker.dispatchEvent(new Event("error"));
  await withBrowserPipeline([crash, packed], async () => true, async ({ choose, status, workers }) => {
    await choose(pngFile("a.png"), pngFile("b.png"));
    assert.match(status.textContent, /crashed/);
    assert.equal(workers[0].terminated, true);
    await choose(pngFile("a.png"), pngFile("b.png"));
    assert.equal(workers.length, 2);
    assert.match(status.textContent, /QA 100/);
  });
});

test("the newest import wins, and a declined one says so", async () => {
  const jobs = [];
  const shown = [];
  const onPackedAtlas = async ({ badge }) => { shown.push(badge); return shown.length < 2; };
  await withBrowserPipeline([(worker, message) => jobs.push([worker, message])], onPackedAtlas, async ({ choose, status }) => {
    await choose(pngFile("slow.png"));
    await choose(pngFile("fast.png"));
    packed(...jobs[1], 90);
    packed(...jobs[0], 10);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(shown, ["Browser Packed · QA 90/100"]);
    assert.match(status.textContent, /QA 90/);

    await choose(pngFile("declined.png"));
    packed(...jobs[2], 50);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(status.textContent, "Import cancelled");
  });
});
