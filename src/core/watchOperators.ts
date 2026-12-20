import { createHash } from 'crypto';
import { exactArrayBuffer } from './binary';
import { imageVisualizationToRgba } from './exportEncoder';
import { splitTopLevelArgs } from './rawMemoryExpression';
import { ChannelOrder, ImageVisualization, ScalarType, VisualizationOrigin } from './visualization';

export type WatchOperatorName =
    | 'diff'
    | 'absdiff'
    | 'band'
    | 'norm'
    | 'clamp'
    | 'thresh'
    | 'flip'
    | 'rot90'
    | 'rot180'
    | 'rot270'
    | 'crop'
    | 'overlay'
    | 'slice'
    | 'grid';

export interface ParsedWatchOperator {
    name: WatchOperatorName;
    imageExpressions: string[];
    params: string[];
    rawExpression: string;
}

export interface WatchOperatorMeta {
    id: string;
    name: string;
    origin?: VisualizationOrigin;
}

type SupportedOpDtype = 'uint8' | 'uint16' | 'int16' | 'int32' | 'float32' | 'float64';

const KNOWN_OPERATORS = new Set<WatchOperatorName>([
    'diff',
    'absdiff',
    'band',
    'norm',
    'clamp',
    'thresh',
    'flip',
    'rot90',
    'rot180',
    'rot270',
    'crop',
    'overlay',
    'slice',
    'grid'
]);

function hasBalancedParens(text: string): boolean {
    let depth = 0;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (escaped) { escaped = false; }
            else if (ch === '\\') { escaped = true; }
            else if (ch === quote) { quote = null; }
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; }
        else if (ch === '(') { depth++; }
        else if (ch === ')') {
            depth--;
            if (depth < 0) { return false; }
        }
    }
    return quote === null && depth === 0;
}

export function parseWatchOperator(expr: string): ParsedWatchOperator | null {
    const trimmed = expr.trim();
    const match = /^@([a-z][a-z0-9_]*)\s*\(([\s\S]*)\)$/i.exec(trimmed);
    if (!match) { return null; }

    const opName = match[1].toLowerCase() as WatchOperatorName;
    if (!KNOWN_OPERATORS.has(opName)) { return null; }

    const inner = match[2].trim();
    if (!inner || !hasBalancedParens(inner)) { return null; }

    const args = splitTopLevelArgs(inner);
    if (args.some(arg => !arg)) { return null; }

    switch (opName) {
        case 'diff':
        case 'absdiff':
            if (args.length !== 2) { return null; }
            return { name: opName, imageExpressions: [args[0], args[1]], params: [], rawExpression: trimmed };
        case 'band':
            if (args.length !== 2) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: [args[1]], rawExpression: trimmed };
        case 'norm':
            if (args.length !== 1 && args.length !== 3) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: args.slice(1), rawExpression: trimmed };
        case 'clamp':
            if (args.length !== 3) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: [args[1], args[2]], rawExpression: trimmed };
        case 'thresh':
            if (args.length !== 2) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: [args[1]], rawExpression: trimmed };
        case 'flip':
            if (args.length !== 2) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: [args[1]], rawExpression: trimmed };
        case 'rot90':
        case 'rot180':
        case 'rot270':
            if (args.length !== 1) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: [], rawExpression: trimmed };
        case 'crop':
            if (args.length !== 5) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: args.slice(1), rawExpression: trimmed };
        case 'overlay':
            if (args.length !== 2 && args.length !== 3) { return null; }
            return { name: opName, imageExpressions: [args[0], args[1]], params: args.slice(2), rawExpression: trimmed };
        case 'slice':
            if (args.length !== 2 && args.length !== 3) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: args.slice(1), rawExpression: trimmed };
        case 'grid':
            if (args.length < 1 || args.length > 3) { return null; }
            return { name: opName, imageExpressions: [args[0]], params: args.slice(1), rawExpression: trimmed };
    }
}

