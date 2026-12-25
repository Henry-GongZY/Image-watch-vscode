import { DapImageDataSource, NativeScalarFormat, ScalarType } from '../core/visualization';

export function isFloatNativeFormat(format?: NativeScalarFormat): boolean {
    return format === 'float16' || format === 'bfloat16' || format === 'float32' ||
        format === 'float64' || format === 'float8_e4m3fn' || format === 'float8_e4m3fnuz';
}

export function bytesForNativeFormat(format: NativeScalarFormat): number {
    switch (format) {
        case 'uint8':
        case 'int8':
        case 'bool':
        case 'float8_e4m3fn':
        case 'float8_e4m3fnuz':
            return 1;
        case 'uint16':
        case 'int16':
        case 'float16':
        case 'bfloat16':
            return 2;
        case 'int32':
        case 'uint32':
        case 'float32':
            return 4;
        case 'int64':
        case 'uint64':
        case 'float64':
            return 8;
    }
}

export function decodeFloat16(bits: number): number {
    const sign = (bits & 0x8000) ? -1 : 1;
    const exponent = (bits >> 10) & 0x1f;
    const fraction = bits & 0x03ff;
    if (exponent === 0) {
        return fraction === 0 ? sign * 0 : sign * Math.pow(2, -14) * (fraction / 1024);
    }
    if (exponent === 0x1f) {
        return fraction === 0 ? sign * Infinity : Number.NaN;
    }
    return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
}

export function decodeBFloat16(bits: number): number {
    const buffer = new ArrayBuffer(4);
    const view = new DataView(buffer);
    view.setUint32(0, (bits & 0xffff) << 16, false);
    return view.getFloat32(0, false);
}

export function decodeFloat8E4M3FN(byte: number): number {
    const sign = (byte & 0x80) ? -1 : 1;
    const exponent = (byte >> 3) & 0x0f;
    const mantissa = byte & 0x07;
    if (exponent === 0x0f && mantissa === 0x07) { return Number.NaN; }
    if (exponent === 0) {
        return mantissa === 0 ? sign * 0 : sign * Math.pow(2, -6) * (mantissa / 8);
    }
    return sign * Math.pow(2, exponent - 7) * (1 + mantissa / 8);
}

export function decodeFloat8E4M3FNUZ(byte: number): number {
    if (byte === 0x80) { return Number.NaN; }
    if (byte === 0x00) { return 0; }
    const sign = (byte & 0x80) ? -1 : 1;
    const exponent = (byte >> 3) & 0x0f;
    const mantissa = byte & 0x07;
    if (exponent === 0) {
        return sign * Math.pow(2, -7) * (mantissa / 8);
    }
    return sign * Math.pow(2, exponent - 8) * (1 + mantissa / 8);
}

function readNativeSampleNumber(view: DataView, byteOffset: number, format: NativeScalarFormat): number {
    switch (format) {
        case 'uint8':
            return view.getUint8(byteOffset);
        case 'int8':
            return view.getInt8(byteOffset);
        case 'bool':
            return view.getUint8(byteOffset) !== 0 ? 255 : 0;
        case 'uint16':
            return view.getUint16(byteOffset, true);
        case 'int16':
            return view.getInt16(byteOffset, true);
        case 'int32':
            return view.getInt32(byteOffset, true);
        case 'uint32':
            return view.getUint32(byteOffset, true);
        case 'int64':
            return Number(view.getBigInt64(byteOffset, true));
        case 'uint64':
            return Number(view.getBigUint64(byteOffset, true));
        case 'float16':
            return decodeFloat16(view.getUint16(byteOffset, true));
        case 'bfloat16':
            return decodeBFloat16(view.getUint16(byteOffset, true));
        case 'float32':
            return view.getFloat32(byteOffset, true);
        case 'float64':
            return view.getFloat64(byteOffset, true);
        case 'float8_e4m3fn':
            return decodeFloat8E4M3FN(view.getUint8(byteOffset));
        case 'float8_e4m3fnuz':
            return decodeFloat8E4M3FNUZ(view.getUint8(byteOffset));
    }
}

export function shouldScaleFloatTo255(raw: Uint8Array, format: NativeScalarFormat): boolean {
    if (!isFloatNativeFormat(format)) { return false; }
    const stride = bytesForNativeFormat(format);
    const count = Math.floor(raw.byteLength / stride);
    if (count <= 0) { return false; }
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let sawFinite = false;
    for (let index = 0; index < count; index++) {
        const value = readNativeSampleNumber(view, index * stride, format);
        if (!Number.isFinite(value)) { continue; }
        sawFinite = true;
        if (value < 0 || value > 1) { return false; }
    }
    return sawFinite;
}

