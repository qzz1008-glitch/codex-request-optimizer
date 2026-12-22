"""Reduce soft panel shadows to a narrow, flat shade in indexed screenshots."""
import heapq
import re
from dataclasses import dataclass

from PIL import Image, ImageChops, ImageFilter


@dataclass(frozen=True)
class Shadow:
    vertical: bool
    start: int
    end: int
    edge: int
    direction: int
    depth: int
    base: tuple[int, int, int]
    shade: tuple[int, int, int]
    gain: int

    def extent(self, narrow):
        return max(1, round(self.depth / 8)) if narrow else self.depth


def _runs(image, vertical):
    # Keep the normal axis pixel-exact. Only sample along an edge.
    width, height = image.size[::-1] if vertical else image.size
    cols = min(256, width // 6)
    size = (height, cols) if vertical else (cols, height)
    scan = image.resize(size, Image.Resampling.NEAREST).convert("L")
    if vertical:
        scan = scan.transpose(Image.Transpose.TRANSPOSE)
    delta = ImageChops.difference(scan, ImageChops.offset(scan, 0, 1))
    # A blank column prevents runs from wrapping from one row to the next.
    hits = delta.point([0] * 10 + [1] * 246).crop((0, 1, cols + 1, height))
    pattern = rb'\x01{%d,}' % max(14, cols // 12)
    for hit in re.finditer(pattern, hits.tobytes()):
        y, x = divmod(hit.start(), cols + 1)
        yield y + 1, x, x + hit.end() - hit.start(), scan


def _rise(pixels, x, y, step, span):
    """A shadow brightens gradually away from the edge, then levels off."""
    first = peak = last = pixels[x, y]
    depth = 0
    for d in range(1, span):
        value = pixels[x, y + step*d]
        if abs(last - value) > 7 or value < peak - 4:
            # A one-pixel table rule can run across the entire shadow.
            if d + 1 < span and abs(pixels[x, y + step*(d+1)] - last) <= 5:
                continue
            break
        if value > peak + 1:
            peak, depth = value, d
        if d - depth >= 7:
            break
        last = value
    gain = peak - first
    # A dark theme has much less headroom for shadow contrast.
    min_gain = 6 if peak < 64 else 11
    if depth < 6 or not min_gain <= gain <= 100:
        return None
    if d - depth < 3 and peak - pixels[x, y + step*(depth*3//4)] > max(3, gain*.18):
        return None
    return depth, gain


def _profile(image, vertical, edge, lo, hi, scan, direction):
    width = image.height if vertical else image.width
    room = edge if direction < 0 else scan.height - edge
    span = min(96, room, (hi-lo)*width//scan.width//3)
    if span < 9:
        return None
    y = edge - 1 if direction < 0 else edge
    pixels = scan.load()
    samples = []
    probes = range(lo, hi, max(1, (hi-lo)//32))
    for x in probes:
        rise = _rise(pixels, x, y, direction, span)
        if not rise:
            continue
        depth, gain = rise
        u = int((x+.5)*width/scan.width)
        colors = []
        for d in (0, depth, depth//2):
            v = y + direction*d
            colors.append(image.getpixel((v, u) if vertical else (u, v))[:3])
        first, base, shade = colors
        # Exclude tinted ramps and changes in hue, e.g. a chart legend.
        if any(max(c) - min(c) > 32 for c in colors):
            continue
        if any(abs(b-a-gain) > 9 for a, b in zip(first, base)):
            continue
        if any(not a <= m <= b for a, m, b in zip(first, shade, base)):
            continue
        samples.append((depth, gain, base, shade))
    if len(samples) < 7:
        return None
    depth, gain, base, shade = sorted(samples)[len(samples)//2]
    matches = sum(abs(d-depth) <= max(4, depth*.35) and abs(g-gain) <= max(6, gain*.35)
                  and max(abs(a-b) for a, b in zip(bg, base)) <= 12
                  for d, g, bg, _ in samples)
    if matches < max(6, len(probes)*.35):
        return None
    return depth, base, shade, gain


def _joined(band, other):
    if band.vertical == other.vertical:
        return False
    along = band.start if other.direction < 0 else band.end
    across = other.start if band.direction < 0 else other.end
    return abs(along - other.edge) <= 8 and abs(across - band.edge) <= 8


def _toolbar(band, image):
    length, span = image.size[::-1] if band.vertical else image.size
    margin = span - band.edge if band.direction < 0 else band.edge
    return band.end - band.start >= .7 * length and margin <= .2 * span


def detect(image):
    if image.mode not in ("RGB", "RGBA") or min(image.size) < 144:
        return ()
    if image.mode == "RGBA" and image.getchannel("A").getextrema()[0] < 255:
        return ()
    found = []
    for vertical in (False, True):
        width = image.height if vertical else image.width
        # Prefer long edges, including toolbars below densely ruled content.
        runs = heapq.nlargest(128, _runs(image, vertical), key=lambda run: run[2] - run[1])
        for edge, lo, hi, scan in runs:
            if len(found) >= 24:
                break
            for direction in (-1, 1):
                profile = _profile(image, vertical, edge, lo, hi, scan, direction)
                if not profile:
                    continue
                left = int((lo+.5)*width/scan.width)
                right = int((hi-.5)*width/scan.width)
                box = (0, edge-1, width, edge+1)
                row = image.crop((edge-1, 0, edge+1, width) if vertical else box).convert("L")
                if vertical:
                    row = row.transpose(Image.Transpose.TRANSPOSE)
                at = row.load()
                while left > 0 and abs(at[left-1, 0]-at[left-1, 1]) >= 10:
                    left -= 1
                while right < width and abs(at[right, 0]-at[right, 1]) >= 10:
                    right += 1
                found.append(Shadow(vertical, left, right, edge, direction, *profile))
    # A short isolated ramp could be a legend. Require a matching corner,
    # unless the edge spans most of the screen like a toolbar.
    return tuple(band for band in found
                 if _toolbar(band, image) or any(_joined(band, other) for other in found))


def _bounds(band, bands, narrow):
    # At panel corners let the horizontal strip include the adjoining side shadow.
    start, end = band.start, band.end
    for other in bands:
        if not _joined(band, other):
            continue
        pad = 0 if band.vertical else other.extent(narrow)
        if other.direction < 0:
            start = other.edge - pad
        else:
            end = other.edge + pad
    far = band.edge + band.direction * band.extent(narrow)
    near, far = sorted((band.edge, far))
    return (near, start, far, end) if band.vertical else (start, near, end, far)


def _mask(patch, band):
    # Keep text, foreground strokes and coloured content crossing the strip.
    r, g, b = patch.split()
    hi = ImageChops.lighter(r, ImageChops.lighter(g, b))
    lo = ImageChops.darker(r, ImageChops.darker(g, b))
    chroma = max(band.base) - min(band.base) + 10
    quiet = ImageChops.subtract(hi, lo).point(lambda v: 255 if v <= chroma else 0)
    luma = patch.convert("L")
    low = min(band.base) - band.gain - 9
    high = max(band.base) + 9
    similar = luma.point(lambda v: 255 if low <= v <= high else 0)
    # A median keeps a thin rule without leaving a blur halo on either side.
    detail = ImageChops.difference(luma, luma.filter(ImageFilter.MedianFilter(3)))
    flat = detail.point(lambda v: 255 if v <= 3 else 0)
    return ImageChops.darker(quiet, ImageChops.darker(similar, flat))


def flatten(source, indexed, palette, bands):
    sx, sy = indexed.width / source.width, indexed.height / source.height

    def scaled(box):
        l, t, r, b = box
        return round(l*sx), round(t*sy), round(r*sx), round(b*sy)

    for band in bands:
        patch = _bounds(band, bands, False)
        outer = scaled(patch)
        inner = scaled(_bounds(band, bands, True))
        if inner[0] >= inner[2] or inner[1] >= inner[3]:
            continue
        mask = _mask(source.crop(patch).convert("RGB"), band)
        target = outer[2] - outer[0], outer[3] - outer[1]
        if mask.size != target:
            mask = mask.resize(target, Image.Resampling.NEAREST)
        color = Image.new("RGB", (1, 1), band.base).quantize(palette=palette, dither=Image.Dither.NONE)
        indexed.paste(color.convert("RGB").getpixel((0, 0)), outer, mask)
        offset = (outer[0], outer[1]) * 2
        indexed.paste(band.shade, inner, mask.crop(tuple(a-b for a, b in zip(inner, offset))))
