# Image Watch for VS Code

Inspect image-like values while a debugger is paused. The extension currently supports common image files, camera RAW files through LibRaw, NumPy arrays, Pillow images, PyTorch tensors, and OpenCV `cv::Mat` values exposed by compatible C++ debug adapters.

## Features

- Scan supported variables in the active stack frame
- Add persistent watch expressions
- Expand nested values in VS Code's VARIABLES view and click the inline magnifier on a supported image value
- Load DNG and other camera RAW formats (`CR2`, `CR3`, `NEF`, `ARW`, `RAF`, and more)
- Switch loaded DNG files between LibRaw-rendered `sRGB` and the original camera-space `RAW` data
- Open from the debug toolbar or with `Ctrl+Shift+I`
- Zoom, pan, inspect pixels, link same-sized views, show grayscale histograms, and apply a heatmap
- Optional automatic scan at the first breakpoint of a debug session
- Package and install the local extension with `./pack.ps1`

## Development

```powershell
npm install
npm run compile
npm run lint
npm test
./pack.ps1
```

Press `F5` in VS Code to start an Extension Development Host.

## Debug Samples

Use the `Image Watch: Python sample` launch configuration to inspect deterministic NumPy arrays, optional Pillow/PyTorch values, non-contiguous layouts, virtual `16000 x 16000` arrays, and nested values under `debug_pipeline` and `debug_image_registry` from [main.py](examples/python/main.py). The sample pauses after all values are initialized. Run `python examples/python/main.py --no-break` for a non-interactive smoke test.

The [C++ OpenCV sample](examples/cpp/README.md) covers continuous and strided `cv::Mat` values with one, three, and four channels. On Windows, the included task uses the MSVC CMake generator and the OpenCV package at `C:\opencv`; update `OpenCV_DIR` in `.vscode/tasks.json` when OpenCV is installed elsewhere. Start it with the `Image Watch: C++ sample (MSVC)` launch configuration.

## Architecture

Debugger access, container extraction, data transformation, state management, and rendering are separate layers. See [docs/architecture.md](docs/architecture.md) for the module boundaries and the process for adding new containers or runtimes.

The domain protocol already reserves a point-cloud visualization type. Planned extractors include `cv::GpuMat`, Eigen, LibTorch, PCL/Open3D, and additional PyTorch tensor layouts. A Rust provider can be added later without changing the panel or existing renderers.

## License

The extension is MIT licensed. LibRaw is distributed under the CDDL 1.0 option
of its dual license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for
third-party licenses, copyright notices, and corresponding source availability.
