"""Choose size, palette and quality before a single WebP encode per chat image."""
import io
import math
import random
from dataclasses import dataclass

from PIL import Image, ImageChops

from .image_isolation import ImageIsolationFailure

DEFAULT_DIRECT_BYTES = 100_000
WEBP_MAX_SIDE = 16_383


@dataclass(frozen=True)
class _Plan:
    scale: float = 1.
    palette: Image.Image | None = None
    quality: int | None = None
    dark_text: bool | None = None


def _tiles(image, length, count=8):
    """Sample at native resolution, with fixed jitter to avoid hitting repeated grid lines."""
    rng = random.Random(871)
    result = Image.new(image.mode, (length * count,) * 2)
    for j in range(count):
        for i in range(count):
            y = round((image.height - length) * (j + rng.uniform(.1, .9)) / count)
            x = round((image.width - length) * (i + rng.uniform(.1, .9)) / count)
            result.paste(image.crop((x, y, x + length, y + length)), (i * length, j * length))
    return result


def _edges(gray, tile):
    # Omit gradients across the artificial tile boundaries.
    mask = Image.new("L", gray.size)
    mask.putdata(([0] + [255] * (tile - 1)) * (gray.width // tile) * gray.height)
    dx = ImageChops.difference(gray, ImageChops.offset(gray, 1, 0)).histogram(mask)
    dy = ImageChops.difference(gray, ImageChops.offset(gray, 0, 1)).histogram(mask.transpose(Image.Transpose.TRANSPOSE))
    return [a + b for a, b in zip(dx, dy)]


def _alpha_cost(sample):
    """WebP preserves the alpha plane even when the RGB channels are lossy."""
    if "A" not in sample.getbands():
        return 0.
    alpha = sample.getchannel("A")
    entropy = alpha.entropy()
    if not entropy:
        return 0.
    edges = _edges(alpha, 16)
    changes = 1 - edges[0] / sum(edges)
    # Resampling a hard mask creates partially transparent pixels along its
    # edges. The original two-color entropy would underestimate their cost.
    return min(1.12, .025 + max(1.3 * changes, 3 * math.sqrt(changes) / max(1., entropy)))


def _plan(item, limit):
    im = item.image
    # Reserve container overhead. All rate estimates below are in bytes per pixel.
    room = max(1, limit - 200)
    budget = room / (im.width * im.height)
    if budget >= len(im.getbands()) * 1.05 or (item.format == "PNG" and item.original_bytes < room * .84):
        return _Plan()
    if min(im.size) < 16:
        return _Plan(scale=min(1., math.sqrt(budget / 4.5)))

    sample = _tiles(im, 16)
    alpha = _alpha_cost(sample)
    rgb = sample.convert("RGB")
    pixels = rgb.width * rgb.height
    colors = rgb.getcolors(pixels)
    peak, background = max(colors)
    peak /= pixels
    edges = _edges(rgb.convert("L"), 16)
    total = sum(edges)
    weak = sum(edges[1:8]) / total
    strong = sum(edges[24:]) / total
    # For photographs and textures, estimate how much detail survives downsampling.
    if item.format == "JPEG" or (len(colors) > 500 and peak < .22 and (weak + strong > .28 or len(colors) > 2500)):
        tile = min(48, *im.size) // 2 * 2
        fine = _edges(_tiles(im, tile).convert("L").reduce(2), tile // 2)
        cost = .09 + .34 * sum(fine[5:]) / sum(fine) + .5 * strong + alpha
        ratio = budget / cost
        quality = max(46, min(88, round(64 + 6 * math.log2(ratio))))
        return _Plan(scale=min(1., ratio ** (.47 if strong > .57 else .56)), quality=quality)

    def indexed(count, scale=1.):
        # Pick representative colors before resizing so anti-aliased text does
        # not crowd out less common highlights and diagram colors.
        palette = rgb.quantize(colors=count, method=Image.Quantize.MAXCOVERAGE)
        return _Plan(scale=scale, palette=palette)

    # Text and diagrams benefit from retaining their resolution. Allocate the
    # available bytes to pixels distinct from the dominant background first.
    # A small region with high detail can fall between tiles. Its contribution
    # to the source file still sets a floor on the estimated foreground area.
    source_density = item.original_bytes / (im.width * im.height * len(im.getbands()))
    density = max(.03, 1 - peak, strong, min(1., source_density))
    available = (budget - alpha) / density
    if len(colors) <= 4 and available > .31:
        return _Plan()
    for minimum, count in ((1.1, 64), (.73, 16), (.48, 8)):
        if available > minimum:
            return indexed(count)
    if alpha or peak < .46 or weak > .1:
        return indexed(8, min(1., math.sqrt(budget / (.54 * density + alpha))))
    if available >= .325:
        return indexed(4)
    if all(r == g == b for _, (r, g, b) in colors):
        return _Plan(scale=min(1., (budget / (.019 + .22 * density)) ** .61), dark_text=background[0] >= 128)
    return indexed(4, min(1., (budget / (.023 + .32 * density)) ** .61))


def _encode(im, plan):
    scale = min(plan.scale, WEBP_MAX_SIDE / max(im.size))
    size = tuple(max(1, round(v * scale)) for v in im.size)
    out = im if size == im.size else im.resize(size, Image.Resampling.LANCZOS, reducing_gap=2.)
    if plan.palette is not None or plan.dark_text is not None:
        alpha = out.getchannel("A") if out.mode == "RGBA" else None
        if plan.dark_text is not None:
            # Preserve thin strokes as monochrome text gets smaller.
            mid = round(226 - 75 * scale) if plan.dark_text else round(36 + 80 * scale)
            out = out.convert("L").point([0] * mid + [255] * (256 - mid)).convert("RGB")
        else:
            rgb = out if alpha is None else out.convert("RGB")
            out = rgb.quantize(palette=plan.palette, dither=Image.Dither.NONE).convert("RGB")
        if alpha is not None:
            out.putalpha(alpha)
    buf = io.BytesIO()
    method = 0 if plan.quality else 2 if plan.palette is not None else 4
    out.save(buf, format="WEBP", lossless=plan.quality is None, exact=plan.palette is None,
             quality=plan.quality or 75, method=method)
    return buf.getvalue(), size


def compress(item, limit=None):
    """Limit WebP bytes before Base64 and HTTP encoding. Never retry the encoder."""
    if limit is None:
        if max(item.image.size) > WEBP_MAX_SIDE:
            raise ImageIsolationFailure("image_dimensions_exceeded",
                "图片边长超过 WebP 上限，请缩小图片或开启图片有损压缩。原请求未发送。", 413)
        plan = _Plan()
    elif type(limit) is not int or limit <= 0:
        raise ValueError("invalid image size limit")
    else:
        plan = _plan(item, limit)
    payload, size = _encode(item.image, plan)
    if limit is not None and len(payload) > limit:
        raise ImageIsolationFailure("image_target_exceeded",
            f"图片压缩后为 {len(payload):,} 字节，超过单图大小上限 {limit:,} 字节。请调高上限。原请求未发送。", 413)
    return payload, size, 1
