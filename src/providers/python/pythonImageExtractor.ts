import { ChannelOrder, DapImageDataSource, ImageVisualization, ScalarType } from '../../core/visualization';
import { exactArrayBuffer } from '../../core/binary';
import { ImageLayout, inferImageLayout, isValidBase64ByteLength, isValidImageSize } from '../../core/imageLayout';
import { fingerprintDapImage } from '../../debug/imageFingerprint';
import { readMemoryBytes } from '../../debug/memory';
import { bytesForScalarType } from '../../debug/nativeScalar';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { parseDebuggerJson, unwrapDebuggerString } from './pythonResult';

interface PythonArrayMetadata {
    shape: number[];
    dtype?: string;
    device?: string;
}

const MAX_EAGER_BYTES = 32 * 1024 * 1024;

export abstract class PythonImageExtractor implements ContainerExtractor {
    public abstract readonly id: string;

    protected abstract readonly channelOrder: ChannelOrder;

    public abstract canExtract(target: ExtractionTarget): boolean;

    protected abstract metadataExpression(expression: string): string;

    protected abstract arrayExpression(expression: string): string;

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        try {
            const metadataResult = await context.dap.evaluate(
                this.metadataExpression(target.expression),
                context.frameId,
                'watch'
            );
            const metadata = parseDebuggerJson<PythonArrayMetadata>(metadataResult.result);
            if (!metadata || !Array.isArray(metadata.shape)) { return null; }

            const layout = inferImageLayout(metadata.shape.map(Number));
            if (!layout || !isValidImageSize(layout)) { return null; }

            const outputDtype = this.outputDtype(metadata.dtype);
            const transformedArray = this.applyLayout(this.arrayExpression(target.expression), layout);
            const conversion = this.resolveConversion(metadata.dtype, outputDtype);
            const dataExpression = conversion
                ? this.applyConversion(transformedArray, conversion)
                : `__import__('numpy').asarray(${transformedArray})`;
            const bytesPerSample = this.bytesPerSample(outputDtype);
            const expectedBytes = layout.width * layout.height * layout.channels * bytesPerSample;
            if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) { return null; }

            const healthWarning = this.isFloatDtype(metadata.dtype)
                ? await this.probeFloatHealth(transformedArray, layout, context)
                : '';
            const shapeInfo = `shape=${metadata.shape.join('x')} (${layout.transform})`;
            const typeDetails = `${[target.type, metadata.dtype, metadata.device, shapeInfo].filter(Boolean).join(' | ')}${healthWarning}`;
            const dataSource: DapImageDataSource = {
                kind: 'dap',
                expression: conversion ? transformedArray : dataExpression,
                frameId: context.frameId,
                byteLength: expectedBytes,
                conversion
            };
            const channelOrder = this.resolveChannelOrder(layout.channels);
            const contentFingerprint = await fingerprintDapImage(context.dap, {
                width: layout.width,
                height: layout.height,
                channels: layout.channels,
                dtype: outputDtype,
                channelOrder,
                dataSource
            });
            if (!contentFingerprint) { return null; }

            const base: Omit<ImageVisualization, 'encoding' | 'base64Data' | 'dataSource'> = {
                id: context.createId(this.id, target.expression),
                kind: 'image',
                name: target.expression,
                width: layout.width,
                height: layout.height,
                channels: layout.channels,
                dtype: outputDtype,
                channelOrder,
                contentFingerprint,
                isFile: false,
                source: context.source,
                typeInfo: typeDetails || undefined,
                origin: {
                    providerId: 'python',
                    extractorId: this.id,
                    runtime: context.dap.session.type
                }
            };

            if (expectedBytes > MAX_EAGER_BYTES ||
                context.previousContentFingerprint?.(target.expression) === contentFingerprint) {
                return { ...base, encoding: 'dap' as const, dataSource };
            }

