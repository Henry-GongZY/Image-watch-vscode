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
const FALLBACK_MEMORY_CHUNK_SIZES = [256 * 1024, 64 * 1024, 16 * 1024];

function nextFallbackChunkSize(currentCount: number, preferredChunkSize: number): number | null {
    const ceiling = Math.min(currentCount, preferredChunkSize);
    for (const candidate of FALLBACK_MEMORY_CHUNK_SIZES) {
        if (candidate < ceiling) { return candidate; }
    }
    return null;
}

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
            const nextChunkSize = nextFallbackChunkSize(count, preferredChunkSize);
            if (nextChunkSize !== null) {
                preferredChunkSize = nextChunkSize;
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
        // error. Step down through smaller sizes (256 KiB -> 64 KiB -> 16 KiB)
        // before giving up so strict adapters remain portable.
        const nextChunkSize = nextFallbackChunkSize(count, preferredChunkSize);
        if (nextChunkSize !== null) {
            preferredChunkSize = nextChunkSize;
            continue;
        }
        return null;
    }
    return output ?? null;
}
