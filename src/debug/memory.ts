import { DapReadMemoryResult } from './types';

export interface MemoryReader {
    readMemory(memoryReference: string, count: number, offset?: number): Promise<DapReadMemoryResult>;
}

export const DEFAULT_MEMORY_CHUNK_BYTES = 1024 * 1024;

export async function readMemoryBytes(
    reader: MemoryReader,
    memoryReference: string,
    byteLength: number,
    chunkSize = DEFAULT_MEMORY_CHUNK_BYTES
): Promise<Uint8Array | null> {
    if (!memoryReference || !Number.isInteger(byteLength) || byteLength <= 0 ||
        !Number.isInteger(chunkSize) || chunkSize <= 0) {
        return null;
    }

    const output = new Uint8Array(byteLength);
    for (let offset = 0; offset < byteLength; offset += chunkSize) {
        const count = Math.min(chunkSize, byteLength - offset);
        const response = await reader.readMemory(memoryReference, count, offset);
        if (!response.data || (response.unreadableBytes ?? 0) > 0) { return null; }

        const chunk = Buffer.from(response.data, 'base64');
        if (chunk.length < count) { return null; }
        output.set(chunk.subarray(0, count), offset);
    }
    return output;
}
