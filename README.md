<div align="center">
  <img src="media/icon.png" alt="Image Watch Logo" width="124" height="124">

  <h1>Image Watch for VS Code</h1>

  <p><strong>Real-time 2D Image, 3D Point Cloud &amp; 1D/2D Signal Inspector for Visual Studio Code Debugging</strong></p>

  <p>
    <a href="https://github.com/Henry-GongZY/Image-watch-vscode/actions/workflows/build.yml"><img src="https://github.com/Henry-GongZY/Image-watch-vscode/actions/workflows/build.yml/badge.svg" alt="Build VSIX"></a>
    <img src="https://img.shields.io/badge/version-0.2.0-007ACC?logo=visualstudiocode&logoColor=white" alt="Version 0.2.0">
    <img src="https://img.shields.io/badge/VS%20Code-%5E1.85.0-0066B8" alt="VS Code ^1.85.0">
    <img src="https://img.shields.io/badge/runtimes-Python%20%7C%20C%2B%2B%20%7C%20Rust-0E7490" alt="Runtimes: Python | C++ | Rust">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="License: MITNC-1.1"></a>
  </p>

  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="#-highlights">Highlights</a> ·
    <a href="#-supported-types">Supported Types</a> ·
    <a href="#-debugger-support">Debuggers</a> ·
    <a href="#-watch-operators--raw-memory">Watch Operators</a> ·
    <a href="#-file-loading--export">Files &amp; Export</a> ·
    <a href="#-quick-start--shortcuts">Quick Start</a> ·
    <a href="#%EF%B8%8F-configuration">Configuration</a> ·
    <a href="#%EF%B8%8F-architecture--development">Architecture</a>
  </p>
</div>

---

**Image Watch** brings native, zero-boilerplate visual debugging to VS Code. Pause at any breakpoint in **Python**, **C++**, or **Rust** to inspect in-memory tensors, matrices, GPU buffers, 3D point clouds, and 1D/2D curves — or drag scientific images, camera RAW files, and `.ply`/`.pcd` clouds straight into the viewer without an active debug session.

## ✨ Highlights

- **🖼️ Multi-Precision 2D Image Viewer** — Inspect `uint8`, `int8`, `uint16`, `int16`, `int32`, `uint32`, `int64`, `uint64`, `float16`, `bfloat16`, `float8`, `float32`, and `float64` buffers across 1–4 channels. Includes channel isolation (`R`/`G`/`B`/`A`/`Luma`), 2-channel **HSV Optical Flow**, scientific colormaps (`Jet`, `Turbo`, `Viridis`, `Magma`, `Inferno`, `Label`), dynamic range windowing (`Auto`, `P1–P99`, `Manual`), tone curves (`Linear`, `Log`, `Gamma`), underflow/saturation `Clip` and `NaN`/`Inf` highlights, **RGB/RGBA + Luma histograms** (Linear/Log), **ROI statistics**, and a **Ruler** with live **1D intensity profile**.
- **📊 Interactive 3D Point Cloud Viewer** — Hardware-accelerated WebGL orbit/pan/zoom renderer (with automatic 2D Canvas projection fallback), perspective & orthographic (`Ortho`) modes, `XY`/`XZ`/`YZ` axis presets, XY ground grid, wireframe bounding box, `Auto`/`RGB`/`Height (Z)`/`Intensity`/`Solid` coloring, point picking, and a 2-point **3D Ruler**.
- **📈 1D Line & 2D Scatter Plotter** — HiDPI canvas plotter for 1D signals/vectors and 2D `(x, y)` trajectories with `Line` / `Line+Pts` / `Points` style cycling, automatic `NaN`/`Inf` gap breaks, pan/zoom/reset, hover crosshair, and finite summary statistics (`min`, `max`, `mean`, `std`).
- **🧮 Composable Watch DSL & Raw Memory** — Visualize arbitrary memory addresses via `@mem(addr, fmt, ch, w, h[, stride])` and compose cross-language operators (`@diff`, `@absdiff`, `@norm`, `@clamp`, `@thresh`, `@band`, `@overlay`, `@slice`, `@grid`, `@crop`, `@flip`, `@rot90/180/270`, `@pc`) up to 8 levels deep.
- **🚀 Ultra-Large & GPU Buffer Streaming** — Viewport-tiled lazy DAP `readMemory` up to `16000 × 16000` (and `131072 px` line-scan sensors) without copying full buffers, bounded 4 MiB native overview thumbnails, and `cv::cuda::GpuMat` device-to-host ROI transfers.
- **📂 Standalone File Drop, Snapshots & Lossless Export** — Drag-and-drop standard images, `.npy` / `.pfm` / `.pgm` / `.ppm` / uncompressed `.tiff`, 19 camera RAW formats via **LibRaw WASM** (including `DNG` `sRGB` ↔ sensor `RAW` switching), and `.ply` / `.pcd` point clouds. **Pin** frozen snapshots across debug steps, copy rendered views to the clipboard, or export `.png`, `.npy`, `.ply`, and `.csv`.

