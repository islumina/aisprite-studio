// Shared request.yml & atlas.json specification helpers (Browser, Web Worker & Node).
// Single source of truth replacing tools/sprite_pipeline/spec.py and schema_validator.py.

export const ASSET_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const DIRECTION_ID = /^[A-Za-z0-9_-]{0,80}$/;
export const FRAME_ID = /^[A-Za-z0-9_-]{1,160}$/;

const ASSET_TYPES = new Set(["character", "object", "effect"]);
const BACKGROUNDS = new Set(["transparent", "chroma"]);
const ROW_RESOLUTIONS = new Set(["1k", "2k", "4k"]);
const ALLOWED_REQUEST_KEYS = new Set([
  "character",
  "style",
  "frame_size",
  "asset_type",
  "background",
  "row_resolution",
  "animations",
]);
const ALLOWED_ANIMATION_KEYS = new Set(["action", "direction", "frames", "fps"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value) {
  return typeof value === "number" && Number.isInteger(value);
}

/**
 * Animation key in `atlas.json`, e.g. `idle_front` or `swim`.
 */
export function animationName(action, direction = "") {
  return direction ? `${action}_${direction}` : action;
}

/**
 * Frame stem without `.png`, e.g. `walk_front_03` or `swim_03`.
 */
export function frameName(action, direction, index) {
  return `${animationName(action, direction)}_${String(index).padStart(2, "0")}`;
}

/**
 * Expand declared animations into ordered frame descriptors.
 */
export function frameSpecs(request) {
  const specs = [];
  for (const anim of request.animations ?? []) {
    const action = anim.action;
    const direction = anim.direction ?? "";
    const animation = animationName(action, direction);
    const total = anim.frames ?? 4;
    const fps = anim.fps ?? null;
    for (let index = 0; index < total; index++) {
      specs.push({
        name: frameName(action, direction, index),
        action,
        direction,
        animation,
        index,
        total,
        fps,
      });
    }
  }
  return specs;
}

/**
 * Validate and normalise a parsed `request.yml` object, throwing a descriptive `Error` on failure.
 */
export function validateRequest(data, label = "request.yml") {
  if (!isPlainObject(data)) {
    throw new Error(`Invalid request in ${label}: expected a YAML mapping`);
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      throw new Error(`Invalid field '${key}' in ${label}`);
    }
  }
  if (data.character !== undefined) {
    if (typeof data.character !== "string" || !ASSET_ID.test(data.character)) {
      throw new Error(`Invalid character in ${label}: expected 1-80 ASCII letters, digits, _ or -`);
    }
  }
  if (data.style !== undefined) {
    if (typeof data.style !== "string" || data.style.length < 1 || data.style.length > 500) {
      throw new Error(`Invalid style in ${label}: expected a non-empty string up to 500 characters`);
    }
  }
  if (data.frame_size !== undefined) {
    if (!isInt(data.frame_size) || data.frame_size < 16 || data.frame_size > 4096) {
      throw new Error(`Invalid frame_size in ${label}: expected an integer 16-4096`);
    }
  }
  if (data.asset_type !== undefined && !ASSET_TYPES.has(data.asset_type)) {
    throw new Error(`Invalid asset_type in ${label}: expected 'character', 'object' or 'effect'`);
  }
  if (data.background !== undefined && !BACKGROUNDS.has(data.background)) {
    throw new Error(`Invalid background in ${label}: expected 'transparent' or 'chroma'`);
  }
  if (data.row_resolution !== undefined && !ROW_RESOLUTIONS.has(data.row_resolution)) {
    throw new Error(`Invalid row_resolution in ${label}: expected '1k', '2k' or '4k'`);
  }
  const animations = data.animations;
  if (!Array.isArray(animations) || animations.length < 1 || animations.length > 100) {
    throw new Error(`Invalid animations in ${label}: expected 1-100 animation entries`);
  }
  const normalisedAnims = [];
  for (const anim of animations) {
    if (!isPlainObject(anim)) throw new Error(`Invalid animation in ${label}`);
    for (const key of Object.keys(anim)) {
      if (!ALLOWED_ANIMATION_KEYS.has(key)) throw new Error(`Invalid animation in ${label}`);
    }
    if (typeof anim.action !== "string" || !ASSET_ID.test(anim.action)) {
      throw new Error(`Invalid action in ${label}: expected 1-80 ASCII letters, digits, _ or -`);
    }
    if (anim.direction !== undefined) {
      if (typeof anim.direction !== "string" || !DIRECTION_ID.test(anim.direction)) {
        throw new Error(`Invalid direction in ${label}: expected 0-80 ASCII letters, digits, _ or -`);
      }
    }
    if (anim.frames !== undefined) {
      if (!isInt(anim.frames) || anim.frames < 1 || anim.frames > 240) {
        throw new Error(`Invalid frames in ${label}: expected an integer 1-240`);
      }
    }
    if (anim.fps !== undefined) {
      if (!isInt(anim.fps) || anim.fps < 1 || anim.fps > 60) {
        throw new Error(`Invalid fps in ${label}: expected an integer 1-60`);
      }
    }
    normalisedAnims.push({
      action: anim.action,
      direction: anim.direction ?? "",
      frames: anim.frames ?? 4,
      ...(anim.fps !== undefined ? { fps: anim.fps } : {}),
    });
  }

  return {
    ...(data.character !== undefined ? { character: data.character } : {}),
    style: data.style ?? "game sprite",
    frame_size: data.frame_size ?? 512,
    asset_type: data.asset_type ?? "character",
    background: data.background ?? "transparent",
    row_resolution: data.row_resolution ?? "4k",
    animations: normalisedAnims,
  };
}

