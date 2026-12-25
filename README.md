# Image Watch for VS Code

Inspect image-like values while a debugger is paused. The extension currently supports common image files, camera RAW files through LibRaw, NumPy arrays, Pillow images, PyTorch tensors, and OpenCV `cv::Mat`/`cv::cuda::GpuMat` values exposed by compatible C++ debug adapters.

## Features

- Scan supported variables in the active stack frame (including typedefs, subclasses, pointers, and pretty-printed `cv::Mat` values)
- Full **OpenCV 4 & OpenCV 5** compatibility across all 15 pixel depths (`CV_8U` through `CV_8F_E4M3FNUZ`), 1/2/3/4 channels (including optical flow `CV_32FC2`), 3D/4D `dims > 2` DNN blobs (`NCHW`/`NHWC`/`CHW`/`HWC`), line-scan dimensions up to `131072px`, and opt-in `cv::UMat` Watch inspection
- Inspect **3D Point Clouds**: load `.ply` (ASCII/binary LE/BE) and `.pcd` (ASCII/binary/`binary_compressed` LZF) files, visualize `pcl::PointCloud<T>`, `open3d::geometry::PointCloud`, Python `open3d`/`trimesh`, Rust `Vec<[f32; 3]>`/`Vec<[f64; 3]>`/`nalgebra`/`glam`/`mint`, or any array/vector via `@pc(expr)` in Watch mode with interactive WebGL orbit/pan/zoom (automatic 2D fallback), `XY`/`XZ`/`YZ` view presets, bounding-box toggle, and `Auto`/`RGB`/`Height (Z)`/`Intensity`/`Solid` coloring
- Inspect **Eigen** (`Eigen::Matrix`/`Array`/`Map`, column-major & row-major), **LibTorch** (CPU `at::Tensor`/`torch::Tensor`), and **Rust** (`image::ImageBuffer`/`DynamicImage`, `ndarray::ArrayBase` C/F order) containers alongside OpenCV and Python
- Inspect raw native buffers via `@mem(addr, format, channels, width, height[, strideBytes])` and compose cross-language Watch operators: `@diff(a,b)` / `@absdiff(a,b)`, `@band(img,ch)`, `@norm(img[,min,max])`, `@clamp(img,min,max)`, `@thresh(img,t)`, `@flip(img,h|v|hv)`, `@rot90(img)` / `@rot180(img)` / `@rot270(img)`, and `@crop(img,x,y,w,h)`
- Analyze and transform views with channel isolation (`R`/`G`/`B`/`A`/`Luma`), 2-channel **HSV Optical Flow**, colormaps (`Jet`/`Turbo`/`Viridis`/`Magma`/`Inferno`), Auto Contrast, **Clipping Highlight** (underflow blue / saturation red), **RGB/RGBA + Luma Histogram**, float `NaN`/`Inf` health diagnostics, `BGR`/`RGB` override, `Dec`/`Hex`/`0..1` value formatting, **ROI Stats**, **Ruler** distance/angle with **1D intensity profile**, sidebar filtering, and keyboard shortcuts (`↑`/`↓`, `F`, `1`, `Esc`)
- **Visualize Selection** from the editor context menu while paused, edit Watch expressions inline with `↑`/`↓` input history, and drag-and-drop image, RAW, or point cloud files directly into the preview pane
- **Pin** frozen snapshots, **Export** images (`.png`/`.npy`) and point clouds (`.ply`), and persist Watch expressions per workspace (`imageWatch.persistWatchExpressions`)
- Add persistent watch expressions (including `std::shared_ptr<cv::Mat>`, `std::unique_ptr<cv::Mat>`, `std::optional<cv::Mat>`, and `cv::Ptr<cv::Mat>`)
- Expand nested values in VS Code's VARIABLES view and click the inline magnifier on a supported image or point-cloud value
- Load DNG and other camera RAW formats (`CR2`, `CR3`, `NEF`, `ARW`, `RAF`, and more)
- Switch loaded DNG files between LibRaw-rendered `sRGB` and the original camera-space `RAW` data
- Open from the debug toolbar or with `Ctrl+Shift+I`
- Zoom, pan, inspect pixels, link same-sized views, show grayscale or RGB histograms, and apply colormaps
- Optional automatic scan at the first breakpoint of a debug session
- Package and install the local extension with `./pack.ps1` on Windows or `./pack.sh` on macOS

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `imageWatch.autoOpenOnFirstBreak` | `false` | Automatically open Image Watch and scan the active frame at the first breakpoint of each debug session. |
| `imageWatch.dapRequestTimeoutMs` | `10000` | Timeout in milliseconds for DAP requests (`1000`–`120000`). Increase for large C++/OpenCV projects with heavy debug symbols. |
| `imageWatch.enableOpenCvUMat` | `false` | Allow inspecting `cv::UMat` expressions in Watch mode by reading host memory or calling `getMat(cv::ACCESS_READ)` when needed. |
| `imageWatch.persistWatchExpressions` | `true` | Persist Image Watch expressions per workspace across panel reloads and debug sessions. |

