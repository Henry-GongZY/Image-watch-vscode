"""Deterministic full-featured Python debugger sample for Image Watch.

Covers 2D images (multi-dtype, non-contiguous, batches, NaN/Inf, optical flow,
label maps, Pillow, PyTorch, optional cv2.UMat), 3D point clouds (NumPy Nx3/Nx6/
Nx4 @pc, pure-Python list/tuple, optional Open3D/Trimesh), and 1D/2D curves.

For a zero-dependency sample that runs without NumPy, use pure_python_sample.py.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import math
import sys

try:
    import numpy as np
except ImportError:
    print(
        "NumPy is not installed in this Python environment.\n"
        "Install optional sample dependencies with:\n"
        "  pip install -r examples/python/requirements.txt\n"
        "Or run the zero-dependency sample instead:\n"
        "  python3 examples/python/pure_python_sample.py",
        file=sys.stderr,
    )
    raise SystemExit(1)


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


def create_optical_flow(width: int = 320, height: int = 240) -> np.ndarray:
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    cx = (width - 1) * 0.5
    cy = (height - 1) * 0.5
    dx = (xx - cx) / max(cx, 1.0)
    dy = (yy - cy) / max(cy, 1.0)
    # Swirl / vortex flow field ideal for Flow HSV visualization
    u = -dy * 12.0
    v = dx * 12.0
    return np.dstack((u, v)).astype(np.float32)


def create_label_map(width: int = 320, height: int = 240) -> np.ndarray:
    yy, xx = np.mgrid[0:height, 0:width]
    labels = np.zeros((height, width), dtype=np.int32)
    labels[(xx - 90) ** 2 + (yy - 90) ** 2 < 52 ** 2] = 1
    labels[(xx >= 150) & (xx <= 265) & (yy >= 45) & (yy <= 145)] = 2
    labels[((xx - 190) ** 2) / (75 ** 2) + ((yy - 185) ** 2) / (40 ** 2) < 1.0] = 3
    labels[(xx < 80) & (yy > 155)] = 4
    return labels


def debug_image_cases(pause: bool = True, step_index: int = 0) -> dict[str, object]:
    shift = step_index * 16
    bgr_image = create_bgr_gradient()
    if shift:
        bgr_image = np.roll(bgr_image, shift=shift, axis=1).copy()
    rgb_image = bgr_image[..., ::-1].copy()
    gray_image = np.mean(bgr_image, axis=2).astype(np.uint8)
    gray_hwc_image = gray_image[..., None]
    alpha = np.full(gray_image.shape, 192, dtype=np.uint8)
    bgra_image = np.dstack((bgr_image, alpha))

    # Frames for Watch @diff(frame_curr, frame_prev) and @overlay(...)
    frame_prev = bgr_image.copy()
    frame_curr = bgr_image.copy()
    frame_curr[40:120, 80:180, 2] = np.clip(
        frame_curr[40:120, 80:180, 2].astype(np.int32) + 85, 0, 255
    ).astype(np.uint8)
    frame_curr[140:200, 190:260, 1] = np.clip(
        frame_curr[140:200, 190:260, 1].astype(np.int32) - 65, 0, 255
    ).astype(np.uint8)

    # Multi-precision scientific images
    uint16_depth = np.linspace(0, 65535, gray_image.size, dtype=np.uint16).reshape(gray_image.shape)
    yy, xx = np.mgrid[0:240, 0:320].astype(np.float32)
    int16_signed_image = (
        np.sin(xx / 18.0 + step_index * 0.4) * np.cos(yy / 22.0) * 20000.0
    ).astype(np.int16)
    seg_label_map = create_label_map()

    float_image = gray_image.astype(np.float32) / 255.0
    float_hdr_image = float_image * np.float32(4.0)
    float_nan_inf_image = float_image.copy()
    float_nan_inf_image[16:40, 24:120] = np.nan
    float_nan_inf_image[48:72, 24:120] = np.inf
    float_nan_inf_image[80:104, 24:120] = -np.inf

    # 2-channel optical flow (select Flow HSV in Image Watch)
    optical_flow_2ch = create_optical_flow()

    # Non-contiguous & multi-dim tensor layouts
    non_contiguous_image = bgr_image[::2, 1::2]
    horizontally_flipped_image = bgr_image[:, ::-1]
    chw_image = np.transpose(bgr_image, (2, 0, 1))
    nhwc_batch_image = np.stack((bgr_image, 255 - bgr_image, frame_curr, np.roll(bgr_image, 80, axis=1)), axis=0)
    nchw_batch_image = np.transpose(nhwc_batch_image, (0, 3, 1, 2))

    # Ultra-high-resolution virtual broadcast arrays (16000 x 16000 lazy readMemory)
    large_row = np.linspace(0, 65535, 16000, dtype=np.uint16)
    large_uint16_image = np.broadcast_to(large_row, (16000, 16000))
    large_bgr_pixel = np.array([[[1024, 32768, 65535]]], dtype=np.uint16)
    large_bgr_uint16_image = np.broadcast_to(large_bgr_pixel, (16000, 16000, 3))

    # 3D Point Clouds (NumPy direct Nx3 / Nx6, @pc Nx4 intensity, pure Python list/tuple)
    n_pts = 400
    t = np.linspace(0.0, 4.0 * math.pi, n_pts, dtype=np.float32)
    np_cloud_xyz = np.column_stack((
        np.cos(t) * (1.0 + 0.15 * t),
        np.sin(t) * (1.0 + 0.15 * t),
        np.linspace(-2.0, 2.0, n_pts, dtype=np.float32) + step_index * 0.25,
    )).astype(np.float32)

    u = np.linspace(0.0, 2.0 * math.pi, 20, dtype=np.float32)
    v = np.linspace(0.0, 2.0 * math.pi, 20, dtype=np.float32)
    uu, vv = np.meshgrid(u, v)
    uu = uu.reshape(-1)
    vv = vv.reshape(-1)
    r_major, r_minor = 2.0, 0.7
    tx = (r_major + r_minor * np.cos(vv)) * np.cos(uu)
    ty = (r_major + r_minor * np.cos(vv)) * np.sin(uu)
    tz = r_minor * np.sin(vv)
    cr = ((np.sin(uu) * 0.5 + 0.5) * 255.0).astype(np.float32)
    cg = ((np.cos(vv) * 0.5 + 0.5) * 255.0).astype(np.float32)
    cb = ((tz / r_minor * 0.5 + 0.5) * 255.0).astype(np.float32)
    np_cloud_xyzrgb = np.column_stack((tx, ty, tz, cr, cg, cb)).astype(np.float32)

    ring_ang = np.linspace(0.0, 2.0 * math.pi, n_pts, dtype=np.float32)
    ring_rad = 3.0 + 0.4 * np.sin(ring_ang * 6.0)
    np_cloud_xyzi = np.column_stack((
        ring_rad * np.cos(ring_ang),
        ring_rad * np.sin(ring_ang),
        0.5 * np.sin(ring_ang * 3.0),
        0.5 + 0.5 * np.cos(ring_ang * 4.0),
    )).astype(np.float32)

    list_cloud_xyz = [[float(p[0]), float(p[1]), float(p[2])] for p in np_cloud_xyz[:120]]
    tuple_cloud_xyz = tuple((float(p[0]), float(p[1]), float(p[2])) for p in np_cloud_xyz[:120])

    # 1D & 2D Curves (NumPy + Python list/tuple)
    sx = np.linspace(0.0, 12.0, 256, dtype=np.float64)
    np_signal_1d = np.exp(-sx * 0.18) * np.sin(sx * 2.5 + step_index * 0.5)
    np_signal_1d[110:122] = np.nan  # Demonstrates automatic NaN gap break

    theta = np.linspace(0.0, 6.0 * math.pi, 200, dtype=np.float64)
    rad = np.linspace(0.1, 1.0, 200, dtype=np.float64)
    np_scatter_2d = np.column_stack((rad * np.cos(theta), rad * np.sin(theta)))

    list_signal_1d = [round(math.sin(i * 0.25 + step_index * 0.3) * math.exp(-i * 0.02), 5) for i in range(64)]
    list_signal_1d[24] = float("nan")
    tuple_signal_1d = tuple(math.cos(i * 0.2) for i in range(64))
    list_scatter_2d = [[math.sin(2.0 * a), math.sin(3.0 * a)] for a in [k * 0.08 for k in range(100)]]
    tuple_scatter_2d = tuple((math.cos(k * 0.1), math.sin(k * 0.1)) for k in range(80))

    # Optional OpenCV UMat
    cv2_umat_image = None
    try:
        import cv2

        cv2_umat_image = cv2.UMat(bgr_image)
    except ImportError:
        pass

    # Optional Pillow images
    pillow_image = None
    pillow_rgba_image = None
    try:
        from PIL import Image

        pillow_image = Image.fromarray(rgb_image)
        pillow_rgba_image = Image.fromarray(np.dstack((rgb_image, alpha)), mode="RGBA")
    except ImportError:
        pass

    # Optional PyTorch tensors (CPU + optional CUDA)
    torch_tensor = None
    torch_float_tensor = None
    torch_nchw_batch = None
    torch_signal_1d = None
    torch_cuda_tensor = None
    try:
        import torch

        torch_tensor = torch.from_numpy(rgb_image.copy()).permute(2, 0, 1)
        torch_float_tensor = torch_tensor.to(torch.float32) / 255.0
        torch_nchw_batch = torch.from_numpy(nchw_batch_image[:, :, ::4, ::4].copy()).to(torch.float32) / 255.0
        torch_signal_1d = torch.linspace(0.0, 10.0, 128).sin()
        if torch.cuda.is_available():
            torch_cuda_tensor = torch_float_tensor.cuda()
    except ImportError:
        pass

    # Optional Open3D / Trimesh point clouds
    open3d_cloud = None
    try:
        import open3d as o3d

        open3d_cloud = o3d.geometry.PointCloud()
        open3d_cloud.points = o3d.utility.Vector3dVector(np_cloud_xyzrgb[:, :3].astype(np.float64))
        open3d_cloud.colors = o3d.utility.Vector3dVector((np_cloud_xyzrgb[:, 3:6] / 255.0).astype(np.float64))
    except ImportError:
        pass

    trimesh_cloud = None
    try:
        import trimesh

        trimesh_cloud = trimesh.PointCloud(
            vertices=np_cloud_xyzrgb[:, :3],
            colors=np.clip(np_cloud_xyzrgb[:, 3:6], 0, 255).astype(np.uint8),
        )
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
        if isinstance(value, (np.ndarray, list, tuple))
        or name in {
            "cv2_umat_image",
            "pillow_image",
            "pillow_rgba_image",
            "torch_tensor",
            "torch_float_tensor",
            "torch_nchw_batch",
            "torch_signal_1d",
            "torch_cuda_tensor",
            "open3d_cloud",
            "trimesh_cloud",
        }
    }

    if pause:
        # Recommended Watch expressions to paste into Image Watch:
        #   @pc(np_cloud_xyzi)
        #   @diff(frame_curr, frame_prev)
        #   @overlay(bgr_image, seg_label_map, 0.45)
        #   @slice(nchw_batch_image, 2)
        #   @grid(nchw_batch_image, 2, 4)
        #   @norm(@diff(@slice(nchw_batch_image, 0), @slice(nchw_batch_image, 2)))
        breakpoint()

    return cases


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--no-break",
        action="store_true",
        help="Build all sample values without entering the debugger.",
    )
    parser.add_argument(
        "--steps",
        type=int,
        default=1,
        help="Number of simulated frame iterations for Pin/Refresh testing.",
    )
    args = parser.parse_args()
    total_cases = 0
    for step_idx in range(max(1, args.steps)):
        cases = debug_image_cases(pause=not args.no_break, step_index=step_idx)
        total_cases = len(cases)
    print(f"Created {total_cases} Python Image Watch cases ({max(1, args.steps)} step(s)).")


if __name__ == "__main__":
    main()
