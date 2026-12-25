import { exactArrayBuffer } from '../../core/binary';
import { isValidImageSize } from '../../core/imageLayout';
import { isRawMemoryExpression, parseRawMemoryExpression } from '../../core/rawMemoryExpression';
import { DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { readRawNativeMemoryRegion } from '../../debug/imageRegion';
import { encodeNativePixelsForDisplay, formatFloatHealthWarning } from '../../debug/nativeScalar';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import {
    fingerprintDirectNativeImage,
    isNullPointer,
    parseIntegerFromString,
    parsePointerFromString
} from './cppMemoryHelpers';

const MAX_EAGER_BYTES = 4 * 1024 * 1024;

export class RawMemoryExtractor implements ContainerExtractor {
    public readonly id = 'raw-memory';

    public canExtract(target: ExtractionTarget, context: ExtractionContext): boolean {
        return context.source === 'watch' && isRawMemoryExpression(target.expression);
    }

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        const parsed = parseRawMemoryExpression(target.expression);
        if (!parsed) {
            throw new Error(
                'Invalid @mem syntax. Expected @mem(addr, format, channels, width, height[, strideBytes]).'
            );
        }

        const memoryReference = await this.resolveAddress(parsed.addrExpr, context);
        if (!memoryReference || isNullPointer(memoryReference)) {
            throw new Error(`Could not resolve non-null memory address from '${parsed.addrExpr}'.`);
        }

        const width = await this.resolveDimension(parsed.widthExpr, context, 'width');
        const height = await this.resolveDimension(parsed.heightExpr, context, 'height');
        if (!isValidImageSize({ width, height, channels: parsed.channels })) {
            throw new Error(`Invalid @mem image size: ${width}x${height}x${parsed.channels}.`);
        }

        const minRowBytes = width * parsed.channels * parsed.format.elementBytes;
        const rowStride = parsed.strideExpr
            ? await this.resolveDimension(parsed.strideExpr, context, 'stride')
            : minRowBytes;
        if (rowStride < minRowBytes) {
            throw new Error(`@mem stride (${rowStride}) is smaller than row bytes (${minRowBytes}).`);
        }

        const byteLength = rowStride * (height - 1) + minRowBytes;
        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: target.expression,
            frameId: context.frameId,
            byteLength,
            memoryReference,
            rowStride,
            elementBytes: parsed.format.elementBytes,
            nativeFormat: parsed.format.nativeFormat
        };

        const fingerprint = await fingerprintDirectNativeImage(
            context.dap,
            width,
            height,
            parsed.channels,
            parsed.format.displayDtype,
            parsed.channelOrder,
            parsed.format.nativeFormat,
            dataSource
        );
        if (!fingerprint) {
            throw new Error(`Failed to read memory at ${memoryReference} for @mem expression.`);
        }

        const id = context.createId('mem', target.expression);
        const typeInfo = `@mem ${parsed.format.label} ${parsed.channelOrder.toUpperCase()} (${width}x${height}, stride=${rowStride})`;
        const previousFingerprint = context.previousContentFingerprint?.(target.expression);
        if (previousFingerprint && previousFingerprint === fingerprint) {
            return {
                id,
                kind: 'image',
                name: target.expression,
                source: context.source,
                width,
                height,
                channels: parsed.channels,
                dtype: parsed.format.displayDtype,
                channelOrder: parsed.channelOrder,
                encoding: 'dap',
                dataSource,
                contentFingerprint: fingerprint,
                isFile: false,
                typeInfo,
                origin: { providerId: 'raw-memory', extractorId: this.id }
            };
        }

        const packedBytes = minRowBytes * height;
        if (packedBytes <= MAX_EAGER_BYTES) {
            const rawBytes = await readRawNativeMemoryRegion(
                context.dap,
                dataSource,
                { x: 0, y: 0, width, height },
                parsed.channels,
                parsed.format.displayDtype
            );
            if (!rawBytes) {
                throw new Error(`Failed to read ${packedBytes} bytes from ${memoryReference}.`);
            }
            const healthWarning = formatFloatHealthWarning(rawBytes, parsed.format.nativeFormat);
            const displayBytes = encodeNativePixelsForDisplay(rawBytes, parsed.format.nativeFormat, parsed.format.displayDtype, dataSource.conversion);
            return {
                id,
                kind: 'image',
                name: target.expression,
                source: context.source,
                width,
                height,
                channels: parsed.channels,
                dtype: parsed.format.displayDtype,
                channelOrder: parsed.channelOrder,
                encoding: 'raw',
                pixelData: exactArrayBuffer(displayBytes),
                dataSource,
                contentFingerprint: fingerprint,
                isFile: false,
                typeInfo: `${typeInfo}${healthWarning}`,
                origin: { providerId: 'raw-memory', extractorId: this.id }
            };
        }

        return {
            id,
            kind: 'image',
            name: target.expression,
            source: context.source,
            width,
            height,
            channels: parsed.channels,
            dtype: parsed.format.displayDtype,
            channelOrder: parsed.channelOrder,
            encoding: 'dap',
            dataSource,
            contentFingerprint: fingerprint,
            isFile: false,
            typeInfo,
            origin: { providerId: 'raw-memory', extractorId: this.id }
        };
    }

    private async resolveAddress(addrExpr: string, context: ExtractionContext): Promise<string | null> {
        const trimmed = addrExpr.trim();
        if (/^0x[0-9a-f]+$/i.test(trimmed)) {
            return trimmed;
        }

        const candidates = trimmed.startsWith('&')
            ? [trimmed]
            : [trimmed, `&(${trimmed})`, `&(${trimmed})[0]`];

        for (const candidate of candidates) {
            try {
                const evaluated = await context.dap.evaluate(candidate, context.frameId, 'watch');
                const ptr = parsePointerFromString(evaluated.result) ?? evaluated.memoryReference ?? null;
                if (ptr && !isNullPointer(ptr)) {
                    return ptr;
                }
            } catch {
                // Try the next address-of fallback candidate.
            }
        }
        return null;
    }

    private async resolveDimension(
        dimExpr: string,
        context: ExtractionContext,
        label: string
    ): Promise<number> {
        const trimmed = dimExpr.trim();
        if (/^\d+$/.test(trimmed)) {
            const literal = Number.parseInt(trimmed, 10);
            if (Number.isSafeInteger(literal) && literal > 0) {
                return literal;
            }
        }
        const evaluated = await context.dap.evaluate(trimmed, context.frameId, 'watch');
        const value = parseIntegerFromString(evaluated.result);
        if (value === null || value <= 0) {
            throw new Error(`Could not resolve positive integer ${label} from '${trimmed}'.`);
        }
        return value;
    }
}
