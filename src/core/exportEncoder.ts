import * as zlib from 'zlib';
import {
    ImageVisualization,
    PlotVisualization,
    PointCloudAttribute,
    PointCloudVisualization,
    ScalarType
} from './visualization';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NPY_MAGIC = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00]);

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(chunks: readonly Uint8Array[]): number {
    let c = 0xffffffff;
    for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i++) {
            c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
        }
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.byteLength, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0);
    return Buffer.concat([lenBuf, typeBuf, Buffer.from(data.buffer, data.byteOffset, data.byteLength), crcBuf]);
}

function readExportSample(raw: Uint8Array, view: DataView, index: number, dtype: ScalarType): number {
    switch (dtype) {
        case 'uint16':
            return view.getUint16(index * 2, true);
        case 'int16':
            return view.getInt16(index * 2, true);
        case 'int32':
            return view.getInt32(index * 4, true);
        case 'float32':
            return view.getFloat32(index * 4, true);
        case 'float64':
            return view.getFloat64(index * 8, true);
        default:
            return raw[index] ?? 0;
    }
}

function computeExportWindow(raw: Uint8Array, totalSamples: number, dtype: ScalarType): { lo: number; hi: number; isFloat: boolean } {
    if (dtype === 'uint8') { return { lo: 0, hi: 255, isFloat: false }; }
    if (dtype === 'uint16') { return { lo: 0, hi: 65535, isFloat: false }; }
    const isFloat = dtype === 'float32' || dtype === 'float64';
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let minVal = Infinity;
    let maxVal = -Infinity;
    let sawFinite = false;
    for (let i = 0; i < totalSamples; i++) {
        const v = readExportSample(raw, view, i, dtype);
        if (!Number.isFinite(v)) { continue; }
        sawFinite = true;
        if (v < minVal) { minVal = v; }
        if (v > maxVal) { maxVal = v; }
    }
    if (!sawFinite) { return { lo: 0, hi: 1, isFloat }; }
    if (isFloat) {
        if (minVal >= 0 && maxVal <= 1) { return { lo: 0, hi: 1, isFloat: true }; }
        if (minVal >= 0 && maxVal <= 255) { return { lo: 0, hi: 255, isFloat: true }; }
        return { lo: minVal, hi: maxVal > minVal ? maxVal : minVal + 1, isFloat: true };
    }
    if (minVal >= 0 && maxVal <= 255) { return { lo: 0, hi: 255, isFloat: false }; }
    return { lo: minVal, hi: maxVal > minVal ? maxVal : minVal + 1, isFloat: false };
}

function sampleToExportByte(
    raw: Uint8Array,
    view: DataView,
    index: number,
    dtype: ScalarType,
    win: { lo: number; hi: number; isFloat: boolean }
): number {
    if (dtype === 'uint8') { return raw[index] ?? 0; }
    if (dtype === 'uint16') {
        const val = view.getUint16(index * 2, true);
        return Math.max(0, Math.min(255, Math.round(val / 257)));
    }
    const v = readExportSample(raw, view, index, dtype);
    if (!Number.isFinite(v)) { return 0; }
    const span = win.hi - win.lo;
    if (!(span > 0)) { return 0; }
    return Math.max(0, Math.min(255, Math.round(((v - win.lo) / span) * 255)));
}

