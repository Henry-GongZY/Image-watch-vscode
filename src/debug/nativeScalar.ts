import { NativeScalarFormat } from '../core/visualization';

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
