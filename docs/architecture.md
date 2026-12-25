# Architecture

Image Watch separates debugger integration, container extraction, data transformation, state, and rendering. A new runtime or container should be added through a provider or extractor instead of adding branches to the panel.

## Data Flow

```text
VS Code command / Webview message
              |
              v
       ImageWatchPanel
        |           |
        v           v
VisualizationStore  VisualizationService
                           |
                           v
                    ProviderRegistry
                    |              |
                    v              v
             Python provider   C++ provider
             |    |    |           |
             v    v    v           v
          Torch NumPy Pillow   OpenCV Mat
                    |
                    v
            VisualizationItem
                    |
                    v
              Webview renderer
```

File loading follows the same boundary: `FileLoaderRegistry` selects an encoded
image or camera RAW loader and returns `ImageVisualization`. LibRaw decoding is
therefore independent of the panel, debugger providers, and Webview renderer.

## Layers

### Domain protocol

`src/core/visualization.ts` defines the renderer-facing protocol. `VisualizationItem` is a discriminated union with `image` and `pointCloud` variants. Providers must return this protocol and must not call Webview APIs.

Image payloads include scalar type and channel order. This prevents the renderer from assuming that every three-channel value is BGR. Point-cloud payloads use named binary attributes so positions, colors, and intensity can evolve independently.

Eager debugger image payloads use `encoding: 'raw'` and an exact-length
`pixelData: ArrayBuffer`. Region replies use the same binary field. DAP memory
responses still arrive as Base64, but pixels are decoded once and sent to the
Webview without re-encoding. Encoded image files retain their data-URL path.
Only full, owned ArrayBuffers are passed through directly; sliced or pooled
buffers are narrowed before transport to avoid exposing unrelated bytes.

### Debug access

`src/debug/dapClient.ts` owns Debug Adapter Protocol requests, active-frame selection, evaluation, variable enumeration, and memory reads. Extractors receive this abstraction instead of a VS Code panel.

### Providers and extractors

A provider selects a runtime family and owns scanning policy. An extractor recognizes one container and converts it to a domain item.

- Python provider: Torch Tensor, NumPy ndarray, Pillow image, Open3D/Trimesh point clouds, and explicit `@pc(expr)` `Nx3`/`Nx4`/`Nx6` arrays
- C++ provider: `@mem(addr, format, channels, w, h[, stride])` raw memory buffers, OpenCV `cv::Mat`/`cv::cuda::GpuMat`/opt-in `cv::UMat`, Eigen `Matrix`/`Array`/`Map`, LibTorch `at::Tensor`/`torch::Tensor`, PCL `pcl::PointCloud<T>`, Open3D `open3d::geometry::PointCloud`, and explicit `@pc(std::vector<Point3>)`
- Rust provider: `@mem(...)` raw memory buffers, `image::ImageBuffer`/`DynamicImage`, `ndarray::ArrayBase` (C/F order), and `Vec<[f32; 3]>`/`Vec<[f64; 3]>`/`nalgebra`/`glam`/`mint` point clouds

Debugger-specific C++ syntax belongs in `src/providers/cpp/cppDialect.ts`. Container layout and memory rules belong in the extractor. Neither belongs in the panel or renderer.

### Watch operators and raw memory

`src/core/rawMemoryExpression.ts` parses `@mem(addr, format, channels, width, height[, strideBytes])` into a typed layout backed by `RawMemoryExtractor` (eager read up to 4 MiB, lazy DAP reads beyond that).

`src/core/watchOperators.ts` implements pure, composable cross-language Watch operators (`@diff`/`@absdiff`, `@band`, `@norm`, `@clamp`, `@thresh`, `@flip`, `@rot90`, `@rot180`, `@rot270`, `@crop`). `VisualizationService` evaluates nested operands recursively (depth limit `8`), materializing lazy DAP operands up to `4,194,304` pixels into owned `ArrayBuffer`s before applying the operator.

### State and coordination

`VisualizationStore` owns stable scan keys, watch expressions (including in-place `renameWatchExpression`), cleanup, and replacement semantics. `ImageWatchPanel` coordinates commands (including editor `Visualize Selection`), drag-and-drop file loading, workspace watch persistence (`imageWatch.persistWatchExpressions`), frozen snapshot pinning (`pinItem`), PNG/NPY/PLY export (`exportItem` via `src/core/exportEncoder.ts`), status messages, typed Webview messaging (`src/shared/webviewProtocol.ts`), and the service/store boundary.

