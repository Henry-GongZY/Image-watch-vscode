import { createHash } from 'crypto';
import { exactArrayBuffer } from '../../core/binary';
import { isValidImageSize } from '../../core/imageLayout';
import {
    ChannelOrder,
    DapImageDataSource,
    ImageVisualization,
    NativeScalarFormat,
    ScalarType
} from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import {
    displayDtypeForNativeFormat,
    encodeNativePixelsForDisplay,
    formatFloatHealthWarning
} from '../../debug/nativeScalar';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    fingerprintDirectNativeImageWithHealth,
    isNullPointer,
    parseIntegerFromString,
    readStdStringValue,
    readStdVectorBuffer,
    resolveCppDerefExpression,
    unwrapCppPointerType,
    unwrapCppVariable
} from './cppMemoryHelpers';

interface RosImageEncodingInfo {
    channels: number;
    channelOrder: ChannelOrder;
    nativeFormat: NativeScalarFormat;
    displayDtype: ScalarType;
    elementBytes: number;
}

const MAX_BIG_ENDIAN_SWAP_BYTES = 32 * 1024 * 1024;

function rf(channels: number, channelOrder: ChannelOrder, nativeFormat: NativeScalarFormat, elementBytes: number): RosImageEncodingInfo {
    return {
        channels,
        channelOrder,
        nativeFormat,
        displayDtype: displayDtypeForNativeFormat(nativeFormat),
        elementBytes
    };
}

const ROS_ENCODING_MAP: Readonly<Record<string, RosImageEncodingInfo>> = {
    mono8: rf(1, 'gray', 'uint8', 1),
    '8uc1': rf(1, 'gray', 'uint8', 1),
    '8sc1': rf(1, 'gray', 'int8', 1),
    mono16: rf(1, 'gray', 'uint16', 2),
    '16uc1': rf(1, 'gray', 'uint16', 2),
    '16sc1': rf(1, 'gray', 'int16', 2),
    '32sc1': rf(1, 'gray', 'int32', 4),
    '32fc1': rf(1, 'gray', 'float32', 4),
    '64fc1': rf(1, 'gray', 'float64', 8),
    rgb8: rf(3, 'rgb', 'uint8', 1),
    bgr8: rf(3, 'bgr', 'uint8', 1),
    '8uc3': rf(3, 'bgr', 'uint8', 1),
    rgba8: rf(4, 'rgba', 'uint8', 1),
    bgra8: rf(4, 'bgra', 'uint8', 1),
    '8uc4': rf(4, 'bgra', 'uint8', 1),
    rgb16: rf(3, 'rgb', 'uint16', 2),
    bgr16: rf(3, 'bgr', 'uint16', 2),
    '16uc3': rf(3, 'bgr', 'uint16', 2),
    rgba16: rf(4, 'rgba', 'uint16', 2),
    bgra16: rf(4, 'bgra', 'uint16', 2),
    '16uc4': rf(4, 'bgra', 'uint16', 2),
    '32fc2': rf(2, 'rg', 'float32', 4),
    '32fc3': rf(3, 'bgr', 'float32', 4),
    '32fc4': rf(4, 'bgra', 'float32', 4),
    '8uc2': rf(2, 'rg', 'uint8', 1),
    '16uc2': rf(2, 'rg', 'uint16', 2),
    bayer_rggb8: rf(1, 'gray', 'uint8', 1),
    bayer_bggr8: rf(1, 'gray', 'uint8', 1),
    bayer_gbrg8: rf(1, 'gray', 'uint8', 1),
    bayer_grbg8: rf(1, 'gray', 'uint8', 1),
    bayer_rggb16: rf(1, 'gray', 'uint16', 2),
    bayer_bggr16: rf(1, 'gray', 'uint16', 2),
    bayer_gbrg16: rf(1, 'gray', 'uint16', 2),
    bayer_grbg16: rf(1, 'gray', 'uint16', 2)
};