---

## ⚡ Supported Types

### Python

| Category | Type | Viewer |
| :--- | :--- | :--- |
| **Image (2D)** | `PIL.Image.Image` | 🖼️ Image Viewer |
| | `numpy.ndarray` shape `(H, W)` / `(H, W, 3)` / `(H, W, 4)` | 🖼️ Image Viewer |
| | `torch.Tensor` 2D / 3D / 4D (`HW`, `CHW`, `HWC`, `NCHW`, `NHWC`, CPU & CUDA) | 🖼️ Image Viewer |
| | `cv2.UMat` | 🖼️ Image Viewer |
| **Point Cloud (3D)** | `numpy.ndarray` shape `(N, 3)` — XYZ | 📊 3D Viewer |
| | `numpy.ndarray` shape `(N, 6)` — XYZ + RGB | 📊 3D Viewer |
| | `open3d.geometry.PointCloud` & `trimesh` (`PointCloud` / `Trimesh`) | 📊 3D Viewer |
| | `list` / `tuple` of 3-element numeric sequences | 📊 3D Viewer |
| **Curve (1D / 2D)** | `numpy.ndarray` shape `(N,)` & 1D `torch.Tensor` | 📈 1D Line Plot |
| | `numpy.ndarray` shape `(N, 2)` | 📈 2D Scatter Plot |
| | `list` / `tuple` of numeric scalars | 📈 1D Line Plot |
| | `list` / `tuple` of 2-element numeric sequences | 📈 2D Scatter Plot |

### C++

