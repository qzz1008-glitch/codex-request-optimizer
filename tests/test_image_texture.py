"""Color fidelity, texture handling and the WebP encoding budget."""
import io
import random
import unittest
from unittest.mock import patch

from PIL import Image, ImageChops, ImageDraw, ImageFilter

from packet_inspector import image_colors, image_texture, image_webp
from packet_inspector.image_upload import InputImage


def panel(x=130, y=75, dark=False):
    image = Image.new("RGB", (800, 540), "#262a32" if dark else "#f6f7f9")
    box = x, y, x + 470, y + 305
    mask = Image.new("L", image.size)
    ImageDraw.Draw(mask).rectangle(box, fill=230 if dark else 105)
    image.paste("black", (0, 0, *image.size), mask.filter(ImageFilter.GaussianBlur(13)))
    draw = ImageDraw.Draw(image)
    draw.rectangle(box, "#48505f" if dark else "white")
    return image


def ramp_image(noise=True, tint=0, slope=0):
    image = Image.new("RGB", (800, 540), "#f0f0f0")
    draw = ImageDraw.Draw(image)
    for y in range(0, 240, 2):
        draw.line((0, y, 799, y), fill="#f1f1f1")
    for x in range(800):
        edge = 320 + int((x - 400) * slope)
        draw.line((x, 245, x, edge - 1), fill="white")
        for d in range(42):
            v = 240 - round(65 * (1 - d / 42) ** 2)
            if noise:
                v += (0, 0, -1, 1, 0)[d % 5]
            image.putpixel((x, edge + d), (v - tint, v, v))
    return image


