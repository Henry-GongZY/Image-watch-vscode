import { createHash } from 'crypto';
import { exactArrayBuffer } from '../core/binary';
import { inferImageLayout, isValidImageSize } from '../core/imageLayout';
import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS } from '../core/pointCloud';
import { ChannelOrder, ImageVisualization, ScalarType } from '../core/visualization';
import { bytesForScalarType, decodeFloat16, formatFloatHealthWarning } from '../debug/nativeScalar';
import { EncodedImageLoader } from './encodedImageLoader';
import { FileLoadInput, FileLoadResult, VisualizationFileLoader } from './types';

const NPY_MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]; // \x93NUMPY

function fingerprintBytes(tag: string, bytes: Uint8Array): string {
    const hash = createHash('sha256');
    hash.update(tag);
    if (bytes.byteLength <= 16384) {
        hash.update(bytes);
    } else {
        hash.update(bytes.subarray(0, 8192));
        hash.update(bytes.subarray(bytes.byteLength - 8192));
    }
    return hash.digest('hex').slice(0, 24);
}

function buildRawImage(
    input: FileLoadInput,
    width: number,
    height: number,
    channels: number,
    dtype: ScalarType,
    channelOrder: ChannelOrder,
    pixels: Uint8Array,
    typeInfo: string
): FileLoadResult {
    const health = dtype === 'float32' || dtype === 'float64'
        ? formatFloatHealthWarning(pixels, dtype)
        : '';
    const image: ImageVisualization = {
        id: input.id,
        kind: 'image',
        name: input.name,
        width,
        height,
        channels,
        dtype,
        channelOrder,
        encoding: 'raw',
        pixelData: exactArrayBuffer(pixels),
        contentFingerprint: fingerprintBytes(`${input.extension}:${width}x${height}x${channels}:${dtype}:`, pixels),
        isFile: false,
        typeInfo: `${typeInfo}${health}`,
        source: 'file',
        origin: { providerId: 'file', extractorId: 'scientific-image' }
    };
    return { item: image, image };
}

function swapEndianInPlace(bytes: Uint8Array, elemBytes: number): void {
    if (elemBytes <= 1) { return; }
    for (let i = 0; i + elemBytes <= bytes.byteLength; i += elemBytes) {
        for (let a = 0, b = elemBytes - 1; a < b; a++, b--) {
            const tmp = bytes[i + a];
            bytes[i + a] = bytes[i + b];
            bytes[i + b] = tmp;
        }
    }
}

function parseNpyHeader(headerText: string): {
    descr: string;
    fortranOrder: boolean;
    shape: number[];
} | null {
    const descrMatch = /'descr'\s*:\s*'([^']+)'|"descr"\s*:\s*"([^"]+)"/.exec(headerText);
    const fortranMatch = /'fortran_order'\s*:\s*(True|False)|"fortran_order"\s*:\s*(True|False)/.exec(headerText);
    const shapeMatch = /'shape'\s*:\s*\(([^)]*)\)|"shape"\s*:\s*\(([^)]*)\)/.exec(headerText);
    if (!descrMatch || !fortranMatch || !shapeMatch) { return null; }

    const descr = descrMatch[1] ?? descrMatch[2];
    const fortranOrder = (fortranMatch[1] ?? fortranMatch[2]) === 'True';
    const rawShape = (shapeMatch[1] ?? shapeMatch[2]).trim();
    const shape: number[] = [];
    if (rawShape.length > 0) {
        for (const part of rawShape.split(',')) {
            const trimmed = part.trim();
            if (!trimmed) { continue; }
            if (!/^\d+$/.test(trimmed)) { return null; }
            shape.push(Number.parseInt(trimmed, 10));
        }
    }
    return { descr, fortranOrder, shape };
}

