"""Chroma-key removal shared by QA and the packer.

Each frame's key colour is measured from its own border, because generators
rarely paint the exact hex they were asked for and may pick green for one frame
and blue for the next. Pixels close to that colour become transparent. Subject
pixels in a band next to the background are unmixed from the key, so edges keep
their own colour instead of a green or blue fringe. Pixels deeper inside the
subject are never touched.

Unmixing models an edge pixel as `observed = (1 - k) * subject + k * key`. The
subject colour is taken from the nearest interior pixel and k is the projection
of the observed colour onto the subject→key line. Where no interior colour is in
reach, or it is too close to the key, k falls back to the pixel's key tint.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from PIL import Image

# RGB distance below which a pixel counts as background.
KEY_DISTANCE = 96.0
# Subject pixels within this many pixels of the background are unmixed.
EDGE_BAND_PX = 3
# Beyond that band, key-tinted pixels joined to the background through other
# tinted pixels are unmixed too: a glow painted over the screen fades across
# tens of pixels, not three.
GLOW_MIN_MIX = 0.15
GLOW_MAX_PX = 96
# Share of border pixels that must sit near the measured key colour.
MIN_BORDER_SHARE = 0.5
# Share of border pixels with alpha <= TRANSPARENT_ALPHA that marks an image as already carrying alpha.
MIN_TRANSPARENT_BORDER_SHARE = 0.10
# Minimum channel spread for a colour to count as a chroma key (not white/grey/black).
MIN_KEY_SATURATION = 64.0
# Keyed alpha below this is snapped to fully transparent.
MIN_ALPHA = 8 / 255
# Integer alpha threshold matching MIN_ALPHA (used for native/pre-keyed RGBA detection and cleanup).
TRANSPARENT_ALPHA = 8
# Below this RGB distance between subject and key, the projection is unstable.
MIN_SUBJECT_KEY_DISTANCE = 64.0


class ChromaKeyError(ValueError):
    """The frame has no usable chroma-key background."""


@dataclass(frozen=True)
class KeyAnalysis:
    """Per-pixel masks of a frame measured against its key colour."""

    key: np.ndarray  # (3,) float32 RGB
    background: np.ndarray  # (H, W) bool, pixels removed outright
    mix: np.ndarray  # (H, W) float32, share of key colour in each pixel, 0..1


def border_pixels(array: np.ndarray) -> np.ndarray:
    """Return the outermost ring of pixels as an (N, C) array."""
    return np.concatenate([array[0], array[-1], array[1:-1, 0], array[1:-1, -1]])


def has_transparent_background(rgba: np.ndarray) -> bool:
    """True when the border already carries real alpha transparency (pre-keyed or native RGBA)."""
    return float((border_pixels(rgba)[:, 3] <= TRANSPARENT_ALPHA).mean()) >= MIN_TRANSPARENT_BORDER_SHARE


def sanitize_alpha(rgba: np.ndarray) -> np.ndarray:
    """Snap near-zero alpha to 0 and zero hidden RGB in fully transparent pixels.

    Native RGBA generators (such as Gemini Nano Banana 3) can leave non-zero RGB
    values where alpha == 0, which inflates PNG/WebP sizes, breaks frame
    deduplication, and causes coloured fringes under linear texture filtering.
    """
    out = rgba.copy()
    out[out[..., 3] <= TRANSPARENT_ALPHA] = 0
    return out


def has_checkerboard_background(rgb: np.ndarray) -> bool:
    """True when an opaque border looks like a drawn grey/white or dark-grey transparency checkerboard."""
    border = border_pixels(rgb).astype(np.float32)
    if len(border) < 16:
        return False
    # Checkerboard tiles are achromatic (low saturation), whether light or dark-mode.
    spread = border.max(axis=1) - border.min(axis=1)
    achromatic = spread < 24.0
    if float(achromatic.mean()) < 0.75:
        return False
    luma = border[achromatic].mean(axis=1)
    low = float(np.percentile(luma, 15))
    high = float(np.percentile(luma, 85))
    contrast = high - low
    if contrast < 18.0:
        return False
    mid = 0.5 * (low + high)
    band = max(6.0, 0.2 * contrast)
    if float((np.abs(luma - mid) >= band).mean()) < 0.50:
        return False

    # Count deadband state flips across all 4 border edges so blurred/anti-aliased
    # tile ramps (e.g. 255 -> 238 -> 221 -> 204) still register clean alternations.
    total_flips = 0
    max_edge_flips = 0
    alternating_edges = 0
    for edge in (rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]):
        edge_f = edge.astype(np.float32)
        edge_achromatic = (edge_f.max(axis=1) - edge_f.min(axis=1)) < 24.0
        edge_luma = edge_f.mean(axis=1)
        states = np.zeros(len(edge_f), dtype=np.int8)
        states[edge_achromatic & (edge_luma >= mid + band)] = 1
        states[edge_achromatic & (edge_luma <= mid - band)] = -1
        nonzero = states[states != 0]
        flips = int((nonzero[1:] != nonzero[:-1]).sum()) if len(nonzero) >= 2 else 0
        total_flips += flips
        max_edge_flips = max(max_edge_flips, flips)
        if flips >= 2:
            alternating_edges += 1
    return total_flips >= 8 and max_edge_flips >= 3 and alternating_edges >= 2


def key_family(key: np.ndarray) -> str:
    """Name the key's colour family for reports: green, blue, magenta or other."""
    channels = tuple(bool(c) for c in _key_channels(key))
    return {(False, True, False): "green", (False, False, True): "blue", (True, False, True): "magenta"}.get(
        channels, "other"
    )


