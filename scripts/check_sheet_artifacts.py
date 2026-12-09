#!/usr/bin/env python3
"""Check a generated character sheet for text/seal artifacts.

The image prompt already forbids calligraphy, inscriptions and seals, but
the image model ignores it often enough that every sheet needs an
objective check before a human is asked to approve it.

Two artifact classes are detected:

  seal   — a saturated red mark (a traditional 印章) anywhere near an edge
  text   — a glyph-like dark cluster in the margin (a stray signature,
           caption or vertical stamp)

Usage:  check_sheet_artifacts.py <sheet.jpg> [more.jpg ...]
Exit 0 = every sheet is clean; exit 1 = at least one carries an artifact.
"""
import sys

import numpy as np
from PIL import Image

MARGIN = 0.14  # fraction of the side treated as a margin band
CORNER = 0.20  # fraction of the side treated as a corner band
CORNER_PX = 210  # absolute corner depth — a sheet is 1024 px, a frame 1920
MIN_SEAL_PX = 25
MIN_TEXT_PX = 12


def seal_hits(arr: np.ndarray) -> list[str]:
    """Saturated red marks in a corner — a 印章.

    Three conditions, each calibrated against real output:
      * the mark is SATURATED RED (the editorial palette's rust accent
        #B5533C is warmer and spread over the whole surface, not one
        compact cluster);
      * it sits in a CORNER, within CORNER_PX of two edges (a sheet is
        1024 px wide, a rendered frame 1920 — a fraction would sweep up
        half the scene);
      * its immediate surround is PALE PAPER (luminance > 175). This is
        what separates ink on a portrait sheet from a warm scene: skin
        and lips are also red-on-pale, but they are neither compact
        corner marks nor surrounded by a flat paper field.
    """
    height, width = arr.shape[:2]
    red = arr[:, :, 0]
    green = arr[:, :, 1]
    blue = arr[:, :, 2]
    mask = (red > 110) & (red - green > 50) & (red - blue > 50)
    if not mask.any():
        return []
    luminance = arr.mean(axis=2)
    pale = luminance > 175
    hits = []
    for (x0, y0, x1, y1, size) in _components(mask):
        if size < 40:
            continue
        near_x = x0 < CORNER_PX or x1 >= width - CORNER_PX
        near_y = y0 < CORNER_PX or y1 >= height - CORNER_PX
        if not (near_x and near_y):
            continue
        # The ring just outside the mark must be pale paper.
        pad = 6
        ry0, ry1 = max(0, y0 - pad), min(height, y1 + pad + 1)
        rx0, rx1 = max(0, x0 - pad), min(width, x1 + pad + 1)
        ring = np.ones((ry1 - ry0, rx1 - rx0), dtype=bool)
        inner = ring.copy()
        inner[y0 - ry0 : y1 - ry0 + 1, x0 - rx0 : x1 - rx0 + 1] = False
        if not inner.any():
            continue
        if float(pale[ry0:ry1, rx0:rx1][inner].mean()) >= 0.7:
            hits.append(f"seal:({x0},{y0})-({x1},{y1}) {size}px")
    return hits


def _components(mask: np.ndarray) -> list[tuple[int, int, int, int, int]]:
    """Connected components of a boolean mask, as (x0, y0, x1, y1, size)."""
    height, width = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    out: list[tuple[int, int, int, int, int]] = []
    for y in range(height):
        for x in range(width):
            if not mask[y, x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            x0 = x1 = x
            y0 = y1 = y
            size = 0
            while stack:
                cx, cy = stack.pop()
                size += 1
                x0, x1 = min(x0, cx), max(x1, cx)
                y0, y1 = min(y0, cy), max(y1, cy)
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < width and 0 <= ny < height and mask[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            out.append((x0, y0, x1, y1, size))
    return out


def text_hits(arr: np.ndarray) -> list[str]:
    """A stray signature or caption in the outermost margin strip.

    Measured on real sheets: the artifact is a column of glyph-sized
    marks (runs of 2-12 px) in the outer 5% strip, with few dark pixels
    overall. The portrait's own coat runs into that strip too, but as a
    WIDE run (a shoulder is 28-42 px across), so the run width separates
    type from costume.
    """
    height, width = arr.shape[:2]
    luminance = arr.mean(axis=2)
    dark = luminance < 120
    hits = []
    strip = int(width * 0.05)
    bands = {
        "left": dark[:, :strip],
        "right": dark[:, width - strip :],
        "top": dark[:strip, :],
        "bottom": dark[height - strip :, :],
    }
    for name, band in bands.items():
        dark_pixels = int(band.sum())
        if dark_pixels == 0:
            continue
        glyph_rows = 0
        widest = 0
        for row in band:
            run = 0
            longest = 0
            for value in row:
                run = run + 1 if value else 0
                longest = max(longest, run)
            widest = max(widest, longest)
            if 2 <= longest <= 12:
                glyph_rows += 1
        # Type: many glyph-width rows, no wide run, little ink.
        if glyph_rows >= 20 and widest <= 12 and dark_pixels <= 900:
            hits.append(f"text:{name}({glyph_rows}glyph-rows)")
    return hits


def check(path: str) -> list[str]:
    arr = np.asarray(Image.open(path).convert("RGB")).astype(int)
    return seal_hits(arr) + text_hits(arr)


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    dirty = False
    for path in argv[1:]:
        hits = check(path)
        if hits:
            dirty = True
            print(f"✗ {path}: {', '.join(hits)}")
        else:
            print(f"✓ {path}: clean")
    return 1 if dirty else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