function transposeFortranToC(
    src: Uint8Array,
    shape: readonly number[],
    elemBytes: number
): Uint8Array {
    const ndim = shape.length;
    if (ndim <= 1) { return src; }
    const total = shape.reduce((acc, d) => acc * d, 1);
    const dst = new Uint8Array(total * elemBytes);

    const cStrides = new Array<number>(ndim).fill(1);
    for (let i = ndim - 2; i >= 0; i--) {
        cStrides[i] = cStrides[i + 1] * shape[i + 1];
    }
    const fStrides = new Array<number>(ndim).fill(1);
    for (let i = 1; i < ndim; i++) {
        fStrides[i] = fStrides[i - 1] * shape[i - 1];
    }

    const coords = new Array<number>(ndim).fill(0);
    for (let linear = 0; linear < total; linear++) {
        let fIdx = 0;
        for (let axis = 0; axis < ndim; axis++) {
            fIdx += coords[axis] * fStrides[axis];
        }
        const srcOff = fIdx * elemBytes;
        const dstOff = linear * elemBytes;
        for (let b = 0; b < elemBytes; b++) {
            dst[dstOff + b] = src[srcOff + b];
        }
        for (let axis = ndim - 1; axis >= 0; axis--) {
            coords[axis]++;
            if (coords[axis] < shape[axis]) { break; }
            coords[axis] = 0;
        }
    }
    return dst;
}

function readNpyNumber(view: DataView, byteOffset: number, descrCode: string): number {
    switch (descrCode) {
        case 'b1': return view.getUint8(byteOffset) !== 0 ? 255 : 0;
        case 'u1': return view.getUint8(byteOffset);
        case 'u2': return view.getUint16(byteOffset, true);
        case 'i2': return view.getInt16(byteOffset, true);
        case 'i4': return view.getInt32(byteOffset, true);
        case 'f2': return decodeFloat16(view.getUint16(byteOffset, true));
        case 'f4': return view.getFloat32(byteOffset, true);
        case 'f8': return view.getFloat64(byteOffset, true);
        default: return 0;
    }
}

