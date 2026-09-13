# C++ OpenCV Debug Sample

This sample creates deterministic `cv::Mat` values without external image files. It covers grayscale, BGR, BGRA, a binary mask, a non-contiguous ROI, a cloned ROI, a flipped image, and a 2048 x 2048 image. When the OpenCV build has CUDA support and a CUDA device is available, it also exposes `cv::cuda::GpuMat gpu_image` for testing GPU staging. The `CV_16UC1` value is intentionally unsupported by the current C++ extractor. It also exposes nested values under `debug_pipeline.current.image` and `debug_pipeline.history[0].image` for testing the inline VARIABLES magnifier.

When OpenCV C++ development files are available, CMake builds `main.cpp` against the real library. Otherwise it builds `mock_main.cpp`, a self-contained debugger fixture with the public `cv::Mat` fields consumed by Image Watch. The VS Code tasks use a Debug single-configuration build with LLDB on macOS and the x64 MSVC configuration on Windows.

On macOS, the sample uses the `Image Watch: C++ sample` launch configuration and builds into `examples/cpp/build-macos`:

```sh
cmake -S examples/cpp -B examples/cpp/build-macos -DCMAKE_BUILD_TYPE=Debug
cmake --build examples/cpp/build-macos --target image_watch_cpp_sample --parallel
```

Configure and build the real OpenCV sample on Windows:

```powershell
cmake -S examples/cpp -B examples/cpp/build-msvc -G "Visual Studio 18 2026" -A x64 -DOpenCV_DIR="C:/Program Files/OpenCV"
cmake --build examples/cpp/build-msvc --config Debug --target image_watch_cpp_sample --parallel
```

Start the `Image Watch: C++ sample` configuration on either platform. The program triggers a debugger break in `main` after all variables are initialized. Expand `debug_pipeline` in VARIABLES and click the magnifier beside one of its nested `cv::Mat` members. Run the executable with `--no-break` for a non-interactive smoke test.

The `gpu_image` value is backed by CUDA device memory. Image Watch can display it only when the active C++ debug adapter permits the temporary `cv::Mat` allocation and `GpuMat::download` call used for staging. This sample also exposes `gpu_host_image`, downloaded before the breakpoint, for adapters that reject those evaluations. The extension reports the rejected expression in the Watch status and extension log.
