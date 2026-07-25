# LibRaw Source Availability

Image Watch distributes the LibRaw executable code contained in
`libraw-wasm/dist/libraw.wasm` under the Common Development and Distribution
License 1.0 (CDDL-1.0).

## Corresponding source

- LibRaw version: 0.22.1
- Git commit: `b860248a89d9082b8e0a1e202e516f46af9adb29`
- Source tag: https://github.com/LibRaw/LibRaw/tree/0.22.1
- Source archive: https://github.com/LibRaw/LibRaw/archive/refs/tags/0.22.1.tar.gz
- License: [LICENSE.CDDL](LICENSE.CDDL)
- Copyright notices: [COPYRIGHT](COPYRIGHT)

The WASM artifact comes from `libraw-wasm` 1.6.0. Its upstream build script
checks out LibRaw 0.22.1 and builds it with Emscripten:

- Wrapper commit: `32fd36a9883a10c1632bc20073f1ea88cc60487a`
- Wrapper source: https://github.com/ybouane/LibRaw-Wasm/tree/v1.6.0
- Build script: https://github.com/ybouane/LibRaw-Wasm/blob/v1.6.0/compileLibraw.sh

Image Watch does not modify LibRaw source files or the distributed WASM binary.
Its TypeScript loader supplies the binary through Emscripten's `wasmBinary`
initialization option so the browser-oriented module can run in the VS Code
Node extension host.

These links are the source-code offer for the CDDL Covered Software shipped in
the extension. If an upstream link becomes unavailable, open an issue at
https://github.com/Henry-GongZY/Image-watch-vscode/issues.
