import { DapRequestTimeoutError, DapTargetRunningError } from './dapClient';
import { DapReadMemoryResult } from './types';

export interface MemoryReader {
    readMemory(memoryReference: string, count: number, offset?: number): Promise<DapReadMemoryResult>;
}

export const DEFAULT_MEMORY_CHUNK_BYTES = 1024 * 1024;
// Large contiguous thumbnail buffers are common for high-resolution images.
// Keep the normal request count low, but fall back below when an adapter has a
// smaller readMemory limit.
export const MAX_MEMORY_REQUEST_BYTES = 1024 * 1024;
const FALLBACK_MEMORY_CHUNK_BYTES = 256 * 1024;

export async function readMemoryBytes(
    reader: MemoryReader,
    memoryReference: string,
    byteLength: number,
    chunkSize = DEFAULT_MEMORY_CHUNK_BYTES,
    startOffset = 0
): Promise<Uint8Array | null> {
    if (!memoryReference || !Number.isInteger(byteLength) || byteLength <= 0 ||
        !Number.isInteger(chunkSize) || chunkSize <= 0 ||
        !Number.isSafeInteger(startOffset) || startOffset < 0) {
        return null;
    }

    let output: Uint8Array | undefined;
    let offset = 0;
    let preferredChunkSize = Math.min(chunkSize, MAX_MEMORY_REQUEST_BYTES);
    while (offset < byteLength) {
        const count = Math.min(preferredChunkSize, byteLength - offset);
        let response: DapReadMemoryResult;
        try {
            response = await reader.readMemory(memoryReference, count, startOffset + offset);
        } catch (error) {
            if (error instanceof DapTargetRunningError || error instanceof DapRequestTimeoutError) {
                throw error;
            }
            if (count > FALLBACK_MEMORY_CHUNK_BYTES && preferredChunkSize > FALLBACK_MEMORY_CHUNK_BYTES) {
                preferredChunkSize = FALLBACK_MEMORY_CHUNK_BYTES;
                continue;
            }
            throw error;
        }
        const chunk = response.data ? Buffer.from(response.data, 'base64') : undefined;
        const readable = !!chunk && (response.unreadableBytes ?? 0) === 0 && chunk.length >= count;
        if (readable) {
            if (offset === 0 && count === byteLength) { return chunk!.subarray(0, count); }
            output ??= new Uint8Array(byteLength);
            output.set(chunk!.subarray(0, count), offset);
            offset += count;
            continue;
        }

        // Some adapters reject a large request instead of returning a useful
        // error. Retry that same range at the conservative legacy size before
        // giving up. This keeps the fast path fast without losing portability.
        if (count > FALLBACK_MEMORY_CHUNK_BYTES && preferredChunkSize > FALLBACK_MEMORY_CHUNK_BYTES) {
            preferredChunkSize = FALLBACK_MEMORY_CHUNK_BYTES;
            continue;
        }
        return null;
    }
    return output ?? null;
}
