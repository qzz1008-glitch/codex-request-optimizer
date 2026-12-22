"""Geometry, protected content and encoding budget for screenshot shadows."""
import io
import unittest
from unittest.mock import patch

from PIL import Image, ImageChops, ImageDraw, ImageFilter

from packet_inspector import image_shadows, image_webp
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


class ShadowTests(unittest.TestCase):
    def test_detects_translated_light_and_dark_panels(self):
        for x, y, dark in ((130, 75, False), (218, 164, True)):
            with self.subTest(x=x, y=y, dark=dark), panel(x, y, dark) as image:
                found = image_shadows.detect(image)
                self.assertEqual({(b.vertical, b.edge, b.direction) for b in found}, {
                    (False, y, -1), (False, y + 306, 1), (True, x, -1), (True, x + 471, 1)})

    def test_flattens_ramp_without_repainting_controls_lines_or_glyphs(self):
        with panel() as image:
            draw = ImageDraw.Draw(image)
            draw.line((0, 396, 799, 396), fill="#828282")
            draw.line((202, 385, 202, 411), fill="black")
            draw.rectangle((230, 390, 247, 399), fill="#4682ec")
            draw.text((310, 383), "41 ms", fill="#202020")
            bands = image_shadows.detect(image)
            self.assertEqual(len(bands), 4)
            palette = image.quantize(colors=64, method=Image.Quantize.MAXCOVERAGE)
            out = image.quantize(palette=palette, dither=Image.Dither.NONE).convert("RGB")
            previous = out.copy()
            image_shadows.flatten(image, out, palette, bands)
            # One straight strip followed by a uniform background.
            window = (410, 381, 481, 396)
            self.assertGreater(len(previous.crop(window).getcolors()), 2)
            self.assertEqual(len(out.crop(window).getcolors()), 2)
            for row in range(window[1], window[3]):
                self.assertEqual(len(out.crop((410, row, 481, row + 1)).getcolors()), 1)
            for box in ((130, 75, 601, 381), (202, 385, 203, 412), (230, 390, 248, 400), (0, 396, 800, 397)):
                self.assertIsNone(ImageChops.difference(previous.crop(box), out.crop(box)).getbbox())
            glyphs = previous.crop((310, 383, 345, 398))
            ink = glyphs.convert("L").point(lambda v: 255 if v < 130 else 0)
            self.assertIsNotNone(ink.getbbox())
            diff = ImageChops.difference(glyphs, out.crop((310, 383, 345, 398)))
            self.assertIsNone(ImageChops.darker(diff, ink.convert("RGB")).getbbox())

    def test_toolbar_after_dense_rows_and_rejection_of_isolated_or_tinted_ramps(self):
        for right, tint, expected in ((799, 0, True), (378, 0, False), (799, 65, False)):
            with self.subTest(right=right, tint=tint), Image.new("RGB", (800, 540), "#eeeeee") as image:
                draw = ImageDraw.Draw(image)
                for row in range(0, 365, 2):
                    draw.line((0, row, 666, row), fill="#bbbbbb")
                for dy in range(30):
                    v = 180 + 2 * dy
                    draw.line((0, 469 - dy, right, 469 - dy), fill=(v - tint, v, v))
                draw.rectangle((0, 470, right, 539), fill="white")
                bands = image_shadows.detect(image)
                self.assertEqual([b.edge for b in bands], [470] if expected else [])

    def test_untouched_full_width_gradient_inside_page(self):
        with Image.new("RGB", (640, 480), "white") as image:
            draw = ImageDraw.Draw(image)
            for dy in range(32):
                draw.line((0, 229 - dy, 639, 229 - dy), fill=(193 + dy * 2,) * 3)
            self.assertEqual(image_shadows.detect(image), ())

    def test_lossless_small_png_and_jpeg_skip_detection(self):
        with panel() as image, patch.object(image_shadows, "detect") as detector:
            for fmt, n, limit in (("PNG", 200_000, None), ("PNG", 25_000, 50_000), ("JPEG", 200_000, 50_000)):
                item = InputImage("", image, fmt, n)
                result, _, tries = image_webp.compress(item, limit)
                if fmt == "PNG":
                    with Image.open(io.BytesIO(result)) as decoded:
                        self.assertIsNone(ImageChops.difference(decoded.convert("RGB"), image).getbbox())
                self.assertLessEqual(tries, 2)
            detector.assert_not_called()

    def test_transparent_panel_and_tiny_images_are_not_flattened(self):
        with panel() as image:
            image.putalpha(255)
            image.putpixel((5, 5), (10, 10, 10, 128))
            self.assertEqual(image_shadows.detect(image), ())
            self.assertEqual(image_shadows.detect(image.resize((96, 64)).convert("RGB")), ())

    def test_one_scan_for_both_attempts_and_scaled_coordinates(self):
        with panel() as image, patch.object(image_shadows, "detect", wraps=image_shadows.detect) as detect:
            item = InputImage("", image, "PNG", 200_000)
            result, size, tries = image_webp.compress(item, 4_000)
            self.assertEqual(tries, 2)
            detect.assert_called_once_with(image)
            with Image.open(io.BytesIO(result)) as decoded:
                self.assertEqual(decoded.size, size)
            self.assertLessEqual(len(result), 4_000)
