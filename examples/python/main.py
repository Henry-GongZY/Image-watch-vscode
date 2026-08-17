"""Deterministic Python debugger sample for Image Watch."""

from __future__ import annotations

import argparse
from dataclasses import dataclass

import numpy as np


@dataclass
class DebugFrame:
    image: np.ndarray
    mask: np.ndarray


@dataclass
class DebugPipeline:
    current: DebugFrame
    history: list[DebugFrame]


def create_bgr_gradient(width: int = 320, height: int = 240) -> np.ndarray:
    x = np.linspace(0, 255, width, dtype=np.uint8)
    y = np.linspace(0, 255, height, dtype=np.uint8)[:, None]
    blue = np.broadcast_to(x, (height, width))
    green = np.broadcast_to(y, (height, width))
    red = ((blue.astype(np.uint16) + green.astype(np.uint16)) // 2).astype(np.uint8)
    return np.dstack((blue, green, red))


def debug_image_cases(pause: bool = True) -> dict[str, object]:
    bgr_image = create_bgr_gradient()
    rgb_image = bgr_image[..., ::-1].copy()
    gray_image = np.mean(bgr_image, axis=2).astype(np.uint8)
    gray_hwc_image = gray_image[..., None]
    alpha = np.full(gray_image.shape, 192, dtype=np.uint8)
    bgra_image = np.dstack((bgr_image, alpha))

    uint16_depth = np.linspace(0, 65535, gray_image.size, dtype=np.uint16).reshape(gray_image.shape)
    float_image = gray_image.astype(np.float32) / 255.0
    float_hdr_image = float_image * np.float32(4.0)

    non_contiguous_image = bgr_image[::2, 1::2]
    horizontally_flipped_image = bgr_image[:, ::-1]
    chw_image = np.transpose(bgr_image, (2, 0, 1))
    nhwc_batch_image = np.stack((bgr_image, 255 - bgr_image), axis=0)
    nchw_batch_image = np.transpose(nhwc_batch_image, (0, 3, 1, 2))

    large_row = np.linspace(0, 65535, 16000, dtype=np.uint16)
    large_uint16_image = np.broadcast_to(large_row, (16000, 16000))
    large_bgr_pixel = np.array([[[1024, 32768, 65535]]], dtype=np.uint16)
    large_bgr_uint16_image = np.broadcast_to(large_bgr_pixel, (16000, 16000, 3))

    unsupported_two_channel = bgr_image[..., :2]
    not_an_image_vector = np.arange(128, dtype=np.uint8)

    pillow_image = None
    try:
        from PIL import Image

        pillow_image = Image.fromarray(rgb_image)
    except ImportError:
        pass

    torch_tensor = None
    torch_float_tensor = None
    try:
        import torch

        torch_tensor = torch.from_numpy(rgb_image.copy()).permute(2, 0, 1)
        torch_float_tensor = torch_tensor.to(torch.float32) / 255.0
    except ImportError:
        pass

    debug_pipeline = DebugPipeline(
        current=DebugFrame(image=bgr_image, mask=gray_image),
        history=[
            DebugFrame(image=rgb_image, mask=gray_hwc_image),
            DebugFrame(image=non_contiguous_image, mask=uint16_depth),
        ],
    )
    debug_image_registry = {
        "primary": debug_pipeline.current,
        "variants": debug_pipeline.history,
        "batch": {"image": nhwc_batch_image},
    }

    cases = {
        name: value
        for name, value in locals().copy().items()
        if isinstance(value, np.ndarray) or name in {"pillow_image", "torch_tensor", "torch_float_tensor"}
    }

    if pause:
        # Expand debug_pipeline or debug_image_registry in VARIABLES, then use
        # the inline Image Watch magnifier on a nested image value.
        breakpoint()

    return cases


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--no-break",
        action="store_true",
        help="Build all sample values without entering the debugger.",
    )
    args = parser.parse_args()
    cases = debug_image_cases(pause=not args.no_break)
    print(f"Created {len(cases)} Python image-watch cases.")


if __name__ == "__main__":
    main()
