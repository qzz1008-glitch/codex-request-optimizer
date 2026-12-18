"""Select one WebP encoding from sampled detail and a per-image byte target."""
import io
import math
import random

from PIL import Image, ImageChops

from .image_isolation import ImageIsolationFailure

DEFAULT_DIRECT_BYTES = 100_000
WEBP_MAX_SIDE = 16_383


def _tiles(image, length, count, *, jitter=False):
    """Small grid of original pixels; never encode a probe image."""
    w, h = image.size
    length = min(length, w, h)
    rng = random.Random(871)
    result = Image.new("RGB", (length * count,) * 2)
    for j in range(count):
        for i in range(count):
            y = round((h - length) * (j + (rng.uniform(.1, .9) if jitter else .5)) / count)
            x = round((w - length) * (i + (rng.uniform(.1, .9) if jitter else .5)) / count)
            result.paste(image.crop((x, y, x + length, y + length)), (i * length, j * length))
    return result


def _edges(gray, tile):
    # Omit gradients across the artificial tile boundaries.
    mask = Image.new("L", gray.size)
    mask.putdata(([0] + [255] * (tile - 1)) * (gray.width // tile) * gray.height)
    dx = ImageChops.difference(gray, ImageChops.offset(gray, 1, 0)).histogram(mask)
    dy = ImageChops.difference(gray, ImageChops.offset(gray, 0, 1)).histogram(mask.transpose(Image.Transpose.TRANSPOSE))
    return [a + b for a, b in zip(dx, dy)]


def _plan(item, target):
    im = item.image
    source = item.original_bytes
    mp = im.width * im.height / 1_000_000
    if min(im.size) < 16 or source < target // 2:
        return "raw", 1.
    sample = _tiles(im, 16, 8)
    red, green, blue = sample.split()
    delta = ImageChops.subtract(ImageChops.lighter(ImageChops.lighter(red, green), blue),
                                ImageChops.darker(ImageChops.darker(red, green), blue))
    pixels = sample.width * sample.height
    gray = sum(delta.histogram()[:6]) / pixels
    n = len(sample.getcolors(pixels))
    y = sample.convert("L")
    hist = y.histogram()
    peak = max(hist) / pixels
    edges = _edges(y, 16)
    total = sum(edges)
    weak = sum(edges[1:8]) / total
    edge = sum(edges[24:]) / total
    if item.format == "JPEG" or (peak < .16 and weak > .22 and n > 500 and y.entropy() > 4.7):
        # Continuous-tone images. Predict the resolution first, then refine
        # quality from texture at the actual output resolution.
        tile = min(48, *im.size) // 2 * 2
        fine = _edges(_tiles(im, tile, 8, jitter=True).convert("L").reduce(2), tile // 2)
        pressure = .0034 + .105 * sum(fine[5:]) / sum(fine) + .33 * edge + .002 * min(1., n / 2000)
        ratio = target / (1_000_000 * mp * pressure)
        q = round(max(49, min(90, 75 + 10 * math.log2(ratio))))
        cost = 2 ** ((q - 75) / (15.5 if q > 75 else 38.))
        scale = min(1., .64 * (ratio / cost) ** (1 / (1.45 + .8 * weak)))
        scale *= min(1., (ratio / .27) ** .1) * min(1., (target / (mp * 6600)) ** .055)
        return "q" + str(q), scale
    if weak < .08 and peak > .45:
        dense = gray > .77 and edge > .11 and sum(edges[96:]) > total * .07
        ratio = target / (source * (.27 if dense else .53))
        if ratio >= (.82 if dense else .92):
            return "raw", 1.
        dark = sum(hist[:12]) > sum(hist[245:])
        if dense:
            trim = 1 - .055 * max(0., min(1., (11000 - target / mp) / 4200))
            return ("t111" if dark else "t145"), min(1., .69 * ratio ** (1 / 3) * trim)
        if ratio < .30:
            return ("dark" if dark else "light"), min(1., .36 * (target / (mp * 9700)) ** .70)
        return ("o16" if ratio > .83 else "o8" if ratio > .62 else "o4"), 1.
    # Favor palette reduction over shrinking UI screenshots.
    fraction = min(.83, .39 + .00007 * n + .70 * edge)
    if gray > .99 and n < 180:
        fraction = .14
    elif gray > .80 and n < 256:
        fraction = .20 + .15 * max(0., min(1., mp - 1))
    if target >= source * fraction:
        return "raw", 1.
    ratio = target / (1_000_000 * mp * (.009 + .46 * edge + .00002 * n))
    if ratio < .75:
        scale = 1. if n > 1800 or ratio > .42 else .91 * (ratio / .62) ** .64
        return ("o32" if n > 1800 or ratio > .52 else "o16"), scale
    if n > 1800:
        return ("u64" if ratio > 3.2 else "u32" if ratio > 1.45 else "o64"), 1.
    if (n < 250 and gray > .86 and ratio > 4) or (n > 250 and ratio > 1.7):
        return "u48", 1.
    return "o256", 1.


def _variance(values):
    mean = sum(values) / len(values)
    return max(0., sum(x * x for x in values) / len(values) - mean * mean)


def _quality(image, target, mp, initial):
    if min(image.size) < 16 or target >= mp * 22500:
        return initial
    # Fit log bytes per pixel from 4x4 luminance variance, color variation
    # and strong edges. The monotone piecewise fit can be inverted directly.
    sample = _tiles(image, 16, 16, jitter=True)
    gray = sample.convert("L")
    edges = _edges(gray, 16)
    strong = sum(edges[9:]) / sum(edges)
    active = energy = chroma = 0
    for y in range(0, 256, 16):
        for x in range(0, 256, 16):
            box = (x, y, x + 16, y + 16)
            color = sample.crop(box).tobytes()
            chroma += math.log1p(math.sqrt(_variance([color[i] - color[i + 2] for i in range(0, len(color), 6)])))
            data = gray.crop(box).tobytes()
            for row in range(0, 256, 64):
                for start in range(row, row + 16, 4):
                    v = _variance(data[start:start+4] + data[start+16:start+20] +
                                  data[start+32:start+36] + data[start+48:start+52])
                    active += v > 9
                    energy += math.log1p(v / 64)
    block = energy / 4096
    offset = (-2.57934 + .11524 * math.log(.04 + active / 4096) + 1.02507 * math.log(.045 + block)
              + .29621 * math.log(.12 + chroma / 256) - .29501 * math.log(.015 + strong))
    slope = .48074 + .09481 * math.log(.09 + block)
    aim = target * (1 - .09 * min(1., mp * 6000 / target))
    value = math.log(aim / (image.width * image.height)) - offset
    if value < -.33 * slope:
        z = (value - .26762 * .33) / (slope + .26762)
    elif value > .7 * slope:
        z = (value + .7 * .77583) / (slope + .77583)
    else:
        z = value / slope
    weight = min(1., (22500 - target / mp) / 10000)
    return round(initial + weight * (max(14, min(86, 49 + 35 * z)) - initial))


def _reduce(rgb, original, mode, scale):
    if mode in ("dark", "light"):
        gain = min(5., 1.28 / scale)
        lut = [min(255, round(i * gain)) if mode == "dark" else max(0, 255 - round((255 - i) * gain))
               for i in range(256)]
        palette = original.resize((384, 384), Image.Resampling.NEAREST).convert("RGB").quantize(
            colors=8, method=Image.Quantize.FASTOCTREE)
        return rgb.point(lut * 3).quantize(palette=palette, dither=Image.Dither.NONE).convert("RGB")
    level = int(mode[1:])
    if mode.startswith("o"):
        return rgb.quantize(colors=level, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE).convert("RGB")
    if mode.startswith("u"):
        return rgb.point([round(round(i * (level - 1) / 255) * 255 / (level - 1)) for i in range(256)] * 3)
    # Binarize near-neutral text only. Keep colored marks and indicators.
    r, g, b = rgb.split()
    neutral = ImageChops.lighter(ImageChops.difference(r, g), ImageChops.difference(g, b)).point([255] * 6 + [0] * 250)
    return Image.composite(rgb.convert("L").point([0] * level + [255] * (256 - level)).convert("RGB"), rgb, neutral)


def _encode(im, mode, scale, target, *, first):
    size = tuple(max(1, min(WEBP_MAX_SIDE, round(v * scale))) for v in im.size)
    out = im if size == im.size else im.resize(size, Image.Resampling.LANCZOS, reducing_gap=2.)
    lossy = mode.startswith("q")
    if lossy:
        q = int(mode[1:])
        if first:
            q = _quality(out, target, im.width * im.height / 1_000_000, q)
            mode = "q" + str(q)
    elif mode != "raw":
        alpha = out.getchannel("A") if out.mode == "RGBA" else None
        out = _reduce(out if alpha is None else out.convert("RGB"), im, mode, scale)
        if alpha is not None:
            out.putalpha(alpha)
    buf = io.BytesIO()
    out.save(buf, format="WEBP", lossless=not lossy, exact=target is None, quality=q if lossy else 75,
             method=0 if lossy else 4 if mode == "raw" or mode.startswith("t") else 2)
    return buf.getvalue(), size, mode


def compress(item, target=None):
    """None means lossless only. A target limits WebP bytes before Base64 and HTTP encoding."""
    if target is None:
        if max(item.image.size) > WEBP_MAX_SIDE:
            raise ImageIsolationFailure("image_dimensions_exceeded",
                "图片边长超过 WebP 上限，请缩小图片或开启图片有损压缩。原请求未发送。", 413)
        payload, size, _ = _encode(item.image, "raw", 1., None, first=True)
        return payload, size, 1
    if type(target) is not int or target <= 0:
        raise ValueError("invalid image target")
    limit = target * 6 // 5
    mode, scale = _plan(item, target)
    scale = min(scale, WEBP_MAX_SIDE / max(item.image.size))
    payload, size, mode = _encode(item.image, mode, scale, target, first=True)
    count = 1
    if len(payload) > limit:
        ratio = target / len(payload)
        if mode.startswith("q") and int(mode[1:]) > 45 and ratio > .5:
            q = int(mode[1:])
            mode = "q" + str(max(20, q - math.ceil((18 if q >= 78 else 30) * math.log(1 / ratio))))
            scale *= ratio ** .25
        else:
            if mode == "raw" or mode.startswith("u"):
                mode = "o128"
            scale *= ratio ** (.50 if mode.startswith("t") else .76 if mode.startswith("q") else .84)
        payload, size, _ = _encode(item.image, mode, scale, target, first=False)
        count = 2
    if not 0 < len(payload) <= limit:
        raise ImageIsolationFailure("image_target_exceeded",
            f"单张图片仍超过 {limit:,} 字节（目标的 120%），请调高图片目标大小。原请求未发送。", 413)
    return payload, size, count
