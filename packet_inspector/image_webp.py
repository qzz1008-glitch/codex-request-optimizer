"""Lossless WebP with optional libimagequant palette reduction for inline images."""
import io
import math

from PIL import Image, ImageChops
from imagequant import quantize_raw_rgba_bytes

from .image_cache import ImagePreparationError

DEFAULT_DIRECT_BYTES = 50_000
DEFAULT_WEBP_LEVEL = 3
WEBP_LEVELS = range(7)
WEBP_MAX_SIDE = 16_383
_WEBP_HEADER_BYTES = 25  # RIFF, VP8L chunk header and dimensions.
_MIN_PALETTE_COLORS = 6


def _dimensions(image, scale):
    return tuple(max(1, round(side * scale)) for side in image.size)


def _differences(channel, operation):
    """Compare neighboring pixels in both directions, excluding wrapped edges."""
    width, height = channel.size
    for dx, dy in ((1, 0), (0, 1)):
        if width > dx and height > dy:
            yield operation(channel.crop((dx, dy, width, height)),
                            channel.crop((0, 0, width - dx, height - dy)))


def _palette_settings(image, length, limit):
    """Estimate a palette and resolution without trial quantization or encoding."""
    pixels = image.width * image.height
    budget = (limit - _WEBP_HEADER_BYTES) / pixels
    # Preserve the alpha channel independently of palette reduction. Smooth
    # transparency ramps have low residual entropy even with many alpha values.
    alpha = 0.0
    if "A" in image.getbands():
        deltas = _differences(image.getchannel("A"), ImageChops.subtract_modulo)
        alpha = min((diff.entropy() for diff in deltas), default=0.0) / 8

    counts = (diff.histogram() for diff in _differences(image.convert("L"), ImageChops.difference))
    edges = [sum(bins) for bins in zip(*counts)]
    pairs = max(1, sum(edges))
    # Empirical VP8L estimate for screenshots and photos. Flat runs cost
    # little, so estimate the cost of a palette bit per pixel from
    # the frequency of fine and more pronounced luminance changes. Use the
    # actual lossless density as a floor for texture with little contrast.
    fine, detail = sum(edges[1:]) / pairs, sum(edges[4:]) / pairs
    density = length / pixels
    changes = 0.006 * fine + 0.085 * detail
    bit_cost = min(1 / 8, max(changes + 0.25 * detail ** 2, 0.032 * density))
    bits = (budget - alpha) / bit_cost
    if bits >= 2.1:
        # Leave room for the palette and avoid near-monochrome screenshots.
        colors = round(min(64 * limit / length, 2 ** min(6, 0.9 * bits)))
        return image.size, max(_MIN_PALETTE_COLORS, colors)

    # After resizing, new intermediate colors break up runs of flat pixels.
    # Allow up to three bits per pixel for the eight remaining palette entries.
    cost = min(3 / 8, 9 * max(changes, 0.016 * density)) + 1.2 * alpha
    return _dimensions(image, min(1.0, math.sqrt(0.92 * budget / cost))), 8


def _retry_settings(image, dimensions, colors, length, limit):
    """Use the measured palette WebP size to budget the final attempt."""
    ratio = (limit - _WEBP_HEADER_BYTES) / (length - _WEBP_HEADER_BYTES)
    if dimensions == image.size and colors > _MIN_PALETTE_COLORS:
        # Palette savings are sublinear: runs and edges still cost bits. Use
        # an empirical power law and spend the available budget on resolution.
        exponent = 0.8
        reduced = max(_MIN_PALETTE_COLORS, int(colors * ratio ** (1 / exponent)))
        ratio *= (colors / reduced) ** exponent
        colors = reduced
        if ratio >= 1:
            return dimensions, colors

    # Already resized or out of palette headroom. Scale area from the measured
    # attempt, allowing for new edges introduced by resampling.
    scale = max(dimensions) / max(image.size) * math.sqrt(0.95 * ratio)
    return _dimensions(image, scale), colors


def _quantize(image, colors):
    # Use the raw API to avoid allocating a Python list of all RGBA components.
    rgba = image if image.mode == "RGBA" else image.convert("RGBA")
    indices, palette = quantize_raw_rgba_bytes(
        rgba.tobytes(), *image.size, max_colors=colors, dithering_level=0.0)
    with Image.frombytes("P", image.size, indices) as indexed:
        indexed.putpalette(palette, rawmode="RGBA")
        result = indexed.convert("RGB")
    if "A" in image.getbands():
        result.putalpha(image.getchannel("A"))
    return result


def _encode(image, size, level, colors=None):
    if image.size != size:
        image = image.resize(size, Image.Resampling.HAMMING, reducing_gap=2.0)
    if colors is not None:
        image = _quantize(image, colors)
    buf = io.BytesIO()
    image.save(buf, format="WEBP", lossless=True, exact=True, method=level, quality=75)
    return buf.getvalue()


def compress(item, limit=None, *, level=DEFAULT_WEBP_LEVEL, details=None):
    """Prefer lossless WebP. The single-image byte target is advisory."""
    if type(level) is not int or level not in WEBP_LEVELS:
        raise ValueError("invalid WebP level")
    if limit is not None and (type(limit) is not int or limit <= 0):
        raise ValueError("invalid image size limit")

    image = item.image
    size = image.size
    if max(size) > WEBP_MAX_SIDE:
        if limit is None:
            raise ImagePreparationError("image_dimensions_exceeded",
                "图片边长超过 WebP 上限，请缩小图片或开启图片有损压缩。原请求未发送。", 413)
        size = _dimensions(image, WEBP_MAX_SIDE / max(size))

    best = _encode(image, size, level)
    if limit is None or len(best) <= limit or limit <= _WEBP_HEADER_BYTES:
        return best, size, 1

    dimensions, colors = _palette_settings(image, len(best), limit)
    if max(dimensions) > WEBP_MAX_SIDE:
        dimensions = size
    best_size, best_colors = size, None
    for attempt in (2, 3):
        candidate = _encode(image, dimensions, level, colors)
        if len(candidate) < len(best):
            best, best_size, best_colors = candidate, dimensions, colors
        if len(best) <= limit or attempt == 3:
            break
        retry = _retry_settings(image, dimensions, colors, len(candidate), limit)
        if retry == (dimensions, colors):
            break
        dimensions, colors = retry
    if details is not None and best_colors is not None:
        details["palette_colors"] = best_colors
    return best, best_size, attempt
