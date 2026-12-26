# Rust Sample

Zero-dependency, ABI-exact sample crate covering Rust `image`, `ndarray`, 3D point-cloud vectors, and `@mem` raw pointer inspection in **Image Watch** (no crates.io download required).

## Build & Run

```bash
cargo build --manifest-path examples/rust/Cargo.toml
./examples/rust/target/debug/image_watch_rust_sample --no-break
```

## Debug in VS Code

Run launch configuration **`Image Watch: Rust Sample`** (GDB on Linux, CodeLLDB on macOS). Pause at the line marked `// BP_RUST_SAMPLE` in [src/main.rs](src/main.rs) and click **Scan**.

## Variables Covered

| Category | Variable | Type |
| :--- | :--- | :--- |
| **ImageBuffer** | `rgb_img`, `rgba_img`, `gray_img`, `rgb32f_img` | `image::ImageBuffer<Rgb<u8> \| Rgba<u8> \| Luma<u8> \| Rgb<f32>, Vec<T>>` |
| **DynamicImage** | `dyn_img` | `image::DynamicImage::ImageRgb8` |
| **ndarray** | `c_array`, `f_array`, `hwc_rgb_nd` | `ndarray::ArrayBase` (C-order 2D `f32`, F-order 2D `f32`, 3D HWC `u8`) |
| **Point Cloud** | `cloud_f32`, `cloud_f64`, `cloud_glam`, `cloud_nalgebra` | `Vec<[f32; 3]>`, `Vec<[f64; 3]>`, `Vec<glam::Vec3>`, `Vec<nalgebra::Point3<f32>>` |
| **Raw Memory** | `raw_f32_ptr` | Watch: `@mem(raw_f32_ptr, f32, 1, 32, 24)` |
