"""Reproduce the WebP level table offline with synthetic PNG fixtures only.

Run python -m scripts.benchmark_webp from the repository root. No samples are saved.
The displayed averages were measured with Pillow 12.3.0 and libwebp 1.6.0.
"""
from io import BytesIO
import math
import random
from statistics import fmean, median
from time import perf_counter

from PIL import Image, ImageDraw, ImageFont

from packet_inspector.image_upload import InputImage
from packet_inspector.image_webp import WEBP_LEVELS, compress


RESOLUTIONS = ((1280, 720), (1920, 1080), (2560, 1440))
SAMPLES = 5


def code(size, rng):
    w, h = size
    image = Image.new("RGB", size, "#1e232e")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(16)
    tokens = ("input", "parse", "message", "result", "option", "client", "size", "limit", "profile", "request")
    for i, y in enumerate(range(14, h - 20, 23), 1):
        if rng.random() < .1:
            continue
        draw.text((14, y), f"{i:3}", "#8e9baf", font)
        x = 70 + 26 * rng.randrange(5)
        for _ in range(rng.randint(1, max(2, w // 186))):
            word = f"{rng.choice(tokens)} = {rng.choice(tokens)}({rng.randrange(3000)}) "
            draw.text((x, y), word, rng.choice(("#79bfda", "#deb6f7", "#dcdce2", "#9bd188")), font)
            x += round(draw.textlength(word, font)) + 8
    return image


def grid(size, rng):
    w, h = size
    image = Image.new("RGB", size, "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(15)
    for row, y in enumerate(range(0, h, 34)):
        if row % 2 == 0:
            draw.rectangle((0, y, w, y+33), fill="#f2f6fb")
        for x in range(0, w, 128):
            value = rng.uniform(-10, 90)
            draw.text((x+14, y+8), f"{value:.2f} %", "#ad3737" if value < 0 else "#25354c", font)
    return image


def chart(size, rng):
    w, h = size
    image = Image.new("RGB", size, "#fcfdff")
    draw = ImageDraw.Draw(image)
    for x in range(0, w, 80):
        draw.line((x, 0, x, h), "#dbe0eb")
    for y in range(0, h, 48):
        draw.line((0, y, w, y), "#dbe0eb")
    for i, color in enumerate(("#3177db", "#169572", "#e08a29", "#975ec0"), 1):
        phase = rng.random() * math.tau
        points = [(x, int(h*(i/5 + .10*math.sin(x/130 + phase))) + rng.randint(-24, 24))
                  for x in range(0, w, 6)]
        draw.line(points, color, width=3)
    return image


def texture(size, rng):
    w, h = (side // 12 for side in size)
    source = Image.frombytes("RGB", (w, h), rng.randbytes(w*h*3))
    return source.resize(size, Image.Resampling.BICUBIC)


def measure():
    kinds = (code, grid, chart, texture)
    savings = {level: {kind: [] for kind in kinds} for level in WEBP_LEVELS}
    timings = {level: [] for level in WEBP_LEVELS}
    for generate in kinds:
        for size in RESOLUTIONS:
            for seed in range(SAMPLES):
                with generate(size, random.Random(seed)) as source:
                    png = BytesIO()
                    source.save(png, format="PNG")
                    before = png.tell()
                    item = InputImage("", source, "PNG", before)
                    order = list(WEBP_LEVELS)
                    random.Random(seed + size[0]).shuffle(order)
                    for level in order:
                        start = perf_counter()
                        payload, dimensions, _ = compress(item, level=level)
                        elapsed = (perf_counter() - start) * 1000
                        savings[level][generate].append(100 * (1 - len(payload) / before))
                        timings[level].append(elapsed)
                        with Image.open(BytesIO(payload)) as decoded:
                            assert dimensions == size and decoded.convert("RGB").tobytes() == source.tobytes()
        print(generate.__name__, "measured", flush=True)
    print("level, " + ", ".join(kind.__name__ + " saved %" for kind in kinds) + ", median ms")
    for level in WEBP_LEVELS:
        rates = [round(fmean(savings[level][kind]), 2) for kind in kinds]
        print([level, *rates, round(median(timings[level]), 1)])


if __name__ == "__main__":
    measure()