## Development

```powershell
npm install
npm run compile
npm run lint
npm test
./pack.ps1
```

On macOS, run the same commands from a shell and use `./pack.sh` for the last step. Make sure the VS Code `code` CLI is available in `PATH` (in VS Code, run `Shell Command: Install 'code' command in PATH` if needed).

Press `F5` in VS Code to start an Extension Development Host.

## Debug Samples

Use the `Image Watch: Python sample` launch configuration to inspect deterministic NumPy arrays, optional Pillow/PyTorch values, non-contiguous layouts, virtual `16000 x 16000` arrays, and nested values under `debug_pipeline` and `debug_image_registry` from [main.py](examples/python/main.py). The sample pauses after all values are initialized. Run `python examples/python/main.py --no-break` for a non-interactive smoke test.

The [C++ OpenCV sample](examples/cpp/README.md) covers continuous and strided `cv::Mat` values with one, three, and four channels, plus an optional CUDA `cv::cuda::GpuMat`. The included VS Code tasks build with LLDB on macOS and MSVC on Windows; start it with the `Image Watch: C++ sample` launch configuration. On Windows, the default OpenCV installation is `C:\Program Files\OpenCV`; update `OpenCV_DIR` in `.vscode/tasks.json` when OpenCV is installed elsewhere.

## Architecture

Debugger access, container extraction, data transformation, state management, and rendering are separate layers. See [docs/architecture.md](docs/architecture.md) for the module boundaries and the process for adding new containers or runtimes.

The domain protocol already reserves a point-cloud visualization type. Planned extractors include Eigen, LibTorch, PCL/Open3D, and additional PyTorch tensor layouts. A Rust provider can be added later without changing the panel or existing renderers. Large CPU `cv::Mat` values stay lazy and are read by viewport tile through DAP `readMemory`; the extension does not allocate a full-image copy. For oversized CPU Mats, the first overview also attempts a bounded debuggee-side `cv::resize` into a 4 MiB host buffer, so the fit-to-window view does not issue one DAP read per sampled source row. If the adapter rejects that side effect, the original lazy row/tile path remains available as a fallback.

`cv::cuda::GpuMat` support depends on the C++ adapter allowing side-effecting expression evaluation while paused. Image Watch allocates one bounded native host buffer (currently 4 MiB), uses `cv::cuda::resize(...).download(...)` to create a thumbnail, and downloads only the requested `GpuMat` ROI when the user zooms. The same shared buffer is serialized across concurrent tile requests and is exposed to the adapter only through normal host-memory `readMemory` calls. If the adapter rejects lambdas, `cv::cuda::resize`, or `GpuMat::download`, expose a host copy in the debuggee before the breakpoint (for example, `cv::Mat gpu_host_image; gpu_image.download(gpu_host_image);`) and visualize that `cv::Mat` instead. The extension log records the rejected expression.

The native thumbnail path requires the OpenCV CUDA warping declarations to be visible to the debuggee expression evaluator (normally by including `opencv2/cudawarping.hpp` in the target). It remains experimental until the required OpenCV/CUDA symbols and debugger-side expression evaluation have been verified on the target machine.

## License

The extension is MIT licensed. LibRaw is distributed under the CDDL 1.0 option
of its dual license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for
third-party licenses, copyright notices, and corresponding source availability.
