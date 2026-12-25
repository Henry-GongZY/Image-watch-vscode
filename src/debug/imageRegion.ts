import { DapImageDataSource, ScalarType } from '../core/visualization';
import { DapClient } from './dapClient';
import { readMemoryBytes } from './memory';
import { bytesForNativeFormat, bytesForScalarType, encodeNativePixelsForDisplay } from './nativeScalar';
import { unwrapDebuggerString } from '../providers/python/pythonResult';

export interface ImageRegion {
    x: number;
    y: number;
    width: number;
    height: number;
    stepX?: number;
    stepY?: number;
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

    if (source.memoryReference) {
        return await readNativeMemoryRegion(dap, source, region, channels, dtype);
    }

    const stepX = region.stepX ?? 1;
    const stepY = region.stepY ?? 1;
    const endX = region.x + region.width * stepX;
    const endY = region.y + region.height * stepY;
    const slicedExpression = channels === 1
        ? `(${source.expression})[${region.y}:${endY}:${stepY},${region.x}:${endX}:${stepX}]`
        : `(${source.expression})[${region.y}:${endY}:${stepY},${region.x}:${endX}:${stepX},:]`;
    const arrayExpression = source.conversion === 'cast-float32'
        ? `__import__('numpy').asarray(${slicedExpression}, dtype='<f4')`
        : source.conversion === 'cast-int16'
            ? `__import__('numpy').asarray(${slicedExpression}, dtype='<i2')`
            : source.conversion === 'cast-uint8'
                ? `__import__('numpy').asarray(${slicedExpression}, dtype='uint8')`
                : source.conversion === 'bool-uint8'
                    ? `(__import__('numpy').asarray(${slicedExpression}, dtype='uint8') * 255)`
                    : source.conversion === 'scale-255-uint8'
                        ? `__import__('numpy').clip((${slicedExpression}) * 255, 0, 255).astype('uint8')`
                        : source.conversion === 'clamp-uint8'
                            ? `__import__('numpy').clip((${slicedExpression}), 0, 255).astype('uint8')`
                            : source.conversion === 'normalize-uint8'
                                ? `(lambda a: __import__('numpy').clip(` +
                                    `(a * 255 if a.dtype.kind == 'f' and a.size and float(a.min()) >= 0 and float(a.max()) <= 1 else a), ` +
                                    `0, 255).astype('uint8'))(${slicedExpression})`
                                : slicedExpression;
    const byteExpression = `__import__('numpy').ascontiguousarray(${arrayExpression}).view('uint8')`;
    const expectedBytes = region.width * region.height * channels * bytesForScalarType(dtype);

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
        return bytes.length === expectedBytes ? bytes : null;
    } catch {
        return null;
    }
}