function getOperandBytes(image: ImageVisualization): Uint8Array {
    if (image.pixelData instanceof ArrayBuffer) {
        return new Uint8Array(image.pixelData);
    }
    if (image.base64Data && !image.isFile) {
        return new Uint8Array(Buffer.from(image.base64Data, 'base64'));
    }
    throw new Error(`Watch operator operand '${image.name}' does not have raw pixel bytes available.`);
}

function normalizeOpDtype(dtype: ScalarType): SupportedOpDtype {
    switch (dtype) {
        case 'uint16':
        case 'int16':
        case 'int32':
        case 'float32':
        case 'float64':
            return dtype;
        default:
            return 'uint8';
    }
}

function sampleMaxForDtype(dtype: SupportedOpDtype): number {
    if (dtype === 'uint16') { return 65535; }
    if (dtype === 'int16') { return 32767; }
    if (dtype === 'int32') { return 2147483647; }
    if (dtype === 'float32' || dtype === 'float64') { return 1; }
    return 255;
}

function bytesPerSample(dtype: SupportedOpDtype): number {
    switch (dtype) {
        case 'uint16':
        case 'int16':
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

function readSample(view: DataView, bytes: Uint8Array, index: number, dtype: SupportedOpDtype): number {
    switch (dtype) {
        case 'uint16': return view.getUint16(index * 2, true);
        case 'int16': return view.getInt16(index * 2, true);
        case 'int32': return view.getInt32(index * 4, true);
        case 'float32': return view.getFloat32(index * 4, true);
        case 'float64': return view.getFloat64(index * 8, true);
        default: return bytes[index] ?? 0;
    }
}

function writeSample(view: DataView, bytes: Uint8Array, index: number, value: number, dtype: SupportedOpDtype): void {
    switch (dtype) {
        case 'uint16':
            view.setUint16(index * 2, Math.max(0, Math.min(65535, Math.round(Number.isFinite(value) ? value : 0))), true);
            return;
        case 'int16':
            view.setInt16(index * 2, Math.max(-32768, Math.min(32767, Math.round(Number.isFinite(value) ? value : 0))), true);
            return;
        case 'int32':
            view.setInt32(index * 4, Math.max(-2147483648, Math.min(2147483647, Math.round(Number.isFinite(value) ? value : 0))), true);
            return;
        case 'float32':
            view.setFloat32(index * 4, value, true);
            return;
        case 'float64':
            view.setFloat64(index * 8, value, true);
            return;
        default:
            bytes[index] = Math.max(0, Math.min(255, Math.round(Number.isFinite(value) ? value : 0)));
    }
}

function makeView(bytes: Uint8Array): DataView {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function computeFingerprint(
    width: number,
    height: number,
    channels: number,
    dtype: SupportedOpDtype,
    channelOrder: ChannelOrder,
    bytes: Uint8Array
): string {
    const hash = createHash('sha256');
    hash.update(`op:${width}x${height}:${channels}:${dtype}:${channelOrder}:`);
    hash.update(bytes);
    return hash.digest('hex').slice(0, 24);
}

function buildImage(
    width: number,
    height: number,
    channels: number,
    dtype: SupportedOpDtype,
    channelOrder: ChannelOrder,
    bytes: Uint8Array,
    typeInfo: string,
    meta: WatchOperatorMeta
): ImageVisualization {
    return {
        id: meta.id,
        kind: 'image',
        name: meta.name,
        source: 'watch',
        width,
        height,
        channels,
        dtype,
        channelOrder,
        encoding: 'raw',
        pixelData: exactArrayBuffer(bytes),
        contentFingerprint: computeFingerprint(width, height, channels, dtype, channelOrder, bytes),
        isFile: false,
        typeInfo,
        origin: meta.origin ?? { providerId: 'watch-operator', extractorId: 'watch-operator' }
    };
}

function parseFiniteNumber(token: string, label: string): number {
    const value = Number(token.trim());
    if (!Number.isFinite(value)) {
        throw new Error(`Invalid numeric ${label} '${token}'.`);
    }
    return value;
}

function parseIntParam(token: string, label: string): number {
    const trimmed = token.trim();
    if (!/^-?\d+$/.test(trimmed)) {
        throw new Error(`Invalid integer ${label} '${token}'.`);
    }
    const value = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(value)) {
        throw new Error(`Out-of-range integer ${label} '${token}'.`);
    }
    return value;
}

function resolveBandIndex(token: string, image: ImageVisualization): { index: number; label: string } {
    const normalized = token.trim().toLowerCase().replace(/^['"]|['"]$/g, '');
    if (/^\d+$/.test(normalized)) {
        const index = Number.parseInt(normalized, 10);
        if (index < 0 || index >= image.channels) {
            throw new Error(`Channel index ${index} out of range for ${image.channels}-channel image.`);
        }
        return { index, label: `C${index}` };
    }

    const order = image.channelOrder;
    const isRgb = order === 'rgb' || order === 'rgba';
    if (normalized === 'r' && image.channels >= 3) {
        return { index: isRgb ? 0 : 2, label: 'R' };
    }
    if (normalized === 'g' && image.channels >= 3) {
        return { index: 1, label: 'G' };
    }
    if (normalized === 'b' && image.channels >= 3) {
        return { index: isRgb ? 2 : 0, label: 'B' };
    }
    if (normalized === 'a' && image.channels === 4) {
        return { index: 3, label: 'A' };
    }
    throw new Error(`Invalid channel selector '${token}' for ${image.channels}-channel (${order}) image.`);
}

function chooseDiffDtype(a: SupportedOpDtype, b: SupportedOpDtype): SupportedOpDtype {
    if (a === 'float64' || b === 'float64') {
        return a === 'float64' && b === 'float64' ? 'float64' : 'float32';
    }
    if (a === 'float32' || b === 'float32') { return 'float32'; }
    if (a === 'int32' || b === 'int32') { return 'int32'; }
    if (a === 'int16' || b === 'int16') { return a === 'int16' && b === 'int16' ? 'int16' : 'int32'; }
    if (a === 'uint16' && b === 'uint16') { return 'uint16'; }
    return 'uint8';
}

function applyDiff(a: ImageVisualization, b: ImageVisualization, meta: WatchOperatorMeta): ImageVisualization {
    if (a.width !== b.width || a.height !== b.height) {
        throw new Error(`@diff requires matching dimensions, got ${a.width}x${a.height} vs ${b.width}x${b.height}.`);
    }
    const bytesA = getOperandBytes(a);
    const bytesB = getOperandBytes(b);
    const viewA = makeView(bytesA);
    const viewB = makeView(bytesB);
    const dtypeA = normalizeOpDtype(a.dtype);
    const dtypeB = normalizeOpDtype(b.dtype);
    const width = a.width;
    const height = a.height;
    const outDtype = chooseDiffDtype(dtypeA, dtypeB);
    const outMax = sampleMaxForDtype(outDtype);
    const isFloatOut = outDtype === 'float32' || outDtype === 'float64';
    const outChannels = Math.max(
        a.channels === 1 && b.channels >= 3 ? 3 : a.channels,
        b.channels === 1 && a.channels >= 3 ? 3 : b.channels
    );
    const outOrder: ChannelOrder = outChannels === 1
        ? 'gray'
        : outChannels === 2
            ? 'rg'
            : (a.channels >= 3 ? a.channelOrder : b.channelOrder);
    const outBytes = new Uint8Array(width * height * outChannels * bytesPerSample(outDtype));
    const outView = makeView(outBytes);

    const useExactScale = isFloatOut || outDtype === 'int16' || outDtype === 'int32';
    const scaleA = useExactScale || outDtype === dtypeA ? 1 : outMax / sampleMaxForDtype(dtypeA);
    const scaleB = useExactScale || outDtype === dtypeB ? 1 : outMax / sampleMaxForDtype(dtypeB);

    const pixelCount = width * height;
    let maxDiff = 0;
    let sumAbs = 0;
    let sumSq = 0;
    let samples = 0;

    for (let p = 0; p < pixelCount; p++) {
        for (let c = 0; c < outChannels; c++) {
            const ca = a.channels === 1 ? 0 : Math.min(c, a.channels - 1);
            const cb = b.channels === 1 ? 0 : Math.min(c, b.channels - 1);
            const va = readSample(viewA, bytesA, p * a.channels + ca, dtypeA) * scaleA;
            const vb = readSample(viewB, bytesB, p * b.channels + cb, dtypeB) * scaleB;
            const diff = Math.abs(va - vb);
            writeSample(outView, outBytes, p * outChannels + c, diff, outDtype);
            if (!Number.isFinite(diff)) { continue; }
            if (diff > maxDiff) { maxDiff = diff; }
            sumAbs += diff;
            sumSq += diff * diff;
            samples++;
        }
    }

    const mae = samples > 0 ? sumAbs / samples : 0;
    const rmse = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
    const psnr = rmse > 0 ? `${(20 * Math.log10(outMax / rmse)).toFixed(1)}dB` : 'inf';
    const maxLabel = isFloatOut ? maxDiff.toFixed(4) : String(Math.round(maxDiff));
    const typeInfo = isFloatOut
        ? `|A-B| max=${maxLabel} mae=${mae.toFixed(4)} rmse=${rmse.toFixed(4)}`
        : `|A-B| max=${maxLabel} mae=${mae.toFixed(2)} rmse=${rmse.toFixed(2)} psnr=${psnr}`;
    return buildImage(width, height, outChannels, outDtype, outOrder, outBytes, typeInfo, meta);
}

function applyBand(img: ImageVisualization, channelToken: string, meta: WatchOperatorMeta): ImageVisualization {
    const bytes = getOperandBytes(img);
    const view = makeView(bytes);
    const { index, label } = resolveBandIndex(channelToken, img);
    const dtype = normalizeOpDtype(img.dtype);
    const pixelCount = img.width * img.height;
    const out = new Uint8Array(pixelCount * bytesPerSample(dtype));
    const outView = makeView(out);
    for (let p = 0; p < pixelCount; p++) {
        writeSample(outView, out, p, readSample(view, bytes, p * img.channels + index, dtype), dtype);
    }
    return buildImage(img.width, img.height, 1, dtype, 'gray', out, `@band(${label})`, meta);
}

function applyNormOrClamp(
    img: ImageVisualization,
    params: readonly string[],
    mode: 'norm' | 'clamp',
    meta: WatchOperatorMeta
): ImageVisualization {
    const bytes = getOperandBytes(img);
    const view = makeView(bytes);
    const srcDtype = normalizeOpDtype(img.dtype);
    const outDtype: SupportedOpDtype = mode === 'norm'
        ? (srcDtype === 'uint16' ? 'uint16' : 'uint8')
        : srcDtype;
    const outMax = sampleMaxForDtype(outDtype);
    const sampleCount = img.width * img.height * img.channels;

    let lo: number;
    let hi: number;
    if (params.length === 2) {
        lo = parseFiniteNumber(params[0], 'min');
        hi = parseFiniteNumber(params[1], 'max');
    } else {
        lo = Infinity;
        hi = -Infinity;
        for (let i = 0; i < sampleCount; i++) {
            const v = readSample(view, bytes, i, srcDtype);
            if (!Number.isFinite(v)) { continue; }
            if (v < lo) { lo = v; }
            if (v > hi) { hi = v; }
        }
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
            lo = 0;
            hi = outMax;
        }
    }
    if (hi < lo) {
        const tmp = lo;
        lo = hi;
        hi = tmp;
    }

    const span = hi - lo;
    const out = new Uint8Array(sampleCount * bytesPerSample(outDtype));
    const outView = makeView(out);
    for (let i = 0; i < sampleCount; i++) {
        const raw = readSample(view, bytes, i, srcDtype);
        if (!Number.isFinite(raw)) {
            writeSample(outView, out, i, mode === 'norm' ? 0 : raw, outDtype);
            continue;
        }
        const clamped = Math.max(lo, Math.min(hi, raw));
        const mapped = mode === 'norm'
            ? (span > 0 ? ((clamped - lo) / span) * outMax : 0)
            : (outDtype === 'uint8' || outDtype === 'uint16'
                ? (span > 0 ? ((clamped - lo) / span) * outMax : 0)
                : clamped);
        writeSample(outView, out, i, mapped, outDtype);
    }
    return buildImage(
        img.width,
        img.height,
        img.channels,
        outDtype,
        img.channelOrder,
        out,
        `@${mode}[${lo},${hi}]`,
        meta
    );
}

function applyThresh(img: ImageVisualization, thresholdToken: string, meta: WatchOperatorMeta): ImageVisualization {
    const bytes = getOperandBytes(img);
    const view = makeView(bytes);
    const threshold = parseFiniteNumber(thresholdToken, 'threshold');
    const srcDtype = normalizeOpDtype(img.dtype);
    const pixelCount = img.width * img.height;
    const out = new Uint8Array(pixelCount);
    const outView = makeView(out);
    const isRgb = img.channelOrder === 'rgb' || img.channelOrder === 'rgba';

    for (let p = 0; p < pixelCount; p++) {
        let value: number;
        if (img.channels >= 3) {
            const base = p * img.channels;
            const r = readSample(view, bytes, base + (isRgb ? 0 : 2), srcDtype);
            const g = readSample(view, bytes, base + 1, srcDtype);
            const b = readSample(view, bytes, base + (isRgb ? 2 : 0), srcDtype);
            value = 0.299 * r + 0.587 * g + 0.114 * b;
        } else {
            value = readSample(view, bytes, p * img.channels, srcDtype);
        }
        writeSample(outView, out, p, Number.isFinite(value) && value >= threshold ? 255 : 0, 'uint8');
    }
    return buildImage(img.width, img.height, 1, 'uint8', 'gray', out, `@thresh(${threshold})`, meta);
}

function applyFlip(img: ImageVisualization, modeToken: string, meta: WatchOperatorMeta): ImageVisualization {
    const mode = modeToken.trim().toLowerCase().replace(/^['"]|['"]$/g, '');
    let flipH = false;
    let flipV = false;
    if (mode === 'h' || mode === 'horizontal' || mode === 'x') {
        flipH = true;
    } else if (mode === 'v' || mode === 'vertical' || mode === 'y') {
        flipV = true;
    } else if (mode === 'hv' || mode === 'vh' || mode === 'both') {
        flipH = true;
        flipV = true;
    } else {
        throw new Error(`Invalid @flip mode '${modeToken}'. Expected h, v, or hv.`);
    }

    const bytes = getOperandBytes(img);
    const dtype = normalizeOpDtype(img.dtype);
    const bpp = img.channels * bytesPerSample(dtype);
    const out = new Uint8Array(bytes.byteLength);

    for (let y = 0; y < img.height; y++) {
        const sy = flipV ? (img.height - 1 - y) : y;
        for (let x = 0; x < img.width; x++) {
            const sx = flipH ? (img.width - 1 - x) : x;
            const src = (sy * img.width + sx) * bpp;
            const dst = (y * img.width + x) * bpp;
            out.set(bytes.subarray(src, src + bpp), dst);
        }
    }
    return buildImage(img.width, img.height, img.channels, dtype, img.channelOrder, out, `@flip(${mode})`, meta);
}

function applyRotate(
    img: ImageVisualization,
    degrees: 90 | 180 | 270,
    meta: WatchOperatorMeta
): ImageVisualization {
    const bytes = getOperandBytes(img);
    const dtype = normalizeOpDtype(img.dtype);
    const bpp = img.channels * bytesPerSample(dtype);
    const outW = degrees === 180 ? img.width : img.height;
    const outH = degrees === 180 ? img.height : img.width;
    const out = new Uint8Array(outW * outH * bpp);

    for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
            let dx = x;
            let dy = y;
            if (degrees === 90) {
                dx = img.height - 1 - y;
                dy = x;
            } else if (degrees === 180) {
                dx = img.width - 1 - x;
                dy = img.height - 1 - y;
            } else {
                dx = y;
                dy = img.width - 1 - x;
            }
            const src = (y * img.width + x) * bpp;
            const dst = (dy * outW + dx) * bpp;
            out.set(bytes.subarray(src, src + bpp), dst);
        }
    }
    return buildImage(outW, outH, img.channels, dtype, img.channelOrder, out, `@rot${degrees}`, meta);
}

function applyCrop(img: ImageVisualization, params: readonly string[], meta: WatchOperatorMeta): ImageVisualization {
    const x = parseIntParam(params[0], 'x');
    const y = parseIntParam(params[1], 'y');
    const w = parseIntParam(params[2], 'width');
    const h = parseIntParam(params[3], 'height');

    if (x < 0 || y < 0 || x >= img.width || y >= img.height || w <= 0 || h <= 0) {
        throw new Error(`Invalid @crop(${x}, ${y}, ${w}, ${h}) for ${img.width}x${img.height} image.`);
    }
    const clampedW = Math.min(w, img.width - x);
    const clampedH = Math.min(h, img.height - y);
    const bytes = getOperandBytes(img);
    const dtype = normalizeOpDtype(img.dtype);
    const bpp = img.channels * bytesPerSample(dtype);
    const rowBytes = clampedW * bpp;
    const out = new Uint8Array(rowBytes * clampedH);

    for (let row = 0; row < clampedH; row++) {
        const src = ((y + row) * img.width + x) * bpp;
        out.set(bytes.subarray(src, src + rowBytes), row * rowBytes);
    }
    return buildImage(
        clampedW,
        clampedH,
        img.channels,
        dtype,
        img.channelOrder,
        out,
        `@crop(${x},${y},${clampedW},${clampedH})`,
        meta
    );
}

function labelPaletteColor(label: number): [number, number, number] {
    const id = Math.abs(Math.round(label)) % 256;
    if (id === 0) { return [0, 0, 0]; }
    const hue = (id * 137.508) % 360;
    const sat = 0.72 + ((id % 3) * 0.12);
    const val = 0.8 + (((id >> 1) % 3) * 0.08);
    const c = val * sat;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = val - c;
    let r = 0;
    let g = 0;
    let b = 0;
    if (hue < 60) { r = c; g = x; }
    else if (hue < 120) { r = x; g = c; }
    else if (hue < 180) { g = c; b = x; }
    else if (hue < 240) { g = x; b = c; }
    else if (hue < 300) { r = x; b = c; }
    else { r = c; b = x; }
    return [
        Math.round((r + m) * 255),
        Math.round((g + m) * 255),
        Math.round((b + m) * 255)
    ];
}

export function applyOverlay(
    base: ImageVisualization,
    mask: ImageVisualization,
    alpha: number,
    meta: WatchOperatorMeta
): ImageVisualization {
    if (base.width !== mask.width || base.height !== mask.height) {
        throw new Error(`@overlay requires matching dimensions, got ${base.width}x${base.height} vs ${mask.width}x${mask.height}.`);
    }
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
        throw new Error(`Invalid @overlay alpha '${alpha}'. Expected a value in [0, 1].`);
    }
    const baseBytes = getOperandBytes(base);
    const maskBytes = getOperandBytes(mask);
    const maskView = makeView(maskBytes);
    const maskDtype = normalizeOpDtype(mask.dtype);
    const baseRgba = imageVisualizationToRgba(base, baseBytes);
    const pixelCount = base.width * base.height;
    const out = new Uint8Array(pixelCount * 3);

    for (let p = 0; p < pixelCount; p++) {
        const br = baseRgba[p * 4];
        const bg = baseRgba[p * 4 + 1];
        const bb = baseRgba[p * 4 + 2];
        const maskVal = readSample(maskView, maskBytes, p * mask.channels, maskDtype);
        if (Number.isFinite(maskVal) && maskVal !== 0) {
            const [cr, cg, cb] = labelPaletteColor(maskVal);
            out[p * 3] = Math.round(br * (1 - alpha) + cr * alpha);
            out[p * 3 + 1] = Math.round(bg * (1 - alpha) + cg * alpha);
            out[p * 3 + 2] = Math.round(bb * (1 - alpha) + cb * alpha);
        } else {
            out[p * 3] = br;
            out[p * 3 + 1] = bg;
            out[p * 3 + 2] = bb;
        }
    }
    return buildImage(
        base.width,
        base.height,
        3,
        'uint8',
        'rgb',
        out,
        `@overlay alpha=${alpha.toFixed(2)}`,
        meta
    );
}

export function stitchImageGrid(
    slices: readonly ImageVisualization[],
    requestedCols: number | undefined,
    meta: WatchOperatorMeta
): ImageVisualization {
    if (slices.length === 0) {
        throw new Error('@grid requires at least one image slice.');
    }
    const first = slices[0];
    const tileW = first.width;
    const tileH = first.height;
    const channels = first.channels;
    const dtype = normalizeOpDtype(first.dtype);
    const bpp = channels * bytesPerSample(dtype);
    const gap = 1;
    const cols = Math.max(1, Math.min(slices.length, requestedCols ?? Math.ceil(Math.sqrt(slices.length))));
    const rows = Math.ceil(slices.length / cols);
    const outW = cols * tileW + (cols - 1) * gap;
    const outH = rows * tileH + (rows - 1) * gap;
    const out = new Uint8Array(outW * outH * bpp);

    for (let i = 0; i < slices.length; i++) {
        const slice = slices[i];
        if (slice.width !== tileW || slice.height !== tileH || slice.channels !== channels ||
            normalizeOpDtype(slice.dtype) !== dtype) {
            throw new Error(`@grid slice ${i} layout mismatch.`);
        }
        const bytes = getOperandBytes(slice);
        const col = i % cols;
        const row = Math.floor(i / cols);
        const ox = col * (tileW + gap);
        const oy = row * (tileH + gap);
        const rowBytes = tileW * bpp;
        for (let y = 0; y < tileH; y++) {
            const src = y * rowBytes;
            const dst = ((oy + y) * outW + ox) * bpp;
            out.set(bytes.subarray(src, src + rowBytes), dst);
        }
    }

    return buildImage(
        outW,
        outH,
        channels,
        dtype,
        first.channelOrder,
        out,
        `@grid ${slices.length} slices (${rows}x${cols})`,
        meta
    );
}

export function applyWatchOperator(
    parsed: ParsedWatchOperator,
    operands: readonly ImageVisualization[],
    meta: WatchOperatorMeta
): ImageVisualization {
    if (operands.length !== parsed.imageExpressions.length) {
        throw new Error(`@${parsed.name} expected ${parsed.imageExpressions.length} image operand(s), got ${operands.length}.`);
    }

    switch (parsed.name) {
        case 'diff':
        case 'absdiff':
            return applyDiff(operands[0], operands[1], meta);
        case 'band':
            return applyBand(operands[0], parsed.params[0], meta);
        case 'norm':
            return applyNormOrClamp(operands[0], parsed.params, 'norm', meta);
        case 'clamp':
            return applyNormOrClamp(operands[0], parsed.params, 'clamp', meta);
        case 'thresh':
            return applyThresh(operands[0], parsed.params[0], meta);
        case 'flip':
            return applyFlip(operands[0], parsed.params[0], meta);
        case 'rot90':
            return applyRotate(operands[0], 90, meta);
        case 'rot180':
            return applyRotate(operands[0], 180, meta);
        case 'rot270':
            return applyRotate(operands[0], 270, meta);
        case 'crop':
            return applyCrop(operands[0], parsed.params, meta);
        case 'overlay': {
            const alpha = parsed.params.length === 1 ? parseFiniteNumber(parsed.params[0], 'alpha') : 0.45;
            return applyOverlay(operands[0], operands[1], alpha, meta);
        }
        case 'slice':
        case 'grid':
            throw new Error(`@${parsed.name} must be evaluated by VisualizationService.`);
    }
}