| Category | Type | Viewer |
| :--- | :--- | :--- |
| **Image (2D)** | `cv::Mat` / `cv::Mat_<T>` (OpenCV 4 & OpenCV 5, all 15 depths, 2D & 3D/4D DNN blobs; opt-in `cv::UMat`) | 🖼️ Image Viewer |
| | `cv::cuda::GpuMat` (OpenCV CUDA device memory) | 🖼️ Image Viewer |
| | `Eigen::Matrix<T,R,C>` / `Eigen::Array<T,R,C>` / `Eigen::Map<...>` (`rows > 1, cols > 2`) | 🖼️ Image Viewer |
| | `at::Tensor` / `torch::Tensor` (LibTorch CPU 2D / 3D / 4D) | 🖼️ Image Viewer |
| | `QImage` (Qt5 / Qt6) | 🖼️ Image Viewer |
| | `sensor_msgs::msg::Image` (ROS 2, **GDB**) | 🖼️ Image Viewer |
| | `shared_ptr<T>` / `unique_ptr<T>` / `weak_ptr<T>` / `cv::Ptr<T>` / `T*` for any image type `T` | 🖼️ Image Viewer |
| **Point Cloud (3D)** | `pcl::PointCloud<PointXYZ>` / `<PointXYZRGB>` / `<PointXYZRGBA>` / `<PointXYZI>` / `<PointNormal>` | 📊 3D Viewer |
| | `open3d::geometry::PointCloud` | 📊 3D Viewer |
| | `std::vector<cv::Point3f>` / `std::vector<cv::Point3d>` | 📊 3D Viewer |
| | `std::array<cv::Point3f, N>` / `std::array<cv::Point3d, N>` | 📊 3D Viewer |
| | `QVector<QVector3D>` / `QList<QVector3D>` (Qt5 / Qt6) | 📊 3D Viewer |
| | `sensor_msgs::msg::PointCloud2` (ROS 2, **GDB**) | 📊 3D Viewer |
| | `shared_ptr<T>` / `unique_ptr<T>` / `weak_ptr<T>` / `T*` for any point-cloud type `T` | 📊 3D Viewer |
| **Curve (1D / 2D)** | `Eigen::VectorX*` / `Eigen::RowVectorX*` / `Eigen::Vector<T, N>` / `Eigen::RowVector<T, N>` | 📈 1D Line Plot |
| | `Eigen::Matrix<T, N, 1>` / `Eigen::Matrix<T, 1, N>` / 1D `Eigen::Array*` | 📈 1D Line Plot |
| | `Eigen::Matrix<T, N, 2>` (`N × 2` matrix) | 📈 2D Scatter Plot (`col 0 = X`, `col 1 = Y`) |
| | `std::vector<T>` / `std::array<T, N>` / `T[N]` (numeric scalar `T`) | 📈 1D Line Plot |
| | `QVector<T>` / `QList<T>` (numeric scalar `T`, Qt5 / Qt6) | 📈 1D Line Plot |
| | `QPolygonF` / `QVector<QPointF>` / `QList<QPointF>` (Qt5 / Qt6) | 📈 2D Scatter Plot |
| | `QVector<QVector2D>` / `QList<QVector2D>` (Qt5 / Qt6) | 📈 2D Scatter Plot |
| | `shared_ptr<T>` / `unique_ptr<T>` / `weak_ptr<T>` / `T*` for any curve type `T` | 📈 1D / 2D Plot |

> **Eigen Runtime Routing Rules** (C++): Runtime `.rows()` and `.cols()` determine the target viewer:
> - `cols == 1` or `rows == 1` → **1D Line Plot**
> - `cols == 2` (`rows > 1`) → **2D Scatter Plot** (`X` = column 0, `Y` = column 1; respects both `ColMajor` and `RowMajor`)
> - `rows > 1` and `cols > 2` → **2D Image** (single-channel grayscale with auto-normalization enabled by default)
>
> **`cv::cuda::GpuMat`** (C++): GPU device memory cannot be read directly via DAP `readMemory`. Image Watch stages data into a bounded 4 MiB host buffer using `cudaMemcpy2D` (primary on GDB / CodeLLDB) or `GpuMat::download()` (fallback), reading only the visible ROI on zoom. GDB and CodeLLDB are fully supported. **`cppvsdbg` (MSVC, Windows)** has limited support because the MSVC expression evaluator cannot invoke functions in modules lacking debug symbols (CRT / CUDA runtime); a diagnostic warning is shown when GPU download is unavailable. Prefer GDB (Linux) or CodeLLDB (macOS / Linux) for `GpuMat` inspection.
>
> **OpenCV 4 & OpenCV 5 Dual ABI**: Supports all 15 OpenCV pixel depths (`CV_8U` through `CV_8F_E4M3FNUZ`) and automatically resolves OpenCV 4 (`channelShift = 3`) vs. OpenCV 5 (`channelShift = 5`) flag layouts per `cv::Mat`.

### Rust

| Category | Type | Viewer |
| :--- | :--- | :--- |
| **Image (2D)** | `image::ImageBuffer<P, C>` (`RgbImage`, `RgbaImage`, `GrayImage`, `GrayAlphaImage`, `Rgb32FImage`, `Rgba32FImage`) | 🖼️ Image Viewer |
| | `image::DynamicImage` (8-bit, 16-bit, and `32f` variants) | 🖼️ Image Viewer |
| | `ndarray::ArrayBase` / `Array2` / `Array3` / `Array4` / `ArrayD` / `ArrayView*` (C & Fortran order) | 🖼️ Image Viewer |
| **Point Cloud (3D)** | `Vec<[f32; 3]>` / `Vec<[f64; 3]>` | 📊 3D Viewer |
| | `Vec<glam::Vec3>` / `Vec<glam::DVec3>` / `Vec<nalgebra::Point3<T>>` / `Vec<mint::Point3<f32>>` | 📊 3D Viewer |

