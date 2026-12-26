# Image Watch Sample Projects

Comprehensive examples split into **real-dependency projects** (matching production DWARF/PDB/Python environments), **zero-dependency offline fixtures** (for CI and SDK-free machines), and **standalone scientific/3D files**.

> All `examples/**` directories are excluded from the packaged `.vsix` via `.vscodeignore`.

## 1. Real-Dependency Projects (Production SDKs / Crates / Wheels)

| Directory | Real Dependencies | VS Code Launch Config | Modalities in Same Frame |
| :--- | :--- | :--- | :--- |
| [cpp-real/](cpp-real/README.md) | **OpenCV**, **Eigen3**, **Qt6/Qt5**, **PCL** (auto-detected; optional **LibTorch** / **Open3D**) + `vcpkg.json` | `Image Watch: C++ Real-Deps Multi-Modal` | **2D + 3D + 1D/2D** (multi-step RGB-D perception loop with smart/weak pointers, raw `@mem`, and Watch ops) |
| [cpp/](cpp/README.md) | **OpenCV 4 / 5** (auto-fallback to `libopencv-core-dev` + `libopencv-imgproc-dev`, or `IMAGE_WATCH_FORCE_MOCK=ON`) | `Image Watch: C++ sample` | **2D + 3D** (`cv::Mat`/`Mat_<T>`, `CV_8U`–`CV_64F`, 4D DNN blob, line-scan strip, `cv::UMat`, `cv::Ptr`, `cv::Point3f/d`) |
| [rust-real/](rust-real/README.md) | **image 0.25**, **ndarray 0.16**, **glam 0.29**, **nalgebra 0.33**, **mint 0.5** | `Image Watch: Rust Real-Deps Sample` | **2D + 3D** (`ImageBuffer`, `DynamicImage`, C/F/3D/4D `ndarray`, `[f32;3]`/`[f64;3]`/`glam`/`nalgebra`/`mint`, `@mem`) |
| [python/](python/README.md) | **numpy**, **pillow**, **opencv-python-headless**, **trimesh** (`pyproject.toml` / `requirements.txt`; optional `torch`, `open3d`) | `Image Watch: Python RGB-D Pipeline`, `Image Watch: Python sample`, `Image Watch: Python Watch Operators` | **2D + 3D + 1D/2D** (multi-step RGB-D loop with `cv2`, `cv2.UMat`, Pillow RGBA, `(N, 6)`/`trimesh` clouds, telemetry curves, Watch DSL) |

## 2. Zero-Dependency Offline Fixtures

| Directory | Stack | VS Code Launch Config | Coverage |
| :--- | :--- | :--- | :--- |
| [cpp-multimodal/](cpp-multimodal/README.md) | C++17 + CMake (ABI-exact, no SDKs) | `Image Watch: C++ Multi-Modal Sample` | Eigen, LibTorch CPU/CUDA skip, Qt5/Qt6, ROS 2 `Image` & `PointCloud2`, PCL, Open3D, OpenCV `Point3`, C arrays, smart/weak ptrs |
| [rust/](rust/README.md) | Rust 2021 + Cargo (ABI-exact, no crates.io) | `Image Watch: Rust Sample` | `ImageBuffer`, `DynamicImage`, `ndarray` C/F/3D, `[f32;3]`/`[f64;3]`/`glam`/`nalgebra`, `@mem` |
| [python/pure_python_sample.py](python/pure_python_sample.py) | Stock Python 3 (optional Pillow) | `Image Watch: Python Pure (No NumPy)` | Pure `list`/`tuple` 3D point clouds & 1D/2D curves |
| [cpp/mock_main.cpp](cpp/mock_main.cpp) | C++17 (`-DIMAGE_WATCH_FORCE_MOCK=ON`) | *(Auto-selected without OpenCV)* | Self-contained OpenCV 5 ABI fixture (`CV_16BF`, `CV_Bool`, etc.) |

## 3. Standalone Files

| Directory | Contents |
| :--- | :--- |
| [files/](files/README.md) | Pure stdlib generator + **18 ready-to-drop fixtures**: `.npy` (6), `.pfm` (2), `.pgm`/`.ppm` (2), uncompressed `.tiff` LE/BE (2), `.png` RGBA (1), `.ply` (2), `.pcd` ASCII/binary/LZF `binary_compressed` (3) |

## Automated Smoke Verification

```bash
# Offline fixtures + mock C++ + ABI-exact multimodal + ABI-exact Rust
node test-assets/ci/run-examples-smoke.js

# Real upstream SDKs/crates/wheels (requires OpenCV, Eigen3, Qt6/5, PCL, Cargo network, Python venv)
PYTHON_BIN=/tmp/iw-real-py-venv/bin/python node test-assets/ci/run-real-examples-smoke.js
```

## Watch Expression Cheat Sheet

```text
# Raw memory (tightly packed & strided)
@mem(raw_a_ptr, float32, 1, 32, 24)
@mem(raw_rgb_strided_ptr, u8, rgb, 32, 24, 128)
@mem(raw_f32_ptr, f32, 1, 32, 24)

# Tensor slicing & batch grid contact sheets
@slice(cv_dnn_blob, 1)
@grid(cv_dnn_blob, 2, 2)
@slice(nchw_nd, 1)
@grid(nchw_nd, 2, 2)

# Diff, norm, clamp, thresh, band, overlay, geometry & point cloud
@diff(frame_prev, frame_curr)
@absdiff(frame_prev, frame_curr)
@norm(@diff(eigen_heatmap_col, eigen_heatmap_row))
@clamp(float_nan_inf_image, -1, 1)
@thresh(gray_image, 128)
@band(rgb_image, r)
@overlay(gray_image, seg_label_map, 0.45)
@crop(rgb_image, 4, 4, 16, 16)
@flip(rgb_image, h)
@rot90(rgb_image)
@rot180(rgb_image)
@rot270(rgb_image)
@pc(cloud_xyzi)
```
