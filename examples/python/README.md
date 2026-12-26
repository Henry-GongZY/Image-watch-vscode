# Python Samples for Image Watch

Four progressive Python debug samples are provided (plus [pyproject.toml](pyproject.toml) and [requirements.txt](requirements.txt)):

| Script | Dependencies | What It Tests |
| :--- | :--- | :--- |
| [rgbd_pipeline_demo.py](rgbd_pipeline_demo.py) | `numpy`, `pillow`, `opencv-python-headless`, `trimesh` (optional `open3d`, `torch`) | Realistic multi-step RGB-D perception loop: **2D** (`cv2` BGR/gray/Canny/Gaussian/`cv2.UMat`/`uint16` depth/optical flow/labels/`NaN`+`Inf`/Pillow RGBA), **3D** (back-projected `(N, 6)` XYZRGB, `(N, 4)` XYZI, `trimesh.PointCloud`), and **1D/2D** (depth scanline, reprojection error w/ `NaN` gap, camera trajectory, edge keypoints) all in the same stack frame. |
| [main.py](main.py) | `numpy` (optional `pillow`, `opencv-python`, `torch`, `open3d`, `trimesh`) | Full type showcase: multi-dtype 2D images, `NaN`/`Inf` highlights, 2-channel **Flow HSV**, segmentation labels, non-contiguous/CHW/NCHW/NHWC tensors, `16000 × 16000` lazy arrays, `cv2.UMat`, NumPy `(N, 3)`/`(N, 6)` point clouds, `(N,)`/`(N, 2)` curves, nested `debug_pipeline`, and `--steps N`. |
| [watch_operators_demo.py](watch_operators_demo.py) | `numpy` | Ready-to-paste examples for all 14 Watch operators (`@diff`, `@absdiff`, `@band`, `@norm`, `@clamp`, `@thresh`, `@flip`, `@rot90`, `@rot180`, `@rot270`, `@crop`, `@overlay`, `@slice`, `@grid`, `@pc`) plus nested composition. |
| [pure_python_sample.py](pure_python_sample.py) | None (optional `pillow`) | Zero-dependency pure-Python 3D `list`/`tuple` point clouds, 1D line plots (with `NaN` gap), 2D Lissajous/circle scatter plots, and optional Pillow `RGB`/`RGBA`/`L` images. |

## Setup & Usage

```bash
# Recommended: install real-dependency stack in an isolated venv
python3 -m venv examples/python/.venv
examples/python/.venv/bin/pip install -r examples/python/requirements.txt

# Non-interactive smoke checks
examples/python/.venv/bin/python examples/python/rgbd_pipeline_demo.py --no-break --steps 2
examples/python/.venv/bin/python examples/python/main.py --no-break
examples/python/.venv/bin/python examples/python/watch_operators_demo.py --no-break

# Zero-dependency fallback
python3 examples/python/pure_python_sample.py --no-break
```

In VS Code, open **Run and Debug** and choose:
- `Image Watch: Python RGB-D Pipeline`
- `Image Watch: Python sample`
- `Image Watch: Python Watch Operators`
- `Image Watch: Python Pure (No NumPy)`
