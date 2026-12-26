# Rust Real-Dependency Sample

Uses **real** upstream Rust crates (`image 0.25`, `ndarray 0.16`, `glam 0.29`, `nalgebra 0.33`, `mint 0.5`) to verify Image Watch against genuine DWARF / LLDB type layouts.

## Build & Run

```bash
cargo build --manifest-path examples/rust-real/Cargo.toml
./examples/rust-real/target/debug/image_watch_rust_real --no-break --steps 2
```

In VS Code, select **`Image Watch: Rust Real-Deps Sample`** (GDB on Linux, CodeLLDB on macOS), pause at `// BP_RUST_REAL_SAMPLE` in [src/main.rs](src/main.rs), and click **Scan**.

## Watch Expressions to Try

```text
@mem(raw_f32_ptr, f32, 1, 32, 24)
@slice(nchw_nd, 1)
@grid(nchw_nd, 2, 2)
```
