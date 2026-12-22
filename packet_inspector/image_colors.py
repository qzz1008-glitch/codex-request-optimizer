"""Keep small, saturated accents represented in indexed WebP images."""
from PIL import Image

from . import image_texture


def accents(image):
    # Tiles can miss a thin legend completely. Small palettes are cheap to
    # enumerate exactly, including a stroke only one pixel wide.
    colors = image.getcolors(4096)
    if colors is None:
        size = tuple(min(n, 192) for n in image.size)
        colors = image.resize(size, Image.Resampling.NEAREST).getcolors(192 * 192)
    return tuple(c[:3] for _, c in colors
                 if max(c[:3]) - min(c[:3]) >= 56 and (len(c) == 3 or c[3]))


def enrich(palette, candidates, count=16):
    if not candidates:
        return palette
    samples = Image.new("RGB", (len(candidates), 1))
    samples.putdata(candidates)
    mapped = samples.quantize(palette=palette, dither=Image.Dither.NONE).convert("RGB")
    # Compare chroma, allowing brightness to vary without spending a color.
    missing = []
    pixels = mapped.load()
    for x, rgb in enumerate(candidates):
        out = pixels[x, 0]
        dr, dg, db = (a - b for a, b in zip(rgb, out))
        if max(dr, dg, db) - min(dr, dg, db) > 40:
            missing.append(rgb)
    if not missing:
        return palette
    strip = Image.new("RGB", (len(missing), 1))
    strip.putdata(missing)
    extra = strip.quantize(colors=min(count, len(missing)), method=Image.Quantize.MAXCOVERAGE)
    palette = palette.copy()
    palette.putpalette(palette.getpalette() + extra.getpalette())
    return palette


def quantize(image, palette, *, preserve_strokes=False):
    colors = palette.getpalette()
    rgb = list(zip(colors[::3], colors[1::3], colors[2::3]))
    # For every strongly colored entry, include its two channel swaps in
    # the nearest-color lookup. A green-dominant source is closer to
    # the green swap of a red than to that red, even if no green was sampled.
    guards = {}
    for color in rgb:
        if max(color) - min(color) < 32:
            continue
        for i, j in ((0, 1), (0, 2), (1, 2)):
            if color[j] != color[i] and max(color[i], color[j]) == max(color):
                swap = list(color)
                swap[i], swap[j] = swap[j], swap[i]
                # Swapping nearly tied leading channels stays within 30°
                # of the original hue. Keep the transition through cyan,
                # yellow or magenta instead of introducing a gray stripe.
                gap = abs(color[i] - color[j])
                key = tuple(swap)
                guards[key] = guards.get(key, False) or gap * 4 <= max(color) - min(color)
    # A maximum of 64 regular colors plus 16 accents gives at most
    # 240 lookup entries including the swaps, below Pillow's limit of 256.
    for color in rgb:
        guards.pop(color, None)
    if not guards and not preserve_strokes:
        return image.quantize(palette=palette, dither=Image.Dither.NONE).convert("RGB")
    lookup = Image.new("P", (1, 1))
    lookup.putpalette(colors + [v for c in guards for v in c])
    indexed = image.quantize(palette=lookup, dither=Image.Dither.NONE)
    # Only large changes in hue require a neutral fallback.
    replacements = []
    neutrals = [c for c in rgb if max(c) - min(c) < 32]
    for (r, g, b), similar in guards.items():
        if similar:
            replacements.extend((r, g, b))
            continue
        gray = (r + g + b) // 3
        closest = min(neutrals, key=lambda c: abs(sum(c) - gray * 3), default=(gray,) * 3)
        replacements.extend(closest if abs(sum(closest) - gray * 3) < 240 else (gray,) * 3)
    values = colors + replacements
    indexed.putpalette(values)
    out = indexed.convert("RGB")
    if preserve_strokes:
        entries = zip(values[::3], values[1::3], values[2::3])
        neutral = [255 if max(c) - min(c) <= 32 else 0 for c in entries]
        mask = indexed.point(neutral + [0] * (256 - len(neutral)), mode="L")
        image_texture.restore_detail(out, image, mask)
    return out
