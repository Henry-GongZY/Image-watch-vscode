# C++ Real-Dependency Multi-Modal Sample

Realistic RGB-D perception / SLAM step loop linking **real** upstream C++ libraries so you can test **2D images, 3D point clouds, and 1D/2D curves in the exact same stack frame** against real DWARF / PDB symbols.

Every library is auto-detected individually by CMake (plus optional LibTorch and Open3D).

## Install Dependencies

### Ubuntu / Debian
```bash
sudo apt-get update
sudo apt-get install -y --no-install-recommends libopencv-dev libeigen3-dev qt6-base-dev libpcl-dev
```
*(Ubuntu modular packages `libopencv-core-dev` + `libopencv-imgproc-dev` are also detected via fallback without `libopencv-dev`.)*

### macOS (Homebrew)
```bash
brew install opencv eigen qt pcl
```

### Windows (vcpkg)
Use the included [vcpkg.json](vcpkg.json):
```powershell
cmake -S examples/cpp-real -B examples/cpp-real/build-msvc -A x64 `
  -DCMAKE_TOOLCHAIN_FILE="$env:VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake"
```

## Build & Run

```bash
cmake -S examples/cpp-real -B examples/cpp-real/build-linux -DCMAKE_BUILD_TYPE=Debug
cmake --build examples/cpp-real/build-linux --parallel
./examples/cpp-real/build-linux/image_watch_cpp_real --no-break --steps 2
```

In VS Code, select **`Image Watch: C++ Real-Deps Multi-Modal`** and click **Scan** when paused at `// BP_CPP_REAL_SAMPLE` in [main.cpp](main.cpp).

## Watch Expressions to Try

```text
@slice(cv_dnn_blob, 1)
@grid(cv_dnn_blob, 2, 2)
@mem(raw_a_ptr, float32, 1, 32, 24)
@mem(raw_rgb_strided_ptr, u8, rgb, 32, 24, 128)
@diff(@mem(raw_a_ptr, f32, 1, 32, 24), @mem(raw_b_ptr, f32, 1, 32, 24))
@overlay(@mem(raw_a_ptr, f32, 1, 32, 24), @mem(raw_mask_ptr, u8, 1, 32, 24), 0.45)
@norm(@diff(eigen_heatmap_col, eigen_heatmap_row))
```