function loadNpy(input: FileLoadInput): FileLoadResult {
    const bytes = input.bytes;
    if (bytes.byteLength < 10) {
        throw new Error('Invalid NPY file: header truncated.');
    }
    for (let i = 0; i < NPY_MAGIC.length; i++) {
        if (bytes[i] !== NPY_MAGIC[i]) {
            throw new Error('Invalid NPY file: bad magic header.');
        }
    }
    const major = bytes[6];
    let headerLen = 0;
    let payloadStart = 0;
    const headerView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (major === 1) {
        headerLen = headerView.getUint16(8, true);
        payloadStart = 10 + headerLen;
    } else if (major === 2 || major === 3) {
        if (bytes.byteLength < 12) { throw new Error('Invalid NPY v2/v3 file: header truncated.'); }
        headerLen = headerView.getUint32(8, true);
        payloadStart = 12 + headerLen;
    } else {
        throw new Error(`Unsupported NPY format version ${major}.`);
    }
    if (payloadStart > bytes.byteLength) {
        throw new Error('Invalid NPY file: header extends past end of file.');
    }

    const headerStart = major === 1 ? 10 : 12;
    const headerText = Buffer.from(bytes.subarray(headerStart, payloadStart)).toString(major === 3 ? 'utf8' : 'latin1');
    const parsed = parseNpyHeader(headerText);
    if (!parsed) {
        throw new Error('Invalid NPY file: could not parse header dictionary.');
    }

    const descrMatch = /^([<>|=])(b1|u1|u2|i2|i4|f2|f4|f8)$/.exec(parsed.descr);
    if (!descrMatch) {
        throw new Error(`Unsupported NPY dtype '${parsed.descr}'.`);
    }
    const endian = descrMatch[1];
    const code = descrMatch[2];
    const srcElemBytes = code === 'b1' || code === 'u1' ? 1
        : (code === 'u2' || code === 'i2' || code === 'f2' ? 2
            : (code === 'i4' || code === 'f4' ? 4 : 8));
    const displayDtype: ScalarType = code === 'b1' || code === 'u1' ? 'uint8'
        : (code === 'u2' ? 'uint16'
            : (code === 'i2' ? 'int16'
                : (code === 'i4' ? 'int32'
                    : (code === 'f8' ? 'float64' : 'float32'))));

    const totalElements = parsed.shape.reduce((acc, d) => acc * d, 1);
    const expectedBytes = totalElements * srcElemBytes;
    if (!Number.isSafeInteger(expectedBytes) || totalElements <= 0 || bytes.byteLength - payloadStart < expectedBytes) {
        throw new Error('Invalid NPY file: payload length does not match shape and dtype.');
    }

    let rawLe: Uint8Array = bytes.slice(payloadStart, payloadStart + expectedBytes);
    if (endian === '>' && srcElemBytes > 1) {
        swapEndianInPlace(rawLe, srcElemBytes);
    }
    if (parsed.fortranOrder) {
        rawLe = transposeFortranToC(rawLe, parsed.shape, srcElemBytes);
    }

    // 2D float [N,3|4|6] with N >= 32 -> treat as 3D point cloud.
    if (parsed.shape.length === 2 && (code === 'f4' || code === 'f8')) {
        const [rows, cols] = parsed.shape;
        if ((cols === 3 || cols === 4 || cols === 6) && rows >= 32) {
            const pointCount = Math.min(rows, MAX_POINT_CLOUD_POINTS);
            const stride = Math.max(1, Math.ceil(rows / pointCount));
            const sampledCount = Math.ceil(rows / stride);
            const positions = new Float32Array(sampledCount * 3);
            const intensity = cols === 4 ? new Float32Array(sampledCount) : undefined;
            const colors = cols === 6 ? new Uint8Array(sampledCount * 3) : undefined;
            const view = new DataView(rawLe.buffer, rawLe.byteOffset, rawLe.byteLength);

            let outIdx = 0;
            for (let r = 0; r < rows; r += stride) {
                const base = r * cols * srcElemBytes;
                positions[outIdx * 3] = readNpyNumber(view, base, code);
                positions[outIdx * 3 + 1] = readNpyNumber(view, base + srcElemBytes, code);
                positions[outIdx * 3 + 2] = readNpyNumber(view, base + srcElemBytes * 2, code);
                if (intensity) {
                    intensity[outIdx] = readNpyNumber(view, base + srcElemBytes * 3, code);
                } else if (colors) {
                    const c0 = readNpyNumber(view, base + srcElemBytes * 3, code);
                    const c1 = readNpyNumber(view, base + srcElemBytes * 4, code);
                    const c2 = readNpyNumber(view, base + srcElemBytes * 5, code);
                    const isUnit = c0 >= 0 && c0 <= 1 && c1 >= 0 && c1 <= 1 && c2 >= 0 && c2 <= 1;
                    colors[outIdx * 3] = Math.max(0, Math.min(255, Math.round(isUnit ? c0 * 255 : c0)));
                    colors[outIdx * 3 + 1] = Math.max(0, Math.min(255, Math.round(isUnit ? c1 * 255 : c1)));
                    colors[outIdx * 3 + 2] = Math.max(0, Math.min(255, Math.round(isUnit ? c2 * 255 : c2)));
                }
                outIdx++;
            }
            const cloud = buildPointCloudVisualization({
                id: input.id,
                name: input.name,
                source: 'file',
                isFile: false,
                positions: positions.subarray(0, outIdx * 3),
                intensity: intensity?.subarray(0, outIdx),
                colors: colors?.subarray(0, outIdx * 3),
                totalPointCount: rows,
                typeInfo: `NPY point cloud [${rows}x${cols}] ${code}`,
                origin: { providerId: 'file', extractorId: 'scientific-npy' }
            });
            return { item: cloud };
        }
    }

    const layout = inferImageLayout(parsed.shape);
    if (!layout || !isValidImageSize(layout)) {
        throw new Error(`NPY shape [${parsed.shape.join(', ')}] cannot be displayed as an image.`);
    }

    const dstElemBytes = bytesForScalarType(displayDtype);
    const out = new Uint8Array(layout.height * layout.width * layout.channels * dstElemBytes);
    const srcView = new DataView(rawLe.buffer, rawLe.byteOffset, rawLe.byteLength);
    const dstView = new DataView(out.buffer);
    const needsConvert = code === 'b1' || code === 'f2';

    const isPlanar = layout.transform === 'chw' || layout.transform === 'nchw-first';
    const planeElems = layout.width * layout.height;
    const writeSample = (dstIndex: number, srcIndex: number): void => {
        if (!needsConvert) {
            const s = srcIndex * srcElemBytes;
            const d = dstIndex * dstElemBytes;
            for (let b = 0; b < dstElemBytes; b++) { out[d + b] = rawLe[s + b]; }
            return;
        }
        const v = readNpyNumber(srcView, srcIndex * srcElemBytes, code);
        if (code === 'b1') {
            dstView.setUint8(dstIndex, v);
        } else {
            dstView.setFloat32(dstIndex * 4, v, true);
        }
    };

    if (isPlanar) {
        for (let y = 0; y < layout.height; y++) {
            for (let x = 0; x < layout.width; x++) {
                const pixelIdx = y * layout.width + x;
                for (let c = 0; c < layout.channels; c++) {
                    writeSample(pixelIdx * layout.channels + c, c * planeElems + pixelIdx);
                }
            }
        }
    } else {
        const sampleCount = layout.height * layout.width * layout.channels;
        for (let i = 0; i < sampleCount; i++) {
            writeSample(i, i);
        }
    }

    const channelOrder: ChannelOrder = layout.channels === 1
        ? 'gray'
        : (layout.channels === 2 ? 'rg' : (layout.channels === 4 ? 'rgba' : 'rgb'));
    const orderTag = parsed.fortranOrder ? ' (F-order)' : '';
    return buildRawImage(
        input,
        layout.width,
        layout.height,
        layout.channels,
        displayDtype,
        channelOrder,
        out,
        `NPY ${displayDtype} [${parsed.shape.join('x')}]${orderTag}`
    );
}