export function convertNativePixels(
    raw: Uint8Array,
    format: NativeScalarFormat,
    conversion?: 'normalize-uint8' | 'scale-255-uint8' | 'clamp-uint8'
): Uint8Array {
    if (format === 'uint8' || format === 'uint16') { return raw; }
    const stride = bytesForNativeFormat(format);
    const count = Math.floor(raw.byteLength / stride);
    const output = new Uint8Array(count);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

    if (format === 'bool') {
        for (let index = 0; index < count; index++) {
            output[index] = raw[index] !== 0 ? 255 : 0;
        }
        return output;
    }

    const scale = isFloatNativeFormat(format) && (
        conversion === 'scale-255-uint8' ||
        (conversion === 'normalize-uint8' && shouldScaleFloatTo255(raw, format))
    ) ? 255 : 1;

    for (let index = 0; index < count; index++) {
        const value = readNativeSampleNumber(view, index * stride, format);
        if (!Number.isFinite(value)) {
            output[index] = 0;
            continue;
        }
        const scaled = scale === 1 ? value : value * 255;
        output[index] = scaled <= 0 ? 0 : (scaled >= 255 ? 255 : Math.round(scaled));
    }
    return output;
}

export function bytesForScalarType(dtype: ScalarType): number {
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

export function displayDtypeForNativeFormat(format: NativeScalarFormat): ScalarType {
    switch (format) {
        case 'uint8':
        case 'bool':
            return 'uint8';
        case 'uint16':
            return 'uint16';
        case 'int8':
        case 'int16':
            return 'int16';
        case 'int32':
            return 'int32';
        case 'float64':
            return 'float64';
        case 'float16':
        case 'bfloat16':
        case 'float32':
        case 'float8_e4m3fn':
        case 'float8_e4m3fnuz':
        case 'uint32':
        case 'int64':
        case 'uint64':
            return 'float32';
    }
}

export function encodeNativePixelsForDisplay(
    raw: Uint8Array,
    format: NativeScalarFormat,
    targetDtype: ScalarType,
    conversion?: DapImageDataSource['conversion']
): Uint8Array {
    if (targetDtype === format) { return raw; }
    if (targetDtype === 'uint8') {
        const legacy = conversion === 'scale-255-uint8' || conversion === 'clamp-uint8' || conversion === 'normalize-uint8'
            ? conversion
            : undefined;
        return convertNativePixels(raw, format, legacy);
    }

    const stride = bytesForNativeFormat(format);
    const count = Math.floor(raw.byteLength / stride);
    const srcView = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

    if (targetDtype === 'int16') {
        const out = new Uint8Array(count * 2);
        const dstView = new DataView(out.buffer);
        for (let index = 0; index < count; index++) {
            const value = readNativeSampleNumber(srcView, index * stride, format);
            const clamped = Number.isFinite(value)
                ? Math.max(-32768, Math.min(32767, Math.round(value)))
                : 0;
            dstView.setInt16(index * 2, clamped, true);
        }
        return out;
    }

    if (targetDtype === 'float32') {
        const out = new Uint8Array(count * 4);
        const dstView = new DataView(out.buffer);
        for (let index = 0; index < count; index++) {
            const value = readNativeSampleNumber(srcView, index * stride, format);
            dstView.setFloat32(index * 4, value, true);
        }
        return out;
    }

    if (targetDtype === 'float64') {
        const out = new Uint8Array(count * 8);
        const dstView = new DataView(out.buffer);
        for (let index = 0; index < count; index++) {
            const value = readNativeSampleNumber(srcView, index * stride, format);
            dstView.setFloat64(index * 8, value, true);
        }
        return out;
    }

    return convertNativePixels(raw, format);
}

export interface NativeFloatHealth {
    finiteCount: number;
    nanCount: number;
    posInfCount: number;
    negInfCount: number;
    min: number;
    max: number;
}

export function inspectNativeFloatBuffer(
    raw: Uint8Array,
    format: NativeScalarFormat
): NativeFloatHealth | null {
    if (!isFloatNativeFormat(format)) { return null; }
    const stride = bytesForNativeFormat(format);
    const count = Math.floor(raw.byteLength / stride);
    if (count <= 0) {
        return { finiteCount: 0, nanCount: 0, posInfCount: 0, negInfCount: 0, min: NaN, max: NaN };
    }
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let finiteCount = 0;
    let nanCount = 0;
    let posInfCount = 0;
    let negInfCount = 0;
    let min = Infinity;
    let max = -Infinity;

    for (let index = 0; index < count; index++) {
        const value = readNativeSampleNumber(view, index * stride, format);
        if (Number.isNaN(value)) {
            nanCount++;
        } else if (value === Infinity) {
            posInfCount++;
        } else if (value === -Infinity) {
            negInfCount++;
        } else {
            finiteCount++;
            if (value < min) { min = value; }
            if (value > max) { max = value; }
        }
    }

    return {
        finiteCount,
        nanCount,
        posInfCount,
        negInfCount,
        min: finiteCount > 0 ? min : NaN,
        max: finiteCount > 0 ? max : NaN
    };
}

export function formatFloatHealthWarning(
    raw: Uint8Array,
    format: NativeScalarFormat
): string {
    const health = inspectNativeFloatBuffer(raw, format);
    if (!health) { return ''; }
    const parts: string[] = [];
    if (health.nanCount > 0) { parts.push(`NaN:${health.nanCount}`); }
    const infTotal = health.posInfCount + health.negInfCount;
    if (infTotal > 0) { parts.push(`Inf:${infTotal}`); }
    return parts.length > 0 ? ` [${parts.join(' ')}]` : '';
}

