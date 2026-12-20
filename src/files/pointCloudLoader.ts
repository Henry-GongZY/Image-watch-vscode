import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS } from '../core/pointCloud';
import { FileLoadInput, FileLoadResult, VisualizationFileLoader } from './types';

type PlyScalarType = 'int8' | 'uint8' | 'int16' | 'uint16' | 'int32' | 'uint32' | 'float32' | 'float64';

interface PlyProperty {
    name: string;
    isList: boolean;
    countType?: PlyScalarType;
    type: PlyScalarType;
}

interface PlyElement {
    name: string;
    count: number;
    properties: PlyProperty[];
}

interface PcdHeader {
    fields: string[];
    sizes: number[];
    types: string[];
    counts: number[];
    width: number;
    height: number;
    points: number;
    dataMode: 'ascii' | 'binary' | 'binary_compressed';
    dataOffset: number;
}

const PLY_TYPE_MAP: Readonly<Record<string, PlyScalarType>> = {
    char: 'int8',
    int8: 'int8',
    uchar: 'uint8',
    uint8: 'uint8',
    short: 'int16',
    int16: 'int16',
    ushort: 'uint16',
    uint16: 'uint16',
    int: 'int32',
    int32: 'int32',
    uint: 'uint32',
    uint32: 'uint32',
    float: 'float32',
    float32: 'float32',
    double: 'float64',
    float64: 'float64'
};

function plyScalarSize(type: PlyScalarType): number {
    switch (type) {
        case 'int8':
        case 'uint8':
            return 1;
        case 'int16':
        case 'uint16':
            return 2;
        case 'int32':
        case 'uint32':
        case 'float32':
            return 4;
        case 'float64':
            return 8;
    }
}

function readPlyScalar(view: DataView, offset: number, type: PlyScalarType, littleEndian: boolean): number {
    switch (type) {
        case 'int8': return view.getInt8(offset);
        case 'uint8': return view.getUint8(offset);
        case 'int16': return view.getInt16(offset, littleEndian);
        case 'uint16': return view.getUint16(offset, littleEndian);
        case 'int32': return view.getInt32(offset, littleEndian);
        case 'uint32': return view.getUint32(offset, littleEndian);
        case 'float32': return view.getFloat32(offset, littleEndian);
        case 'float64': return view.getFloat64(offset, littleEndian);
    }
}

function findHeaderEnd(bytes: Uint8Array, marker: string): number {
    const decoder = new TextDecoder('latin1');
    const searchLimit = Math.min(bytes.byteLength, 256 * 1024);
    const text = decoder.decode(bytes.subarray(0, searchLimit));
    const lines = text.split(/\r?\n/);
    let offset = 0;
    for (const line of lines) {
        const lineEndLf = bytes.indexOf(0x0a, offset);
        const nextOffset = lineEndLf >= 0 ? lineEndLf + 1 : bytes.byteLength;
        if (line.trim() === marker || (marker === 'DATA' && /^DATA\s+/i.test(line.trim()))) {
            return nextOffset;
        }
        offset = nextOffset;
    }
    return -1;
}

function colorComponentToUint8(value: number, isFloatType: boolean): number {
    if (!Number.isFinite(value)) { return 0; }
    const scaled = isFloatType && value >= 0 && value <= 1 ? value * 255 : value;
    return Math.max(0, Math.min(255, Math.round(scaled)));
}

function isFloatPlyType(type: PlyScalarType): boolean {
    return type === 'float32' || type === 'float64';
}

function unpackPackedRgb(rawUint32: number): [number, number, number] {
    return [(rawUint32 >> 16) & 0xff, (rawUint32 >> 8) & 0xff, rawUint32 & 0xff];
}

