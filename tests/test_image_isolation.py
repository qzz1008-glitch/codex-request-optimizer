"""Native Responses image processing and legacy path previews."""
import base64
from concurrent.futures import ThreadPoolExecutor
import http.client
from io import BytesIO
import json
import os
from pathlib import Path
import random
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw
from imagequant import quantize_raw_rgba_bytes
import zstandard

from packet_inspector.analyzer import decode_body, encode
from packet_inspector.codex_runtime import find_codex_cli
from packet_inspector.image_config import LEGACY_IMAGE_WORKER_HEADER
from packet_inspector.image_cache import ImagePreparationError
from packet_inspector.image_preview import ImageComparisons
from packet_inspector.image_routing import DirectImages
from packet_inspector.image_upload import InputImage, read_image
from packet_inspector.image_webp import DEFAULT_DIRECT_BYTES, DEFAULT_WEBP_LEVEL, WEBP_LEVELS, compress
from packet_inspector.storage import Store
from tests import test_packet_inspector as fixtures


def image_part(size=None):
    stream = BytesIO()
    Image.new("RGBA", (32, 24), (10, 50, 150, 125)).save(stream, "PNG")
    payload = stream.getvalue()
    if size is not None:
        assert len(payload) <= size
        payload = payload.ljust(size, b'.')
    return {"type": "input_image", "image_url": "data:image/png;base64," + base64.b64encode(payload).decode()}


def animation(fmt="PNG", *, poster=False):
    buf = BytesIO()
    frames = [Image.new("RGB", (32, 24), color) for color in ("red", "blue", "green")]
    try:
        options = {"default_image": poster} if fmt == "PNG" else {"lossless": True} if fmt == "WEBP" else {}
        frames[0].save(buf, fmt, save_all=True, append_images=frames[1:], duration=40, loop=0, **options)
        return buf.getvalue()
    finally:
        for frame in frames:
            frame.close()


def request_body():
    return {"model": "test", "input": [
        {"role": "developer", "content": "Keep all original instructions."},
        {"type": "compaction", "encrypted_content": "unchanged-encrypted-state"},
        {"role": "user", "content": [{"type": "input_text", "text": "Read the error in this image."}, image_part()]}]}


def tool_image_body(custom=False):
    body = request_body()
    body["input"].extend([
        {"type": "custom_tool_call" if custom else "function_call", "id": "tool-call",
         "call_id": "image-call", "name": "exec" if custom else "view_image",
         "input" if custom else "arguments": "original tool input"},
        {"type": "custom_tool_call_output" if custom else "function_call_output", "id": "tool-output",
         "call_id": "image-call", "output": [
             {"type": "input_text", "text": "Original tool result.", "extra": "preserve"}, image_part()],
         "internal_chat_message_metadata_passthrough": {"original": True}}])
    return body