export function isExplicitRosImageType(type?: string): boolean {
    if (!type) { return false; }
    const { innerType } = unwrapCppPointerType(type);
    if (!innerType) { return false; }
    if (/\b(?:std::(?:__1::|__cxx11::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*</i.test(innerType)) {
        return false;
    }
    return /^sensor_msgs::msg::Image(?:_<[\s\S]+>)?$/i.test(innerType);
}

function byteSwapInPlace(bytes: Uint8Array, elementBytes: number): void {
    if (elementBytes === 2) {
        for (let i = 0; i + 1 < bytes.length; i += 2) {
            const tmp = bytes[i];
            bytes[i] = bytes[i + 1];
            bytes[i + 1] = tmp;
        }
    } else if (elementBytes === 4) {
        for (let i = 0; i + 3 < bytes.length; i += 4) {
            const a = bytes[i];
            const b = bytes[i + 1];
            bytes[i] = bytes[i + 3];
            bytes[i + 1] = bytes[i + 2];
            bytes[i + 2] = b;
            bytes[i + 3] = a;
        }
    } else if (elementBytes === 8) {
        for (let i = 0; i + 7 < bytes.length; i += 8) {
            for (let k = 0; k < 4; k++) {
                const tmp = bytes[i + k];
                bytes[i + k] = bytes[i + 7 - k];
                bytes[i + 7 - k] = tmp;
            }
        }
    }
}

export class RosImageExtractor implements ContainerExtractor {
    public readonly id = 'ros2-image';

    public canExtract(target: ExtractionTarget): boolean {
        return isExplicitRosImageType(target.type);
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<ImageVisualization | null> {
        const ptrInfo = unwrapCppPointerType(target.type);
        let accessExpr = ptrInfo.kind === 'value' ? target.expression : `(*(${target.expression}))`;
        if (ptrInfo.kind === 'weakPtr') {
            const resolved = await resolveCppDerefExpression(target.expression, target.type, context);
            if (resolved) {
                accessExpr = resolved;
            } else if (context.source !== 'scan') {
                return null;
            } else {
                accessExpr = target.expression;
            }
        }

        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'encoding' && vars.some(c => c.name === 'data')),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (target.variablesReference && children.length === 0) {
            return null;
        }

        const field = (name: string) => children.find(v => v.name === name);
        let width = parseIntegerFromString(field('width')?.value) ?? 0;
        let height = parseIntegerFromString(field('height')?.value) ?? 0;
        let step = parseIntegerFromString(field('step')?.value) ?? 0;
        let isBigEndian = parseIntegerFromString(field('is_bigendian')?.value) ?? 0;
        const encodingRaw = await readStdStringValue(field('encoding'), `(${accessExpr}).encoding`, context);

        if (context.source !== 'scan') {
            if (width <= 0) {
                width = await this.evalInt(`(${accessExpr}).width`, context);
            }
            if (height <= 0) {
                height = await this.evalInt(`(${accessExpr}).height`, context);
            }
            if (step <= 0) {
                step = await this.evalInt(`(${accessExpr}).step`, context);
            }
            if (!field('is_bigendian')) {
                isBigEndian = await this.evalInt(`(int)((${accessExpr}).is_bigendian)`, context);
            }
        }

        const encKey = (encodingRaw ?? '').trim().toLowerCase();
        const info = ROS_ENCODING_MAP[encKey];
        if (!info || !isValidImageSize({ width, height, channels: info.channels })) {
            return null;
        }

        const minRowBytes = width * info.channels * info.elementBytes;
        const rowStride = step >= minRowBytes ? step : minRowBytes;
        const totalBytes = rowStride * height;
        if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) { return null; }

        const dataBuf = await readStdVectorBuffer(field('data'), `(${accessExpr}).data`, 1, context);
        if (!dataBuf || isNullPointer(dataBuf.dataPointer) || dataBuf.count < totalBytes) {
            return null;
        }

        const runtime = selectCppDialect(context.dap.session).id;

        if (isBigEndian !== 0 && info.elementBytes > 1) {
            if (totalBytes > MAX_BIG_ENDIAN_SWAP_BYTES) {
                return null;
            }
            const raw = await readMemoryBytes(context.dap, dataBuf.dataPointer, totalBytes);
            if (!raw || raw.byteLength < totalBytes) { return null; }
            const packed = new Uint8Array(minRowBytes * height);
            for (let row = 0; row < height; row++) {
                const srcStart = row * rowStride;
                packed.set(raw.subarray(srcStart, srcStart + minRowBytes), row * minRowBytes);
            }
            byteSwapInPlace(packed, info.elementBytes);
            const healthWarning = formatFloatHealthWarning(packed, info.nativeFormat);
            const displayBytes = encodeNativePixelsForDisplay(packed, info.nativeFormat, info.displayDtype, undefined);
            const hash = createHash('sha256');
            hash.update(`${width}x${height}:${info.channels}:${info.displayDtype}:${info.channelOrder}:`);
            hash.update(displayBytes);
            return {
                id: context.createId(this.id, target.expression),
                kind: 'image',
                name: target.expression,
                width,
                height,
                channels: info.channels,
                dtype: info.displayDtype,
                channelOrder: info.channelOrder,
                encoding: 'raw',
                pixelData: exactArrayBuffer(displayBytes),
                contentFingerprint: hash.digest('hex').slice(0, 24),
                isFile: false,
                source: context.source,
                typeInfo: `sensor_msgs::msg::Image (${encodingRaw}, BE)${healthWarning}`,
                origin: {
                    providerId: 'cpp',
                    extractorId: this.id,
                    runtime
                }
            };
        }

        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: accessExpr,
            frameId: context.frameId,
            byteLength: totalBytes,
            memoryReference: dataBuf.dataPointer,
            rowStride,
            elementBytes: info.elementBytes,
            nativeFormat: info.nativeFormat
        };

        const fp = await fingerprintDirectNativeImageWithHealth(
            context.dap,
            width,
            height,
            info.channels,
            info.displayDtype,
            info.channelOrder,
            info.nativeFormat,
            dataSource
        );
        if (!fp) { return null; }

        return {
            id: context.createId(this.id, target.expression),
            kind: 'image',
            name: target.expression,
            width,
            height,
            channels: info.channels,
            dtype: info.displayDtype,
            channelOrder: info.channelOrder,
            encoding: 'dap',
            dataSource,
            contentFingerprint: fp.fingerprint,
            isFile: false,
            source: context.source,
            typeInfo: `sensor_msgs::msg::Image (${encodingRaw})${fp.healthWarning}`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime
            }
        };
    }

    private async evalInt(expr: string, context: ExtractionContext): Promise<number> {
        try {
            const res = await context.dap.evaluate(expr, context.frameId, 'watch');
            return parseIntegerFromString(res.result) ?? 0;
        } catch {
            return 0;
        }
    }
}