function decompressLzf(input: Uint8Array, expectedLength: number): Uint8Array {
    const output = new Uint8Array(expectedLength);
    let ip = 0;
    let op = 0;
    while (ip < input.length) {
        const ctrl = input[ip++];
        if (ctrl < 32) {
            const len = ctrl + 1;
            if (ip + len > input.length || op + len > output.length) {
                throw new Error('Corrupted PCD LZF literal run.');
            }
            output.set(input.subarray(ip, ip + len), op);
            ip += len;
            op += len;
        } else {
            let len = ctrl >> 5;
            let ref = op - ((ctrl & 0x1f) << 8) - 1;
            if (ip >= input.length) {
                throw new Error('Truncated PCD LZF back-reference.');
            }
            if (len === 7) {
                len += input[ip++];
                if (ip >= input.length) {
                    throw new Error('Truncated PCD LZF extended length.');
                }
            }
            ref -= input[ip++];
            len += 2;
            if (ref < 0 || op + len > output.length) {
                throw new Error('Out-of-bounds PCD LZF back-reference.');
            }
            for (let i = 0; i < len; i++) {
                output[op++] = output[ref++];
            }
        }
    }
    if (op !== expectedLength) {
        throw new Error(`PCD LZF size mismatch: expected ${expectedLength}, got ${op}.`);
    }
    return output;
}

export class PointCloudLoader implements VisualizationFileLoader {
    public readonly extensions = Object.freeze(['ply', 'pcd']);

    public async load(input: FileLoadInput): Promise<FileLoadResult> {
        const ext = input.extension.toLowerCase();
        if (ext === 'ply') {
            return { item: parsePly(input) };
        }
        if (ext === 'pcd') {
            return { item: parsePcd(input) };
        }
        throw new Error(`Unsupported point cloud format: .${ext}`);
    }
}