Native float extractors (`rawMemoryExtractor`, `eigenMatrixExtractor`, `libTorchTensorExtractor`, `openCvMatExtractor`) inspect decoded float buffers via `inspectNativeFloatBuffer` / `formatFloatHealthWarning` in `src/debug/nativeScalar.ts` and surface non-finite (`NaN`/`Inf`) counts inside `typeInfo` without affecting normal finite images.

`VisualizationService` dispatches `scan` and `extractExpression` across all matching providers from `ProviderRegistry.findAll(session)` (allowing C++ and Rust containers to coexist cleanly in the same GDB/LLDB session) and coalesces concurrent region reads for the same image object, debug session, stop sequence, and region. Results are shared only while in flight; completed and failed requests are removed rather than cached.

After store changes and completed operations, the panel reconciles native
buffer ownership against all remaining items. A scan item and a watch item can
share a staging key; removing one must not free the other's buffer. Cleanup
waits for in-flight reads and extraction to finish. Deleting, clearing, or
closing also prevents late extraction results from restoring removed items.

Unused native staging allocations are detached from the provider and their
extension-side thumbnail caches are released. While the target is running,
native frees are held in a session-scoped cleanup queue outside panel lifetime
and attempted using a current frame on the next pause. Session termination
discards pending pointers. An ambiguous free failure is logged, not retried,
because the target may already have executed it. This is best-effort native
cleanup, not a cross-process shared-memory transport.

### File loaders and export

`src/files` owns file-format routing and decoding. Encoded browser image formats
are passed through as data URLs. Camera RAW formats are decoded to half-size,
8-bit sRGB pixel data by LibRaw WASM and validated before entering the domain
protocol. Point-cloud files (`.ply` ASCII/binary LE/BE and `.pcd` ASCII/binary/`binary_compressed` LZF)
are decoded directly into `PointCloudVisualization` items with downsampling capped at `500,000` points.
A loader must release native/WASM resources on both success and error.

`src/core/exportEncoder.ts` encodes PNG-32 (deflated `IDAT` with CRC32), NumPy `.npy` v1.0, and ASCII `.ply` independently of VS Code APIs.

### Frontend build and rendering

The Webview lives under `webview/` as strict TypeScript modules (`webview/src/{main,types,imageRenderer,viewportRenderer,pointCloudRenderer,histogram,measureOverlay,thumbnailLoader}.ts`) and CSS (`webview/styles/main.css`), bundled via `scripts/build-webview.mjs` (`esbuild`) into `media/webview.js` and `media/webview.css` (and CJS Node modules under `out/webview/` for direct unit testing). `src/shared/webviewProtocol.ts` defines the typed discriminated-union message contract shared between extension host and Webview with zero `vscode` imports. `src/webviewTemplate.ts` emits a thin HTML shell with a strict per-panel cryptographic nonce CSP (`default-src 'none'; img-src ${cspSource} data: blob:; style-src ${cspSource}; script-src 'nonce-${nonce}';`) and zero inline scripts or event handlers.

The Webview consumes `VisualizationItem` fields and does not know which debugger or extractor produced them. Image channel conversion uses `channelOrder` (with optional `BGR`/`RGB` override, channel isolation `R`/`G`/`B`/`A`/`Luma`, 2-channel HSV optical flow, auto-contrast stretch, clipping highlight for underflow/saturation, and `Jet`/`Turbo`/`Viridis`/`Magma`/`Inferno` colormaps). Analysis tools include single-channel and multi-channel **RGB/RGBA + Luma histograms** (`#btnHistogram`), ROI rectangle statistics, Ruler distance/angle with **1D line intensity profile** (`#profileCv`), sidebar filtering, inline Watch editing with command history, drag-and-drop file loading, and keyboard shortcuts. Point-cloud items render in `webview/src/pointCloudRenderer.ts` using WebGL (with an automatic 2D Canvas projection fallback), supporting orbit/pan/zoom camera controls, `XY`/`XZ`/`YZ` view presets, bounding-box wireframe toggle, point size, and `Auto`/`RGB`/`Height (Z)`/`Intensity`/`Solid` coloring.

## Adding A Container

1. Implement `ContainerExtractor`.
2. Keep debugger expressions and memory access inside the extractor or runtime dialect.
3. Return an `ImageVisualization` or `PointCloudVisualization`.
4. Register the extractor in its provider.
5. Add pure tests for shape, dtype, layout, and byte-length rules.

For GPU containers, extraction should explicitly copy data to host memory through a debugger expression or helper. The renderer should never be responsible for device transfers.

Shapes such as `N x 3` are inherently ambiguous because they may represent a narrow grayscale image or 3D points. Point-cloud extractors must use container type, variable metadata, or an explicit `@pc(expr)` Watch expression instead of changing the generic image-layout heuristic.
