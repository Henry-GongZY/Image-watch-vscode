import { DapReadMemoryResult } from './types';

export interface MemoryReader {
    readMemory(memoryReference: string, count: number, offset?: number): Promise<DapReadMemoryResult>;
}

export const DEFAULT_MEMORY_CHUNK_BYTES = 1024 * 1024;
export const MAX_MEMORY_REQUEST_BYTES = 256 * 1024;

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

    const output = new Uint8Array(byteLength);
    const safeChunkSize = Math.min(chunkSize, MAX_MEMORY_REQUEST_BYTES);
    for (let offset = 0; offset < byteLength; offset += safeChunkSize) {
        const count = Math.min(safeChunkSize, byteLength - offset);
        const response = await reader.readMemory(memoryReference, count, startOffset + offset);
        if (!response.data || (response.unreadableBytes ?? 0) > 0) { return null; }

        const chunk = Buffer.from(response.data, 'base64');
        if (chunk.length < count) { return null; }
        output.set(chunk.subarray(0, count), offset);
    }
    return output;
}