export function imageVisualizationToRgba(
    image: Pick<ImageVisualization, 'width' | 'height' | 'channels' | 'dtype' | 'channelOrder'>,
    rawBytes: Uint8Array
): Uint8Array {
    const { width, height, channels, dtype, channelOrder } = image;
    const pixelCount = width * height;
    const out = new Uint8Array(pixelCount * 4);
    const isRgb = channelOrder === 'rgb' || channelOrder === 'rgba';
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    const win = computeExportWindow(rawBytes, pixelCount * channels, dtype);

    for (let i = 0; i < pixelCount; i++) {
        const s = i * channels;
        const d = i * 4;
        if (channels === 1) {
            const v = sampleToExportByte(rawBytes, view, s, dtype, win);
            out[d] = v;
            out[d + 1] = v;
            out[d + 2] = v;
            out[d + 3] = 255;
        } else if (channels === 2) {
            out[d] = sampleToExportByte(rawBytes, view, s, dtype, win);
            out[d + 1] = sampleToExportByte(rawBytes, view, s + 1, dtype, win);
            out[d + 2] = 0;
            out[d + 3] = 255;
        } else if (channels === 3) {
            out[d] = sampleToExportByte(rawBytes, view, s + (isRgb ? 0 : 2), dtype, win);
            out[d + 1] = sampleToExportByte(rawBytes, view, s + 1, dtype, win);
            out[d + 2] = sampleToExportByte(rawBytes, view, s + (isRgb ? 2 : 0), dtype, win);
            out[d + 3] = 255;
        } else {
            out[d] = sampleToExportByte(rawBytes, view, s + (isRgb ? 0 : 2), dtype, win);
            out[d + 1] = sampleToExportByte(rawBytes, view, s + 1, dtype, win);
            out[d + 2] = sampleToExportByte(rawBytes, view, s + (isRgb ? 2 : 0), dtype, win);
            out[d + 3] = sampleToExportByte(rawBytes, view, s + 3, dtype, win);
        }
    }
    return out;
}

export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}.`);
    }
    const rowBytes = width * 4;
    if (rgba.byteLength < rowBytes * height) {
        throw new Error(`RGBA buffer too small for ${width}x${height} PNG: got ${rgba.byteLength} bytes.`);
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type RGBA
    ihdr[10] = 0; // compression deflate
    ihdr[11] = 0; // filter adaptive
    ihdr[12] = 0; // interlace none

    const scanlines = Buffer.alloc((rowBytes + 1) * height);
    for (let y = 0; y < height; y++) {
        const dst = y * (rowBytes + 1);
        scanlines[dst] = 0; // filter type 0 (None)
        const src = y * rowBytes;
        scanlines.set(rgba.subarray(src, src + rowBytes), dst + 1);
    }

    const idat = zlib.deflateSync(scanlines);
    const result = Buffer.concat([
        PNG_SIGNATURE,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', new Uint8Array(0))
    ]);
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
}

function npyDescrForDtype(dtype: ScalarType): string {
    switch (dtype) {
        case 'uint8': return '|u1';
        case 'uint16': return '<u2';
        case 'int16': return '<i2';
        case 'int32': return '<i4';
        case 'float16': return '<f2';
        case 'float32': return '<f4';
        case 'float64': return '<f8';
        default: return '|u1';
    }
}

export function encodeNpy(shape: readonly number[], dtype: ScalarType, rawBytes: Uint8Array): Uint8Array {
    if (shape.length === 0 || shape.some(dim => !Number.isInteger(dim) || dim <= 0)) {
        throw new Error(`Invalid NPY shape: [${shape.join(', ')}].`);
    }
    const shapeStr = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(', ')})`;
    const baseDict = `{'descr': '${npyDescrForDtype(dtype)}', 'fortran_order': False, 'shape': ${shapeStr}, }`;
    const prefixLen = NPY_MAGIC.byteLength + 2;
    // Align total header (magic + version + headerLen + dict + '\n') to 64 bytes.
    const rawHeaderLen = baseDict.length + 1;
    const total = prefixLen + rawHeaderLen;
    const padding = (64 - (total % 64)) % 64;
    const headerText = `${baseDict}${' '.repeat(padding)}\n`;
    const headerBuf = Buffer.from(headerText, 'ascii');
    if (headerBuf.byteLength > 0xffff) {
        throw new Error('NPY v1.0 header exceeds 65535 bytes.');
    }

    const headerLenBuf = Buffer.alloc(2);
    headerLenBuf.writeUInt16LE(headerBuf.byteLength, 0);
    const out = Buffer.concat([
        NPY_MAGIC,
        headerLenBuf,
        headerBuf,
        Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
    ]);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function decodeAttributeBytes(attr: PointCloudAttribute | undefined): Uint8Array | null {
    if (!attr) { return null; }
    if (attr.rawData instanceof ArrayBuffer) {
        return new Uint8Array(attr.rawData);
    }
    if (attr.base64Data) {
        return new Uint8Array(Buffer.from(attr.base64Data, 'base64'));
    }
    return null;
}

