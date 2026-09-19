/** Avoid copying owned buffers, but never expose unrelated bytes from a Buffer pool. */
export function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength) {
        return bytes.buffer;
    }
    return new Uint8Array(bytes).buffer;
}