class TextureTests(unittest.TestCase):
    def test_preserves_natural_shadows_independent_of_position_and_theme(self):
        for x, y, dark in ((130, 75, False), (218, 164, True)):
            with self.subTest(x=x, y=y, dark=dark), panel(x, y, dark) as image:
                self.assertEqual(image_texture.measure(image), ())

    def test_simplifies_uneven_ramp_without_repainting_controls_lines_or_glyphs(self):
        with ramp_image() as image:
            draw = ImageDraw.Draw(image)
            draw.line((0, 336, 799, 336), fill="#828282")
            draw.line((202, 325, 202, 351), fill="black")
            draw.rectangle((230, 330, 247, 339), fill="#4682ec")
            draw.text((310, 323), "41 ms", fill="#202020")
            ramps = image_texture.measure(image)
            self.assertTrue(ramps)
            palette = image.quantize(colors=64, method=Image.Quantize.MAXCOVERAGE)
            out = image_colors.quantize(image, palette)
            previous = out.copy()
            image_texture.simplify(out, image.size, palette, ramps)
            area = (410, 320, 481, 336)
            self.assertGreater(len(previous.crop(area).getcolors()), 2)
            self.assertEqual(len(out.crop(area).getcolors()), 2)
            for box in ((0, 0, 800, 320), (202, 325, 203, 352), (230, 330, 248, 340), (0, 336, 800, 337)):
                self.assertIsNone(ImageChops.difference(previous.crop(box), out.crop(box)).getbbox())
            glyphs = previous.crop((310, 323, 345, 338))
            ink = glyphs.convert("L").point(lambda v: 255 if v < 130 else 0)
            self.assertIsNotNone(ink.getbbox())
            diff = ImageChops.difference(glyphs, out.crop((310, 323, 345, 338)))
            self.assertIsNone(ImageChops.darker(diff, ink.convert("RGB")).getbbox())

    def test_follows_diagonal_without_assuming_an_outline_or_erasing_clean_or_colored_ramps(self):
        for noise, tint, expected in ((True, 0, True), (False, 0, False), (True, 65, False)):
            with self.subTest(noise=noise, tint=tint), ramp_image(noise, tint, slope=.12) as image:
                for source in (image, image.transpose(Image.Transpose.TRANSPOSE)):
                    self.assertEqual(bool(image_texture.measure(source)), expected)

    def test_untouched_full_width_gradient_inside_page(self):
        with Image.new("RGB", (640, 480), "white") as image:
            draw = ImageDraw.Draw(image)
            for dy in range(32):
                draw.line((0, 229 - dy, 639, 229 - dy), fill=(193 + dy * 2,) * 3)
            self.assertEqual(image_texture.measure(image), ())

    def test_lossless_small_png_and_jpeg_skip_detection(self):
        with panel() as image, patch.object(image_texture, "measure") as detector:
            for fmt, n, limit in (("PNG", 200_000, None), ("PNG", 25_000, 50_000), ("JPEG", 200_000, 50_000)):
                item = InputImage("", image, fmt, n)
                result, _, tries = image_webp.compress(item, limit)
                if fmt == "PNG":
                    with Image.open(io.BytesIO(result)) as decoded:
                        self.assertIsNone(ImageChops.difference(decoded.convert("RGB"), image).getbbox())
                self.assertLessEqual(tries, 2)
            detector.assert_not_called()

    def test_transparent_panel_and_tiny_images_are_not_flattened(self):
        with ramp_image() as image:
            image.putalpha(255)
            image.putpixel((5, 5), (10, 10, 10, 128))
            self.assertEqual(image_texture.measure(image), ())
            self.assertEqual(image_texture.measure(image.resize((96, 63)).convert("RGB")), ())

    def test_one_scan_for_both_attempts_and_scaled_coordinates(self):
        with (ramp_image() as image,
              patch.object(image_texture, "measure", wraps=image_texture.measure) as measure,
              patch.object(image_colors, "accents", wraps=image_colors.accents) as accents):
            item = InputImage("", image, "PNG", 200_000)
            result, size, tries = image_webp.compress(item, 4_000)
            self.assertEqual(tries, 2)
            measure.assert_called_once_with(image)
            accents.assert_called_once_with(image)
            with Image.open(io.BytesIO(result)) as decoded:
                self.assertEqual(decoded.size, size)
            self.assertLessEqual(len(result), 4_000)

    def test_recurring_grain_is_removed_but_the_continuous_gradient_is_preserved(self):
        rng = random.Random(422)
        with Image.new("RGB", (640, 384), "white") as image:
            noise = Image.new("L", (640, 192))
            noise.putdata([rng.randint(231, 236) for _ in range(noise.width * noise.height)])
            image.paste(noise, (0, 0))
            draw = ImageDraw.Draw(image)
            for y in range(96):
                draw.line((0, 224 + y, 639, 224 + y), fill=(255 - y,) * 3)
            draw.line((0, 90, 639, 90), fill=(72,) * 3)
            item = InputImage("", image, "PNG", 180_000)
            details = {}
            result, size, tries = image_webp.compress(item, 50_000, details=details)
            self.assertEqual((size, tries), (image.size, 1))
            self.assertTrue(details["denoised"])
            with Image.open(io.BytesIO(result)) as decoded:
                out = decoded.convert("RGB")
                self.assertEqual(len(out.crop((8, 8, 632, 80)).getcolors()), 1)
                self.assertEqual(out.getpixel((0, 90)), (72, 72, 72))
                box = (0, 224, 640, 320)
                self.assertIsNone(ImageChops.difference(image.crop(box), out.crop(box)).getbbox())
            with patch.object(image_texture, "denoise", side_effect=AssertionError):
                result, size, tries = image_webp.compress(item)
                with Image.open(io.BytesIO(result)) as decoded:
                    self.assertIsNone(ImageChops.difference(image, decoded.convert("RGB")).getbbox())

    def test_no_grain_in_directional_shading_or_colored_patterns(self):
        with Image.new("RGB", (128, 128)) as image:
            draw = ImageDraw.Draw(image)
            for y in range(128):
                draw.line((0, y, 127, y), fill=(224 + (y % 16) // 3,) * 3)
            self.assertIsNone(image_texture.grain_band(image, image, 16))
            image.putpixel((7, 7), (20, 175, 90))
            self.assertIsNone(image_texture.grain_band(image, image, 16))

    def test_denoise_over_budget_keeps_one_attempt_for_palette_encoding(self):
        with ramp_image() as image:
            item = InputImage("", image, "PNG", 200_000)
            with (patch.object(image_texture, "grain_band", return_value=(239, 242)) as detect,
                  patch.object(image_webp, "_encode", side_effect=[
                      (b"a" * 7000, image.size), (b"b" * 3000, image.size)]) as encode):
                result, _, tries = image_webp.compress(item, 4_000, level=2)
                self.assertEqual((len(result), tries, detect.call_count), (3000, 2, 1))
                original, retry = (call.args[1] for call in encode.call_args_list)
                self.assertEqual(original.grain, (239, 242))
                self.assertIsNone(retry.grain)
                self.assertIsNotNone(retry.palette)
                self.assertEqual(retry.level, 2)

    def test_sparse_palette_keeps_thin_lines_and_colored_pixels_without_banding_adjacent_fades(self):
        palette = Image.new("P", (1, 1))
        palette.putpalette([30, 30, 30, 90, 90, 90, 255, 255, 255, 30, 180, 35])
        with Image.new("RGB", (121, 99), "white") as image:
            draw = ImageDraw.Draw(image)
            draw.line((0, 28, 120, 28), fill=(210,) * 3)
            draw.rectangle((28, 14, 31, 19), fill=(30, 180, 35))
            draw.text((34, 30), "125 ms", fill=(90,) * 3)
            for y in range(48, 90):
                draw.line((0, y, 120, y), fill=(y + 146,) * 3)
            basic = image_colors.quantize(image, palette)
            kept = image_colors.quantize(image, palette, preserve_strokes=True)
            self.assertEqual(basic.getpixel((5, 28)), (255, 255, 255))
            self.assertLess(kept.getpixel((5, 28))[0], 230)
            self.assertEqual(kept.getpixel((29, 17)), (30, 180, 35))
            box = (0, 52, 121, 86)
            self.assertIsNone(ImageChops.difference(basic.crop(box), kept.crop(box)).getbbox())


class PaletteTests(unittest.TestCase):
    @staticmethod
    def red_palette():
        pal = Image.new("P", (1, 1))
        pal.putpalette([20, 20, 20, 240, 240, 240, 190, 112, 30])
        return pal

    def test_unsampled_green_can_fade_but_must_not_turn_red(self):
        with Image.new("RGB", (1, 1), (109, 174, 35)) as image:
            palette = self.red_palette()
            plain = image.quantize(palette=palette, dither=Image.Dither.NONE).convert("RGB")
            self.assertEqual(plain.getpixel((0, 0)), (190, 112, 30))
            muted = image_colors.quantize(image, palette).getpixel((0, 0))
            self.assertLess(max(muted) - min(muted), 32)

    def test_close_hues_cross_cyan_without_a_neutral_stripe(self):
        palette = Image.new("P", (1, 1))
        palette.putpalette([255, 255, 255, 40, 146, 190, 82, 160, 174, 115, 174, 97])
        with Image.new("RGB", (64, 1)) as band:
            band.putdata([(82, 140 + i, 190 - i) for i in range(64)])
            out = image_colors.quantize(band, palette)
            colors = [out.getpixel((i, 0)) for i in range(64)]
            self.assertTrue(all(max(c) - min(c) >= 60 for c in colors))
            self.assertGreater(colors[0][2], colors[0][1])
            self.assertGreater(colors[-1][1], colors[-1][2])

    def test_single_pixel_green_accent_is_kept_alongside_red(self):
        with Image.new("RGB", (800, 540), (240, 240, 240)) as image:
            image.putpixel((2, 1), (109, 174, 35))
            image.putpixel((3, 1), (190, 112, 30))
            palette = image_colors.enrich(self.red_palette(), image_colors.accents(image))
            out = image_colors.quantize(image, palette)
            self.assertIsNone(ImageChops.difference(image, out).getbbox())

    def test_color_guards_for_each_dominant_channel_at_max_palette_size(self):
        colors = [(i, j, k) for i in range(0, 256, 16)
                  for j in range(0, 256, 16) for k in range(0, 256, 16)]
        with Image.new("RGB", (64, 64)) as image:
            image.putdata(colors)
            palette = Image.new("P", (1, 1))
            palette.putpalette([v for color in colors[::51][:80] for v in color])
            out = image_colors.quantize(image, palette)
            for p, source in enumerate(colors):
                _, mid, high = sorted(source)
                target = out.getpixel((p % 64, p // 64))
                if high - mid >= 24 and max(target) - min(target) >= 32:
                    self.assertEqual(target[source.index(high)], max(target))

    def test_fine_gradient_legend_survives_webp_encoding(self):
        with Image.new("RGB", (960, 600), "white") as image:
            draw = ImageDraw.Draw(image)
            for y in range(20, 600, 16):
                draw.line((0, y, 959, y), fill=(y % 128 + 110, 104, 30))
            for x in range(336):
                color = int(28 + x*.52), int(141 + x*.2), int(238 - x*.56)
                draw.line((610 + x, 1, 610 + x, 3), fill=color)
            result, size, tries = image_webp.compress(InputImage("", image, "PNG", 120_000), 50_000)
            self.assertEqual(size, image.size)
            self.assertLessEqual(tries, 2)
            with Image.open(io.BytesIO(result)) as decoded:
                legend = decoded.convert("RGB").crop((760, 1, 946, 4))
                red, green, blue = legend.split()
                self.assertLess(ImageChops.subtract(red, green).getextrema()[1], 32)
                self.assertGreater(ImageChops.subtract(green, red).getextrema()[1], 40)
