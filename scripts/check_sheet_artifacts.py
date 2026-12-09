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
MIN_SEAL_PX = 25
MIN_TEXT_PX = 12


def seal_hits(arr: np.ndarray) -> list[str]:
    """Saturated red marks near the edges — a 印章 is always red."""
    height, width = arr.shape[:2]
    red = arr[:, :, 0]
    green = arr[:, :, 1]
    blue = arr[:, :, 2]
    mask = (red > 110) & (red - green > 50) & (red - blue > 50)
    hits = []
    bands = {
        "bottom-right": (int(width * (1 - CORNER)), int(height * (1 - CORNER))),
        "bottom-left": (0, int(height * (1 - CORNER))),
        "top-right": (int(width * (1 - CORNER)), 0),
        "top-left": (0, 0),
    }
    for name, (x0, y0) in bands.items():
        x1 = width if x0 else int(width * CORNER)
        y1 = height if y0 else int(height * CORNER)
        count = int(mask[y0:y1, x0:x1].sum())
        if count >= MIN_SEAL_PX:
            hits.append(f"seal:{name}({count}px)")
    return hits


def text_hits(arr: np.ndarray) -> list[str]:
    """Glyph-like dark clusters in the margin bands.

    A glyph is small and dark against the pale paper; the portrait's own
    dark costume is in the middle of the frame, so only the margins are
    scanned.
    """
    height, width = arr.shape[:2]
    luminance = arr.mean(axis=2)
    dark = luminance < 120
    hits = []
    bands = {
        "left": (0, 0, int(width * MARGIN), height),
        "right": (int(width * (1 - MARGIN)), 0, width, height),
        "top": (0, 0, width, int(height * MARGIN)),
        "bottom": (0, int(height * (1 - MARGIN)), width, height),
    }
    for name, (x0, y0, x1, y1) in bands.items():
        band = dark[y0:y1, x0:x1]
        # Count rows that hold a narrow run of dark pixels — the shape of
        # a line of type, rather than the broad mass of a shoulder.
        rows = 0
        for row in band:
            run = 0
            longest = 0
            for value in row:
                run = run + 1 if value else 0
                longest = max(longest, run)
            if 2 <= longest <= int(width * 0.05):
                rows += 1
        if rows >= MIN_TEXT_PX:
            hits.append(f"text:{name}({rows}rows)")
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