export function parsePly(input: FileLoadInput) {
    const dataOffset = findHeaderEnd(input.bytes, 'end_header');
    if (dataOffset < 0) {
        throw new Error(`Invalid PLY file ${input.name}: missing end_header.`);
    }
    const headerText = new TextDecoder('ascii').decode(input.bytes.subarray(0, dataOffset));
    const lines = headerText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines[0] !== 'ply') {
        throw new Error(`Invalid PLY file ${input.name}: missing ply magic header.`);
    }

    let format: 'ascii' | 'binary_little_endian' | 'binary_big_endian' | null = null;
    const elements: PlyElement[] = [];
    let currentElement: PlyElement | null = null;

    for (const line of lines) {
        if (line === 'ply' || line === 'end_header' || line.startsWith('comment ') || line.startsWith('obj_info ')) {
            continue;
        }
        const parts = line.split(/\s+/);
        if (parts[0] === 'format') {
            if (parts[1] === 'ascii' || parts[1] === 'binary_little_endian' || parts[1] === 'binary_big_endian') {
                format = parts[1];
            } else {
                throw new Error(`Unsupported PLY format: ${parts[1] ?? '<unknown>'}`);
            }
        } else if (parts[0] === 'element' && parts.length >= 3) {
            const count = Number.parseInt(parts[2], 10);
            if (!Number.isInteger(count) || count < 0) {
                throw new Error(`Invalid PLY element count for ${parts[1]}.`);
            }
            currentElement = { name: parts[1], count, properties: [] };
            elements.push(currentElement);
        } else if (parts[0] === 'property' && currentElement) {
            if (parts[1] === 'list' && parts.length >= 5) {
                const countType = PLY_TYPE_MAP[parts[2]];
                const itemType = PLY_TYPE_MAP[parts[3]];
                if (!countType || !itemType) {
                    throw new Error(`Unsupported PLY list property type: ${line}`);
                }
                currentElement.properties.push({ name: parts[4], isList: true, countType, type: itemType });
            } else if (parts.length >= 3) {
                const scalarType = PLY_TYPE_MAP[parts[1]];
                if (!scalarType) {
                    throw new Error(`Unsupported PLY property type: ${line}`);
                }
                currentElement.properties.push({ name: parts[2], isList: false, type: scalarType });
            }
        }
    }

    if (!format) {
        throw new Error(`Invalid PLY file ${input.name}: missing format declaration.`);
    }
    const vertexIndex = elements.findIndex(el => el.name === 'vertex');
    if (vertexIndex < 0) {
        throw new Error(`Invalid PLY file ${input.name}: missing vertex element.`);
    }
    const vertexEl = elements[vertexIndex];
    const xIdx = vertexEl.properties.findIndex(p => !p.isList && p.name === 'x');
    const yIdx = vertexEl.properties.findIndex(p => !p.isList && p.name === 'y');
    const zIdx = vertexEl.properties.findIndex(p => !p.isList && p.name === 'z');
    if (xIdx < 0 || yIdx < 0 || zIdx < 0) {
        throw new Error(`Invalid PLY file ${input.name}: vertex element lacks x, y, z properties.`);
    }

    const rIdx = vertexEl.properties.findIndex(p => !p.isList && (p.name === 'red' || p.name === 'r'));
    const gIdx = vertexEl.properties.findIndex(p => !p.isList && (p.name === 'green' || p.name === 'g'));
    const bIdx = vertexEl.properties.findIndex(p => !p.isList && (p.name === 'blue' || p.name === 'b'));
    const hasColors = rIdx >= 0 && gIdx >= 0 && bIdx >= 0;
    const iIdx = vertexEl.properties.findIndex(
        p => !p.isList && (p.name === 'intensity' || p.name === 'scalar_intensity')
    );
    const hasIntensity = iIdx >= 0;

    const totalPoints = vertexEl.count;
    const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
    const sampledCount = totalPoints > 0 ? Math.ceil(totalPoints / step) : 0;
    const positions = new Float32Array(sampledCount * 3);
    const colors = hasColors ? new Uint8Array(sampledCount * 3) : undefined;
    const intensity = hasIntensity ? new Float32Array(sampledCount) : undefined;

    if (format === 'ascii') {
        const bodyText = new TextDecoder('ascii').decode(input.bytes.subarray(dataOffset));
        const bodyLines = bodyText.split(/\r?\n/);
        let lineCursor = 0;
        const nextNonEmptyLine = (): string => {
            while (lineCursor < bodyLines.length) {
                const line = bodyLines[lineCursor++].trim();
                if (line) { return line; }
            }
            throw new Error(`Unexpected end of ASCII PLY data in ${input.name}.`);
        };
        for (let elIdx = 0; elIdx < vertexIndex; elIdx++) {
            for (let row = 0; row < elements[elIdx].count; row++) { nextNonEmptyLine(); }
        }
        let out = 0;
        for (let row = 0; row < totalPoints; row++) {
            const line = nextNonEmptyLine();
            if (row % step !== 0) { continue; }
            const tokens = line.split(/\s+/);
            positions[out * 3] = Number(tokens[xIdx]);
            positions[out * 3 + 1] = Number(tokens[yIdx]);
            positions[out * 3 + 2] = Number(tokens[zIdx]);
            if (colors) {
                colors[out * 3] = colorComponentToUint8(Number(tokens[rIdx]), isFloatPlyType(vertexEl.properties[rIdx].type));
                colors[out * 3 + 1] = colorComponentToUint8(Number(tokens[gIdx]), isFloatPlyType(vertexEl.properties[gIdx].type));
                colors[out * 3 + 2] = colorComponentToUint8(Number(tokens[bIdx]), isFloatPlyType(vertexEl.properties[bIdx].type));
            }
            if (intensity) {
                intensity[out] = Number(tokens[iIdx]);
            }
            out++;
        }
    } else {
        const littleEndian = format === 'binary_little_endian';
        const view = new DataView(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
        let offset = dataOffset;

        for (let elIdx = 0; elIdx < vertexIndex; elIdx++) {
            const el = elements[elIdx];
            for (let row = 0; row < el.count; row++) {
                for (const prop of el.properties) {
                    if (prop.isList && prop.countType) {
                        const listLen = readPlyScalar(view, offset, prop.countType, littleEndian);
                        offset += plyScalarSize(prop.countType) + Math.max(0, listLen) * plyScalarSize(prop.type);
                    } else {
                        offset += plyScalarSize(prop.type);
                    }
                    if (offset > input.bytes.byteLength) {
                        throw new Error(`Truncated binary PLY data before vertex element in ${input.name}.`);
                    }
                }
            }
        }

        const fixedStride = vertexEl.properties.every(p => !p.isList)
            ? vertexEl.properties.reduce((sum, p) => sum + plyScalarSize(p.type), 0)
            : -1;
        const propOffsets: number[] = [];
        if (fixedStride > 0) {
            let acc = 0;
            for (const prop of vertexEl.properties) {
                propOffsets.push(acc);
                acc += plyScalarSize(prop.type);
            }
        }

        let out = 0;
        for (let row = 0; row < totalPoints; row++) {
            if (fixedStride > 0) {
                if (offset + fixedStride > input.bytes.byteLength) {
                    throw new Error(`Truncated binary PLY vertex data in ${input.name}.`);
                }
                if (row % step === 0) {
                    positions[out * 3] = readPlyScalar(view, offset + propOffsets[xIdx], vertexEl.properties[xIdx].type, littleEndian);
                    positions[out * 3 + 1] = readPlyScalar(view, offset + propOffsets[yIdx], vertexEl.properties[yIdx].type, littleEndian);
                    positions[out * 3 + 2] = readPlyScalar(view, offset + propOffsets[zIdx], vertexEl.properties[zIdx].type, littleEndian);
                    if (colors) {
                        colors[out * 3] = colorComponentToUint8(
                            readPlyScalar(view, offset + propOffsets[rIdx], vertexEl.properties[rIdx].type, littleEndian),
                            isFloatPlyType(vertexEl.properties[rIdx].type)
                        );
                        colors[out * 3 + 1] = colorComponentToUint8(
                            readPlyScalar(view, offset + propOffsets[gIdx], vertexEl.properties[gIdx].type, littleEndian),
                            isFloatPlyType(vertexEl.properties[gIdx].type)
                        );
                        colors[out * 3 + 2] = colorComponentToUint8(
                            readPlyScalar(view, offset + propOffsets[bIdx], vertexEl.properties[bIdx].type, littleEndian),
                            isFloatPlyType(vertexEl.properties[bIdx].type)
                        );
                    }
                    if (intensity) {
                        intensity[out] = readPlyScalar(view, offset + propOffsets[iIdx], vertexEl.properties[iIdx].type, littleEndian);
                    }
                    out++;
                }
                offset += fixedStride;
            } else {
                const values: number[] = [];
                for (const prop of vertexEl.properties) {
                    if (prop.isList && prop.countType) {
                        const listLen = readPlyScalar(view, offset, prop.countType, littleEndian);
                        offset += plyScalarSize(prop.countType) + Math.max(0, listLen) * plyScalarSize(prop.type);
                        values.push(NaN);
                    } else {
                        values.push(readPlyScalar(view, offset, prop.type, littleEndian));
                        offset += plyScalarSize(prop.type);
                    }
                    if (offset > input.bytes.byteLength) {
                        throw new Error(`Truncated binary PLY vertex data in ${input.name}.`);
                    }
                }
                if (row % step === 0) {
                    positions[out * 3] = values[xIdx];
                    positions[out * 3 + 1] = values[yIdx];
                    positions[out * 3 + 2] = values[zIdx];
                    if (colors) {
                        colors[out * 3] = colorComponentToUint8(values[rIdx], isFloatPlyType(vertexEl.properties[rIdx].type));
                        colors[out * 3 + 1] = colorComponentToUint8(values[gIdx], isFloatPlyType(vertexEl.properties[gIdx].type));
                        colors[out * 3 + 2] = colorComponentToUint8(values[bIdx], isFloatPlyType(vertexEl.properties[bIdx].type));
                    }
                    if (intensity) {
                        intensity[out] = values[iIdx];
                    }
                    out++;
                }
            }
        }
    }

    return buildPointCloudVisualization({
        id: input.id,
        name: input.name,
        source: 'file',
        isFile: true,
        positions,
        colors,
        intensity,
        totalPointCount: totalPoints,
        typeInfo: `PLY (${format})`,
        origin: { providerId: 'file', extractorId: 'pointcloud-ply' }
    });
}