/**
 * Validate an `atlas.json` object against the `schemas/atlas.schema.json` contract.
 * Returns an array of human-readable error strings (`[]` when valid).
 */
export function validateAtlasSchema(atlas) {
  const errors = [];
  if (!isPlainObject(atlas)) return ["atlas must be a JSON object"];

  if (!isPlainObject(atlas.meta)) {
    errors.push("meta: required object missing");
  } else {
    if (typeof atlas.meta.image !== "string" || atlas.meta.image.length === 0) {
      errors.push("meta.image: must be a non-empty string");
    }
    if (!isPlainObject(atlas.meta.size) || !isInt(atlas.meta.size.w) || atlas.meta.size.w < 1 || !isInt(atlas.meta.size.h) || atlas.meta.size.h < 1) {
      errors.push("meta.size: must carry positive integers w and h");
    }
    if (atlas.meta.frameTags !== undefined) {
      if (!Array.isArray(atlas.meta.frameTags)) {
        errors.push("meta.frameTags: must be an array");
      } else {
        atlas.meta.frameTags.forEach((tag, idx) => {
          if (!isPlainObject(tag) || typeof tag.name !== "string" || !isInt(tag.from) || tag.from < 0 || !isInt(tag.to) || tag.to < 0) {
            errors.push(`meta.frameTags[${idx}]: invalid tag`);
          }
        });
      }
    }
  }

  if (atlas.assetType !== undefined && !ASSET_TYPES.has(atlas.assetType)) {
    errors.push(`assetType: invalid value '${String(atlas.assetType)}'`);
  }

  if (!isPlainObject(atlas.frames) || Object.keys(atlas.frames).length === 0) {
    errors.push("frames: must be a non-empty object");
  } else {
    for (const [name, entry] of Object.entries(atlas.frames)) {
      if (!isPlainObject(entry)) {
        errors.push(`frames.${name}: must be an object`);
        continue;
      }
      const rect = entry.frame;
      if (!isPlainObject(rect) || !isInt(rect.x) || rect.x < 0 || !isInt(rect.y) || rect.y < 0 || !isInt(rect.w) || rect.w < 1 || !isInt(rect.h) || rect.h < 1) {
        errors.push(`frames.${name}.frame: invalid rect`);
      }
      if (entry.anchor != null) {
        if (!isPlainObject(entry.anchor) || typeof entry.anchor.x !== "number" || typeof entry.anchor.y !== "number" || !Number.isFinite(entry.anchor.x) || !Number.isFinite(entry.anchor.y)) {
          errors.push(`frames.${name}.anchor: invalid anchor`);
        }
      }
      if (entry.duration !== undefined && (typeof entry.duration !== "number" || !Number.isFinite(entry.duration) || entry.duration <= 0)) {
        errors.push(`frames.${name}.duration: must be a positive number`);
      }
    }
  }

  if (!isPlainObject(atlas.animations)) {
    errors.push("animations: required object missing");
  } else {
    for (const [anim, list] of Object.entries(atlas.animations)) {
      if (!Array.isArray(list) || list.length === 0 || list.some((item) => typeof item !== "string")) {
        errors.push(`animations.${anim}: must be a non-empty array of frame names`);
      }
    }
  }

  return errors;
}