---

## 🔧 Debugger Support

### Python

| Debugger | Session Type | 1D / 2D Curves | 2D Images | 3D Point Clouds | Status |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **debugpy** | `python` / `debugpy` | ✅ | ✅ | ✅ | **Supported** |

> Requires the [Python extension](https://marketplace.visualstudio.com/items?itemName=ms-python.python) (`ms-python.python`) or a debugpy-compatible launch configuration.

### C++ & Rust

| Debugger | Session Type | 1D / 2D Curves | 2D Images | 3D Point Clouds | Status |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **GDB** | `cppdbg` / `rust-gdb` | ✅ | ✅ | ✅ | **Supported** |
| **vsdbg (MSVC)** | `cppvsdbg` | ✅ | ✅ | ✅ | **Supported** |
| **CodeLLDB** | `lldb` / `codelldb` | ✅ | ✅ | ✅ | **Supported** |

> **vsdbg (`cppvsdbg`)**: Requires Visual Studio 2019+. For maximum type-detection coverage on Windows/macOS/Linux (especially `cv::cuda::GpuMat` and heavily templated types), LLVM + **CodeLLDB** or **GDB** is recommended. C++ and Rust providers can coexist within the same GDB/LLDB session.

---

## 🧮 Watch Operators & Raw Memory

Switch to the **Watch** tab to evaluate variables, nested struct members, raw memory pointers, or composable cross-language operators.

### Raw Memory Inspection (`@mem`)

```text
@mem(addressExpr, format, channels, widthExpr, heightExpr[, strideBytesExpr])
```

- **`format`**: `uint8` (`u8`), `int8` (`i8`), `bool`, `uint16` (`u16`), `int16` (`i16`), `int32` (`i32`), `uint32` (`u32`), `int64` (`i64`), `uint64` (`u64`), `float16` (`f16` / `half`), `bfloat16` (`bf16`), `float32` (`f32` / `float`), `float64` (`f64` / `double`)
- **`channels`**: `1` / `gray`, `2` / `rg`, `3` / `bgr`, `rgb`, `4` / `bgra`, `rgba`
- **Examples**:
  - `@mem(raw_ptr, float32, 1, width, height)`
  - `@mem(frame.data, u8, rgb, 1920, 1080, frame.pitch)`

### Composable Watch Operators

Operators can be nested up to 8 levels deep and work uniformly across Python, C++, Rust, and `@mem(...)` operands:

| Operator | Syntax | Description |
| :--- | :--- | :--- |
| **Difference** | `@diff(a, b)` / `@absdiff(a, b)` | Per-pixel absolute difference `\|a - b\|` with `max`, `MAE`, `RMSE`, and `PSNR` metrics |
| **Normalize** | `@norm(img)` / `@norm(img, min, max)` | Min-max stretch (or explicit range `[min, max]`) to `[0, 1]` `float32` |
| **Clamp / Thresh** | `@clamp(img, min, max)` / `@thresh(img, t)` | Clamp values to `[min, max]` or binary threshold at `t` |
| **Channel Band** | `@band(img, ch)` | Extract single channel by index (`0`..`3`) or name (`r`, `g`, `b`, `a`, `gray`) |
| **Mask Overlay** | `@overlay(img, mask[, alpha])` | Alpha-blend a binary/label segmentation mask over `img` (default `alpha = 0.45`) |
| **Tensor Slice** | `@slice(tensor, idx[, idx2])` | Slice a specific batch/channel plane from a 3D/4D `cv::Mat`, LibTorch, or Python tensor |
| **Batch Grid** | `@grid(tensor[, cols[, maxItems]])` | Tile a 3D/4D batch/feature tensor into a 2D contact sheet |
| **Geometry** | `@crop(img, x, y, w, h)` | Extract rectangular sub-region `(x, y, w, h)` |
| **Flip / Rotate** | `@flip(img, h\|v\|hv)` / `@rot90(img)` / `@rot180(img)` / `@rot270(img)` | Horizontal/vertical flip or 90°/180°/270° rotation |
| **Point Cloud** | `@pc(expr)` | Explicitly interpret an `(N, 3)` / `(N, 4)` / `(N, 6)` array, tensor, or 3D vector as a point cloud |

```text
# Nested composition example: compare two batch slices and normalize the residual
@norm(@diff(@slice(pred_batch, 0), @slice(gt_batch, 0)))
```

---

## 📂 File Loading & Export

### Drag-and-Drop / `Load` Formats

| Group | Extensions | Notes |
| :--- | :--- | :--- |
| **Standard Images** | `.png`, `.jpg`, `.jpeg`, `.bmp`, `.gif`, `.webp`, `.tif`, `.tiff` | Direct viewing, zoom/pan, pixel inspection, and ROI measurement |
| **Scientific Images** | `.npy`, `.pfm`, `.pgm`, `.ppm`, `.tif`, `.tiff` | NumPy `.npy` (C/Fortran order, `u8`/`u16`/`i16`/`i32`/`f16`/`f32`/`f64`), PFM float maps, 8/16-bit PNM, and uncompressed 8/16/32-bit TIFF (LE/BE) |
| **Camera RAW** | `.dng`, `.cr2`, `.cr3`, `.nef`, `.nrw`, `.arw`, `.raf`, `.orf`, `.rw2`, `.pef`, `.srw`, `.3fr`, `.erf`, `.kdc`, `.mef`, `.mos`, `.mrw`, `.raw`, `.x3f` | Decoded via **LibRaw WASM**; `.dng` supports live toggling between rendered **`sRGB`** and uninterpolated sensor **`RAW`** |
| **3D Point Clouds** | `.ply`, `.pcd` | `.ply` (ASCII / binary LE / binary BE) and `.pcd` (ASCII / binary / LZF `binary_compressed`), auto-downsampled above `500,000` points |

### Snapshots & Export

- **Pin Snapshot**: Freeze any live 2D image, 3D point cloud, or 1D/2D plot into an independent snapshot in `Locals` to compare state across single-step execution.
- **Copy / Rendered PNG**: Copy the active view (including colormap, dynamic-range window, tone curve, or plot/3D canvas) directly to the clipboard or save as a rendered `.png`.
- **Data Export**:
  - **2D Images** → lossless `.png` or native-dtype NumPy `.npy` (v1.0)
  - **3D Point Clouds** → `.ply` (preserving XYZ, RGB, and intensity)
  - **1D / 2D Plots** → `.csv` (`index,y` or `x,y`)

---

## 🚀 Quick Start & Shortcuts

### Four Ways to Inspect While Debugging

1. **Frame Scan**: Pause at a breakpoint and click **Scan** (or the `$(eye)` icon in the VS Code Debug Toolbar) to populate all supported variables in the current stack frame.
2. **Variables Magnifier**: Click the inline zoom icon next to any supported variable in VS Code's **Variables** panel — or browse the dedicated **Image Watch Variables** view in the Run & Debug sidebar.
3. **Visualize Selection**: Highlight any expression in the editor while paused → Right-click → **Image Watch: Visualize Selection**.
4. **Watch Expressions**: Open the **Watch** tab, type a variable or `@operator(...)` expression (with built-in autocomplete and `↑`/`↓` command history), and press `Enter`.

### Keyboard & Pointer Shortcuts

| Shortcut / Gesture | Action |
| :--- | :--- |
| `Ctrl+Shift+I` (`Cmd+Shift+I` on macOS) | Open Image Watch panel |
| `Ctrl+Shift+R` (`Cmd+Shift+R` on macOS) | Refresh Watch expressions (while debugging) |
| `F` | Fit active image to viewport |
| `1` | Zoom active image to `1:1` actual pixel size (shows numeric pixel grid overlay at high zoom) |
| `↑` / `↓` | Select previous / next item in sidebar (or cycle history inside Watch input) |
| `Esc` | Cancel inline edit, clear active ROI / Ruler overlay, or close context menu |
| `Mouse Wheel` / `Drag` | Zoom centered at cursor / Pan viewport (or draw **ROI** box / **Ruler** line / orbit 3D camera) |
| `Right-Click` on preview | Toggle **LinkView** (sync zoom/pan across same-sized images), Histogram, Heatmap, Pin, Copy, or Export |

---

## ⚙️ Configuration

| Setting | Default | Description |
| :--- | :--- | :--- |
| `imageWatch.autoOpenOnFirstBreak` | `false` | Automatically open Image Watch and scan the active frame at the first breakpoint of each debug session. |
| `imageWatch.dapRequestTimeoutMs` | `10000` | Timeout in milliseconds for DAP requests (`1000`–`120000`). Increase for large C++/OpenCV binaries with heavy debug symbols. |
| `imageWatch.enableOpenCvUMat` | `false` | Allow inspecting C++ `cv::UMat` expressions in Watch mode via host memory or `getMat(cv::ACCESS_READ)`. |
| `imageWatch.persistWatchExpressions` | `true` | Persist Watch expressions per workspace across panel reloads and debug sessions. |

---

## 🏗️ Architecture & Development

Debugger access, container extraction, watch-operator transforms, state management, file decoding, and Webview rendering are strictly decoupled. Zero `vscode` imports leak into the shared protocol or Webview bundle, and the Webview enforces a per-panel cryptographic nonce CSP.

```text
VS Code Command / Editor Selection / File Drop / Webview Message
                              │
                              ▼
                       ImageWatchPanel
                      ╱               ╲
                     ▼                 ▼
          VisualizationStore     VisualizationService  ──► Watch Operators (@diff, @norm, @slice, ...)
                                        │
                                 ProviderRegistry
                        ╱───────────────┼───────────────╲
                       ▼                ▼                ▼
                Python Provider    C++ Provider    Rust Provider
                (NumPy, Torch,    (OpenCV, CUDA,   (image, DynamicImage,
                 PIL, UMat,        Eigen, Torch,    ndarray, Vec<[T;3]>)
                 Open3D, Seq)      Qt, ROS2, PCL)
                        ╲───────────────┼───────────────╱
                                        ▼
                 VisualizationItem  (image | pointCloud | plot)
                                        │
                                        ▼
             Webview Renderers  (Canvas 2D / Tiled Viewport / WebGL 3D / HiDPI Plot)
```

See [docs/architecture.md](docs/architecture.md) for layer boundaries and step-by-step instructions on adding new containers or language providers.

### Build, Test & Package Locally

```bash
npm install
npm run compile:prod   # Typecheck + esbuild minified extension & webview bundles
npm run lint           # ESLint across src/ and webview/src/
npm test               # Logic, architecture, DAP, renderer, webview CSP, and memory lifecycle suites
```

Run live debugger smoke tests (requires `g++`, `gdb`, and `python3` on Linux/macOS):

```bash
node test-assets/ci/run-cpp-gdb-smoke.js
node test-assets/ci/run-python-smoke.js
```

Package and install the local `.vsix` extension:

```bash
# macOS / Linux
./pack.sh

# Windows (PowerShell)
./pack.ps1
```

Or press `F5` in VS Code to launch an **Extension Development Host**, and explore the full suite of [sample projects](examples/README.md) (real-dependency C++ OpenCV/Eigen3/Qt6/PCL, Rust `image`/`ndarray`/`glam`/`nalgebra`/`mint`, Python RGB-D pipeline, offline ABI-exact fixtures, and 18 ready-to-drop scientific & 3D files).

---

## 📄 License

This extension is released under the [MIT + No Capture License (MITNC-1.1)](LICENSE) (`LicenseRef-MITNC-1.1`, source-available — not OSI Open Source). Camera RAW decoding uses **LibRaw**, distributed under the CDDL 1.0 option of its dual license — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party license texts, copyright notices, and source availability.