function readAsciiTokens(bytes: Uint8Array, startOffset: number, count: number): { tokens: string[]; offset: number } {
    const tokens: string[] = [];
    let pos = startOffset;
    const len = bytes.byteLength;
    while (tokens.length < count && pos < len) {
        const ch = bytes[pos];
        if (ch === 0x23) { // '#'
            while (pos < len && bytes[pos] !== 0x0a && bytes[pos] !== 0x0d) { pos++; }
            continue;
        }
        if (ch <= 0x20) {
            pos++;
            continue;
        }
        const start = pos;
        while (pos < len && bytes[pos] > 0x20 && bytes[pos] !== 0x23) { pos++; }
        tokens.push(Buffer.from(bytes.subarray(start, pos)).toString('ascii'));
    }
    return { tokens, offset: pos };
}

function skipSingleWhitespace(bytes: Uint8Array, pos: number): number {
    if (pos < bytes.byteLength && (bytes[pos] === 0x0d && bytes[pos + 1] === 0x0a)) { return pos + 2; }
    if (pos < bytes.byteLength && bytes[pos] <= 0x20) { return pos + 1; }
    return pos;
}

function loadPfm(input: FileLoadInput): FileLoadResult {
    const bytes = input.bytes;
    const header = readAsciiTokens(bytes, 0, 4);
    if (header.tokens.length < 4) {
        throw new Error('Invalid PFM file: header truncated.');
    }
    const [magic, wStr, hStr, scaleStr] = header.tokens;
    if (magic !== 'PF' && magic !== 'Pf') {
        throw new Error(`Invalid PFM magic '${magic}'.`);
    }
    const width = Number.parseInt(wStr, 10);
    const height = Number.parseInt(hStr, 10);
    const scale = Number.parseFloat(scaleStr);
    const channels = magic === 'PF' ? 3 : 1;
    if (!isValidImageSize({ width, height, channels }) || !Number.isFinite(scale) || scale === 0) {
        throw new Error('Invalid PFM dimensions or scale.');
    }

    const isBigEndian = scale > 0;
    const payloadOffset = skipSingleWhitespace(bytes, header.offset);
    const rowBytes = width * channels * 4;
    const expected = rowBytes * height;
    if (bytes.byteLength - payloadOffset < expected) {
        throw new Error('Invalid PFM file: pixel payload truncated.');
    }

    // PFM stores rows bottom-to-top.
    const out = new Uint8Array(expected);
    for (let y = 0; y < height; y++) {
        const srcRow = height - 1 - y;
        const srcStart = payloadOffset + srcRow * rowBytes;
        out.set(bytes.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
    }
    if (isBigEndian) {
        swapEndianInPlace(out, 4);
    }
    // The sign selects byte order, the magnitude scales each decoded sample.
    const magnitude = Math.abs(scale);
    if (magnitude !== 1) {
        const samples = new DataView(out.buffer);
        for (let offset = 0; offset < expected; offset += 4) {
            samples.setFloat32(offset, samples.getFloat32(offset, true) * magnitude, true);
        }
    }
    return buildRawImage(
        input,
        width,
        height,
        channels,
        'float32',
        channels === 1 ? 'gray' : 'rgb',
        out,
        `PFM float32 (${isBigEndian ? 'BE' : 'LE'}, scale=${Math.abs(scale)})`
    );
}

function loadPnm(input: FileLoadInput): FileLoadResult {
    const bytes = input.bytes;
    const header = readAsciiTokens(bytes, 0, 4);
    if (header.tokens.length < 4) {
        throw new Error('Invalid PGM/PPM file: header truncated.');
    }
    const [magic, wStr, hStr, maxStr] = header.tokens;
    const isPgm = magic === 'P2' || magic === 'P5';
    const isPpm = magic === 'P3' || magic === 'P6';
    if (!isPgm && !isPpm) {
        throw new Error(`Unsupported PNM magic '${magic}'.`);
    }
    const width = Number.parseInt(wStr, 10);
    const height = Number.parseInt(hStr, 10);
    const maxVal = Number.parseInt(maxStr, 10);
    const channels = isPgm ? 1 : 3;
    if (!isValidImageSize({ width, height, channels }) || !Number.isInteger(maxVal) || maxVal <= 0 || maxVal > 65535) {
        throw new Error('Invalid PGM/PPM dimensions or maxval.');
    }

    const dtype: ScalarType = maxVal > 255 ? 'uint16' : 'uint8';
    const sampleCount = width * height * channels;
    const isAscii = magic === 'P2' || magic === 'P3';
    let out: Uint8Array;
    if (isAscii) {
        const body = readAsciiTokens(bytes, header.offset, sampleCount);
        if (body.tokens.length < sampleCount) {
            throw new Error('Invalid ASCII PGM/PPM file: sample data truncated.');
        }
        out = new Uint8Array(sampleCount * (dtype === 'uint16' ? 2 : 1));
        const view = new DataView(out.buffer);
        for (let i = 0; i < sampleCount; i++) {
            const v = Math.max(0, Math.min(maxVal, Number.parseInt(body.tokens[i], 10) || 0));
            if (dtype === 'uint16') {
                view.setUint16(i * 2, v, true);
            } else {
                out[i] = v;
            }
        }
    } else {
        const payloadOffset = skipSingleWhitespace(bytes, header.offset);
        const elemBytes = dtype === 'uint16' ? 2 : 1;
        const expected = sampleCount * elemBytes;
        if (bytes.byteLength - payloadOffset < expected) {
            throw new Error('Invalid binary PGM/PPM file: pixel payload truncated.');
        }
        out = bytes.slice(payloadOffset, payloadOffset + expected);
        // Binary PGM/PPM 16-bit samples are big-endian per Netpbm spec.
        if (elemBytes === 2) {
            swapEndianInPlace(out, 2);
        }
    }

    return buildRawImage(
        input,
        width,
        height,
        channels,
        dtype,
        channels === 1 ? 'gray' : 'rgb',
        out,
        `${magic} ${dtype} (max=${maxVal})`
    );
}

function readTiffTagValues(
    bytes: Uint8Array,
    view: DataView,
    entryOffset: number,
    littleEndian: boolean
): { tag: number; values: number[] } {
    const tag = view.getUint16(entryOffset, littleEndian);
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const count = view.getUint32(entryOffset + 4, littleEndian);
    const elemSize = type === 1 || type === 2 ? 1 : (type === 3 ? 2 : (type === 4 ? 4 : 0));
    if (elemSize === 0 || count === 0) {
        return { tag, values: [] };
    }
    const totalBytes = elemSize * count;
    const dataOffset = totalBytes <= 4 ? entryOffset + 8 : view.getUint32(entryOffset + 8, littleEndian);
    if (dataOffset + totalBytes > bytes.byteLength) {
        return { tag, values: [] };
    }
    const values: number[] = [];
    for (let i = 0; i < count; i++) {
        const off = dataOffset + i * elemSize;
        if (type === 1) { values.push(view.getUint8(off)); }
        else if (type === 3) { values.push(view.getUint16(off, littleEndian)); }
        else if (type === 4) { values.push(view.getUint32(off, littleEndian)); }
    }
    return { tag, values };
}

function tryLoadBaselineUncompressedTiff(input: FileLoadInput): FileLoadResult | null {
    const bytes = input.bytes;
    if (bytes.byteLength < 8) { return null; }
    const isLE = bytes[0] === 0x49 && bytes[1] === 0x49;
    const isBE = bytes[0] === 0x4d && bytes[1] === 0x4d;
    if (!isLE && !isBE) { return null; }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(2, isLE) !== 42) { return null; }
    const ifdOffset = view.getUint32(4, isLE);
    if (ifdOffset + 2 > bytes.byteLength) { return null; }
    const entryCount = view.getUint16(ifdOffset, isLE);
    if (ifdOffset + 2 + entryCount * 12 > bytes.byteLength) { return null; }

    const tags = new Map<number, number[]>();
    for (let i = 0; i < entryCount; i++) {
        const { tag, values } = readTiffTagValues(bytes, view, ifdOffset + 2 + i * 12, isLE);
        tags.set(tag, values);
    }

    const width = tags.get(256)?.[0] ?? 0;
    const height = tags.get(257)?.[0] ?? 0;
    const bitsPerSample = tags.get(258) ?? [8];
    const compression = tags.get(259)?.[0] ?? 1;
    const photometric = tags.get(262)?.[0] ?? 1;
    const stripOffsets = tags.get(273) ?? [];
    const samplesPerPixel = tags.get(277)?.[0] ?? 1;
    const stripByteCounts = tags.get(279) ?? [];
    const planarConfig = tags.get(284)?.[0] ?? 1;
    const sampleFormats = tags.get(339) ?? [1];

    // Fall back to EncodedImageLoader for compressed, planar, palette, or exotic TIFFs.
    if (compression !== 1 || planarConfig !== 1 || photometric === 3) { return null; }
    if (!isValidImageSize({ width, height, channels: samplesPerPixel })) { return null; }
    if (samplesPerPixel !== 1 && samplesPerPixel !== 3 && samplesPerPixel !== 4) { return null; }
    const bits = bitsPerSample[0];
    if (bitsPerSample.some(b => b !== bits) || (bits !== 8 && bits !== 16 && bits !== 32)) { return null; }
    const fmt = sampleFormats[0];
    if (sampleFormats.some(f => f !== fmt)) { return null; }

    let dtype: ScalarType;
    if (fmt === 3 && bits === 32) {
        dtype = 'float32';
    } else if (fmt === 2 && bits === 16) {
        dtype = 'int16';
    } else if (fmt === 2 && bits === 32) {
        dtype = 'int32';
    } else if (fmt === 1 && bits === 8) {
        dtype = 'uint8';
    } else if (fmt === 1 && bits === 16) {
        dtype = 'uint16';
    } else {
        return null;
    }

    const elemBytes = bits / 8;
    const totalBytes = width * height * samplesPerPixel * elemBytes;
    if (stripOffsets.length === 0 || stripOffsets.length !== stripByteCounts.length) { return null; }

    const out = new Uint8Array(totalBytes);
    let writeOffset = 0;
    for (let s = 0; s < stripOffsets.length && writeOffset < totalBytes; s++) {
        const start = stripOffsets[s];
        const count = Math.min(stripByteCounts[s], totalBytes - writeOffset);
        if (start + count > bytes.byteLength) { return null; }
        out.set(bytes.subarray(start, start + count), writeOffset);
        writeOffset += count;
    }
    if (writeOffset < totalBytes) { return null; }

    if (!isLE && elemBytes > 1) {
        swapEndianInPlace(out, elemBytes);
    }

    const channelOrder: ChannelOrder = samplesPerPixel === 1
        ? 'gray'
        : (samplesPerPixel === 4 ? 'rgba' : 'rgb');
    return buildRawImage(
        input,
        width,
        height,
        samplesPerPixel,
        dtype,
        channelOrder,
        out,
        `TIFF ${dtype} uncompressed (${isLE ? 'LE' : 'BE'})`
    );
}

export class ScientificImageLoader implements VisualizationFileLoader {
    public readonly extensions = Object.freeze(['npy', 'pfm', 'pgm', 'ppm', 'tif', 'tiff']);
    private readonly fallbackEncoded = new EncodedImageLoader();

    public async load(input: FileLoadInput): Promise<FileLoadResult> {
        switch (input.extension) {
            case 'npy':
                return loadNpy(input);
            case 'pfm':
                return loadPfm(input);
            case 'pgm':
            case 'ppm':
                return loadPnm(input);
            case 'tif':
            case 'tiff': {
                const decoded = tryLoadBaselineUncompressedTiff(input);
                if (decoded) { return decoded; }
                return this.fallbackEncoded.load(input);
            }
            default:
                throw new Error(`Unsupported scientific image format: .${input.extension}`);
        }
    }
}
