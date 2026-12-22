"""Budgeted image resizing, fixed zstd levels and relay integration."""
import base64
from functools import lru_cache
from io import BytesIO
import json
from pathlib import Path
import random
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
import zstandard

from packet_inspector.analyzer import decode_body
from packet_inspector.image_preview import ImageComparisons
from packet_inspector.image_routing import DirectImages
from packet_inspector.image_upload import optimize_image_request
from packet_inspector.server import InspectorServer
from packet_inspector.storage import Store
from packet_inspector.transport import DEFAULT_ZSTD_LEVEL, PreparedRequest, prepare_request_info
from tests import test_packet_inspector as fixtures

HEADERS = {"Content-Type":"application/json"}
PATH = "/images/edits"
BUDGET = 1_000_000


@lru_cache()
def image_uri(fmt="PNG", alpha=False, mask=False):
    if mask:
        image = Image.new("RGBA", (900, 800), (255, 255, 255, 0))
    else:
        image = Image.frombytes("RGB", (900, 800), random.Random(1030).randbytes(900*800*3))
        if alpha:
            image.putalpha(128)
    buffer = BytesIO()
    image.save(buffer, format=fmt, **({"quality":90} if fmt in {"JPEG", "WEBP"} else {}))
    image.close()
    return "data:image/"+fmt.lower()+";base64,"+base64.b64encode(buffer.getvalue()).decode("ascii")


def body(*, alpha=False, mask=False, fmt="PNG"):
    images = [{"image_url":image_uri(fmt, alpha)}]
    fields = {"images":images}
    if mask:
        fields["mask"] = {"image_url":image_uri(mask=True)}
    return b' { "quality" : "high", "size":"1536x1024", "prompt":"unchanged", '+json.dumps(fields,separators=(",", ":")).encode()[1:-1]+b' }\n'


def decoded_image(request_body, pointer="image"):
    value = json.loads(request_body)
    uri = value["images"][0]["image_url"] if pointer == "image" else value["mask"]["image_url"]
    return Image.open(BytesIO(base64.b64decode(uri.split(",",1)[1])))


