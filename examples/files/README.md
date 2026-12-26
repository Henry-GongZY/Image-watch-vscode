# Sample Files (Images & 3D Point Clouds)

Drag any file below onto the **Image Watch** panel (or click **Load**) to test standalone file decoding without starting a debug session.

Regenerate all 18 fixtures using only the Python 3 standard library:

```bash
python3 examples/files/generate_samples.py
```

## Fixture Catalog

| File | Format / Layout | Features Exercised |
| :--- | :--- | :--- |
| `sample_rgb_u8.npy` | NumPy `(32, 48, 3)` `uint8` | RGB channels, Histogram, Pixel grid, ROI stats |
| `sample_depth_u16.npy` | NumPy `(32, 48)` `uint16` | Colormaps (`Jet`/`Turbo`/`Viridis`), `Auto` / `P1–P99` windowing |
| `sample_signed_i16.npy` | NumPy `(32, 48)` `int16` | Signed dynamic range, `Clip` underflow/saturation highlight |
| `sample_float32_nan_inf.npy` | NumPy `(32, 48)` `float32` | Health warning badge & `NaN`/`+Inf`/`-Inf` overlay highlight |
| `sample_optical_flow_2ch.npy` | NumPy `(32, 48, 2)` `float32` | 2-channel **HSV Optical Flow** visualization |
| `sample_labels_i32.npy` | NumPy `(32, 48)` `int32` | Discrete semantic mask with `Label` colormap |
| `sample_depth_gray.pfm` | PFM `Pf` `float32` (LE, bottom-up) | Scientific float depth loading & vertical orientation |
| `sample_color_hdr.pfm` | PFM `PF` `float32` (BE, HDR) | Big-endian float swap, Tone curves (`Linear` / `Log` / `Gamma`) |
| `sample_gray16.pgm` | Netpbm `P5` `uint16` (BE) | 16-bit big-endian grayscale decode |
| `sample_color8.ppm` | Netpbm `P6` `uint8` RGB | Portable pixmap color decode |
| `sample_float32_le.tiff` | Uncompressed TIFF `float32` (LE) | Baseline TIFF scientific float loader |
| `sample_uint16_be.tiff` | Uncompressed TIFF `uint16` (BE) | Baseline big-endian TIFF uint16 loader |
| `sample_png_rgba.png` | PNG 8-bit RGBA (`64×48`) | Alpha checkerboard, channel isolation (`A`), copy/export |
| `sample_helix_ascii.ply` | PLY ASCII (`XYZ + RGB`, 160 pts) | 3D orbit/pan/zoom, `RGB` coloring, point picking, 3D Ruler |
| `sample_torus_bin_le.ply` | PLY binary LE (`XYZ + RGB + intensity`, 240 pts) | Binary PLY decode, `RGB` / `Height (Z)` / `Intensity` modes |
| `sample_cube_ascii.pcd` | PCD ASCII (`XYZ + packed RGB`, 125 pts) | Packed RGB decoding, `Ortho` vs perspective projection |
| `sample_sphere_bin.pcd` | PCD binary (`XYZ + intensity`, 180 pts) | Binary PCD decode, intensity coloring, `XY`/`XZ`/`YZ` presets |
| `sample_spiral_compressed.pcd` | PCD `binary_compressed` (LZF, 160 pts) | Columnar LZF decompression & packed RGB colors |

> **Camera RAW note**: Image Watch also supports 19 camera RAW formats (`.dng`, `.cr2`, `.cr3`, `.nef`, `.arw`, `.raf`, `.orf`, `.rw2`, etc.) via **LibRaw WASM** (including `.dng` **`sRGB`** ↔ sensor **`RAW`** toggling). Sample camera RAW files are intentionally omitted to keep repository size small — drop any local `.dng` or `.cr2`/`.arw` file onto the viewer to test.
