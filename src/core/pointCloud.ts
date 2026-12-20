import { createHash } from 'crypto';
import { exactArrayBuffer } from './binary';
import {
    PointCloudAttribute,
    PointCloudBounds,
    PointCloudVisualization,
    VisualizationOrigin,
    VisualizationSource
} from './visualization';

export const MAX_POINT_CLOUD_POINTS = 500_000;
const FINGERPRINT_MAX_SLICES = 64;
const FINGERPRINT_SLICE_BYTES = 256;

export interface BuildPointCloudParams {
    id: string;
    name: string;
    source: VisualizationSource;
    positions: Float32Array;
    colors?: Uint8Array;
    intensity?: Float32Array;
    totalPointCount?: number;
    typeInfo?: string;
    origin?: VisualizationOrigin;
    isFile?: boolean;
}

export function computePointCloudBounds(positions: Float32Array): PointCloudBounds | undefined {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let found = false;

    for (let i = 0; i + 2 < positions.length; i += 3) {
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            continue;
        }
        found = true;
        if (x < minX) { minX = x; }
        if (y < minY) { minY = y; }
        if (z < minZ) { minZ = z; }
        if (x > maxX) { maxX = x; }
        if (y > maxY) { maxY = y; }
        if (z > maxZ) { maxZ = z; }
    }

    if (!found) { return undefined; }
    return {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ]
    };
}

function updateHashWithSamples(hash: ReturnType<typeof createHash>, bytes: Uint8Array): void {
    hash.update(`:${bytes.byteLength}:`);
    if (bytes.byteLength <= FINGERPRINT_MAX_SLICES * FINGERPRINT_SLICE_BYTES) {
        hash.update(bytes);
        return;
    }
    const maxOffset = bytes.byteLength - FINGERPRINT_SLICE_BYTES;
    for (let i = 0; i < FINGERPRINT_MAX_SLICES; i++) {
        const offset = Math.floor((i * maxOffset) / Math.max(1, FINGERPRINT_MAX_SLICES - 1));
        hash.update(bytes.subarray(offset, offset + FINGERPRINT_SLICE_BYTES));
    }
}

export function computePointCloudFingerprint(
    pointCount: number,
    positions: Uint8Array,
    colors?: Uint8Array,
    intensity?: Uint8Array
): string {
    const hash = createHash('sha256');
    hash.update(`pc:${pointCount}:c=${colors ? colors.byteLength : 0}:i=${intensity ? intensity.byteLength : 0}`);
    updateHashWithSamples(hash, positions);
    if (colors) { updateHashWithSamples(hash, colors); }
    if (intensity) { updateHashWithSamples(hash, intensity); }
    return hash.digest('hex').slice(0, 24);
}

function toRawAttribute(
    name: string,
    components: number,
    dtype: PointCloudAttribute['dtype'],
    view: Uint8Array
): PointCloudAttribute {
    return {
        name,
        components,
        dtype,
        encoding: 'raw',
        rawData: exactArrayBuffer(view)
    };
}

export function buildPointCloudVisualization(params: BuildPointCloudParams): PointCloudVisualization {
    const pointCount = Math.floor(params.positions.length / 3);
    const trimmedPositions = params.positions.length === pointCount * 3
        ? params.positions
        : params.positions.subarray(0, pointCount * 3);
    const posBytes = new Uint8Array(trimmedPositions.buffer, trimmedPositions.byteOffset, trimmedPositions.byteLength);

    const validColors = params.colors && params.colors.length >= pointCount * 3
        ? params.colors.subarray(0, pointCount * 3)
        : undefined;
    const validIntensity = params.intensity && params.intensity.length >= pointCount
        ? params.intensity.subarray(0, pointCount)
        : undefined;
    const intensityBytes = validIntensity
        ? new Uint8Array(validIntensity.buffer, validIntensity.byteOffset, validIntensity.byteLength)
        : undefined;

    const total = params.totalPointCount && params.totalPointCount >= pointCount
        ? params.totalPointCount
        : pointCount;

    return {
        id: params.id,
        kind: 'pointCloud',
        name: params.name,
        source: params.source,
        typeInfo: params.typeInfo,
        origin: params.origin,
        isFile: params.isFile ?? params.source === 'file',
        pointCount,
        totalPointCount: total > pointCount ? total : undefined,
        bounds: computePointCloudBounds(trimmedPositions),
        contentFingerprint: computePointCloudFingerprint(pointCount, posBytes, validColors, intensityBytes),
        positions: toRawAttribute('positions', 3, 'float32', posBytes),
        colors: validColors ? toRawAttribute('colors', 3, 'uint8', validColors) : undefined,
        intensity: intensityBytes ? toRawAttribute('intensity', 1, 'float32', intensityBytes) : undefined
    };
}

export function parsePointCloudWatchExpression(expression: string): { explicit: boolean; innerExpression: string } {
    const trimmed = expression.trim();
    const atMatch = /^@pc\s*\(([\s\S]*)\)$/i.exec(trimmed);
    if (atMatch) {
        const inner = atMatch[1].trim();
        let depth = 0;
        let balanced = true;
        for (let i = 0; i < inner.length; i++) {
            if (inner[i] === '(') { depth++; }
            else if (inner[i] === ')') {
                depth--;
                if (depth < 0) { balanced = false; break; }
            }
        }
        if (balanced && depth === 0 && inner.length > 0) {
            return { explicit: true, innerExpression: inner };
        }
    }
    const prefixMatch = /^(?:pointcloud|pc)\s*:\s*([\s\S]+)$/i.exec(trimmed);
    if (prefixMatch) {
        const inner = prefixMatch[1].trim();
        if (inner.length > 0) {
            return { explicit: true, innerExpression: inner };
        }
    }
    return { explicit: false, innerExpression: trimmed };
}
