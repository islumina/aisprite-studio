// AI Sprite Studio — preview viewport zoom & pan
//
// Wheel zoom about the cursor, and pan with the middle or right button (or
// Alt + left). Everything is in CSS pixels: client coordinates relative to the
// canvas, which with PixiJS autoDensity are also stage units at any resolution.
import { DEFAULT_SOURCE_SIZE } from './constants.js';

export const ZOOM = Object.freeze({ step: 1.15, min: 0.4, max: 25 });

/**
 * The next zoom level for one wheel notch.
 * @param {number} scale  Current scale.
 * @param {number} deltaY  WheelEvent.deltaY; negative zooms in.
 * @returns {number}
 */
export function nextZoomScale(scale, deltaY) {
  return deltaY < 0 ? Math.min(ZOOM.max, scale * ZOOM.step) : Math.max(ZOOM.min, scale / ZOOM.step);
}

/**
 * Re-scale a view so the world point under `point` stays under it.
 * @param {{ x: number, y: number, scale: number }} view  Current translation and (uniform) scale.
 * @param {{ x: number, y: number }} point  Screen point, CSS px relative to the canvas.
 * @param {number} scale  New scale.
 * @returns {{ x: number, y: number, scale: number }}
 */
export function zoomAround(view, point, scale) {
  const worldX = (point.x - view.x) / view.scale;
  const worldY = (point.y - view.y) / view.scale;
  return { x: point.x - worldX * scale, y: point.y - worldY * scale, scale };
}

/**
 * Clamp a dragged pivot position to the `[0, 1]` untrimmed sprite frame bounds.
 * @param {{ x: number, y: number }} localPos  Pointer in viewport coordinates.
 * @param {{ x: number, y: number }} spritePos  Sprite position in viewport coordinates.
 * @param {{ x: number, y: number }} spriteAnchor  Current sprite anchor in `[0, 1]`.
 * @param {{ w?: number, h?: number }|null|undefined} sourceSize  Untrimmed source frame dimensions.
 * @param {number} fitScale  Sprite uniform scale.
 * @returns {{ anchor: { x: number, y: number }, position: { x: number, y: number } }}
 */
export function clampPivotDrag(localPos, spritePos, spriteAnchor, sourceSize, fitScale) {
  const width = (sourceSize?.w || DEFAULT_SOURCE_SIZE.w) * fitScale;
  const height = (sourceSize?.h || DEFAULT_SOURCE_SIZE.h) * fitScale;
  const ax = width > 0 ? (localPos.x - spritePos.x) / width + spriteAnchor.x : spriteAnchor.x;
  const ay = height > 0 ? (localPos.y - spritePos.y) / height + spriteAnchor.y : spriteAnchor.y;
  const clampedX = parseFloat(Math.max(0, Math.min(1, ax)).toFixed(4));
  const clampedY = parseFloat(Math.max(0, Math.min(1, ay)).toFixed(4));
  return {
    anchor: { x: clampedX, y: clampedY },
    position: {
      x: spritePos.x + (clampedX - spriteAnchor.x) * width,
      y: spritePos.y + (clampedY - spriteAnchor.y) * height,
    },
  };
}

/**
 * Attach zoom and pan to a canvas that shows `viewport` (a PIXI.Container).
 * @param {HTMLCanvasElement} canvas
 * @param {{ x: number, y: number, scale: { x: number, set: (value: number) => void } }} viewport
 * @param {AbortSignal} signal  Removes the window listeners when the preview is rebuilt.
 * @param {Window|EventTarget} [win]  Window target (injectable for tests).
 */
export function setupViewportInteraction(canvas, viewport, signal, win = globalThis.window) {
  let pan = null; // { pointerId, pointerX, pointerY, viewX, viewY } while panning

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const next = zoomAround(
      { x: viewport.x, y: viewport.y, scale: viewport.scale.x },
      { x: e.clientX - rect.left, y: e.clientY - rect.top },
      nextZoomScale(viewport.scale.x, e.deltaY),
    );
    viewport.scale.set(next.scale);
    viewport.x = next.x;
    viewport.y = next.y;
  }, { passive: false });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 1 && e.button !== 2 && !e.altKey) return;
    pan = {
      pointerId: e.pointerId,
      pointerX: e.clientX,
      pointerY: e.clientY,
      viewX: viewport.x,
      viewY: viewport.y,
    };
    canvas.style.cursor = 'grabbing';
    e.preventDefault?.();
    e.stopPropagation?.();
  });

  win?.addEventListener?.('pointermove', (e) => {
    if (!pan || (pan.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== pan.pointerId)) return;
    viewport.x = pan.viewX + e.clientX - pan.pointerX;
    viewport.y = pan.viewY + e.clientY - pan.pointerY;
    e.preventDefault?.();
  }, { signal });

  const stopPan = (e) => {
    if (!pan || (e?.pointerId !== undefined && pan.pointerId !== undefined && e.pointerId !== pan.pointerId)) return;
    pan = null;
    canvas.style.cursor = 'default';
  };

  win?.addEventListener?.('pointerup', stopPan, { signal });
  win?.addEventListener?.('pointercancel', stopPan, { signal });
  win?.addEventListener?.('blur', () => stopPan(), { signal });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
}