export async function readRawNativeMemoryRegion(
    dap: DapClient,
    source: DapImageDataSource,
    region: ImageRegion,
    channels: number,
    dtype: ScalarType
): Promise<Uint8Array | null> {
    const memoryReference = source.memoryReference;
    if (!memoryReference || !validateRegion(region) || !Number.isInteger(channels) || channels < 1 || channels > 4) {
        return null;
    }
    const sampleBytes = source.nativeFormat
        ? bytesForNativeFormat(source.nativeFormat)
        : (source.elementBytes ?? bytesForScalarType(dtype));
    const byteOffset = source.byteOffset ?? 0;
    const stepX = region.stepX ?? 1;
    const stepY = region.stepY ?? 1;
    const planeStride = source.planeStride ?? 0;
    if (planeStride > 0 && channels > 1) {
        const planeRowBytes = region.width * sampleBytes;
        const planeRowStride = source.rowStride ?? planeRowBytes;
        if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 ||
            !Number.isSafeInteger(planeStride) || !Number.isSafeInteger(planeRowStride) ||
            planeRowStride < planeRowBytes) {
            return null;
        }
        const pixelBytes = channels * sampleBytes;
        const interleaved = new Uint8Array(region.width * region.height * pixelBytes);
        for (let channel = 0; channel < channels; channel++) {
            const planeSource: DapImageDataSource = {
                ...source,
                planeStride: undefined,
                byteOffset: byteOffset + channel * planeStride,
                rowStride: planeRowStride
            };
            const planeBytes = await readRawNativeMemoryRegion(dap, planeSource, region, 1, dtype);
            if (!planeBytes) { return null; }
            for (let pixel = 0; pixel < region.width * region.height; pixel++) {
                const srcStart = pixel * sampleBytes;
                const dstStart = pixel * pixelBytes + channel * sampleBytes;
                interleaved.set(planeBytes.subarray(srcStart, srcStart + sampleBytes), dstStart);
            }
        }
        return interleaved;
    }

    const pixelBytes = channels * sampleBytes;
    if (source.columnMajor === true) {
        const colBytes = region.height * pixelBytes;
        const colStride = source.rowStride ?? colBytes;
        if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 ||
            !Number.isSafeInteger(colStride) || colStride < colBytes) {
            return null;
        }
        const packed = new Uint8Array(region.width * region.height * pixelBytes);
        const dstRowBytes = region.width * pixelBytes;
        if (stepX === 1 && stepY === 1) {
            const colSpan = (region.width - 1) * colStride + colBytes;
            const packedBytes = dstRowBytes * region.height;
            if (region.width === 1 || (colSpan <= 256 * 1024 && colSpan <= packedBytes * 4)) {
                const raw = await readMemoryBytes(
                    dap,
                    memoryReference,
                    colSpan,
                    undefined,
                    byteOffset + region.x * colStride + region.y * pixelBytes
                );
                if (!raw) { return null; }
                for (let col = 0; col < region.width; col++) {
                    const colStart = col * colStride;
                    for (let row = 0; row < region.height; row++) {
                        const srcStart = colStart + row * pixelBytes;
                        const dstStart = row * dstRowBytes + col * pixelBytes;
                        packed.set(raw.subarray(srcStart, srcStart + pixelBytes), dstStart);
                    }
                }
                return packed;
            }
            for (let col = 0; col < region.width; col++) {
                const offset = byteOffset + (region.x + col) * colStride + region.y * pixelBytes;
                const rawCol = await readMemoryBytes(dap, memoryReference, colBytes, undefined, offset);
                if (!rawCol) { return null; }
                for (let row = 0; row < region.height; row++) {
                    const srcStart = row * pixelBytes;
                    const dstStart = row * dstRowBytes + col * pixelBytes;
                    packed.set(rawCol.subarray(srcStart, srcStart + pixelBytes), dstStart);
                }
            }
            return packed;
        }

        const sampledColBytes = (region.height - 1) * stepY * pixelBytes + pixelBytes;
        for (let col = 0; col < region.width; col++) {
            const sourceCol = region.x + col * stepX;
            const offset = byteOffset + sourceCol * colStride + region.y * pixelBytes;
            const rawCol = await readMemoryBytes(dap, memoryReference, sampledColBytes, undefined, offset);
            if (!rawCol) { return null; }
            for (let row = 0; row < region.height; row++) {
                const srcStart = row * stepY * pixelBytes;
                const dstStart = row * dstRowBytes + col * pixelBytes;
                packed.set(rawCol.subarray(srcStart, srcStart + pixelBytes), dstStart);
            }
        }
        return packed;
    }

    const rowBytes = region.width * pixelBytes;
    const rowStride = source.rowStride ?? rowBytes;
    if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 ||
        !Number.isSafeInteger(rowStride) || rowStride < rowBytes) {
        return null;
    }

    // The common viewport case can be read as one strided block and packed
    // locally, keeping DAP traffic bounded by the memory reader chunk size.
    if (stepX === 1 && stepY === 1) {
        const span = rowStride * (region.height - 1) + rowBytes;
        const packedBytes = rowBytes * region.height;
        if (region.height > 1 && rowStride > rowBytes && span > 256 * 1024 && span > packedBytes * 4) {
            const packed = new Uint8Array(packedBytes);
            for (let row = 0; row < region.height; row++) {
                const offset = byteOffset + (region.y + row) * rowStride + region.x * pixelBytes;
                const rawRow = await readMemoryBytes(dap, memoryReference, rowBytes, undefined, offset);
                if (!rawRow) { return null; }
                packed.set(rawRow, row * rowBytes);
            }
            return packed;
        }
        const raw = await readMemoryBytes(
            dap,
            memoryReference,
            span,
            undefined,
            byteOffset + region.y * rowStride + region.x * pixelBytes
        );
        if (!raw) { return null; }
        if (rowStride === rowBytes) { return raw; }
        const packed = new Uint8Array(packedBytes);
        for (let row = 0; row < region.height; row++) {
            packed.set(raw.subarray(row * rowStride, row * rowStride + rowBytes), row * rowBytes);
        }
        return packed;
    }

    const sampledRowBytes = (region.width - 1) * stepX * pixelBytes + pixelBytes;
    const packed = new Uint8Array(rowBytes * region.height);
    for (let row = 0; row < region.height; row++) {
        const sourceRow = region.y + row * stepY;
        const offset = byteOffset + sourceRow * rowStride + region.x * pixelBytes;
        const raw = await readMemoryBytes(dap, memoryReference, sampledRowBytes, undefined, offset);
        if (!raw) { return null; }
        for (let column = 0; column < region.width; column++) {
            const sourceStart = column * stepX * pixelBytes;
            packed.set(raw.subarray(sourceStart, sourceStart + pixelBytes), row * rowBytes + column * pixelBytes);
        }
    }
    return packed;
}

async function readNativeMemoryRegion(
    dap: DapClient,
    source: DapImageDataSource,
    region: ImageRegion,
    channels: number,
    dtype: ScalarType
): Promise<Uint8Array | null> {
    const raw = await readRawNativeMemoryRegion(dap, source, region, channels, dtype);
    if (!raw) { return null; }
    if (source.nativeFormat) {
        return encodeNativePixelsForDisplay(raw, source.nativeFormat, dtype, source.conversion);
    }
    return raw;
}
