from __future__ import annotations

import unittest

import numpy as np
from PIL import Image

from tools.sprite_pipeline import chroma

# Generators paint the key off-spec; these are measured from the bundled fixtures.
PAINTED_GREEN = (10, 238, 7)
PAINTED_BLUE = (20, 62, 181)


def _frame(background: tuple[int, int, int], subject: tuple[int, int, int], size: int = 64) -> np.ndarray:
    frame = np.zeros((size, size, 4), dtype=np.uint8)
    frame[..., :3] = background
    frame[..., 3] = 255
    frame[16:48, 16:48, :3] = subject
    return frame


class ChromaTests(unittest.TestCase):
    def test_measures_the_painted_key_not_the_requested_hex(self) -> None:
        for painted in (PAINTED_GREEN, PAINTED_BLUE):
            key = chroma.measure_key(_frame(painted, (200, 40, 40))[..., :3])
            np.testing.assert_allclose(key, painted, atol=1)

    def test_keeps_a_blue_subject_on_a_green_screen(self) -> None:
        # The old packer removed green and blue on every frame and erased blue flames.
        keyed, key = chroma.key_image(Image.fromarray(_frame(PAINTED_GREEN, (30, 90, 250))))
        alpha = np.asarray(keyed)[..., 3]
        self.assertEqual(chroma.key_family(key), "green")
        self.assertTrue((alpha[20:44, 20:44] == 255).all())
        self.assertTrue((alpha[:8] == 0).all())

    def test_unmixes_a_half_key_edge_pixel(self) -> None:
        frame = _frame(PAINTED_GREEN, (200, 40, 40))
        blend = np.rint(0.5 * np.array([200, 40, 40]) + 0.5 * np.array(PAINTED_GREEN)).astype(np.uint8)
        frame[16:48, 15, :3] = blend
        keyed = np.asarray(chroma.key_image(Image.fromarray(frame))[0])
        edge = keyed[30, 15]
        self.assertAlmostEqual(edge[3] / 255, 0.5, delta=0.06)
        np.testing.assert_allclose(edge[:3], (200, 40, 40), atol=12)

    def test_unmixes_a_wide_glow_painted_over_the_screen(self) -> None:
        frame = _frame(PAINTED_GREEN, (40, 60, 230))
        # A 12 px glow fading from the subject into the key colour.
        for step in range(12):
            share = (step + 1) / 13
            colour = np.rint((1 - share) * np.array([40, 60, 230]) + share * np.array(PAINTED_GREEN))
            frame[16:48, 15 - step, :3] = colour
        keyed = np.asarray(chroma.key_image(Image.fromarray(frame))[0])
        glow = keyed[30, 4:16]
        visible = glow[glow[:, 3] > 0, :3].astype(int)
        self.assertTrue(len(visible) > 0)
        # No visible glow pixel keeps a green cast.
        self.assertTrue((visible[:, 1] <= visible[:, 2]).all(), visible)

    def test_refuses_a_border_that_is_not_a_chroma_key(self) -> None:
        with self.assertRaisesRegex(chroma.ChromaKeyError, "not a chroma key"):
            chroma.measure_key(_frame((245, 245, 245), (200, 40, 40))[..., :3])

    def test_refuses_a_busy_border(self) -> None:
        noise = np.random.default_rng(7).integers(0, 256, (64, 64, 3), dtype=np.uint8)
        with self.assertRaisesRegex(chroma.ChromaKeyError, "not a solid background"):
            chroma.measure_key(noise)

    def test_leaves_pre_keyed_frames_unchanged(self) -> None:
        frame = _frame((0, 0, 0), (200, 40, 40))
        frame[..., 3] = 0
        frame[16:48, 16:48, 3] = 255
        keyed, key = chroma.key_image(Image.fromarray(frame))
        self.assertIsNone(key)
        np.testing.assert_array_equal(np.asarray(keyed), frame)

    def test_sanitises_hidden_rgb_and_near_zero_alpha_on_native_rgba(self) -> None:
        # Gemini Nano Banana 3 can leave non-zero RGB under alpha == 0.
        frame = _frame((180, 210, 90), (200, 40, 40))
        frame[..., 3] = 0
        frame[0:4, 0:4, 3] = chroma.TRANSPARENT_ALPHA  # alpha == 8 must also snap to 0
        frame[16:48, 16:48, 3] = 255
        keyed, key = chroma.key_image(Image.fromarray(frame))
        self.assertIsNone(key)
        out = np.asarray(keyed)
        self.assertTrue((out[out[..., 3] == 0, :3] == 0).all())
        self.assertEqual(int(out[0, 0, 3]), 0)
        np.testing.assert_array_equal(out[16:48, 16:48], frame[16:48, 16:48])

    def test_protects_partial_border_native_rgba_effect_from_self_keying(self) -> None:
        # Large saturated flame/effect touching ~80% of the border while >= 10% has real alpha == 0.
        frame = np.zeros((64, 64, 4), dtype=np.uint8)
        frame[4:, :] = (255, 110, 0, 255)  # top edge + corners stay transparent (~25% of border)
        self.assertTrue(chroma.has_transparent_background(frame))
        keyed, key = chroma.key_image(Image.fromarray(frame))
        self.assertIsNone(key)
        out = np.asarray(keyed)
        self.assertTrue((out[4:, :, 3] == 255).all())
        self.assertTrue((out[:4, :, 3] == 0).all())

    def test_does_not_treat_near_opaque_border_as_transparent(self) -> None:
        frame = _frame((245, 245, 245), (200, 40, 40))
        frame[..., 3] = 250  # slightly below 255, but clearly opaque
        self.assertFalse(chroma.has_transparent_background(frame))
        with self.assertRaisesRegex(chroma.ChromaKeyError, "not a chroma key"):
            chroma.key_image(Image.fromarray(frame))

    def test_rejects_drawn_checkerboard_background(self) -> None:
        frame = np.zeros((64, 64, 4), dtype=np.uint8)
        yy, xx = np.indices((64, 64))
        light = ((xx // 8) + (yy // 8)) % 2 == 0
        frame[light] = (255, 255, 255, 255)
        frame[~light] = (204, 204, 204, 255)
        frame[16:48, 16:48] = (200, 40, 40, 255)
        self.assertTrue(chroma.has_checkerboard_background(frame[..., :3]))
        with self.assertRaisesRegex(chroma.ChromaKeyError, "drawn checkerboard"):
            chroma.key_image(Image.fromarray(frame))

    def test_rejects_blurred_and_dark_mode_checkerboards_without_gradient_false_positives(self) -> None:
        # Blurred/anti-aliased checkerboard transition: 255 -> 238 -> 221 -> 204.
        ramp = np.array([255, 255, 255, 238, 221, 204, 204, 204, 221, 238], dtype=np.uint8)
        yy, xx = np.indices((80, 80))
        row_v = ramp[xx % len(ramp)].astype(np.int32)
        flip = ((yy // 8) % 2) == 1
        luma = np.where(flip, 204 + (255 - row_v), row_v).astype(np.uint8)
        blurred = np.stack([luma, luma, luma], axis=-1)
        blurred[20:60, 20:60] = (200, 40, 40)
        self.assertTrue(chroma.has_checkerboard_background(blurred))

        # Dark-mode grey checkerboard (#333333 / #666666).
        dark = np.zeros((64, 64, 3), dtype=np.uint8)
        yy64, xx64 = np.indices((64, 64))
        tiles = ((xx64 // 8) + (yy64 // 8)) % 2 == 0
        dark[tiles] = (0x66, 0x66, 0x66)
        dark[~tiles] = (0x33, 0x33, 0x33)
        dark[16:48, 16:48] = (220, 180, 60)
        self.assertTrue(chroma.has_checkerboard_background(dark))

        # Smooth linear gradient and radial vignette must NOT false-positive as checkerboards.
        grad = np.tile(np.linspace(60, 220, 64, dtype=np.uint8)[None, :, None], (64, 1, 3))
        self.assertFalse(chroma.has_checkerboard_background(grad))
        dist = np.hypot(xx64 - 31.5, yy64 - 31.5) / 45.0
        vignette_luma = np.clip(220 - dist * 120, 60, 220).astype(np.uint8)
        vignette = np.stack([vignette_luma] * 3, axis=-1)
        self.assertFalse(chroma.has_checkerboard_background(vignette))

    def test_nearest_colour_frontier_matches_full_grid_propagation(self) -> None:
        rng = np.random.default_rng(42)
        rgb = rng.integers(0, 256, (96, 128, 3), dtype=np.uint8)
        source = np.zeros((96, 128), dtype=bool)
        source[40:56, 30:46] = True
        source[20:28, 90:100] = True
        target = np.zeros((96, 128), dtype=bool)
        target[28:68, 18:58] = ~source[28:68, 18:58]
        target[15:33, 85:105] = ~source[15:33, 85:105]

        colour, found = chroma._nearest_colour(rgb, source, target)
        self.assertTrue(found[target].all())
        self.assertFalse(found[~target].any())
        # Verify an interior neighbour pixel receives the exact source colour.
        np.testing.assert_allclose(colour[45, 29], rgb[45, 30].astype(np.float32))


if __name__ == "__main__":
    unittest.main()