class ImageCliDiscoveryTests(unittest.TestCase):
    def test_configured_cli_takes_priority(self):
        with tempfile.TemporaryDirectory() as temporary:
            configured = Path(temporary) / "configured.exe"
            configured.write_text("synthetic CLI placeholder", encoding="ascii")
            with patch.dict(os.environ, {"CODEX_CLI_PATH": "environment-cli"}), patch(
                    "packet_inspector.codex_runtime.shutil.which") as which:
                self.assertEqual(find_codex_cli(configured), str(configured.resolve()))
            which.assert_not_called()

    def test_desktop_only_user_does_not_need_cli_on_path(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary) / "OpenAI" / "Codex" / "bin"
            older, newer = cache / "older" / "codex.exe", cache / "newer" / "codex.exe"
            for path in (older, newer):
                path.parent.mkdir(parents=True)
                path.write_text("synthetic CLI placeholder", encoding="ascii")
            os.utime(older, ns=(1_000_000_000, 1_000_000_000))
            os.utime(newer, ns=(2_000_000_000, 2_000_000_000))
            with patch.dict(os.environ, {"LOCALAPPDATA": temporary, "CODEX_CLI_PATH": ""}), patch(
                    "packet_inspector.codex_runtime.shutil.which", return_value=None):
                self.assertEqual(find_codex_cli(), str(newer.resolve()))
                newer.unlink()
                self.assertEqual(find_codex_cli(), str(older.resolve()))

    def test_missing_desktop_and_cli_return_unavailable(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(
                os.environ, {"LOCALAPPDATA": temporary, "CODEX_CLI_PATH": ""}), patch(
                "packet_inspector.codex_runtime.shutil.which", return_value=None):
            self.assertIsNone(find_codex_cli())


class ImageDirectoryStartupTests(unittest.TestCase):
    def test_saved_image_directory_survives_server_restart(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / "config.toml"
            config.write_text('model="test"\n', encoding="utf8")
            data_dir, custom = root / "data", root / "图片目录"
            data_dir.mkdir()
            (data_dir / "settings.json").write_text(json.dumps({"image_save_dir": str(custom)}), encoding="utf8")
            with fixtures.InspectorServer(("127.0.0.1", 0), data_dir, config, "http://127.0.0.1:9/v1") as server:
                self.assertEqual(server.image_cache.directory, custom.resolve())
                self.assertEqual(server.status()["image_save_dir"], str(custom.resolve()))


class DirectImagesTests(unittest.TestCase):
    def test_switch_off_preserves_dimensions_colors_and_transparent_pixels(self):
        source = Image.frombytes("RGBA", (256, 192), random.Random(8).randbytes(256 * 192 * 4))
        self.addCleanup(source.close)
        stream = BytesIO()
        source.save(stream, "PNG")
        part = {"type": "input_image", "image_url": "data:image/png;base64," + base64.b64encode(stream.getvalue()).decode()}
        body = encode({"input":[{"type":"function_call_output","output":[part]}]})
        images = DirectImages()
        with patch("packet_inspector.image_webp._palette_settings", side_effect=AssertionError("no loss allowed")):
            changed, metrics = images.rewrite(body, {})
        self.assertGreater(metrics["image_direct_bytes"], 120_000)
        self.assertEqual(metrics["image_upload_iterations"], 1)
        uri = json.loads(changed)["input"][0]["output"][0]["image_url"]
        with Image.open(BytesIO(base64.b64decode(uri.split(",")[1]))) as result:
            self.assertEqual(result.format, "WEBP")
            self.assertEqual(result.size, source.size)
            self.assertTrue(result.convert("RGBA").tobytes() == source.tobytes())

    def test_lossless_never_silently_shrinks_an_oversized_side(self):
        item = read_image(image_part()["image_url"], "")
        self.addCleanup(item.image.close)
        with patch("packet_inspector.image_webp.WEBP_MAX_SIDE", 31):
            with self.assertRaises(ImagePreparationError) as error:
                compress(item)
            self.assertEqual(error.exception.code, "image_dimensions_exceeded")
            self.assertEqual(compress(item, 100_000)[1][0], 31)

    def test_only_inline_parts_change_including_tool_history(self):
        images = DirectImages()
        for custom in (False, True):
            value = tool_image_body(custom)
            value["tools"] = [{"type": "namespace", "tools": [{"name": "view_image"}]}]
            value["tool_choice"] = {"type": "function", "name": "view_image"}
            value["input"].append({"type": "additional_tools", "tools": value["tools"]})
            value["input"][2]["content"][1]["detail"] = "original"
            value["previous_response_id"] = "resp_saved"
            raw = json.dumps(value, indent=3).encode()
            for coding, message in (("identity", raw), ("zstd", zstandard.ZstdCompressor().compress(raw))):
                changed, meta = images.rewrite(message, {"Content-Encoding": coding}, 20000)
                self.assertEqual(meta["image_direct_count"], 2)
                original = value["input"][2]["content"][1]["image_url"]
                uri = json.loads(changed)["input"][2]["content"][1]["image_url"]
                self.assertEqual(changed, raw.replace(original.encode(), uri.encode()))
                self.assertTrue(uri.startswith("data:image/webp;base64,"))
                with Image.open(BytesIO(base64.b64decode(uri.split(",")[1]))) as output:
                    self.assertEqual(output.size, (32, 24))
                    self.assertEqual(output.getpixel((2, 3)), (10, 50, 150, 125))
                self.assertTrue(meta["image_upload_images"][1]["cached"])

    def test_libimagequant_runs_once_and_caches_a_lossless_webp_with_reduced_colors(self):
        from tests.test_image_upload import image_uri
        raw = encode({"input": [{"type": "input_image", "image_url": image_uri()}]})
        images = DirectImages()
        with patch("packet_inspector.image_webp.quantize_raw_rgba_bytes",
                   wraps=quantize_raw_rgba_bytes) as quantize:
            changed, meta = images.rewrite(raw, {}, 350_000)
            repeated, cached = images.rewrite(raw, {}, 350_000)
        quantize.assert_called_once()
        self.assertTrue(changed == repeated)
        self.assertTrue(cached["image_upload_images"][0]["cached"])
        info = meta["image_upload_images"][0]
        self.assertEqual(info["iterations"], 2)
        self.assertEqual((info["width"], info["height"]), (900, 800))
        self.assertFalse(info["lossless"])
        self.assertNotIn("quality", info)
        self.assertEqual(info["palette_colors"], quantize.call_args.kwargs["max_colors"])
        self.assertEqual(quantize.call_args.kwargs["dithering_level"], 0)
        self.assertEqual(info["palette_colors"], cached["image_upload_images"][0]["palette_colors"])
        uri = json.loads(changed)["input"][0]["image_url"]
        payload = base64.b64decode(uri.split(",")[1])
        self.assertEqual(payload[12:16], b"VP8L")
        with Image.open(BytesIO(payload)) as decoded:
            self.assertIsNotNone(decoded.getcolors(info["palette_colors"]))
        self.assertEqual(len(payload), info["bytes"])

    def test_webp_method_is_applied_to_every_attempt_in_both_modes(self):
        source = Image.frombytes("RGB", (160, 120), random.Random(42).randbytes(160 * 120 * 3))
        self.addCleanup(source.close)
        item = InputImage("", source, "PNG", 60_000)
        save = Image.Image.save
        for target, count in ((None, 1), (5_000, 2)):
            for level in WEBP_LEVELS:
                with self.subTest(level=level, target=target), patch.object(
                        Image.Image, "save", autospec=True, side_effect=save) as encoder:
                    _, _, attempts = compress(item, target, level=level)
                    self.assertEqual(attempts, count)
                    self.assertEqual([call.kwargs["method"] for call in encoder.call_args_list], [level] * attempts)
                    self.assertTrue(all(call.kwargs["lossless"] for call in encoder.call_args_list))

    def test_hot_cache_uses_limit_level_and_capacity_but_not_age(self):
        images = DirectImages()
        body = encode(request_body())
        with patch("packet_inspector.image_routing.compress", wraps=compress) as fn:
            images.rewrite(body, {}, 20000)
            images.rewrite(body, {}, 20000)
            images.rewrite(body, {}, 50000)
            self.assertEqual(fn.call_count, 2)
            for level, cached in ((0, False), (6, False), (0, True), (DEFAULT_WEBP_LEVEL, True)):
                _, fields = images.rewrite(body, {}, 20000, level=level)
                info = fields["image_upload_images"][0]
                self.assertEqual(info["webp_level"], level)
                self.assertIs(info.get("cached", False), cached)
            self.assertEqual(fn.call_count, 4)
            with patch("packet_inspector.image_routing.time.monotonic", return_value=time.monotonic()+86400):
                images.maintenance()
                _, fields = images.rewrite(body, {}, 20000)
            self.assertTrue(fields["image_upload_images"][0]["cached"])
            self.assertEqual(fn.call_count, 4)
            images.MAX_ENTRIES = 1
            images.rewrite(body, {}, 25000)
            self.assertEqual(len(images.cache), 1)
            images.MAX_BYTES = 1
            images.rewrite(body, {}, 20000)
            self.assertFalse(images.cache)
            self.assertEqual(images.size, 0)

    def test_concurrent_repeated_image_shares_one_encoding_and_releases_failed_keys(self):
        images = DirectImages()
        body = encode(request_body())
        with patch("packet_inspector.image_routing.compress", side_effect=RuntimeError("encoder failure")):
            with self.assertRaises(RuntimeError):
                images.rewrite(body, {}, 20000)
        self.assertFalse(images.pending)
        started, waiting = threading.Event(), threading.Event()
        wait = images.lock.wait

        def block_first(*args, **kwargs):
            started.set()
            self.assertTrue(waiting.wait(3))
            return compress(*args, **kwargs)

        def notify_wait(*args, **kwargs):
            waiting.set()
            return wait(*args, **kwargs)

        with patch.object(images.lock, "wait", side_effect=notify_wait), \
                patch("packet_inspector.image_routing.compress", side_effect=block_first) as encoder, \
                ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(images.rewrite, body, {}, 20000)
            self.assertTrue(started.wait(3))
            second = pool.submit(images.rewrite, body, {}, 20000)
            original, _ = first.result(timeout=5)
            repeated, meta = second.result(timeout=5)
            self.assertTrue(original == repeated)
            self.assertTrue(meta["image_upload_images"][0]["cached"])
            self.assertEqual(encoder.call_count, 1)

    def test_animated_inputs_encode_only_the_default_picture_and_cache_the_choice(self):
        for fmt, mime, poster in (("PNG", "image/png", False), ("PNG", "image/apng", True),
                                  ("PNG", "application/octet-stream", True), ("GIF", "image/gif", False),
                                  ("WEBP", "image/webp", False)):
            with self.subTest(mime=mime):
                uri = "data:" + mime + ";base64," + base64.b64encode(animation(fmt, poster=poster)).decode()
                body = request_body()
                body["input"][-1]["content"][1]["image_url"] = uri
                raw, images = encode(body), DirectImages()
                changed, meta = images.rewrite(raw, {})
                result = json.loads(changed)["input"][-1]["content"][1]["image_url"]
                with Image.open(BytesIO(base64.b64decode(result.split(",")[1]))) as still:
                    self.assertEqual((still.format, still.n_frames, still.size), ("WEBP", 1, (32, 24)))
                    self.assertEqual(still.getpixel((0, 0)), (255, 0, 0))
                info = meta["image_upload_images"][0]
                self.assertEqual(info["animation_frame"], "poster" if poster else "first")
                self.assertFalse(info["lossless"])
                again, cached = images.rewrite(raw, {})
                self.assertEqual(again, changed)
                self.assertTrue(cached["image_upload_images"][0]["cached"])
                self.assertEqual(cached["image_upload_images"][0]["animation_frame"], info["animation_frame"])

    def test_animation_still_respects_the_pixel_limit(self):
        body = request_body()
        body["input"][-1]["content"][1]["image_url"] = "data:image/png;base64," + base64.b64encode(animation()).decode()
        with patch("packet_inspector.image_upload.MAX_PIXELS", 100), self.assertRaises(ImagePreparationError) as error:
            DirectImages().rewrite(encode(body), {})
        self.assertEqual(error.exception.code, "image_pixel_limit")

    def test_generic_tool_mime_and_escaped_uris(self):
        images = DirectImages()
        value = tool_image_body()
        part = value["input"][-1]["output"][-1]
        part["image_url"] = part["image_url"].replace("image/png", "application/octet-stream")
        value["input"][-1]["output"][0]["text"] = 'data:quoted "tool result"'
        raw = encode(value).replace(b"application/", b"application\\/")
        changed, metrics = images.rewrite(raw, {}, 100_000)
        output = json.loads(changed)["input"][-1]["output"]
        self.assertTrue(output[-1]["image_url"].startswith("data:image/webp;base64,"))
        self.assertEqual(output[0]["text"], 'data:quoted "tool result"')
        self.assertEqual(metrics["image_direct_count"], 2)
        part["image_url"] = "data:application/octet-stream;base64,AAAA"
        with self.assertRaises(ImagePreparationError):
            images.rewrite(encode(value), {}, 100_000)

    def test_image_threshold_is_advisory_and_encodes_at_most_three_times(self):
        item = read_image(image_part()["image_url"], "")
        self.addCleanup(item.image.close)
        for lengths, winner in (
            ((499,), 0), ((500,), 0), ((501, 480), 1), ((700, 500), 1),
            ((700, 600, 495), 2), ((700, 710, 590), 2), ((700, 600, 620), 1),
            ((700, 600, 600), 1), ((700, 700, 700), 0), ((700, 710, 720), 0),
        ):
            outputs = [bytes(length) for length in lengths]
            details = {}
            with self.subTest(lengths=lengths), patch(
                    "packet_inspector.image_webp._encode", side_effect=outputs) as encoder, patch(
                    "packet_inspector.image_webp._palette_settings", return_value=((16, 12), 8)) as choose:
                result, size, attempts = compress(item, 500, level=4, details=details)
                self.assertEqual(choose.call_count, int(len(outputs) > 1))
                self.assertEqual((attempts, encoder.call_count), (len(outputs), len(outputs)))
                calls = encoder.call_args_list
                for call in calls:
                    self.assertIs(call.args[0], item.image)
                    self.assertEqual(call.args[2], 4)
                self.assertEqual(calls[0].args[1:], (item.image.size, 4))
                if attempts >= 2:
                    self.assertEqual(calls[1].args[1:], ((16, 12), 4, 8))
                if attempts == 3:
                    self.assertLess(calls[2].args[1][0], 16)
                self.assertIs(result, outputs[winner])
                self.assertEqual(size, calls[winner].args[1])
                self.assertEqual(details, {"palette_colors": 8} if winner else {})

    def test_retry_uses_measured_size_to_reduce_palette_without_resizing(self):
        with Image.new("RGB", (1076, 1012)) as image:
            item = InputImage("", image, "PNG", 551_366)
            # A recorded overshoot at 27 colors. No image fixture is needed.
            palettes = []
            for length in (52_000, 92_748):
                details = {}
                with patch("packet_inspector.image_webp._encode",
                           side_effect=[bytes(119_716), bytes(length), bytes(45_000)]) as encoder, patch(
                        "packet_inspector.image_webp._palette_settings", return_value=(image.size, 27)):
                    _, size, attempts = compress(item, 50_000, details=details)
                self.assertEqual((attempts, size), (3, image.size))
                self.assertIs(encoder.call_args.args[0], image)
                colors = encoder.call_args.args[3]
                self.assertEqual(details, {"palette_colors": colors})
                palettes.append(colors)
            self.assertLess(palettes[0], 27)
            self.assertLess(palettes[1], palettes[0])

    def test_resized_retry_uses_libimagequant_and_caches_the_winner(self):
        from tests.test_image_upload import image_uri
        raw = encode({"input": [{"type": "input_image", "image_url": image_uri(alpha=True)}]})
        images = DirectImages()
        with patch("packet_inspector.image_webp._palette_settings", return_value=((360, 320), 8)), patch(
                "packet_inspector.image_webp.quantize_raw_rgba_bytes", wraps=quantize_raw_rgba_bytes) as quantize:
            changed, meta = images.rewrite(raw, {}, 20_000)
            repeated, cached = images.rewrite(raw, {}, 20_000)
        self.assertEqual(quantize.call_count, 2)
        self.assertTrue(changed == repeated)
        info = meta["image_upload_images"][0]
        self.assertEqual((info["iterations"], meta["image_upload_iterations"]), (3, 3))
        self.assertLessEqual(info["bytes"], 20_000)
        self.assertLess(info["width"], 360)
        self.assertEqual(info["palette_colors"], quantize.call_args.kwargs["max_colors"])
        self.assertEqual(cached["image_upload_images"][0], {**info, "cached": True})
        uri = json.loads(changed)["input"][0]["image_url"]
        with Image.open(BytesIO(base64.b64decode(uri.split(",")[1]))) as result:
            self.assertEqual(result.size, (info["width"], info["height"]))
            self.assertEqual(result.getchannel("A").getextrema(), (128, 128))

    def test_flat_panels_and_text_retain_resolution_when_they_fit(self):
        for size in ((1076, 1012), (2044, 862)):
            with self.subTest(size=size), Image.new("RGB", size) as image:
                draw = ImageDraw.Draw(image)
                rng = random.Random(182)
                for column, color in enumerate(("#f4f6ff", "#ffffff", "#f3f4f6", "#e8efff")):
                    x = column * image.width // 4
                    draw.rectangle((x, 0, (column + 1) * image.width // 4, image.height), fill=color)
                    for y in range(10, image.height - 10, 25):
                        draw.text((x + 8, y), f"Request {rng.randrange(100000)} / {rng.randrange(10000)} KB",
                                  fill="#283458", font_size=14)
                png = BytesIO()
                image.save(png, "PNG")
                self.assertGreater(png.tell(), 100_000)
                details = {}
                payload, dimensions, passes = compress(InputImage("", image, "PNG", png.tell()), 100_000,
                                                        details=details)
                self.assertEqual(dimensions, size)
                self.assertLessEqual(len(payload), 100_000)
                self.assertEqual((passes, details), (1, {}))

    def test_only_lossless_webp_size_decides_whether_to_use_lossy(self):
        # Same dimensions and original byte counts as two near-limit screenshots.
        for size, original_size in (((528, 159), 48_724), ((780, 85), 55_674)):
            with self.subTest(size=size), Image.linear_gradient("L").resize(size).convert("RGB") as source:
                item = InputImage("", source, "PNG", original_size)
                details = {}
                result, dimensions, attempts = compress(item, 50_000, level=4, details=details)
                self.assertEqual((dimensions, attempts, details), (size, 1, {}))
                self.assertLessEqual(len(result), 50_000)
                self.assertTrue(result == compress(item, level=4)[0])

    def test_palette_reduction_preserves_alpha_at_full_resolution(self):
        size = (384, 256)
        with Image.frombytes("RGB", size, random.Random(123).randbytes(384 * 256 * 3)) as source:
            source.putalpha(Image.linear_gradient("L").resize(size))
            item = InputImage("", source, "PNG", 32_000)
            details = {}
            result, dimensions, tries = compress(item, 50_000, details=details)
            self.assertEqual((dimensions, tries), (size, 2))
            self.assertIn("palette_colors", details)
            with Image.open(BytesIO(result)) as decoded:
                self.assertTrue(decoded.getchannel("A").tobytes() == source.getchannel("A").tobytes())

    def test_only_shrink_if_palette_reduction_is_unlikely_to_fit(self):
        size = (900, 600)
        with Image.frombytes("RGB", size, random.Random(13).randbytes(900 * 600 * 3)) as source:
            item = InputImage("", source, "PNG", 1_500_000)
            for target, shrink in ((250_000, False), (20_000, True)):
                details = {}
                result, dimensions, tries = compress(item, target, details=details)
                self.assertEqual(tries, 2)
                self.assertIn("palette_colors", details)
                self.assertEqual(dimensions != size, shrink)
                self.assertLessEqual(len(result), target)
                self.assertAlmostEqual(dimensions[0] / dimensions[1], 1.5, delta=0.01)

    def test_small_gradient_and_thin_marks_are_never_quantized(self):
        with Image.new("RGB", (960, 600), "white") as image:
            draw = ImageDraw.Draw(image)
            for y in range(20, 600, 16):
                draw.line((0, y, 959, y), fill=(y % 128 + 110, 104, 30))
            for x in range(336):
                color = int(28 + x*.52), int(141 + x*.2), int(238 - x*.56)
                draw.line((610 + x, 1, 610 + x, 3), fill=color)
            with patch("packet_inspector.image_webp.quantize_raw_rgba_bytes") as quantize:
                result, size, tries = compress(InputImage("", image, "PNG", 120_000), 50_000)
            quantize.assert_not_called()
            self.assertEqual((size, tries), (image.size, 1))
            with Image.open(BytesIO(result)) as decoded:
                self.assertTrue(decoded.convert("RGB").tobytes() == image.tobytes())

    def test_bounded_webp_encodes_for_text_color_and_transparency_at_each_limit(self):
        rng = random.Random(13)
        size = (900, 600)
        text = Image.new("RGB", size, "white")
        draw = ImageDraw.Draw(text)
        for y in range(3, 590, 18):
            draw.text((8, y), "12345678 ABC " * 10, fill="black")
        color = text.copy()
        draw = ImageDraw.Draw(color)
        for i in range(10):
            draw.rectangle((10 + 80*i, 90, 50 + 80*i, 180), fill=(200 - 15*i, 40, 15*i))
        noise = Image.frombytes("RGBA", size, rng.randbytes(900*600*4))
        photo = noise.convert("RGB")
        sparse_mask = Image.new("RGB", size, "white")
        sparse_mask.putalpha(noise.getchannel("A").point([0]*9 + [255]*247))
        save = Image.Image.save
        for source, fmt in ((text, "PNG"), (color, "PNG"), (noise, "PNG"),
                            (photo, "JPEG"), (sparse_mask, "PNG")):
            self.addCleanup(source.close)
            original = BytesIO()
            source.save(original, fmt)
            item = InputImage("", source, fmt, original.tell())
            for limit in (20_000, 50_000, 100_000, 200_000, 300_000):
                with self.subTest(fmt=fmt, mode=source.mode, limit=limit), patch.object(
                        Image.Image, "save", autospec=True, side_effect=save) as encoder:
                    payload, dimensions, passes = compress(item, limit)
                    self.assertEqual(encoder.call_count, passes)
                    self.assertIn(passes, (1, 2, 3))
                    self.assertLessEqual(len(payload), limit)
                    with Image.open(BytesIO(payload)) as result:
                        self.assertEqual(result.format, "WEBP")
                        self.assertEqual(result.size, dimensions)
                        if source.mode == "RGBA":
                            self.assertIn("A", result.getbands())
                        if source is color:
                            # The first red annotation must stand out from the gray text.
                            red, _, blue = result.getpixel((result.width // 30, result.height // 5))
                            self.assertGreater(red, blue)

    def test_plain_text_and_external_urls_are_transparent(self):
        images = DirectImages()
        for part in ({"type":"input_text","text":"data:image/png;base64,example"},
                     {"type":"input_image","image_url":"https://invalid.example/image"},
                     {"type":"input_image","file_id":"id"}):
            raw = encode({"input":[{"role":"user","content":[part]}],"tools":[{"name":"view_image"}]})
            self.assertIsNone(images.rewrite(raw, {}, 20000))
        self.assertFalse(images.cache)


class ImageRelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures.RelayTests.setUpClass.__func__(cls)
        cls.server.save_settings(dict(cls.server.settings))

    @classmethod
    def tearDownClass(cls):
        fixtures.RelayTests.tearDownClass.__func__(cls)

    api = fixtures.RelayTests.api
    relay = fixtures.RelayTests.relay
    latest = fixtures.RelayTests.latest

    def tearDown(self):
        self.server.settings["packet_size_protection_enabled"] = False
        restore = {}
        if not self.server.settings["image_compression_enabled"]:
            restore["image_compression_enabled"] = True
        if self.server.settings["webp_level"] != DEFAULT_WEBP_LEVEL:
            restore["webp_level"] = DEFAULT_WEBP_LEVEL
        if not self.server.settings["image_lossy_compression_enabled"]:
            restore["image_lossy_compression_enabled"] = True
        if self.server.settings["image_direct_limit_bytes"] != DEFAULT_DIRECT_BYTES:
            restore["image_direct_limit_bytes"] = DEFAULT_DIRECT_BYTES
        if self.server.settings["image_save_dir"]:
            restore["image_save_dir"] = ""
        if restore:
            self.assertEqual(self.api("/api/settings", restore)[0], 200)

    def test_webp_switch_preserves_originals_and_is_independent_of_zstd(self):
        for invalid in (-1, 7, 1.5, "4", True, None):
            self.assertEqual(self.api("/api/settings", {"webp_level": invalid})[0], 400)
        for invalid in (0, 1, "true", None):
            self.assertEqual(self.api("/api/settings", {"image_compression_enabled": invalid})[0], 400)
        code, status = self.api("/api/settings", {"image_compression_enabled": False, "webp_level": 0,
                                                 "image_direct_limit_bytes": 35000})
        self.assertEqual(code, 200)
        self.assertFalse(status["image_compression_enabled"])
        self.assertEqual(status["webp_level"], 0)
        raw = encode(tool_image_body())
        with patch.dict(self.server.settings, {"auto_detect_providers": True}):
            for path, expected in (("/responses", "zstd"), ("/responses/compact", "identity")):
                with patch.object(self.server.direct_images, "rewrite", side_effect=AssertionError("WebP disabled")):
                    self.assertEqual(self.relay(raw, path)[0], 200)
                req = self.up.requests[-1]
                self.assertEqual(req["headers"].get("Content-Encoding", "identity"), expected)
                self.assertTrue(decode_body(req["body"], expected) == raw)
                self.assertNotIn("image_upload_images", self.latest()[0])
        code, status = self.api("/api/settings", {"image_compression_enabled": True})
        self.assertEqual(code, 200)
        self.assertTrue(status["image_lossy_compression_enabled"])
        self.assertEqual(status["image_direct_limit_bytes"], 35000)
        self.assertEqual(self.relay(raw, headers={"session_id": "switch-on"})[0], 200)
        self.assertEqual([item["webp_level"] for item in self.latest()[0]["image_upload_images"]], [0, 0])

    def test_limit_setting_is_live_and_never_changes_native_configuration(self):
        before = self.config.read_bytes()
        self.assertTrue(self.api("/api/status")[1]["image_lossy_compression_enabled"])
        code, status = self.api("/api/settings", {"image_lossy_compression_enabled": True,
                                                  "image_direct_limit_bytes": 20000})
        self.assertEqual(code, 200)
        self.assertNotIn("image_analysis_mode", status)
        self.assertNotIn("image_isolation_enabled", status)
        self.assertTrue(status["image_lossy_compression_enabled"])
        self.assertEqual(status["image_direct_limit_bytes"], 20000)
        for invalid in (0, 1, "false", None):
            self.assertEqual(self.api("/api/settings", {"image_lossy_compression_enabled": invalid})[0], 400)
        for invalid in (0, True, -1, 52428801):
            self.assertEqual(self.api("/api/settings", {"image_direct_limit_bytes": invalid})[0], 400)
        for data in ({"image_isolation_enabled": True}, {"image_analysis_mode": "disabled"}):
            self.assertEqual(self.api("/api/settings", data)[0], 400)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse((self.server.data_dir / "image-tool.json").exists())

    def test_previews_not_written_when_recording_paused_or_packet_immediately_pruned(self):
        body = encode(tool_image_body())
        store = Store(Path(self.temp.name) / "no-records")
        previews = ImageComparisons(b"test", store)
        with patch.multiple(self.server, store=store, image_comparisons=previews):
            with patch.dict(self.server.settings, {"capture_enabled": False}):
                self.assertEqual(self.relay(body, "/responses")[0], 200)
            self.assertFalse(previews.disk.path.exists())
            store.configure_limits(1)
            self.assertEqual(self.relay(body, "/responses")[0], 200)
            self.assertFalse(previews.disk.path.exists())

    def test_animated_png_tool_output_reaches_upstream_and_keeps_the_full_original(self):
        original = animation()
        body = tool_image_body(custom=True)
        output = body["input"][-1]["output"]
        output[1]["image_url"] = "data:image/png;base64," + base64.b64encode(original).decode()
        for path in ("/responses", "/responses/compact"):
            with self.subTest(path=path):
                self.assertEqual(self.relay(encode(body), path)[0], 200)
                req = self.up.requests[-1]
                sent = json.loads(decode_body(req["body"], req["headers"].get("Content-Encoding", "identity")))
                result = sent["input"][-1]["output"]
                self.assertEqual(result[0], output[0])
                self.assertTrue(result[1]["image_url"].startswith("data:image/webp;base64,"))
                meta, _ = self.latest()
                normal, animated = meta["image_upload_images"]
                self.assertNotIn("animation_frame", normal)
                self.assertEqual(animated["animation_frame"], "first")
                self.assertEqual(self.server.image_comparisons.read(meta, 1, "before"), original)
                self.assertEqual(self.server.image_comparisons.read(meta, 1, "after"),
                                 base64.b64decode(result[1]["image_url"].split(",")[1]))
        self.assertEqual(self.api("/api/settings", {"image_compression_enabled": False})[0], 200)
        self.assertEqual(self.relay(encode(body), "/responses")[0], 200)
        req = self.up.requests[-1]
        self.assertEqual(decode_body(req["body"], req["headers"].get("Content-Encoding", "identity")), encode(body))

    def test_transparent_catalog_and_direct_tool_result_on_all_endpoints(self):
        for path in ("/responses", "/responses/compact"):
            body = tool_image_body()
            body["tools"] = [{"name": "view_image", "type": "function"}]
            original_text = '<image path="C:/Temp/codex-clipboard-example.png">'
            body["input"][2]["content"][0]["text"] = original_text
            before = len(self.up.requests)
            self.assertEqual(self.relay(encode(body), path, {LEGACY_IMAGE_WORKER_HEADER:"old"})[0], 200)
            self.assertEqual(len(self.up.requests), before + 1)
            req = self.up.requests[-1]
            self.assertNotIn(LEGACY_IMAGE_WORKER_HEADER, req["headers"])
            value = json.loads(decode_body(req["body"], req["headers"].get("Content-Encoding", "identity")))
            self.assertEqual(value["tools"], body["tools"])
            self.assertEqual(value["input"][2]["content"][0]["text"], original_text)
            self.assertTrue(value["input"][2]["content"][1]["image_url"].startswith("data:image/webp;"))
            meta, _ = self.latest()
            self.assertNotIn("image_paths", meta)
            self.assertNotIn("image_path_rewrites", meta)
            self.assertTrue(value["input"][-1]["output"][1]["image_url"].startswith("data:image/webp;"))
            self.assertEqual(self.latest()[0]["image_direct_count"], 2)
            for index, (position, field) in enumerate(((2, "content"), (-1, "output"))):
                self.assertRegex(meta["image_upload_images"][index]["comparison_source"], r"^[0-9a-f]{32}$")
                for side, message in (("before", body), ("after", value)):
                    uri = message["input"][position][field][1]["image_url"]
                    data = self.server.image_comparisons.read(meta, index, side)
                    self.assertTrue(data == base64.b64decode(uri.split(",")[1]))

    def test_changed_settings_only_affect_new_attachments_until_next_checkpoint(self):
        from tests.test_image_upload import image_uri
        body = request_body()
        attachment = body["input"][-1]
        attachment["content"][-1]["image_url"] = image_uri()
        self.server.settings["packet_size_protection_enabled"] = False

        def send():
            self.assertEqual(self.relay(encode(body), headers={"session_id": "old-and-new"})[0], 200)
            req = self.up.requests[-1]
            sent = json.loads(decode_body(req["body"], req["headers"].get("Content-Encoding", "identity")))
            info = self.latest()[0]["image_upload_images"]
            return [msg["content"][-1]["image_url"] for msg in sent["input"][2:]], info

        self.assertEqual(self.api("/api/settings", {"webp_level": 0, "image_lossy_compression_enabled": False})[0], 200)
        first, _ = send()
        self.assertEqual(self.api("/api/settings", {"webp_level": 3, "image_lossy_compression_enabled": True,
                                                    "image_direct_limit_bytes": 25_000})[0], 200)
        body["input"].append(attachment)
        mixed, info = send()
        self.assertEqual([p["webp_level"] for p in info], [0, 3])
        self.assertTrue(info[0]["cached"] and info[0]["lossless"])
        self.assertFalse(info[1]["lossless"])
        self.assertTrue(mixed[0] == first[0] and mixed[1] != first[0])
        body["input"][1]["encrypted_content"] = "adopted-next-window"
        rebuilt, info = send()
        self.assertEqual([p["webp_level"] for p in info], [3, 3])
        self.assertTrue(rebuilt == [mixed[1], mixed[1]])

    def test_switching_modes_reuses_only_matching_webp_and_keeps_request_compression(self):
        from tests.test_image_upload import image_uri
        body = request_body()
        body["input"][-1]["content"][-1]["image_url"] = image_uri()
        raw = encode(body)
        initial = len(self.up.requests)
        enabled_sizes = {}
        for enabled, cached in ((False, False), (True, False), (False, True), (True, True)):
            opts = {"image_lossy_compression_enabled": enabled}
            if enabled:
                opts["image_direct_limit_bytes"] = 35_000
            self.assertEqual(self.api("/api/settings", opts)[0], 200)
            # A first attachment in another session uses the current settings.
            # Drop the hot set between requests to exercise recorded WebP reuse.
            with patch.dict(self.server.settings, {"auto_detect_providers": True}), \
                    patch.object(self.server, "direct_images", DirectImages(self.server.image_comparisons)):
                self.assertEqual(self.relay(raw, headers={"session_id": f"mode-{enabled}-{cached}"})[0], 200)
            meta, _ = self.latest()
            self.assertEqual(meta["transport_zstd_level"], self.server.settings["zstd_level"])
            image = meta["image_upload_images"][0]
            self.assertEqual(image["lossless"], not enabled)
            self.assertEqual("palette_colors" in image, enabled)
            self.assertNotIn("quality", image)
            self.assertIs(image.get("cached", False), cached)
            self.assertEqual(image["bytes"], enabled_sizes.setdefault(enabled, image["bytes"]))
            if enabled:
                self.assertLessEqual(image["bytes"], 35_000)
            else:
                self.assertGreater(image["bytes"], 120_000)
                self.assertEqual((image["width"], image["height"]), (900, 800))
        self.assertEqual(len(self.up.requests), initial + 4)

    def test_webp_above_target_is_forwarded_and_cached_across_mode_switches(self):
        before = len(self.up.requests)
        self.assertEqual(self.api("/api/settings", {"image_direct_limit_bytes": 1})[0], 200)
        raw = encode(request_body())
        for enabled in (True, False, True):
            code, status = self.api("/api/settings", {"image_lossy_compression_enabled": enabled})
            self.assertEqual(code, 200)
            self.assertEqual(status["image_direct_limit_bytes"], 1)
            self.assertEqual(self.relay(raw, headers={"session_id": f"oversized-{enabled}"})[0], 200)
            req = self.up.requests[-1]
            body = json.loads(decode_body(req["body"], req["headers"].get("Content-Encoding", "identity")))
            uri = body["input"][-1]["content"][-1]["image_url"]
            self.assertTrue(uri.startswith("data:image/webp;base64,"))
            meta, _ = self.latest()
            self.assertGreater(meta["image_direct_bytes"], 1)
            self.assertEqual(meta["image_upload_iterations"], 1)
        self.assertEqual(len(self.up.requests), before + 3)
        self.assertTrue(meta["image_upload_images"][0]["cached"])

    def test_unsupported_image_never_reaches_upstream(self):
        body = request_body()
        body["input"][-1]["content"][-1]["image_url"] = "data:image/png;base64,broken"
        before = len(self.up.requests)
        self.assertEqual(self.relay(encode(body))[0], 422)
        self.assertEqual(len(self.up.requests), before)

    def test_invalid_image_save_directory_preserves_settings_and_native_tool(self):
        existing_file = Path(self.temp.name) / "not-a-directory.txt"
        existing_file.write_text("keep", encoding="utf8")
        before = self.server.settings_path.read_bytes()
        config_before = self.config.read_bytes()
        original = self.server.image_cache
        for value in (None, 17, True, "relative-images", "bad\x00path", str(existing_file)):
            with self.subTest(value=value):
                code, _ = self.api("/api/settings", {"image_save_dir": value})
                self.assertEqual(code, 400)
                self.assertEqual(self.server.settings_path.read_bytes(), before)
                self.assertEqual(self.config.read_bytes(), config_before)
                self.assertIs(self.server.image_cache, original)
        self.assertEqual(existing_file.read_text(encoding="utf8"), "keep")

    def test_image_directory_permission_or_settings_failure_keeps_active_directory(self):
        original = self.server.image_cache
        before = self.server.settings_path.read_bytes()
        custom = Path(self.temp.name) / "new-image-folder"
        with patch("packet_inspector.image_cache.tempfile.TemporaryFile", side_effect=PermissionError):
            self.assertEqual(self.api("/api/settings", {"image_save_dir": str(custom)})[0], 400)
        with patch.object(self.server, "save_settings", side_effect=OSError("disk full")):
            self.assertEqual(self.api("/api/settings", {"image_save_dir": str(custom)})[0], 500)
        self.assertIs(self.server.image_cache, original)
        self.assertEqual(self.server.settings_path.read_bytes(), before)

    def test_http_image_tool_endpoint_is_retired(self):
        code, result = self.api("/mcp/image/retired", {"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        self.assertEqual(code, 404)
        self.assertEqual(result["error"], "image_tool_retired")

    def test_retired_http_image_tool_replies_to_fragmented_request_bodies(self):
        body = encode({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        for chunked in (False, True):
            with self.subTest(chunked=chunked):
                connection = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=5)
                try:
                    connection.putrequest("POST", "/mcp/image/retired")
                    if chunked:
                        connection.putheader("Transfer-Encoding", "chunked")
                        payload = f"{len(body):x}\r\n".encode() + body + b"\r\n0\r\n\r\n"
                    else:
                        connection.putheader("Content-Length", str(len(body)))
                        payload = body
                    connection.endheaders()
                    # Headers and body need not arrive in the same TCP packet.
                    for offset in range(0, len(payload), 16):
                        connection.send(payload[offset:offset + 16])
                        time.sleep(.01)
                    response = connection.getresponse()
                    self.assertEqual(response.status, 404)
                    self.assertEqual(json.loads(response.read())["error"], "image_tool_retired")
                finally:
                    connection.close()


if __name__ == "__main__":
    unittest.main()
