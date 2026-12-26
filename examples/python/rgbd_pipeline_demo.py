"""Realistic multi-step RGB-D perception pipeline for Image Watch.

Requires: numpy, pillow, opencv-python-headless (or opencv-python), trimesh.
Optionally uses torch and open3d when installed.

On every step, the same stack frame contains:
  - 2D images (cv2 BGR / gray / Canny / Gaussian / UMat / uint16 depth / flow / labels / NaN+Inf / PIL RGBA)
  - 3D point clouds (back-projected Nx6 XYZRGB, Nx4 XYZI for @pc, trimesh.PointCloud, optional Open3D)
  - 1D/2D curves (depth scanline profile, reprojection error with NaN gap, 2D camera trajectory, keypoints)
"""

from __future__ import annotations

import argparse
import math
import sys

try:
    import cv2
    import numpy as np
    from PIL import Image
    import trimesh
except ImportError as exc:
    print(
        f"Missing required dependency ({exc.name}). Install with:\n"
        "  pip install -r examples/python/requirements.txt\n"
        "Or run the zero-dependency sample instead:\n"
        "  python3 examples/python/pure_python_sample.py",
        file=sys.stderr,
    )
    raise SystemExit(1)


def _synthesize_rgbd(step: int, width: int = 320, height: int = 240) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    phase = step * 0.45
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    fx = xx / max(width - 1, 1)
    fy = yy / max(height - 1, 1)
    cx = (fx - 0.5) * 2.0
    cy = (fy - 0.5) * 2.0
    radius = np.hypot(cx, cy)

    # Synthetic BGR scene with moving ring & corner blocks
    b = np.clip(fx * 255.0, 0, 255).astype(np.uint8)
    g = np.clip(fy * 255.0, 0, 255).astype(np.uint8)
    r = np.clip(127.5 + 127.5 * np.sin(radius * 10.0 - phase), 0, 255).astype(np.uint8)
    bgr = np.dstack((b, g, r))
    ox = int(12 * math.sin(phase))
    oy = int(8 * math.cos(phase))
    cv2.rectangle(bgr, (36 + ox, 32 + oy), (128 + ox, 118 + oy), (255, 255, 255), 3)
    cv2.rectangle(bgr, (56 + ox, 52 + oy), (108 + ox, 98 + oy), (20, 20, 20), -1)
    cv2.circle(bgr, (220 - ox, 145 + oy), 42, (255, 240, 40), -1)
    cv2.circle(bgr, (220 - ox, 145 + oy), 20, (15, 20, 180), -1)

    # Synthetic millimeter uint16 depth map
    depth_m = 1.2 + 1.8 * radius + 0.3 * np.sin(fx * 6.0 + phase)
    depth_u16 = np.clip(depth_m * 1000.0, 0, 65535).astype(np.uint16)

    # 2-channel vortex optical flow (Flow HSV)
    flow_2ch = np.dstack((-cy * 10.0 + math.sin(phase) * 2.0, cx * 10.0)).astype(np.float32)
    return bgr, depth_u16, flow_2ch