function readPcdScalar(view: DataView, offset: number, size: number, type: string): number {
    if (type === 'F') {
        return size === 8 ? view.getFloat64(offset, true) : view.getFloat32(offset, true);
    }
    if (type === 'I') {
        if (size === 1) { return view.getInt8(offset); }
        if (size === 2) { return view.getInt16(offset, true); }
        if (size === 4) { return view.getInt32(offset, true); }
        if (size === 8) { return Number(view.getBigInt64(offset, true)); }
    }
    if (size === 1) { return view.getUint8(offset); }
    if (size === 2) { return view.getUint16(offset, true); }
    if (size === 4) { return view.getUint32(offset, true); }
    if (size === 8) { return Number(view.getBigUint64(offset, true)); }
    return 0;
}

function parsePcdHeader(bytes: Uint8Array, name: string): PcdHeader {
    const dataOffset = findHeaderEnd(bytes, 'DATA');
    if (dataOffset < 0) {
        throw new Error(`Invalid PCD file ${name}: missing DATA line.`);
    }
    const text = new TextDecoder('ascii').decode(bytes.subarray(0, dataOffset));
    const header: PcdHeader = {
        fields: [],
        sizes: [],
        types: [],
        counts: [],
        width: 0,
        height: 1,
        points: 0,
        dataMode: 'ascii',
        dataOffset
    };
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) { continue; }
        const parts = line.split(/\s+/);
        const key = parts[0].toUpperCase();
        if (key === 'FIELDS') {
            header.fields = parts.slice(1).map(f => f.toLowerCase());
        } else if (key === 'SIZE') {
            header.sizes = parts.slice(1).map(v => Number.parseInt(v, 10));
        } else if (key === 'TYPE') {
            header.types = parts.slice(1).map(v => v.toUpperCase());
        } else if (key === 'COUNT') {
            header.counts = parts.slice(1).map(v => Number.parseInt(v, 10));
        } else if (key === 'WIDTH') {
            header.width = Number.parseInt(parts[1] ?? '0', 10);
        } else if (key === 'HEIGHT') {
            header.height = Number.parseInt(parts[1] ?? '1', 10);
        } else if (key === 'POINTS') {
            header.points = Number.parseInt(parts[1] ?? '0', 10);
        } else if (key === 'DATA') {
            const mode = (parts[1] ?? '').toLowerCase();
            if (mode === 'ascii' || mode === 'binary' || mode === 'binary_compressed') {
                header.dataMode = mode;
            } else {
                throw new Error(`Unsupported PCD DATA mode: ${parts[1] ?? '<unknown>'}`);
            }
        }
    }
    if (header.counts.length === 0) {
        header.counts = header.fields.map(() => 1);
    }
    if (header.points <= 0 && header.width > 0 && header.height > 0) {
        header.points = header.width * header.height;
    }
    if (header.fields.length === 0 || header.sizes.length !== header.fields.length || header.types.length !== header.fields.length) {
        throw new Error(`Invalid PCD header in ${name}: FIELDS/SIZE/TYPE mismatch.`);
    }
    return header;
}

