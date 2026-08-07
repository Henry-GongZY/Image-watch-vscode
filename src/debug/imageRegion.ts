import { DapImageDataSource, ScalarType } from '../core/visualization';
import { DapClient } from './dapClient';
import { readMemoryBytes } from './memory';
import { unwrapDebuggerString } from '../providers/python/pythonResult';

export interface ImageRegion {
    x: number;
    y: number;
    width: number;
    height: number;
    stepX?: number;
    stepY?: number;
}

function bytesPerSample(dtype: ScalarType): number {
    switch (dtype) {
        case 'uint16':
        case 'int16':
        case 'float16':
            return 2;
        case 'int32':
        case 'float32':
            return 4;
        case 'float64':
            return 8;
        default:
            return 1;
    }
}

function validateRegion(region: ImageRegion): boolean {
    return Number.isInteger(region.x) && region.x >= 0 &&
        Number.isInteger(region.y) && region.y >= 0 &&
        Number.isInteger(region.width) && region.width > 0 &&
        Number.isInteger(region.height) && region.height > 0 &&
        Number.isInteger(region.stepX ?? 1) && (region.stepX ?? 1) > 0 &&
        Number.isInteger(region.stepY ?? 1) && (region.stepY ?? 1) > 0;
}

export async function readDapImageRegion(
    dap: DapClient,
    source: DapImageDataSource,
    region: ImageRegion,
    channels: number,
    dtype: ScalarType
): Promise<Uint8Array | null> {
    if (!source.expression || !Number.isInteger(source.frameId) || !validateRegion(region) ||
        !Number.isInteger(channels) || channels < 1 || channels > 4) {
        return null;
    }

    const stepX = region.stepX ?? 1;
    const stepY = region.stepY ?? 1;
    const endX = region.x + region.width * stepX;
    const endY = region.y + region.height * stepY;
    const slicedExpression = channels === 1
        ? `(${source.expression})[${region.y}:${endY}:${stepY},${region.x}:${endX}:${stepX}]`
        : `(${source.expression})[${region.y}:${endY}:${stepY},${region.x}:${endX}:${stepX},:]`;
    const arrayExpression = source.conversion === 'normalize-uint8'
        ? `(lambda a: __import__('numpy').clip(` +
            `(a * 255 if a.dtype.kind == 'f' and a.size and float(a.min()) >= 0 and float(a.max()) <= 1 else a), ` +
            `0, 255).astype('uint8'))(${slicedExpression})`
        : slicedExpression;
    const byteExpression = `__import__('numpy').ascontiguousarray(${arrayExpression}).view('uint8')`;
    const expectedBytes = region.width * region.height * channels * bytesPerSample(dtype);

    try {
        const memoryResult = await dap.evaluate(byteExpression, source.frameId, 'clipboard');
        if (memoryResult.memoryReference) {
            const bytes = await readMemoryBytes(dap, memoryResult.memoryReference, expectedBytes);
            if (bytes) { return bytes; }
        }
    } catch {
        // Older adapters may not expose memory references for evaluated arrays.
    }

    try {
        const dataResult = await dap.evaluate(
            `__import__('base64').b64encode(${byteExpression}.tobytes()).decode()`,
            source.frameId,
            'clipboard'
        );
        const base64Data = unwrapDebuggerString(dataResult.result);
        const bytes = Buffer.from(base64Data, 'base64');
        return bytes.length === expectedBytes ? new Uint8Array(bytes) : null;
    } catch {
        return null;
    }
}
