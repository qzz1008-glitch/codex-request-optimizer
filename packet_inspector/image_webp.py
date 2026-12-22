"""Estimate WebP settings from image samples and refine the size when needed."""
import io
import math
import random
from dataclasses import dataclass, replace

from PIL import Image, ImageChops

from . import image_colors, image_texture
from .image_cache import ImagePreparationError

DEFAULT_DIRECT_BYTES = 50_000
DEFAULT_WEBP_LEVEL = 3
WEBP_LEVELS = range(7)
WEBP_MAX_SIDE = 16_383
_CONTAINER_ALLOWANCE = 200


@dataclass(frozen=True)
class _Plan:
    scale: float = 1.
    palette: Image.Image | None = None
    quality: int | None = None
    dark_text: bool | None = None
    level: int = DEFAULT_WEBP_LEVEL
    accents: tuple[tuple[int, int, int], ...] = ()
    ramps: tuple[image_texture.Ramp, ...] = ()
    grain: tuple[int, int] | None = None
    preserve_strokes: bool = False

    def parameters(self):
        if self.grain:
            return {"denoised": True}
        if self.quality is not None:
            return {"quality": self.quality}
        if self.palette is not None:
            colors = self.palette.getpalette()
            swatches = set(zip(colors[::3], colors[1::3], colors[2::3]))
            swatches.update(ramp.shade for ramp in self.ramps)
            if self.preserve_strokes:
                swatches.update((v,) * 3 for v in image_texture.STROKE_SHADES)
            return {"palette_colors": len(swatches)}
        if self.dark_text is not None:
            return {"bilevel": True}
        return {}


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


