"""Separate background grain, smooth ramps and small strokes in screenshots."""
import re
from collections import Counter
from dataclasses import dataclass

from PIL import Image, ImageChops, ImageDraw, ImageFilter

# Evenly spaced neutral tones preserve anti-aliasing in a small color palette.
STROKE_SHADES = tuple(round(i * 255 / 6) for i in range(7))


@dataclass(frozen=True)
class _Slope:
    line: int
    start: int
    depth: int
    base: tuple[int, int, int]
    change: int
    noisy: bool


def _slope(row, start, step, room):
    """Measure signed contrast, noise, and falloff out to the local plateau."""
    if room < 12:
        return None
    first = row[start]
    delta = row[start + step * 10] - first
    if abs(delta) < (5 if first < 60 else 9):
        return None
    sign = 1 if delta > 0 else -1
    peak = depth = previous = reversals = 0
    for d in range(1, min(room, 96)):
        value = (row[start + step * d] - first) * sign
        if abs(value - previous) > 7 or value < peak - 4:
            # A thin stroke can cross an otherwise smooth ramp.
            if d + 1 < room and abs((row[start + step * (d + 1)] - first) * sign - previous) <= 5:
                continue
            break
        reversals += max(0, previous - value)
        if value > peak + 1:
            peak, depth = value, d
        if d - depth >= 7:
            break
        previous = value
    if depth < 6 or reversals > depth * .65 or not (6 if first < 60 else 11) <= peak <= 96:
        return None
    middle = (row[start + step * (depth // 2)] - first) * sign
    # Smooth, nearly linear gradients and strongly textured regions carry detail.
    if middle > peak or middle < (.44 if reversals else .54) * peak:
        return None
    return depth, sign * peak, bool(reversals)


def _samples(image, across, stride):
    # Follow the change at native precision. Sample adjacent profiles sparsely.
    width, height = image.size if across else image.size[::-1]
    count = height // stride
    scan = image.resize((width, count) if across else (count, width), Image.Resampling.NEAREST)
    if not across:
        scan = scan.transpose(Image.Transpose.TRANSPOSE)
    gray = scan.convert("L")
    jumps = ImageChops.difference(gray, ImageChops.offset(gray, 1, 0))
    transitions = jumps.tobytes()
    luma = gray.tobytes()
    for i in range(count):
        row = luma[i * width:(i + 1) * width]
        line = int((i + .5) * height / count)
        for run in re.finditer(rb'[\x00-\x07]{10,}', transitions[i * width:(i + 1) * width]):
            left, right = max(0, run.start() - 1), run.end()
            for start, step in ((left, 1), (right - 1, -1)):
                info = _slope(row, start, step, width - start if step > 0 else start + 1)
                if not info:
                    continue
                depth, change, noisy = info
                first, mid, base = (scan.getpixel((start + step * d, i))[:3] for d in (0, depth // 2, depth))
                if max(base) - min(base) > 32 or max(mid) - min(mid) > 32:
                    continue
                if max(abs(b - a - change) for a, b in zip(first, base)) > 8:
                    continue
                yield _Slope(line, start, step * depth, base, change, noisy)


@dataclass(frozen=True)
class Ramp:
    area: tuple[int, int, int, int]
    mask: Image.Image
    base: tuple[int, int, int]
    shade: tuple[int, int, int]


def _clusters(image, across):
    # A smooth area may curve or run diagonally. Connect neighbouring
    # measurements with similar tone and direction, without assuming a shape.
    stride = max(5, ((image.height if across else image.width) + 255) // 256)
    max_gap = 6 * stride + 1
    active = []
    for s in _samples(image, across, stride):
        for group in active[:]:
            if s.line - group[-1].line > max_gap:
                active.remove(group)
                if len(group) >= 4:
                    yield group, stride
        for group in active:
            prev = group[-1]
            gap = s.line - prev.line
            if (gap > 0 and abs(s.start - prev.start) <= min(2 * stride, gap * 1.4)
                    and s.depth * prev.depth > 0 and s.change * prev.change > 0
                    and abs(sum(s.base) - sum(prev.base)) <= 36):
                group.append(s)
                break
        else:
            # Many unrelated transitions indicate fine texture.
            if len(active) >= 48:
                return
            active.append([s])
    for group in active:
        if len(group) >= 4:
            yield group, stride


def _ramp(image, group, stride, across, remaining):
    # Use a single tone only for the low-contrast tail. Keep a narrow hint
    # of the original contrast at the steeper end.
    middle = sorted(group, key=lambda s: s.change)[len(group) // 2]
    # Consistent, monotone gradients already encode cleanly.
    if abs(middle.change) < 15 or sum(s.noisy for s in group) < len(group) / 3:
        return None
    base = middle.base
    shade = tuple(max(0, min(255, v - round(middle.change * .32))) for v in base)
    sign = 1 if middle.depth > 0 else -1
    narrow = max(1, round(abs(middle.depth) / 8))
    starts, ends, inner = [], [], []
    for s in group:
        x = s.start + int(sign < 0)
        starts.append((x, s.line))
        ends.append((x + s.depth, s.line))
        inner.append((x + sign * narrow, s.line))
    for line in (starts, ends, inner):
        line[0] = (line[0][0], line[0][1] - stride // 2)
        line[-1] = (line[-1][0], line[-1][1] + stride // 2)
    left = min(x for x, _ in starts + ends)
    right = max(x for x, _ in starts + ends)
    top, bottom = starts[0][1], starts[-1][1]
    if (right - left) * (bottom - top) > remaining:
        return None
    area = (left, top, right, bottom) if across else (top, left, bottom, right)
    mask = Image.new("L", (right - left, bottom - top))
    draw = ImageDraw.Draw(mask)
    for path, color in ((ends, 1), (inner, 2)):
        coords = [(x - left - int(sign < 0), y - top) for x, y in starts]
        coords += [(x - left - int(sign > 0), y - top) for x, y in reversed(path)]
        draw.polygon(coords, color)
    if not across:
        mask = mask.transpose(Image.Transpose.TRANSPOSE)
    patch = image.crop(area).convert("RGB")
    return Ramp(area, ImageChops.darker(mask, _safe_pixels(patch, middle)), base, shade)


def _safe_pixels(patch, middle):
    # Leave text, strokes, and transitions in hue to the palette encoder.
    base = middle.base
    r, g, b = patch.split()
    hi = ImageChops.lighter(r, ImageChops.lighter(g, b))
    lo = ImageChops.darker(r, ImageChops.darker(g, b))
    chroma = max(base) - min(base) + 10
    quiet = ImageChops.subtract(hi, lo).point(lambda v: 255 if v <= chroma else 0)
    luma = patch.convert("L")
    low, high = sorted((min(base), max(base) - middle.change))
    similar = luma.point(lambda v: 255 if low - 11 <= v <= high + 11 else 0)
    noise = ImageChops.difference(luma, luma.filter(ImageFilter.MedianFilter(3)))
    flat = noise.point(lambda v: 255 if v <= 3 else 0)
    return ImageChops.darker(quiet, ImageChops.darker(similar, flat))


def measure(image):
    if image.mode not in ("RGB", "RGBA") or min(image.size) < 64:
        return ()
    if image.mode == "RGBA" and image.getchannel("A").getextrema()[0] < 255:
        return ()
    # Bound temporary masks and the cost of inspecting overlapping regions.
    remaining = min(2_000_000, image.width * image.height // 2)
    ramps = []
    for across in (True, False):
        for group, stride in _clusters(image, across):
            ramp = _ramp(image, group, stride, across, remaining)
            if ramp:
                ramps.append(ramp)
                remaining -= ramp.mask.width * ramp.mask.height
    return tuple(ramps)


def simplify(out, original_size, palette, ramps):
    sx, sy = out.width / original_size[0], out.height / original_size[1]
    for ramp in ramps:
        left, top, right, bottom = ramp.area
        box = round(left * sx), round(top * sy), round(right * sx), round(bottom * sy)
        size = box[2] - box[0], box[3] - box[1]
        if min(size) < 1:
            continue
        mask = ramp.mask if ramp.mask.size == size else ramp.mask.resize(size, Image.Resampling.NEAREST)
        # Never paint a neutral ramp with a saturated color from a sparse palette.
        chip = Image.new("RGB", (1, 1), ramp.base).quantize(palette=palette, dither=Image.Dither.NONE)
        tone = chip.convert("RGB").getpixel((0, 0))
        if max(tone) - min(tone) > 32:
            tone = ramp.base
        out.paste(tone, box, mask.point([0, 255, 0] + [0] * 253))
        out.paste(ramp.shade, box, mask.point([0, 0, 255] + [0] * 253))


def _texture_mask(gray, *, strokes):
    """Locate variation along both axes, excluding smooth fades and isolated steps."""
    block = 8
    threshold = 18 if strokes else 1
    w, h = gray.size
    rates = []
    lines = None
    for x, y in ((1, 0), (0, 1)):
        adjacent = gray.crop((-x, -y, w - x, h - y))
        delta = ImageChops.difference(gray, adjacent)
        delta.paste(0, (0, 0, 1, h) if x else (0, 0, w, 1))
        changes = delta.point(lambda v: 255 if v >= threshold else 0)
        del adjacent, delta
        rates.append(changes.reduce(block))
        if strokes:
            # Two adjacent transitions can be a one-pixel rule. Keep only
            # the rule itself, without adding shades to its flat surroundings.
            pair = ImageChops.darker(changes, changes.crop((x, y, w + x, h + y)))
            lines = pair if lines is None else ImageChops.lighter(lines, pair)
    # Grain changes frequently. A glyph may have just one corner in the block.
    minimum = 1 if strokes else 255 / 5
    thumb = ImageChops.darker(*rates).point(lambda v: 255 if v >= minimum else 0)
    bounds = (0, 0, w / block, h / block)
    mask = thumb.resize(gray.size, Image.Resampling.NEAREST, box=bounds)
    return ImageChops.lighter(mask, lines) if strokes else mask


def grain_band(image, sample, tile):
    """Find a recurring narrow band of background noise in near-gray graphics."""
    colors = image.getcolors(256)
    if not colors or any(max(c) - min(c) > 4 for _, c in colors):
        return None
    gray = sample.convert("L")
    noisy = _texture_mask(gray, strokes=False)
    ranges = Counter()
    for y in range(0, gray.height, tile):
        for x in range(0, gray.width, tile):
            box = x, y, x + tile, y + tile
            lo, hi = gray.crop(box).getextrema()
            if 2 <= hi - lo <= 7 and noisy.crop(box).getextrema()[0]:
                ranges[lo, hi] += 1
    if not ranges:
        return None
    band, count = ranges.most_common(1)[0]
    if count * tile * tile >= gray.width * gray.height / 8:
        return band
    return None


def denoise(image, band):
    """Keep all original shades outside the grainy background."""
    lo, hi = band
    gray = image.convert("L")
    noise = _texture_mask(gray, strokes=False)
    affected = gray.point(lambda v: 255 if lo <= v <= hi else 0)
    out = image.copy()
    out.paste((round((lo + hi) / 2),) * 3, mask=ImageChops.darker(affected, noise))
    return out


def restore_detail(out, image, neutral):
    """Keep intermediate anti-aliasing tones around dense strokes in a coarse palette."""
    gray = image.convert("L")
    detail = _texture_mask(gray, strokes=True)
    tones = gray.point(lambda v: STROKE_SHADES[round(v * (len(STROKE_SHADES) - 1) / 255)])
    out.paste(tones, mask=ImageChops.darker(detail, neutral))