export function parsePcd(input: FileLoadInput) {
    const header = parsePcdHeader(input.bytes, input.name);
    const xIdx = header.fields.indexOf('x');
    const yIdx = header.fields.indexOf('y');
    const zIdx = header.fields.indexOf('z');
    if (xIdx < 0 || yIdx < 0 || zIdx < 0) {
        throw new Error(`Invalid PCD file ${input.name}: missing x, y, z fields.`);
    }
    const packedRgbIdx = header.fields.findIndex(f => f === 'rgb' || f === 'rgba');
    const rIdx = header.fields.indexOf('r');
    const gIdx = header.fields.indexOf('g');
    const bIdx = header.fields.indexOf('b');
    const hasPackedRgb = packedRgbIdx >= 0;
    const hasSeparateRgb = rIdx >= 0 && gIdx >= 0 && bIdx >= 0;
    const hasColors = hasPackedRgb || hasSeparateRgb;
    const iIdx = header.fields.indexOf('intensity');
    const hasIntensity = iIdx >= 0;

    const totalPoints = header.points;
    const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
    const sampledCount = totalPoints > 0 ? Math.ceil(totalPoints / step) : 0;
    const positions = new Float32Array(sampledCount * 3);
    const colors = hasColors ? new Uint8Array(sampledCount * 3) : undefined;
    const intensity = hasIntensity ? new Float32Array(sampledCount) : undefined;

    if (header.dataMode === 'ascii') {
        const tokenOffsets: number[] = [];
        let acc = 0;
        for (const c of header.counts) {
            tokenOffsets.push(acc);
            acc += c;
        }
        const bodyText = new TextDecoder('ascii').decode(input.bytes.subarray(header.dataOffset));
        const bodyLines = bodyText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        let out = 0;
        for (let row = 0; row < totalPoints; row++) {
            if (row >= bodyLines.length) {
                throw new Error(`Truncated ASCII PCD data in ${input.name}.`);
            }
            if (row % step !== 0) { continue; }
            const tokens = bodyLines[row].split(/\s+/);
            positions[out * 3] = Number(tokens[tokenOffsets[xIdx]]);
            positions[out * 3 + 1] = Number(tokens[tokenOffsets[yIdx]]);
            positions[out * 3 + 2] = Number(tokens[tokenOffsets[zIdx]]);
            if (colors) {
                if (hasPackedRgb) {
                    const token = tokens[tokenOffsets[packedRgbIdx]];
                    let rgbInt = 0;
                    if (header.types[packedRgbIdx] === 'F') {
                        const tmp = new Float32Array([Number(token)]);
                        rgbInt = new Uint32Array(tmp.buffer)[0];
                    } else {
                        rgbInt = Number(token) >>> 0;
                    }
                    const [r, g, b] = unpackPackedRgb(rgbInt);
                    colors[out * 3] = r;
                    colors[out * 3 + 1] = g;
                    colors[out * 3 + 2] = b;
                } else {
                    colors[out * 3] = colorComponentToUint8(Number(tokens[tokenOffsets[rIdx]]), header.types[rIdx] === 'F');
                    colors[out * 3 + 1] = colorComponentToUint8(Number(tokens[tokenOffsets[gIdx]]), header.types[gIdx] === 'F');
                    colors[out * 3 + 2] = colorComponentToUint8(Number(tokens[tokenOffsets[bIdx]]), header.types[bIdx] === 'F');
                }
            }
            if (intensity) {
                intensity[out] = Number(tokens[tokenOffsets[iIdx]]);
            }
            out++;
        }
    } else if (header.dataMode === 'binary') {
        const fieldOffsets: number[] = [];
        let stride = 0;
        for (let i = 0; i < header.fields.length; i++) {
            fieldOffsets.push(stride);
            stride += header.sizes[i] * header.counts[i];
        }
        if (header.dataOffset + totalPoints * stride > input.bytes.byteLength) {
            throw new Error(`Truncated binary PCD data in ${input.name}.`);
        }
        const view = new DataView(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
        let out = 0;
        for (let row = 0; row < totalPoints; row += step) {
            const base = header.dataOffset + row * stride;
            positions[out * 3] = readPcdScalar(view, base + fieldOffsets[xIdx], header.sizes[xIdx], header.types[xIdx]);
            positions[out * 3 + 1] = readPcdScalar(view, base + fieldOffsets[yIdx], header.sizes[yIdx], header.types[yIdx]);
            positions[out * 3 + 2] = readPcdScalar(view, base + fieldOffsets[zIdx], header.sizes[zIdx], header.types[zIdx]);
            if (colors) {
                if (hasPackedRgb) {
                    const [r, g, b] = unpackPackedRgb(view.getUint32(base + fieldOffsets[packedRgbIdx], true));
                    colors[out * 3] = r;
                    colors[out * 3 + 1] = g;
                    colors[out * 3 + 2] = b;
                } else {
                    colors[out * 3] = colorComponentToUint8(readPcdScalar(view, base + fieldOffsets[rIdx], header.sizes[rIdx], header.types[rIdx]), header.types[rIdx] === 'F');
                    colors[out * 3 + 1] = colorComponentToUint8(readPcdScalar(view, base + fieldOffsets[gIdx], header.sizes[gIdx], header.types[gIdx]), header.types[gIdx] === 'F');
                    colors[out * 3 + 2] = colorComponentToUint8(readPcdScalar(view, base + fieldOffsets[bIdx], header.sizes[bIdx], header.types[bIdx]), header.types[bIdx] === 'F');
                }
            }
            if (intensity) {
                intensity[out] = readPcdScalar(view, base + fieldOffsets[iIdx], header.sizes[iIdx], header.types[iIdx]);
            }
            out++;
        }
    } else {
        if (header.dataOffset + 8 > input.bytes.byteLength) {
            throw new Error(`Truncated binary_compressed PCD header in ${input.name}.`);
        }
        const metaView = new DataView(input.bytes.buffer, input.bytes.byteOffset + header.dataOffset, 8);
        const compressedSize = metaView.getUint32(0, true);
        const uncompressedSize = metaView.getUint32(4, true);
        const compStart = header.dataOffset + 8;
        if (compStart + compressedSize > input.bytes.byteLength) {
            throw new Error(`Truncated binary_compressed PCD payload in ${input.name}.`);
        }
        const unpacked = decompressLzf(input.bytes.subarray(compStart, compStart + compressedSize), uncompressedSize);
        const colOffsets: number[] = [];
        let acc = 0;
        for (let i = 0; i < header.fields.length; i++) {
            colOffsets.push(acc);
            acc += header.sizes[i] * header.counts[i] * totalPoints;
        }
        if (acc > unpacked.byteLength) {
            throw new Error(`Uncompressed PCD data too small in ${input.name}.`);
        }
        const view = new DataView(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
        let out = 0;
        for (let row = 0; row < totalPoints; row += step) {
            positions[out * 3] = readPcdScalar(view, colOffsets[xIdx] + row * header.sizes[xIdx] * header.counts[xIdx], header.sizes[xIdx], header.types[xIdx]);
            positions[out * 3 + 1] = readPcdScalar(view, colOffsets[yIdx] + row * header.sizes[yIdx] * header.counts[yIdx], header.sizes[yIdx], header.types[yIdx]);
            positions[out * 3 + 2] = readPcdScalar(view, colOffsets[zIdx] + row * header.sizes[zIdx] * header.counts[zIdx], header.sizes[zIdx], header.types[zIdx]);
            if (colors) {
                if (hasPackedRgb) {
                    const rgbOff = colOffsets[packedRgbIdx] + row * header.sizes[packedRgbIdx] * header.counts[packedRgbIdx];
                    const [r, g, b] = unpackPackedRgb(view.getUint32(rgbOff, true));
                    colors[out * 3] = r;
                    colors[out * 3 + 1] = g;
                    colors[out * 3 + 2] = b;
                } else {
                    const rOff = colOffsets[rIdx] + row * header.sizes[rIdx] * header.counts[rIdx];
                    const gOff = colOffsets[gIdx] + row * header.sizes[gIdx] * header.counts[gIdx];
                    const bOff = colOffsets[bIdx] + row * header.sizes[bIdx] * header.counts[bIdx];
                    colors[out * 3] = colorComponentToUint8(readPcdScalar(view, rOff, header.sizes[rIdx], header.types[rIdx]), header.types[rIdx] === 'F');
                    colors[out * 3 + 1] = colorComponentToUint8(readPcdScalar(view, gOff, header.sizes[gIdx], header.types[gIdx]), header.types[gIdx] === 'F');
                    colors[out * 3 + 2] = colorComponentToUint8(readPcdScalar(view, bOff, header.sizes[bIdx], header.types[bIdx]), header.types[bIdx] === 'F');
                }
            }
            if (intensity) {
                const iOff = colOffsets[iIdx] + row * header.sizes[iIdx] * header.counts[iIdx];
                intensity[out] = readPcdScalar(view, iOff, header.sizes[iIdx], header.types[iIdx]);
            }
            out++;
        }
    }

    return buildPointCloudVisualization({
        id: input.id,
        name: input.name,
        source: 'file',
        isFile: true,
        positions,
        colors,
        intensity,
        totalPointCount: totalPoints,
        typeInfo: `PCD (${header.dataMode})`,
        origin: { providerId: 'file', extractorId: 'pointcloud-pcd' }
    });
}