            const rawBytes = await this.readPixelBytes(dataExpression, expectedBytes, context);
            if (!rawBytes) { return null; }
            return {
                ...base,
                encoding: 'raw' as const,
                pixelData: exactArrayBuffer(rawBytes)
            };
        } catch {
            return null;
        }
    }

    private async readPixelBytes(
        uint8ArrayExpression: string,
        expectedBytes: number,
        context: ExtractionContext
    ): Promise<Uint8Array | null> {
        const memoryExpression = `__import__('numpy').ascontiguousarray(${uint8ArrayExpression}).view('uint8')`;
        try {
            const memoryResult = await context.dap.evaluate(memoryExpression, context.frameId, 'clipboard');
            if (memoryResult.memoryReference) {
                try {
                    const rawBytes = await readMemoryBytes(context.dap, memoryResult.memoryReference, expectedBytes);
                    if (rawBytes) { return rawBytes; }
                } catch {
                    // Fall back to the adapter's expression result below.
                }
            }
        } catch {
            // Older adapters may reject memory-view expressions.
        }

        const dataExpression = `__import__('base64').b64encode(${uint8ArrayExpression}.tobytes()).decode()`;
        const dataResult = await context.dap.evaluate(dataExpression, context.frameId, 'clipboard');
        const base64Data = unwrapDebuggerString(dataResult.result);
        if (!isValidBase64ByteLength(base64Data, expectedBytes)) { return null; }

        const rawBytes = Buffer.from(base64Data, 'base64');
        return rawBytes.length === expectedBytes ? rawBytes : null;
    }

    private applyLayout(arrayExpression: string, layout: ImageLayout): string {
        switch (layout.transform) {
            case 'hw':
            case 'hwc':
                return `(${arrayExpression})`;
            case 'chw':
                return `__import__('numpy').transpose((${arrayExpression}), (1, 2, 0))`;
            case 'nhwc-first':
                return `(${arrayExpression})[0]`;
            case 'nchw-first':
                return `__import__('numpy').transpose((${arrayExpression})[0], (1, 2, 0))`;
        }
    }

    private resolveConversion(
        sourceDtype: string | undefined,
        outputDtype: ScalarType
    ): DapImageDataSource['conversion'] {
        const normalized = String(sourceDtype ?? '').toLowerCase().replace(/^.*\./, '');
        if (!normalized || normalized === outputDtype) { return undefined; }
        if (normalized === 'bool') { return 'bool-uint8'; }
        if (outputDtype === 'int16') { return 'cast-int16'; }
        if (outputDtype === 'float32') { return 'cast-float32'; }
        if (outputDtype === 'float64') { return undefined; }
        return 'cast-uint8';
    }

    private applyConversion(
        arrayExpression: string,
        conversion: NonNullable<DapImageDataSource['conversion']>
    ): string {
        if (conversion === 'cast-float32') {
            return `__import__('numpy').asarray(${arrayExpression}, dtype='<f4')`;
        }
        if (conversion === 'cast-int16') {
            return `__import__('numpy').asarray(${arrayExpression}, dtype='<i2')`;
        }
        if (conversion === 'cast-uint8') {
            return `__import__('numpy').asarray(${arrayExpression}, dtype='uint8')`;
        }
        if (conversion === 'bool-uint8') {
            return `(__import__('numpy').asarray(${arrayExpression}, dtype='uint8') * 255)`;
        }
        if (conversion === 'scale-255-uint8') {
            return `__import__('numpy').clip((${arrayExpression}) * 255, 0, 255).astype('uint8')`;
        }
        if (conversion === 'clamp-uint8') {
            return `__import__('numpy').clip((${arrayExpression}), 0, 255).astype('uint8')`;
        }
        return `(lambda a: __import__('numpy').clip(` +
            `(a * 255 if a.dtype.kind == 'f' and a.size and float(a.min()) >= 0 and float(a.max()) <= 1 else a), ` +
            `0, 255).astype('uint8'))(${arrayExpression})`;
    }

    private async probeFloatHealth(
        transformedArray: string,
        layout: ImageLayout,
        context: ExtractionContext
    ): Promise<string> {
        const stepY = Math.max(1, Math.ceil(layout.height / 64));
        const stepX = Math.max(1, Math.ceil(layout.width / 64));
        const sampleSlice = layout.channels === 1
            ? `(${transformedArray})[::${stepY},::${stepX}]`
            : `(${transformedArray})[::${stepY},::${stepX},:]`;
        const probeExpression =
            `(lambda a: f"{int(__import__('numpy').isnan(a).sum())},{int(__import__('numpy').isinf(a).sum())}")(${sampleSlice})`;
        try {
            const probeResult = await context.dap.evaluate(probeExpression, context.frameId, 'watch');
            const token = unwrapDebuggerString(probeResult.result).trim();
            const match = /^(\d+),(\d+)$/.exec(token);
            if (!match) { return ''; }
            const nanCount = Number.parseInt(match[1], 10);
            const infCount = Number.parseInt(match[2], 10);
            const parts: string[] = [];
            if (nanCount > 0) { parts.push(`NaN:${nanCount}`); }
            if (infCount > 0) { parts.push(`Inf:${infCount}`); }
            return parts.length > 0 ? ` [${parts.join(' ')}]` : '';
        } catch {
            return '';
        }
    }

    private outputDtype(sourceDtype: string | undefined): ScalarType {
        const normalized = String(sourceDtype ?? '').toLowerCase().replace(/^.*\./, '');
        if (normalized === 'uint16') { return 'uint16'; }
        if (normalized === 'int8' || normalized === 'int16') { return 'int16'; }
        if (normalized === 'int32') { return 'int32'; }
        if (normalized === 'float64') { return 'float64'; }
        if (normalized === 'float16' || normalized === 'bfloat16' || normalized === 'float32' ||
            normalized === 'uint32' || normalized === 'int64' || normalized === 'uint64' ||
            normalized.includes('float')) {
            return 'float32';
        }
        return 'uint8';
    }

    private isFloatDtype(sourceDtype: string | undefined): boolean {
        return String(sourceDtype ?? '').toLowerCase().includes('float');
    }

    private bytesPerSample(dtype: ScalarType): number {
        return bytesForScalarType(dtype);
    }

    private resolveChannelOrder(channels: number): ChannelOrder {
        if (channels === 1) { return 'gray'; }
        if (channels === 4) {
            if (this.channelOrder === 'rgb' || this.channelOrder === 'rgba') { return 'rgba'; }
            if (this.channelOrder === 'bgr' || this.channelOrder === 'bgra') { return 'bgra'; }
        }
        return this.channelOrder;
    }
}
