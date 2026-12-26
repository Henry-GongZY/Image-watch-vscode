# C++ OpenCV Debug Sample

This sample demonstrates deterministic **OpenCV 4 & OpenCV 5** debugging with Image Watch:

- **2D Images & Diagnostics**: `bgr_image` (`CV_8UC3`), `gray_image_copy`/`gray_image` (`CV_8UC1`), `bgra_image` (`CV_8UC4`), `mask_image`, non-contiguous `roi_image`, `contiguous_roi_image`, `uint16_depth` (`CV_16UC1`), `int16_signed` (`CV_16SC1`), `float32_hdr`/`float32_nan_inf` (`CV_32FC1` with `NaN`/`+Inf`/`-Inf`), `optical_flow_2ch` (`CV_32FC2` for **Flow HSV**), plus real OpenCV `int32_labels`, `float64_surface`, `linescan_strip` (`16 × 32768`), `large_bgr_image` (`20000 × 20000`), `typed_mat_bgr`, and opt-in `opt_in_umat` (`cv::UMat`).
- **4D DNN Blobs & Watch Operators**: `dnn_blob_nchw` (`NCHW` `CV_32F`) for `@slice(dnn_blob_nchw, 1)` and `@grid(dnn_blob_nchw, 2, 2)`.
- **OpenCV 5 Extended Depths**: `cv5_bf16` (`CV_16BF`) and `cv5_bool` (`CV_Bool`) (and `CV_32U`, `CV_64U`, `CV_64S` when built against OpenCV 5).
- **Smart & Raw Pointers**: `sp_mat` (`std::shared_ptr<cv::Mat>`), `up_mat` (`std::unique_ptr<cv::Mat>`), `wp_mat_live`, `wp_mat_expired` (safely skipped), `ptr_mat` (`cv::Mat*`), and `cv_ptr_mat` (`cv::Ptr<cv::Mat>`).
- **OpenCV 3D Point Clouds**: `cv_pts_vec_f` (`std::vector<cv::Point3f>`), `cv_pts_arr_d` (`std::array<cv::Point3d, 32>`).
- **Optional CUDA**: `cv::cuda::GpuMat gpu_image` (with `gpu_host_image` host copy fallback).
- **Nested Members**: `debug_pipeline.current.image` and `debug_pipeline.history[0].image` for the inline VARIABLES magnifier.

When OpenCV development files are installed, CMake compiles [`main.cpp`](main.cpp). Otherwise it compiles [`mock_main.cpp`](mock_main.cpp), a self-contained OpenCV 5 ABI fixture that works out of the box with zero external dependencies.

## Build & Run

```bash
# Linux (GDB)
cmake -S examples/cpp -B examples/cpp/build-linux -DCMAKE_BUILD_TYPE=Debug
cmake --build examples/cpp/build-linux --target image_watch_cpp_sample --parallel
./examples/cpp/build-linux/image_watch_cpp_sample --no-break

# macOS (LLDB)
cmake -S examples/cpp -B examples/cpp/build-macos -DCMAKE_BUILD_TYPE=Debug
cmake --build examples/cpp/build-macos --target image_watch_cpp_sample --parallel
```

```powershell
# Windows (MSVC)
cmake -S examples/cpp -B examples/cpp/build-msvc -G "Visual Studio 18 2026" -A x64 -DOpenCV_DIR="C:/Program Files/OpenCV"
cmake --build examples/cpp/build-msvc --config Debug --target image_watch_cpp_sample --parallel
```

In VS Code, run **Image Watch: C++ sample** from **Run and Debug**.