function decodeFloatView(attr: PointCloudAttribute | undefined): Float32Array | Float64Array | null {
    const bytes = decodeAttributeBytes(attr);
    if (!bytes) { return null; }
    if (attr?.dtype === 'float64') {
        const count = Math.floor(bytes.byteLength / 8);
        if (bytes.byteOffset % 8 === 0) {
            return new Float64Array(bytes.buffer, bytes.byteOffset, count);
        }
        const copy = new Uint8Array(count * 8);
        copy.set(bytes.subarray(0, count * 8));
        return new Float64Array(copy.buffer, 0, count);
    }
    const count = Math.floor(bytes.byteLength / 4);
    if (bytes.byteOffset % 4 === 0) {
        return new Float32Array(bytes.buffer, bytes.byteOffset, count);
    }
    const copy = new Uint8Array(count * 4);
    copy.set(bytes.subarray(0, count * 4));
    return new Float32Array(copy.buffer, 0, count);
}

export function encodePly(cloud: PointCloudVisualization): Uint8Array {
    const pos = decodeFloatView(cloud.positions);
    const count = pos ? Math.min(cloud.pointCount, Math.floor(pos.length / 3)) : 0;
    const colorBytes = decodeAttributeBytes(cloud.colors);
    const colorFloats = (cloud.colors?.dtype === 'float32' || cloud.colors?.dtype === 'float64')
        ? decodeFloatView(cloud.colors)
        : null;
    const hasColors = Boolean(
        cloud.colors &&
        ((colorFloats && colorFloats.length >= count * 3) || (!colorFloats && colorBytes && colorBytes.length >= count * 3))
    );
    const intensity = decodeFloatView(cloud.intensity);
    const hasIntensity = Boolean(intensity && intensity.length >= count);

    const lines: string[] = [
        'ply',
        'format ascii 1.0',
        `element vertex ${count}`,
        'property float x',
        'property float y',
        'property float z'
    ];
    if (hasColors) {
        lines.push('property uchar red', 'property uchar green', 'property uchar blue');
    }
    if (hasIntensity) {
        lines.push('property float intensity');
    }
    lines.push('end_header');

    for (let i = 0; i < count; i++) {
        const x = pos ? pos[i * 3] : 0;
        const y = pos ? pos[i * 3 + 1] : 0;
        const z = pos ? pos[i * 3 + 2] : 0;
        let line = `${x} ${y} ${z}`;
        if (hasColors) {
            if (colorFloats) {
                const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v >= 0 && v <= 1 ? v * 255 : v)));
                line += ` ${toByte(colorFloats[i * 3])} ${toByte(colorFloats[i * 3 + 1])} ${toByte(colorFloats[i * 3 + 2])}`;
            } else if (colorBytes) {
                line += ` ${colorBytes[i * 3]} ${colorBytes[i * 3 + 1]} ${colorBytes[i * 3 + 2]}`;
            }
        }
        if (hasIntensity && intensity) {
            line += ` ${intensity[i]}`;
        }
        lines.push(line);
    }

    const encoded = Buffer.from(lines.join('\n') + '\n', 'utf8');
    return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

function decodeFloat64Buffer(buf: ArrayBuffer | undefined): Float64Array | null {
    if (!(buf instanceof ArrayBuffer)) { return null; }
    const count = Math.floor(buf.byteLength / 8);
    if (count <= 0) { return null; }
    const copy = new Uint8Array(count * 8);
    copy.set(new Uint8Array(buf, 0, count * 8));
    return new Float64Array(copy.buffer, 0, count);
}

export function encodePlotCsv(plot: PlotVisualization): Uint8Array {
    const y = decodeFloat64Buffer(plot.yData);
    const x = decodeFloat64Buffer(plot.xData);
    const hasX = Boolean(x) || plot.plotMode === 'scatter';
    const header = hasX ? 'x,y' : 'index,y';
    const lines: string[] = [header];
    const count = y ? Math.min(plot.pointCount, y.length) : 0;
    for (let i = 0; i < count; i++) {
        const xv = x && i < x.length ? x[i] : i;
        const yv = y ? y[i] : 0;
        lines.push(`${xv},${yv}`);
    }
    const encoded = Buffer.from(lines.join('\n') + '\n', 'utf8');
    return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}
