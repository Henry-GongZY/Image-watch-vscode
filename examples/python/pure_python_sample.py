"""Zero-dependency pure Python sample for Image Watch.

Runs on stock Python 3 without NumPy/PyTorch/OpenCV. Covers:
- 3-element list / tuple 3D point clouds
- numeric 1D list / tuple line plots (including NaN gap break)
- 2-element sequence list / tuple 2D scatter plots
- optional Pillow RGB / RGBA / grayscale images when PIL is installed
"""

from __future__ import annotations

import argparse
import math


def build_cases(pause: bool = True) -> dict[str, object]:
    # 3D point clouds (list / tuple of 3-element sequences)
    helix_list_pc = [
        [
            math.cos(i * 0.25) * (1.0 + i * 0.015),
            math.sin(i * 0.25) * (1.0 + i * 0.015),
            (i - 60) * 0.04,
        ]
        for i in range(120)
    ]
    cube_tuple_pc = tuple(
        (float(x), float(y), float(z))
        for x in (-1, 0, 1)
        for y in (-1, 0, 1)
        for z in (-1, 0, 1)
    )

    # 1D line plots (list / tuple of numeric scalars)
    damped_wave_list = [
        math.exp(-i * 0.03) * math.sin(i * 0.35) for i in range(96)
    ]
    damped_wave_list[40:44] = [float("nan")] * 4  # Demonstrates NaN gap break
    step_tuple_1d = tuple((i // 8) * 1.5 - 3.0 for i in range(64))

    # 2D scatter plots (list / tuple of 2-element sequences)
    lissajous_list_2d = [
        [math.sin(3.0 * t), math.sin(4.0 * t)]
        for t in [k * 0.06 for k in range(120)]
    ]
    circle_tuple_2d = tuple(
        (math.cos(k * 0.1) * 2.0, math.sin(k * 0.1) * 1.2)
        for k in range(64)
    )

    # Optional Pillow images
    pil_rgb_chart = None
    pil_rgba_checker = None
    pil_gray_ramp = None
    try:
        from PIL import Image

        w, h = 160, 120
        rgb_bytes = bytearray(w * h * 3)
        rgba_bytes = bytearray(w * h * 4)
        gray_bytes = bytearray(w * h)
        for y in range(h):
            for x in range(w):
                idx = y * w + x
                r = int(x * 255 / (w - 1))
                g = int(y * 255 / (h - 1))
                b = int(((x + y) * 255) / (w + h - 2))
                rgb_bytes[idx * 3 : idx * 3 + 3] = bytes((r, g, b))
                checker = ((x // 16) + (y // 16)) % 2 == 0
                alpha = 255 if checker else 96
                rgba_bytes[idx * 4 : idx * 4 + 4] = bytes((r, 255 - g, b, alpha))
                gray_bytes[idx] = int((r + g + b) / 3)
        pil_rgb_chart = Image.frombytes("RGB", (w, h), bytes(rgb_bytes))
        pil_rgba_checker = Image.frombytes("RGBA", (w, h), bytes(rgba_bytes))
        pil_gray_ramp = Image.frombytes("L", (w, h), bytes(gray_bytes))
    except ImportError:
        pass

    cases = {
        "helix_list_pc": helix_list_pc,
        "cube_tuple_pc": cube_tuple_pc,
        "damped_wave_list": damped_wave_list,
        "step_tuple_1d": step_tuple_1d,
        "lissajous_list_2d": lissajous_list_2d,
        "circle_tuple_2d": circle_tuple_2d,
        "pil_rgb_chart": pil_rgb_chart,
        "pil_rgba_checker": pil_rgba_checker,
        "pil_gray_ramp": pil_gray_ramp,
    }

    if pause:
        breakpoint()  # BP_PURE_PYTHON_SAMPLE

    return cases


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--no-break",
        action="store_true",
        help="Build sample data without entering the debugger.",
    )
    args = parser.parse_args()
    cases = build_cases(pause=not args.no_break)
    available = sum(1 for v in cases.values() if v is not None)
    print(f"Created {available} pure-Python Image Watch cases.")


if __name__ == "__main__":
    main()