class ImageUploadTests(unittest.TestCase):
    def resize(self, raw, level=6, headers=None, prepared=None, comparisons=None):
        headers = headers or HEADERS
        prepared = prepared or prepare_request_info(raw, headers, "POST", PATH, "zstd", level)
        return optimize_image_request(raw, headers, PATH, prepared, budget_bytes=BUDGET, zstd_level=level,
                                      comparisons=comparisons)

    def test_manual_level_stays_fixed_before_and_after_resizing(self):
        raw = body()
        for level in (1, 6, 16, 22):
            with self.subTest(level=level), patch("zstandard.ZstdCompressor", wraps=zstandard.ZstdCompressor) as compressor:
                result, metrics = self.resize(raw, level)
                self.assertTrue(metrics["image_upload_optimized"])
                self.assertLessEqual(metrics["image_upload_iterations"], 2)
                self.assertLessEqual(len(result.body), BUDGET)
                self.assertEqual(result.zstd_level, level)
                self.assertEqual({call.kwargs["level"] for call in compressor.call_args_list}, {level})
                decoded = decode_body(result.body, result.encoding)
                self.assertTrue(decoded.startswith(b' { "quality" : "high", "size":"1536x1024", "prompt":"unchanged", '))
                self.assertTrue(decoded.endswith(b' }\n'))
                with decoded_image(decoded) as resized:
                    self.assertLess(resized.width, 900)
                    self.assertLess(resized.height, 800)
                self.assertEqual(json.loads(raw)["prompt"], json.loads(decoded)["prompt"])

    def test_reference_resize_reuses_the_selected_transport_level(self):
        raw = body()
        with patch("zstandard.ZstdCompressor", wraps=zstandard.ZstdCompressor) as compressor:
            prepared = prepare_request_info(raw, HEADERS, "POST", PATH, "zstd", DEFAULT_ZSTD_LEVEL)
            result, metrics = self.resize(raw, prepared.zstd_level, prepared=prepared)
        self.assertEqual({call.kwargs["level"] for call in compressor.call_args_list}, {DEFAULT_ZSTD_LEVEL})
        self.assertEqual(result.zstd_level, DEFAULT_ZSTD_LEVEL)
        self.assertTrue(metrics["image_upload_optimized"])

    def test_transparency_and_mask_dimensions_are_preserved(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        raw, pairs = body(alpha=True, mask=True), ImageComparisons(b"test", Store(Path(folder.name)))
        batch = pairs.capture()
        result, metrics = self.resize(raw, comparisons=batch)
        batch.persist(metrics["image_upload_images"])
        self.assertTrue(metrics["image_upload_optimized"])
        self.assertLessEqual(len(result.body), BUDGET)
        decoded = decode_body(result.body, result.encoding)
        with decoded_image(decoded) as image, decoded_image(decoded, "mask") as mask:
            self.assertEqual(image.format, "PNG")
            self.assertEqual(mask.format, "PNG")
            self.assertEqual(image.size, mask.size)
            self.assertEqual(image.getchannel("A").getextrema(), (128, 128))
            self.assertEqual(mask.getchannel("A").getextrema(), (0, 0))
        self.assertTrue(metrics["image_upload_images"][-1]["mask"])
        for item in metrics["image_upload_images"]:
            self.assertRegex(item["comparison_source"], r"^[0-9a-f]{32}$")
        for side, data in (("before", raw), ("after", decoded)):
            content = json.loads(data)
            for index, part in enumerate((content["images"][0], content["mask"])):
                saved = pairs.read(metrics, index, side)
                self.assertTrue(saved == base64.b64decode(part["image_url"].split(",")[1]))

    def test_jpeg_and_webp_remain_valid_static_images(self):
        for fmt in ("JPEG", "WEBP"):
            with self.subTest(fmt=fmt):
                raw = body(fmt=fmt)
                # These fixtures can be just under 1 MB. A conservative fixed
                # budget exercises resizing without changing their image data.
                original = prepare_request_info(raw, HEADERS, "POST", PATH, "zstd", 6)
                result, metrics = optimize_image_request(raw, HEADERS, PATH, original, budget_bytes=500_000, zstd_level=6)
                self.assertTrue(metrics["image_upload_optimized"])
                self.assertLessEqual(len(result.body), 500_000)
                with decoded_image(decode_body(result.body, result.encoding)) as image:
                    self.assertEqual(image.format, fmt)

    def test_under_budget_does_not_open_images(self):
        raw = body()
        original = PreparedRequest(b"small request", "identity")
        with patch("packet_inspector.image_upload.read_image", side_effect=AssertionError("Must not read images")):
            result, metrics = self.resize(raw, prepared=original)
        self.assertIs(result, original)
        self.assertEqual(metrics, {})

    def test_native_image_is_sent_directly_with_a_custom_limit_without_changing_prompt(self):
        raw = json.dumps({"input": [{"role": "user", "content": [
            {"type": "input_text", "text": "Describe this image"},
            {"type": "input_image", "image_url": image_uri()},
        ]}]}).encode()
        target = 35_001
        images = DirectImages()
        changed, metrics = images.rewrite(raw, HEADERS, target)
        self.assertTrue(metrics["image_upload_optimized"])
        self.assertIn(metrics["image_upload_iterations"], (1, 2))
        part = metrics["image_upload_images"][0]
        self.assertEqual(metrics["image_upload_iterations"], part["iterations"])
        self.assertLessEqual(metrics["image_direct_bytes"], target)
        result = json.loads(changed)["input"][0]["content"]
        self.assertEqual(result[0]["text"], "Describe this image")
        self.assertEqual(result[1]["type"], "input_image")
        self.assertTrue(result[1]["image_url"].startswith("data:image/webp;base64,"))
        self.assertEqual(len(base64.b64decode(result[1]["image_url"].split(",")[1])), metrics["image_direct_bytes"])
        cached, reused = images.rewrite(raw, HEADERS, target)
        self.assertEqual(cached, changed)
        self.assertTrue(reused["image_upload_images"][0]["cached"])

    def test_invalid_animated_and_ambiguous_mask_inputs_are_not_modified(self):
        cases = [({"images":[{"image_url":"data:image/png;base64,AAAA"}]}, "invalid_image"),
                 ({"images":[{"image_url":"https://example.invalid/reference.png"}]}, "no_inline_images"),
                 ({"images":[{"image_url":image_uri()}],"mask":{"image_url":"https://example.invalid/mask.png"}}, "unsupported_image_reference"),
                 ({"images":[{"image_url":image_uri()}],"mask":{"image_url":image_uri()}}, "mask_alpha_missing")]
        frames = [Image.new("RGB", (30, 30), color) for color in ("red", "blue")]
        animated = BytesIO()
        frames[0].save(animated, format="GIF", save_all=True, append_images=frames[1:])
        for frame in frames:frame.close()
        cases.append(({"images":[{"image_url":"data:image/gif;base64,"+base64.b64encode(animated.getvalue()).decode("ascii")}]}, "animated_image"))
        original = PreparedRequest(b"x"*(BUDGET+1), "identity")
        for value, reason in cases:
            with self.subTest(reason=reason):
                result, metrics = self.resize(json.dumps(value).encode(), prepared=original)
                self.assertIs(result, original)
                self.assertFalse(metrics["image_upload_optimized"])
                self.assertEqual(metrics["image_upload_outcome"], reason)
                self.assertEqual(metrics["image_upload_iterations"], 0)

    def test_image_pixel_limit_is_checked_before_decoding_large_images(self):
        with patch("packet_inspector.image_upload.MAX_PIXELS", 100):
            result, metrics = self.resize(body())
        self.assertFalse(metrics["image_upload_optimized"])
        self.assertEqual(metrics["image_upload_outcome"], "image_pixel_limit")

    def test_multiple_images_and_an_already_compressed_ingress_keep_order_and_fields(self):
        value = json.loads(body(alpha=True))
        value["images"].append({"image_url":image_uri(), "detail":"high"})
        value["metadata"] = {"unchanged":[1,2,3]}
        raw = json.dumps(value).encode()
        ingress = zstandard.ZstdCompressor(level=1).compress(raw)
        headers = {**HEADERS,"Content-Encoding":"zstd"}
        result, metrics = self.resize(ingress, level=3, headers=headers)
        after = json.loads(decode_body(result.body, result.encoding))
        self.assertTrue(metrics["image_upload_optimized"])
        self.assertLessEqual(len(result.body), BUDGET)
        self.assertEqual(result.zstd_level, 3)
        self.assertEqual(after["metadata"],value["metadata"])
        self.assertEqual(after["images"][1]["detail"],"high")
        self.assertEqual([row["field"] for row in metrics["image_upload_images"]],["/images/0/image_url","/images/1/image_url"])
        with decoded_image(json.dumps(after).encode()) as first:
            self.assertIn("A",first.getbands())

    def test_ambiguous_mask_dimensions_do_not_modify_the_request(self):
        value = json.loads(body())
        mask = Image.new("RGBA",(32,32),(255,255,255,0))
        output = BytesIO()
        mask.save(output,format="PNG")
        mask.close()
        value["mask"] = {"image_url":"data:image/png;base64,"+base64.b64encode(output.getvalue()).decode("ascii")}
        raw = json.dumps(value).encode()
        original = prepare_request_info(raw,HEADERS,"POST",PATH,"zstd",6)
        result, metrics = self.resize(raw,prepared=original)
        self.assertIs(result,original)
        self.assertEqual(metrics["image_upload_outcome"],"mask_dimension_mismatch")

    def test_minimum_size_does_not_repeat_identical_resizes_or_claim_a_budget_success(self):
        image = Image.frombytes("RGB",(256,256),random.Random(1030).randbytes(256*256*3))
        output = BytesIO()
        image.save(output,format="PNG")
        image.close()
        uri = "data:image/png;base64,"+base64.b64encode(output.getvalue()).decode("ascii")
        raw = json.dumps({"images":[{"image_url":uri}],"prompt":"test"}).encode()
        original = prepare_request_info(raw,HEADERS,"POST",PATH,"zstd",6)
        result, metrics = optimize_image_request(raw,HEADERS,PATH,original,budget_bytes=100_000,zstd_level=6)
        self.assertEqual(metrics["image_upload_target_bytes"],80_000)
        self.assertEqual(metrics["image_upload_iterations"],1)
        self.assertEqual(metrics["image_upload_outcome"],"over_budget")
        self.assertGreater(len(result.body),100_000)

    def test_default_image_limit_respects_saved_switch_and_ignores_legacy_transport_options(self):
        for saved, expected in (({},True), ({"image_upload_optimization_enabled":True},True),
                                ({"image_zstd_level":12, "image_direct_limit_bytes":20_000},True),
                                ({"image_zstd_level":22,"zstd_level":11,"packet_size_protection_enabled":True,
                                  "auto_image_zstd_level_enabled":True},True),
                                ({"image_lossy_compression_enabled":False,"image_direct_limit_bytes":100_000},False),
                                ({"image_compression_enabled":False, "webp_level":0},True),
                                ({"webp_level":6, "image_lossy_compression_enabled":False},False),
                                ({"webp_level":True},True), ({"webp_level":22},True),
                                ({"image_lossy_compression_enabled":"true"},False),
                                ({"image_lossy_compression_enabled":True},True)):
            with self.subTest(saved=saved), tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                config = folder/"config.toml"
                config.write_text('model="test"',encoding="utf-8")
                data = folder/"data"
                data.mkdir()
                (data/"settings.json").write_text(json.dumps(saved),encoding="utf-8")
                with InspectorServer(("127.0.0.1",0),data,config,"http://127.0.0.1:9/v1") as server:
                    status = server.status()
                    persisted = json.loads(server.settings_path.read_text(encoding="utf-8"))
                    for record in (status, server.settings, persisted):
                        for name in ("auto_image_zstd_level", "image_zstd_level", "auto_image_zstd_level_enabled",
                                     "image_upload_optimization_enabled"):
                            self.assertNotIn(name, record)
                        self.assertIs(record["image_compression_enabled"], saved.get("image_compression_enabled", True))
                        level = saved.get("webp_level")
                        self.assertEqual(record["webp_level"], level if type(level) is int and level in (0, 6) else 3)
                        self.assertIs(record["image_lossy_compression_enabled"], expected)
                        self.assertEqual(record["image_direct_limit_bytes"], saved.get("image_direct_limit_bytes",50_000))
                        self.assertEqual(record["zstd_level"],saved.get("zstd_level",16))
                        self.assertEqual(record["packet_size_protection_enabled"],saved.get("packet_size_protection_enabled",False))


class ImageUploadRelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures.RelayTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        fixtures.RelayTests.tearDownClass.__func__(cls)

    relay = fixtures.RelayTests.relay
    latest = fixtures.RelayTests.latest
    api = fixtures.RelayTests.api

    def test_image_levels_and_size_protection_are_live_without_extra_inference_requests(self):
        self.assertNotIn("image_zstd_level", self.api("/api/status")[1])
        original_settings = self.server.settings_path.read_bytes()
        for invalid in (0,23,True,"6",None):
            self.assertEqual(self.api("/api/settings",{"zstd_level":invalid,"image_lossy_compression_enabled":True})[0],400)
            self.assertEqual(self.server.settings_path.read_bytes(),original_settings)
        with patch.dict(self.server.settings, {"auto_detect_providers":True,"packet_size_protection_enabled":False,
                        "zstd_enabled":True,"zstd_level":3}):
            raw = body(alpha=True)
            before = len(self.up.requests)
            self.assertEqual(self.relay(raw,path=PATH)[0],200)
            sent = self.up.requests[-1]
            self.assertEqual(decode_body(sent["body"],sent["headers"].get("Content-Encoding","identity")),raw)
            self.assertEqual(self.latest()[0]["transport_zstd_level"],3)
            self.assertNotIn("image_upload_optimized",self.latest()[0])
            self.assertEqual(self.api("/api/settings",{"packet_size_protection_enabled":True})[0],200)
            self.assertEqual(self.relay(raw,path=PATH,headers={"Digest":"sha-256=old-body"})[0],200)
            sent = self.up.requests[-1]
            self.assertNotIn("Digest",sent["headers"])
            self.assertEqual(len(self.up.requests),before+2)
            self.assertLessEqual(len(sent["body"]),BUDGET)
            meta,_ = self.latest()
            self.assertTrue(meta["image_upload_optimized"])
            source_id = meta["image_upload_images"][0]["comparison_source"]
            self.assertRegex(source_id, r"^[0-9a-f]{32}$")
            self.assertLessEqual(meta["image_upload_iterations"],2)
            self.assertEqual(meta["transport_zstd_level"],3)
            self.assertEqual(meta["relay_wire_bytes"],len(sent["body"]))
            self.assertEqual(meta["inline_image_bytes"],len(image_uri(alpha=True)))
            self.assertEqual(meta["transport_input_bytes"],len(decode_body(sent["body"],sent["headers"]["Content-Encoding"])))
            self.assertEqual(meta["transport_wire_bytes"],len(sent["body"]))
            self.assertNotIn("usage_override_applied",meta)
            self.assertNotIn("overflow_compaction_calls",meta)
            self.assertEqual(self.api("/api/settings",{"zstd_level":17})[0],200)
            original_wire = len(zstandard.ZstdCompressor(level=17).compress(raw))
            self.assertGreater(original_wire, BUDGET)
            errors = self.server.capture_errors
            with patch.object(self.server.image_comparisons.disk, "save", side_effect=sqlite3.OperationalError):
                self.assertEqual(self.relay(raw,path=PATH)[0],200)
            self.assertEqual(self.server.capture_errors, errors + 1)
            meta,_ = self.latest()
            image = meta["image_upload_images"][0]
            self.assertRegex(image["comparison_id"], r"^[0-9a-f]{32}$")
            self.assertEqual(image["comparison_source"], source_id)
            self.assertEqual(meta["image_upload_before_bytes"], original_wire)
            self.assertEqual(meta["transport_zstd_level"], 17)
            self.assertLessEqual(meta["transport_wire_bytes"], BUDGET)
            self.assertTrue(meta["image_upload_optimized"])
            self.assertEqual(self.server.settings["zstd_level"],17)
            self.assertEqual(self.api("/api/settings",{"packet_size_protection_enabled":False})[0],200)
            self.assertEqual(self.api("/api/settings",{"zstd_enabled":False,"packet_size_protection_enabled":True})[0],200)
            with patch("zstandard.ZstdCompressor", side_effect=AssertionError("zstd is disabled")) as compressor:
                self.assertEqual(self.relay(raw,path=PATH)[0],200)
                compressor.assert_not_called()
            meta,_ = self.latest()
            self.assertIsNone(meta["transport_zstd_level"])
            self.assertTrue(meta["image_upload_optimized"])
            self.assertEqual(meta["image_upload_before_bytes"], len(raw))
            self.assertEqual(meta["transport_content_encoding"], "identity")
            self.assertEqual(self.api("/api/settings",{"zstd_enabled":True,"packet_size_protection_enabled":False})[0],200)
            self.assertEqual(self.relay(raw,path=PATH)[0],200)
            sent = self.up.requests[-1]
            self.assertEqual(decode_body(sent["body"],sent["headers"].get("Content-Encoding","identity")),raw)
            self.assertEqual(self.latest()[0]["transport_zstd_level"],17)
            self.assertNotIn("image_upload_optimized",self.latest()[0])
            ordinary = json.dumps({"input":[{"role":"user","content":"ordinary request "*300}]}).encode()
            self.assertEqual(self.relay(ordinary,path="/responses")[0],200)
            self.assertEqual(self.latest()[0]["transport_zstd_level"],17)
            self.assertEqual(len(self.up.requests),before+6)


if __name__ == "__main__":
    unittest.main()