def run_pipeline(steps: int = 3, pause: bool = True) -> dict[str, object]:
    camera_traj_list: list[list[float]] = []
    reproj_error_list_1d: list[float] = []
    last_summary: dict[str, object] = {}

    for step in range(steps):
        bgr_frame, depth_u16, optical_flow_2ch = _synthesize_rgbd(step)
        rgb_frame = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2RGB)
        gray_frame = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2GRAY)
        blurred_frame = cv2.GaussianBlur(gray_frame, (7, 7), 1.5)
        edges_canny = cv2.Canny(blurred_frame, 45, 130)
        cv2_umat_frame = cv2.UMat(bgr_frame)

        # Float32 residual map with intentional NaN/+Inf/-Inf bands
        depth_f32_nan_inf = depth_u16.astype(np.float32) * 0.001
        depth_f32_nan_inf[12:24, 16:72] = np.nan
        depth_f32_nan_inf[28:40, 16:72] = np.inf
        depth_f32_nan_inf[44:56, 16:72] = -np.inf

        # Semantic segmentation label map (for Label colormap / @overlay)
        seg_labels = np.zeros(gray_frame.shape, dtype=np.int32)
        seg_labels[depth_u16 < 1900] = 1
        seg_labels[(depth_u16 >= 1900) & (depth_u16 < 2600)] = 2
        seg_labels[edges_canny > 0] = 3

        # Pillow RGBA frame
        alpha = np.where(seg_labels > 0, 255, 140).astype(np.uint8)
        pil_rgba_frame = Image.fromarray(np.dstack((rgb_frame, alpha)), mode="RGBA")

        # Back-project strided depth grid to 3D point clouds
        h, w = depth_u16.shape
        ys = np.arange(0, h, 8)
        xs = np.arange(0, w, 8)
        grid_y, grid_x = np.meshgrid(ys, xs, indexing="ij")
        z_pts = depth_u16[grid_y, grid_x].astype(np.float32) * 0.001
        x_pts = (grid_x.astype(np.float32) - w * 0.5) * z_pts / 220.0
        y_pts = (grid_y.astype(np.float32) - h * 0.5) * z_pts / 220.0
        rgb_pts = rgb_frame[grid_y, grid_x].astype(np.float32)
        xyz_pts = np.stack((x_pts, y_pts, z_pts), axis=-1).reshape(-1, 3)
        rgb_flat = rgb_pts.reshape(-1, 3)

        cloud_xyzrgb = np.hstack((xyz_pts, rgb_flat)).astype(np.float32)
        intensity = np.clip(gray_frame[grid_y, grid_x].astype(np.float32).reshape(-1, 1) / 255.0, 0.0, 1.0)
        cloud_xyzi = np.hstack((xyz_pts, intensity)).astype(np.float32)
        trimesh_cloud = trimesh.PointCloud(
            vertices=xyz_pts,
            colors=np.clip(rgb_flat, 0, 255).astype(np.uint8),
        )

        # Optional Open3D & PyTorch integrations
        open3d_cloud = None
        try:
            import open3d as o3d

            open3d_cloud = o3d.geometry.PointCloud()
            open3d_cloud.points = o3d.utility.Vector3dVector(xyz_pts.astype(np.float64))
            open3d_cloud.colors = o3d.utility.Vector3dVector((rgb_flat / 255.0).astype(np.float64))
        except ImportError:
            pass

        torch_nchw_batch = None
        try:
            import torch

            small = cv2.resize(rgb_frame, (64, 48), interpolation=cv2.INTER_AREA)
            batch_np = np.stack((small, 255 - small), axis=0).transpose(0, 3, 1, 2).astype(np.float32) / 255.0
            torch_nchw_batch = torch.from_numpy(batch_np.copy())
        except ImportError:
            pass

        # 1D & 2D telemetry curves updated across steps
        depth_profile_1d = depth_u16[h // 2, :].astype(np.float64) * 0.001
        err_sample = 0.8 * math.exp(-step * 0.35) + 0.08 * math.sin(step * 1.4)
        reproj_error_list_1d.extend([round(err_sample + 0.02 * math.cos(k), 5) for k in range(16)])
        if step == 0 and len(reproj_error_list_1d) > 8:
            reproj_error_list_1d[8] = float("nan")

        angle = step * 0.5
        camera_traj_list.extend([
            [math.cos(angle + k * 0.08) * (1.0 + 0.1 * step), math.sin(angle + k * 0.08)]
            for k in range(16)
        ])
        camera_traj_2d = np.asarray(camera_traj_list, dtype=np.float64)

        edge_ys, edge_xs = np.nonzero(edges_canny)
        if len(edge_xs) > 0:
            pick = np.linspace(0, len(edge_xs) - 1, num=min(120, len(edge_xs)), dtype=int)
            keypoints_list_2d = [[float(edge_xs[i]), float(edge_ys[i])] for i in pick]
        else:
            keypoints_list_2d = [[0.0, 0.0]]

        if pause:
            breakpoint()  # BP_PYTHON_RGBD_PIPELINE

        last_summary = {
            "step": step,
            "cv2_version": cv2.__version__,
            "numpy_version": np.__version__,
            "trimesh_points": int(len(trimesh_cloud.vertices)),
            "cloud_xyzrgb_shape": cloud_xyzrgb.shape,
            "cloud_xyzi_shape": cloud_xyzi.shape,
            "depth_profile_len": int(depth_profile_1d.shape[0]),
            "camera_traj_shape": camera_traj_2d.shape,
            "keypoints_count": len(keypoints_list_2d),
            "reproj_error_len": len(reproj_error_list_1d),
            "pil_size": pil_rgba_frame.size,
            "has_umat": isinstance(cv2_umat_frame, cv2.UMat),
            "has_open3d": open3d_cloud is not None,
            "has_torch": torch_nchw_batch is not None,
            "seg_classes": int(seg_labels.max()),
            "flow_shape": optical_flow_2ch.shape,
            "has_nan_inf": bool(np.isnan(depth_f32_nan_inf).any() and np.isinf(depth_f32_nan_inf).any()),
        }

    return last_summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-break", action="store_true", help="Run without hitting breakpoint().")
    parser.add_argument("--steps", type=int, default=3, help="Number of RGB-D loop iterations (default: 3).")
    args = parser.parse_args()
    steps = max(1, args.steps)
    summary = run_pipeline(steps=steps, pause=not args.no_break)
    print(f"RGB-D pipeline finished ({steps} steps): {summary}")


if __name__ == "__main__":
    main()