def measure_key(rgb: np.ndarray) -> np.ndarray:
    """Measure the background key colour from the frame border.

    Raises ChromaKeyError when the border is not dominated by one saturated colour.
    """
    if has_checkerboard_background(rgb):
        raise ChromaKeyError("border looks like a drawn checkerboard, not real alpha transparency")
    border = border_pixels(rgb).astype(np.float32)
    bins = border.astype(np.int32) // 16
    codes = bins[:, 0] * 256 + bins[:, 1] * 16 + bins[:, 2]
    centre = border[codes == np.bincount(codes).argmax()].mean(axis=0)
    near = border[np.linalg.norm(border - centre, axis=1) < KEY_DISTANCE / 2]
    share = len(near) / len(border)
    if share < MIN_BORDER_SHARE:
        raise ChromaKeyError(f"border is not a solid background ({share:.0%} of border pixels share one colour)")
    key = np.median(near, axis=0).astype(np.float32)
    if float(key.max() - key.min()) < MIN_KEY_SATURATION:
        rgb_text = ",".join(str(round(float(c))) for c in key)
        raise ChromaKeyError(f"border colour ({rgb_text}) is not a chroma key")
    return key


def analyse(rgb: np.ndarray, key: np.ndarray) -> KeyAnalysis:
    """Classify each pixel as background and measure how much key colour it carries."""
    pixels = rgb.astype(np.float32)
    background = np.linalg.norm(pixels - key, axis=-1) < KEY_DISTANCE
    channels = _key_channels(key)
    tint = pixels[..., channels].mean(axis=-1) - pixels[..., ~channels].mean(axis=-1)
    key_tint = float(key[channels].mean() - key[~channels].mean())
    mix = np.clip(tint / key_tint, 0.0, 1.0).astype(np.float32)
    return KeyAnalysis(key=key, background=background, mix=mix)


def subject_edge(background: np.ndarray, width: int = 1) -> np.ndarray:
    """Subject pixels within `width` pixels (4-connected) of the background or image edge."""
    return _grow(np.pad(background, 1, constant_values=True), width)[1:-1, 1:-1] & ~background


def unmix_band(analysis: KeyAnalysis) -> np.ndarray:
    """Subject pixels whose colour is solved against the key: the edge band plus any glow."""
    tinted = analysis.mix >= GLOW_MIN_MIX
    glow = _grow(analysis.background, GLOW_MAX_PX, within=tinted | analysis.background)
    return (subject_edge(analysis.background, EDGE_BAND_PX) | glow) & ~analysis.background


def remove_key(rgba: np.ndarray, analysis: KeyAnalysis) -> np.ndarray:
    """Return a uint8 RGBA array with the key removed and the edge band unmixed."""
    rgb = rgba[..., :3].astype(np.float32)
    alpha = rgba[..., 3].astype(np.float32) / 255
    band = unmix_band(analysis)
    if band.any():
        k = _key_share(rgb, band, analysis)
        observed = rgb[band]
        rgb[band] = np.clip((observed - k[:, None] * analysis.key) / np.maximum(1 - k, 1e-3)[:, None], 0, 255)
        alpha[band] *= 1 - k
    alpha[analysis.background] = 0
    alpha[alpha <= MIN_ALPHA] = 0
    rgb[alpha == 0] = 0

    out = np.empty(rgba.shape, dtype=np.uint8)
    out[..., :3] = np.rint(rgb)
    out[..., 3] = np.rint(alpha * 255)
    out[out[..., 3] <= TRANSPARENT_ALPHA] = 0
    return out


def _key_share(rgb: np.ndarray, band: np.ndarray, analysis: KeyAnalysis) -> np.ndarray:
    """Share of key colour k for each band pixel, in band order."""
    interior = ~band & ~analysis.background
    subject, found = _nearest_colour(rgb, interior, band)
    key = analysis.key
    observed = rgb[band]
    k = analysis.mix[band].copy()

    towards_key = key - subject[band]
    length_sq = (towards_key**2).sum(axis=1)
    usable = found[band] & (length_sq >= MIN_SUBJECT_KEY_DISTANCE**2)
    projected = ((observed - subject[band]) * towards_key).sum(axis=1) / np.maximum(length_sq, 1.0)
    k[usable] = projected[usable]
    return np.clip(k, 0.0, 1.0)


