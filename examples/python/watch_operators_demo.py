"""Watch operators showcase for Image Watch (Python).

Pause at the breakpoint and paste any printed expression into the Watch tab.
"""

from __future__ import annotations

import argparse
import math
import sys

try:
    import numpy as np
except ImportError:
    print(
        "NumPy is required for watch_operators_demo.py.\n"
        "Install with: pip install -r examples/python/requirements.txt",
        file=sys.stderr,
    )
    raise SystemExit(1)


WATCH_EXPRESSIONS = [
    "@diff(img_a, img_b)",
    "@absdiff(img_a, img_b)",
    "@band(img_a, r)",
    "@band(img_a, 0)",
    "@norm(hdr_float)",
    "@norm(hdr_float, -1.0, 3.0)",
    "@clamp(hdr_float, 0.0, 1.0)",
    "@thresh(hdr_float, 1.2)",
    "@flip(img_a, h)",
    "@flip(img_a, v)",
    "@flip(img_a, hv)",
    "@rot90(img_a)",
    "@rot180(img_a)",
    "@rot270(img_a)",
    "@crop(img_a, 32, 24, 128, 96)",
    "@overlay(img_a, seg_mask, 0.45)",
    "@slice(batch_nchw, 2)",
    "@grid(batch_nchw, 2, 4)",
    "@pc(cloud_xyzi)",
    "@norm(@diff(@slice(batch_nchw, 0), @slice(batch_nchw, 1)))",
]


def run_demo(pause: bool = True) -> None:
    h, w = 160, 200
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)

    img_a = np.dstack((
        np.clip(xx * 255.0 / (w - 1), 0, 255),
        np.clip(yy * 255.0 / (h - 1), 0, 255),
        np.clip((xx + yy) * 255.0 / (w + h - 2), 0, 255),
    )).astype(np.uint8)

    img_b = img_a.copy()
    img_b[30:95, 50:140, 2] = np.clip(img_b[30:95, 50:140, 2].astype(np.int32) + 90, 0, 255).astype(np.uint8)
    img_b[80:140, 100:175, 0] = np.clip(img_b[80:140, 100:175, 0].astype(np.int32) - 80, 0, 255).astype(np.uint8)

    hdr_float = (np.sin(xx / 16.0) * np.cos(yy / 14.0) * 2.5 + 1.0).astype(np.float32)

    seg_mask = np.zeros((h, w), dtype=np.int32)
    seg_mask[(xx - 65) ** 2 + (yy - 65) ** 2 < 38 ** 2] = 1
    seg_mask[(xx >= 105) & (xx <= 175) & (yy >= 45) & (yy <= 125)] = 2

    batch_nchw = np.stack([
        np.roll(img_a, shift=k * 35, axis=1).transpose(2, 0, 1).astype(np.float32) / 255.0
        for k in range(4)
    ], axis=0)

    ang = np.linspace(0.0, 4.0 * math.pi, 300, dtype=np.float32)
    cloud_xyzi = np.column_stack((
        np.cos(ang) * 2.0,
        np.sin(ang) * 2.0,
        np.linspace(-1.5, 1.5, 300, dtype=np.float32),
        0.5 + 0.5 * np.sin(ang * 2.0),
    )).astype(np.float32)

    print("Image Watch Watch-Operator cheat sheet:")
    for expr in WATCH_EXPRESSIONS:
        print(f"  {expr}")

    if pause:
        breakpoint()  # BP_PYTHON_WATCH_OPS

    assert img_a.shape == img_b.shape and batch_nchw.shape[0] == 4 and cloud_xyzi.shape == (300, 4)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-break", action="store_true", help="Run without entering the debugger.")
    args = parser.parse_args()
    run_demo(pause=not args.no_break)


if __name__ == "__main__":
    main()