def _edges(image, tile, step=1):
    # Omit gradients across the artificial tile boundaries.
    mask = Image.new("L", image.size)
    mask.putdata(([0] * step + [255] * (tile - step)) * (image.width // tile) * image.height)
    dx = ImageChops.difference(image, ImageChops.offset(image, step, 0)).histogram(mask)
    dy = ImageChops.difference(image, ImageChops.offset(image, 0, step)).histogram(mask.transpose(Image.Transpose.TRANSPOSE))
    return [a + b for a, b in zip(dx, dy)]


def _change_rate(indexed, step=1):
    # Palette indices have no ordering, so only equality matters.
    transitions = _edges(indexed, 16, step)
    return 1 - transitions[0] / sum(transitions)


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


def _plan(item, limit, *, accents=None, ramps=None, allow_denoise=True):
    im = item.image
    # Reserve container overhead. All rate estimates below are in bytes per pixel.
    room = max(1, limit - _CONTAINER_ALLOWANCE)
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

    # Look for recurring grain before quantization. Otherwise one palette
    # boundary can turn tiny gray fluctuations into apparent high detail.
    if (allow_denoise and im.mode == "RGB" and max(im.size) <= WEBP_MAX_SIDE
            and weak > .08 and strong < .08 and len(colors) <= 256):
        band = image_texture.grain_band(im, rgb, 16)
        if band is not None:
            return _Plan(grain=band)

    # Count local transitions after reducing the sample to a representative
    # palette. A second solid panel costs very little regardless of its area.
    palette16 = rgb.quantize(colors=16, method=Image.Quantize.MAXCOVERAGE)
    preview = rgb.quantize(palette=palette16, dither=Image.Dither.NONE)

    def indexed(count, scale=1.):
        # Pick representative colors before resizing so anti-aliased text does
        # not crowd out less common highlights and diagram colors.
        # With a tight budget reserve part of the palette for small accents.
        coarse = smooth and count <= 16
        extra = max(1, count // 5) if coarse else 16
        if coarse:
            count -= extra
        palette = palette16 if count == 16 else rgb.quantize(colors=count, method=Image.Quantize.MAXCOVERAGE)
        colors = image_colors.accents(im) if accents is None else accents
        palette = image_colors.enrich(palette, colors, extra)
        patches = ()
        if coarse:
            patches = image_texture.measure(im) if ramps is None else ramps
        # When accents take up a scarce palette, preserve gray anti-aliasing
        # locally without spending those levels on the entire background.
        return _Plan(scale=scale, palette=palette, accents=colors, ramps=patches,
                     preserve_strokes=coarse and scale == 1. and bool(colors))

    # Keep a margin for photo inserts and details between tiles, but don't
    # charge the full source size for variations the palette removes.
    source_density = item.original_bytes / (im.width * im.height * len(im.getbands()))
    detail = min(1 - peak, _change_rate(preview))
    density = max(.03, detail, strong, .5 * len(colors) / pixels, min(.12, .5 * source_density))
    # Small changes in smooth regions contribute to PNG size but can
    # largely vanish after indexing. Estimate their cost from the sample.
    smooth = weak > max(.08, 3 * detail) and strong < .08 and not alpha
    if smooth:
        density = max(.024, detail, strong, .5 * len(colors) / pixels)
    available = (budget - alpha) / density
    if len(colors) <= 4 and available > .31:
        return _Plan()
    for minimum, count in ((.80, 64), (.56, 16), (.48, 12 if smooth else 8)):
        if available > minimum:
            return indexed(count)
    if alpha or peak < .46 or weak > .1:
        # After downsampling, neighbours can span several source pixels.
        # Account for the denser edges of grids and multi-colour patterns.
        scale = math.sqrt(budget / (.54 * density + alpha))
        step = min(4, math.ceil(1 / scale))
        density = max(density, _change_rate(preview, step))
        return indexed(8, min(1., math.sqrt(budget / (.54 * density + alpha))))
    if available >= .325:
        return indexed(4)
    if all(r == g == b for _, (r, g, b) in colors):
        return _Plan(scale=min(1., (budget / (.019 + .22 * density)) ** .61), dark_text=background[0] >= 128)
    return indexed(4, min(1., (budget / (.023 + .32 * density)) ** .61))


def _dimensions(im, scale):
    return tuple(max(1, round(v * scale)) for v in im.size)


def _encode(im, plan):
    size = _dimensions(im, plan.scale)
    out = im if size == im.size else im.resize(size, Image.Resampling.LANCZOS, reducing_gap=2.)
    if plan.grain:
        out = image_texture.denoise(out, plan.grain)
    if plan.palette is not None or plan.dark_text is not None:
        alpha = out.getchannel("A") if out.mode == "RGBA" else None
        if plan.dark_text is not None:
            # Preserve thin strokes as monochrome text gets smaller.
            mid = round(226 - 75 * plan.scale) if plan.dark_text else round(36 + 80 * plan.scale)
            out = out.convert("L").point([0] * mid + [255] * (256 - mid)).convert("RGB")
        else:
            rgb = out if alpha is None else out.convert("RGB")
            out = image_colors.quantize(rgb, plan.palette, preserve_strokes=plan.preserve_strokes)
            if plan.ramps:
                image_texture.simplify(out, im.size, plan.palette, plan.ramps)
        if alpha is not None:
            out.putalpha(alpha)
    buf = io.BytesIO()
    out.save(buf, format="WEBP", lossless=plan.quality is None, exact=plan.palette is None,
             quality=plan.quality or 75, method=plan.level)
    return buf.getvalue(), size


def _refine(item, plan, length, limit, maximum):
    """Spend measured spare bytes on resolution first, then color or quality."""
    if plan.grain:
        if length <= limit * 1.05:
            return None
        return replace(_plan(item, limit, allow_denoise=False), level=plan.level)
    if length > limit * 1.05:
        retry = replace(plan, scale=plan.scale * (.90 * limit / length) ** .65)
    elif length < limit * .60:
        # Photographic detail also costs more per pixel at higher resolutions.
        exponent = 3 if plan.quality is not None else 2
        room = .85 * limit / length
        scale = min(maximum, plan.scale * room ** (1 / exponent))
        retry = replace(plan, scale=scale)
        if scale == maximum and plan.parameters():
            # Reuse the content model with at most twice the estimated budget.
            # The actual byte limit for accepting this second attempt never changes.
            remaining = room * (plan.scale / scale) ** exponent
            if remaining > 1:
                richer = _plan(item, round(limit * min(2., remaining)),
                               accents=plan.accents, ramps=plan.ramps, allow_denoise=False)
                retry = replace(richer, scale=scale, level=plan.level)
    else:
        return None
    if (_dimensions(item.image, retry.scale) == _dimensions(item.image, plan.scale)
            and retry.parameters() == plan.parameters()):
        return None
    return retry


def compress(item, limit=None, *, level=DEFAULT_WEBP_LEVEL, details=None):
    """Encode from the original pixels each time. The byte target is advisory."""
    if type(level) is not int or level not in WEBP_LEVELS:
        raise ValueError("invalid WebP level")
    im = item.image
    if limit is None:
        if max(im.size) > WEBP_MAX_SIDE:
            raise ImagePreparationError("image_dimensions_exceeded",
                "图片边长超过 WebP 上限，请缩小图片或开启图片有损压缩。原请求未发送。", 413)
    elif type(limit) is not int or limit <= 0:
        raise ValueError("invalid image size limit")

    plan = _Plan() if limit is None else _plan(item, limit)
    maximum = min(1., WEBP_MAX_SIDE / max(im.size))
    plan = replace(plan, scale=min(plan.scale, maximum), level=level)
    payload, size = _encode(im, plan)
    attempts = 1
    if limit is not None and limit > _CONTAINER_ALLOWANCE:
        retry = _refine(item, plan, len(payload), limit, maximum)
        if retry is not None:
            # Always re-encode from the original. Keep the first result when
            # restoring detail overshoots or shrinking fails to reduce size.
            candidate, dimensions = _encode(im, retry)
            attempts = 2
            if len(candidate) <= limit or len(candidate) < len(payload):
                payload, size, plan = candidate, dimensions, retry
    if details is not None:
        details.update(plan.parameters())
    return payload, size, attempts