def _nearest_colour(rgb: np.ndarray, source: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Spread `source` colours into `target` pixels, one 4-connected step at a time.

    Returns the propagated colours and the mask of pixels that received one.
    Scratch buffers are preallocated once on the target bounding box and each step
    shrinks to the active propagation frontier so 4K images run without per-step
    full-frame allocations.
    """
    ys, xs = np.nonzero(target)
    if len(xs) == 0:
        return np.zeros_like(rgb, dtype=np.float32), np.zeros(target.shape, dtype=bool)
    y0, y1 = max(int(ys.min()) - 1, 0), min(int(ys.max()) + 2, rgb.shape[0])
    x0, x1 = max(int(xs.min()) - 1, 0), min(int(xs.max()) + 2, rgb.shape[1])
    want = target[y0:y1, x0:x1]
    have = source[y0:y1, x0:x1].copy()
    h, w = want.shape

    # `colour` is 0 wherever `~have`, so it is already weighted by `have`.
    colour = np.zeros((h, w, 3), dtype=np.float32)
    np.copyto(colour, rgb[y0:y1, x0:x1], where=have[..., None])
    have_f = have.astype(np.float32)

    total_buf = np.empty((h, w, 3), dtype=np.float32)
    count_buf = np.empty((h, w), dtype=np.float32)
    need_buf = np.empty((h, w), dtype=bool)
    newly_buf = np.empty((h, w), dtype=bool)

    ry0, ry1, rx0, rx1 = 0, h, 0, w
    for _ in range(GLOW_MAX_PX + EDGE_BAND_PX):
        w_want = want[ry0:ry1, rx0:rx1]
        w_have = have[ry0:ry1, rx0:rx1]
        w_need = need_buf[ry0:ry1, rx0:rx1]
        np.logical_and(w_want, ~w_have, out=w_need)
        if not w_need.any():
            break

        w_colour = colour[ry0:ry1, rx0:rx1]
        w_have_f = have_f[ry0:ry1, rx0:rx1]
        w_total = total_buf[ry0:ry1, rx0:rx1]
        w_count = count_buf[ry0:ry1, rx0:rx1]
        w_total.fill(0.0)
        w_count.fill(0.0)

        if ry1 - ry0 > 1:
            w_total[1:] += w_colour[:-1]
            w_total[:-1] += w_colour[1:]
            w_count[1:] += w_have_f[:-1]
            w_count[:-1] += w_have_f[1:]
        if rx1 - rx0 > 1:
            w_total[:, 1:] += w_colour[:, :-1]
            w_total[:, :-1] += w_colour[:, 1:]
            w_count[:, 1:] += w_have_f[:, :-1]
            w_count[:, :-1] += w_have_f[:, 1:]

        w_newly = newly_buf[ry0:ry1, rx0:rx1]
        np.logical_and(w_need, w_count > 0, out=w_newly)
        if not w_newly.any():
            break

        w_colour[w_newly] = w_total[w_newly] / w_count[w_newly][:, None]
        w_have |= w_newly
        w_have_f[w_newly] = 1.0

        # Pixels reached on the next step must be 4-neighbours of `w_newly`; pad by
        # 2 px so every candidate and all 4 of its neighbours stay inside the slice.
        nys, nxs = np.nonzero(w_newly)
        ry0, ry1 = max(ry0 + int(nys.min()) - 2, 0), min(ry0 + int(nys.max()) + 3, h)
        rx0, rx1 = max(rx0 + int(nxs.min()) - 2, 0), min(rx0 + int(nxs.max()) + 3, w)

    full_colour = np.zeros_like(rgb, dtype=np.float32)
    full_found = np.zeros(target.shape, dtype=bool)
    full_colour[y0:y1, x0:x1] = colour
    full_found[y0:y1, x0:x1] = have & want
    return full_colour, full_found


def key_image(image: Image.Image) -> tuple[Image.Image, np.ndarray | None]:
    """Remove the chroma-key background from one frame, or sanitise a native RGBA frame.

    Returns the keyed RGBA image and the key colour used, or None when the frame
    already had a transparent background (snapping near-zero alpha and zeroing hidden RGB).
    """
    rgba = np.asarray(image.convert("RGBA"))
    if has_transparent_background(rgba):
        return Image.fromarray(sanitize_alpha(rgba)), None
    key = measure_key(rgba[..., :3])
    return Image.fromarray(remove_key(rgba, analyse(rgba[..., :3], key))), key


def _grow(mask: np.ndarray, steps: int, within: np.ndarray | None = None) -> np.ndarray:
    """4-connected dilation by `steps` pixels, optionally confined to `within`."""
    grown = mask.copy()
    step = np.empty_like(grown)
    for _ in range(steps):
        np.copyto(step, grown)
        step[1:] |= grown[:-1]
        step[:-1] |= grown[1:]
        step[:, 1:] |= grown[:, :-1]
        step[:, :-1] |= grown[:, 1:]
        if within is not None:
            step &= within
        if np.array_equal(step, grown):
            break
        grown, step = step, grown
    return grown


def _key_channels(key: np.ndarray) -> np.ndarray:
    """Channels that carry the key colour: those at least half as bright as the brightest."""
    return np.asarray(key) >= float(np.max(key)) * 0.5
