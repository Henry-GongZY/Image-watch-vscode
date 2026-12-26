# C++ Multi-Modal Sample

Zero-dependency, ABI-exact sample project covering every non-`cv::Mat` C++ modality supported by **Image Watch** (no Eigen, LibTorch, Qt, ROS 2, PCL, or Open3D SDK required).

## Build & Run

### Linux / macOS
```bash
cmake -S examples/cpp-multimodal -B examples/cpp-multimodal/build -DCMAKE_BUILD_TYPE=Debug
cmake --build examples/cpp-multimodal/build --parallel
./examples/cpp-multimodal/build/image_watch_cpp_multimodal --no-break
```

### Windows (MSVC)
```powershell
cmake -S examples/cpp-multimodal -B examples/cpp-multimodal/build-msvc -A x64
cmake --build examples/cpp-multimodal/build-msvc --config Debug --parallel
.\examples\cpp-multimodal\build-msvc\Debug\image_watch_cpp_multimodal.exe --no-break
```

## Debug in VS Code

Run launch configuration **`Image Watch: C++ Multi-Modal Sample`** — it builds automatically and hits the breakpoint marked `// BP_CPP_MULTIMODAL_SAMPLE` in [main.cpp](main.cpp).

## What This Sample Covers

| Category | Variables | Expected View |
| :--- | :--- | :--- |
| **Eigen** | `eigen_img_col`, `eigen_array_row`, `sp_eigen_img`, `up_eigen_img`, `wp_eigen_live`, `ptr_eigen_img` | 2D grayscale image (auto-contrast) |
| | `wp_eigen_expired` | Safely skipped |
| | `eigen_line_1d` (`48×1`) | 1D line plot |
| | `eigen_scatter_2d` (`36×2` ColMajor) | 2D scatter plot |
| **LibTorch** | `torch_batch_nchw` (`[2, 3, 8, 8]`) | 2D RGB image (use `@slice` / `@grid`) |
| | `torch_cuda_skip` | Safely skipped (CUDA device) |
| **Qt5 / Qt6** | `qt_img`, `sp_qimg`, `up_qimg`, `wp_qimg_live`, `ptr_qimg` | 2D RGB image (`Format_RGB888`) |
| | `wp_qimg_expired` | Safely skipped |
| | `qt5_vec3d`, `qt6_list3d` | 3D point cloud |
| | `qt5_vec_d`, `qt6_list_f` | 1D line plot |
| | `qt_poly`, `sp_poly`, `qt5_vec2d`, `qt6_list2d` | 2D scatter plot |
| **ROS 2 (GDB)** | `ros_img_rgb` (`rgb8`), `ros_img_be` (`mono16` BE) | 2D image |
| | `ros_pc2` (`XYZ + RGB`) | 3D colored point cloud |
| **PCL / Open3D / OpenCV** | `pcl_xyz`, `pcl_rgb`, `pcl_xyzi`, `sp_pcl`, `o3d_pc`, `sp_o3d`, `cv_pts_vec_f`, `cv_pts_arr_d` | 3D point cloud |
| **C++ Curves** | `vec_signal_f` (with NaN gap), `arr_signal_d`, `c_arr_1d`, `ptr_c_arr`, `sp_c_arr`, `sp_vec_f`, `up_vec_f`, `wp_vec_live`, `ptr_vec_f` | 1D line plot |
| | `wp_vec_expired`, `c_string_ignored` (`char[32]`) | Safely skipped |

## Copy-Paste Watch Expressions

```text
@mem(raw_frame_a, float32, 1, 32, 24)
@mem(raw_rgb_strided, u8, rgb, 32, 24, 128)
@diff(@mem(raw_frame_a, f32, 1, 32, 24), @mem(raw_frame_b, f32, 1, 32, 24))
@overlay(@mem(raw_frame_a, f32, 1, 32, 24), @mem(raw_seg_mask, u8, 1, 32, 24), 0.45)
@slice(torch_batch_nchw, 1)
@grid(torch_batch_nchw, 2, 2)
@norm(@diff(eigen_img_col, eigen_array_row))
```
