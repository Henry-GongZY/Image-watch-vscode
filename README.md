# Image Watch for VS Code

Inspect image-like values while a debugger is paused. The extension currently supports common image files, camera RAW files through LibRaw, NumPy arrays, Pillow images, PyTorch tensors, and OpenCV `cv::Mat`/`cv::cuda::GpuMat` values exposed by compatible C++ debug adapters.

## Features

- Scan supported variables in the active stack frame
- Add persistent watch expressions
- Expand nested values in VS Code's VARIABLES view and click the inline magnifier on a supported image value
- Load DNG and other camera RAW formats (`CR2`, `CR3`, `NEF`, `ARW`, `RAF`, and more)
- Switch loaded DNG files between LibRaw-rendered `sRGB` and the original camera-space `RAW` data
- Open from the debug toolbar or with `Ctrl+Shift+I`
- Zoom, pan, inspect pixels, link same-sized views, show grayscale histograms, and apply a heatmap
- Optional automatic scan at the first breakpoint of a debug session
- Package and install the local extension with `./pack.ps1` on Windows or `./pack.sh` on macOS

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

The domain protocol already reserves a point-cloud visualization type. Planned extractors include Eigen, LibTorch, PCL/Open3D, and additional PyTorch tensor layouts. A Rust provider can be added later without changing the panel or existing renderers. CUDA images are staged with `GpuMat::download` into a temporary host `cv::Mat` owned by the debuggee, so the debugger's `readMemory` request never targets device memory directly.

`cv::cuda::GpuMat` support depends on the C++ adapter allowing side-effecting expression evaluation while paused. Image Watch evaluates a temporary `cv::Mat`, calls `GpuMat::download`, and then reads the temporary host buffer. If `cppvsdbg` rejects any of those calls, expose a host copy in the debuggee before the breakpoint (for example, `cv::Mat gpu_host_image; gpu_image.download(gpu_host_image);`) and visualize that `cv::Mat` instead. The extension log records the rejected expression.

> **Current limitation:** The `cv::cuda::GpuMat` debugging path is temporarily untested end-to-end on the target machine. Treat it as experimental until the required OpenCV/CUDA symbols and debugger-side expression evaluation have been verified.

## License

The extension is MIT licensed. LibRaw is distributed under the CDDL 1.0 option
of its dual license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for
third-party licenses, copyright notices, and corresponding source availability.
