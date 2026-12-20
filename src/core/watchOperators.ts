import { createHash } from 'crypto';
import { exactArrayBuffer } from './binary';
import { splitTopLevelArgs } from './rawMemoryExpression';
import { ChannelOrder, ImageVisualization, VisualizationOrigin } from './visualization';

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
    | 'crop';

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
    'crop'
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

function sampleMaxForDtype(dtype: ImageVisualization['dtype']): number {
    return dtype === 'uint16' ? 65535 : 255;
}

function readSample(bytes: Uint8Array, index: number, dtype: ImageVisualization['dtype']): number {
    if (dtype === 'uint16') {
        const offset = index * 2;
        return bytes[offset] | (bytes[offset + 1] << 8);
    }
    return bytes[index];
}

function writeSample(bytes: Uint8Array, index: number, value: number, dtype: ImageVisualization['dtype']): void {
    if (dtype === 'uint16') {
        const clamped = Math.max(0, Math.min(65535, Math.round(value)));
        const offset = index * 2;
        bytes[offset] = clamped & 0xff;
        bytes[offset + 1] = (clamped >> 8) & 0xff;
        return;
    }
    bytes[index] = Math.max(0, Math.min(255, Math.round(value)));
}

function bytesPerSample(dtype: ImageVisualization['dtype']): number {
    return dtype === 'uint16' ? 2 : 1;
}

function computeFingerprint(
    width: number,
    height: number,
    channels: number,
    dtype: ImageVisualization['dtype'],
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
    dtype: 'uint8' | 'uint16',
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

function applyDiff(a: ImageVisualization, b: ImageVisualization, meta: WatchOperatorMeta): ImageVisualization {
    if (a.width !== b.width || a.height !== b.height) {
        throw new Error(`@diff requires matching dimensions, got ${a.width}x${a.height} vs ${b.width}x${b.height}.`);
    }
    const bytesA = getOperandBytes(a);
    const bytesB = getOperandBytes(b);
    const width = a.width;
    const height = a.height;
    const outDtype: 'uint8' | 'uint16' = (a.dtype === 'uint16' && b.dtype === 'uint16') ? 'uint16' : 'uint8';
    const outMax = sampleMaxForDtype(outDtype);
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

    const maxA = sampleMaxForDtype(a.dtype);
    const maxB = sampleMaxForDtype(b.dtype);
    const scaleA = outDtype === a.dtype ? 1 : outMax / maxA;
    const scaleB = outDtype === b.dtype ? 1 : outMax / maxB;

    const pixelCount = width * height;
    let maxDiff = 0;
    let sumAbs = 0;
    let sumSq = 0;
    let samples = 0;

    for (let p = 0; p < pixelCount; p++) {
        for (let c = 0; c < outChannels; c++) {
            const ca = a.channels === 1 ? 0 : Math.min(c, a.channels - 1);
            const cb = b.channels === 1 ? 0 : Math.min(c, b.channels - 1);
            const va = readSample(bytesA, p * a.channels + ca, a.dtype) * scaleA;
            const vb = readSample(bytesB, p * b.channels + cb, b.dtype) * scaleB;
            const diff = Math.abs(va - vb);
            writeSample(outBytes, p * outChannels + c, diff, outDtype);
            if (diff > maxDiff) { maxDiff = diff; }
            sumAbs += diff;
            sumSq += diff * diff;
            samples++;
        }
    }

    const mae = samples > 0 ? sumAbs / samples : 0;
    const rmse = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
    const psnr = rmse > 0 ? `${(20 * Math.log10(outMax / rmse)).toFixed(1)}dB` : 'inf';
    const typeInfo = `|A-B| max=${Math.round(maxDiff)} mae=${mae.toFixed(2)} rmse=${rmse.toFixed(2)} psnr=${psnr}`;
    return buildImage(width, height, outChannels, outDtype, outOrder, outBytes, typeInfo, meta);
}

function applyBand(img: ImageVisualization, channelToken: string, meta: WatchOperatorMeta): ImageVisualization {
    const bytes = getOperandBytes(img);
    const { index, label } = resolveBandIndex(channelToken, img);
    const dtype: 'uint8' | 'uint16' = img.dtype === 'uint16' ? 'uint16' : 'uint8';
    const pixelCount = img.width * img.height;
    const out = new Uint8Array(pixelCount * bytesPerSample(dtype));
    for (let p = 0; p < pixelCount; p++) {
        writeSample(out, p, readSample(bytes, p * img.channels + index, img.dtype), dtype);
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
    const dtype: 'uint8' | 'uint16' = img.dtype === 'uint16' ? 'uint16' : 'uint8';
    const outMax = sampleMaxForDtype(dtype);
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
            const v = readSample(bytes, i, img.dtype);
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
    const out = new Uint8Array(sampleCount * bytesPerSample(dtype));
    for (let i = 0; i < sampleCount; i++) {
        const raw = readSample(bytes, i, img.dtype);
        const mapped = span > 0
            ? ((Math.max(lo, Math.min(hi, raw)) - lo) / span) * outMax
            : 0;
        writeSample(out, i, mapped, dtype);
    }
    return buildImage(
        img.width,
        img.height,
        img.channels,
        dtype,
        img.channelOrder,
        out,
        `@${mode}[${lo},${hi}]`,
        meta
    );
}

function applyThresh(img: ImageVisualization, thresholdToken: string, meta: WatchOperatorMeta): ImageVisualization {
    const bytes = getOperandBytes(img);
    const threshold = parseFiniteNumber(thresholdToken, 'threshold');
    const dtype: 'uint8' | 'uint16' = img.dtype === 'uint16' ? 'uint16' : 'uint8';
    const outMax = sampleMaxForDtype(dtype);
    const pixelCount = img.width * img.height;
    const out = new Uint8Array(pixelCount * bytesPerSample(dtype));
    const isRgb = img.channelOrder === 'rgb' || img.channelOrder === 'rgba';

    for (let p = 0; p < pixelCount; p++) {
        let value: number;
        if (img.channels >= 3) {
            const base = p * img.channels;
            const r = readSample(bytes, base + (isRgb ? 0 : 2), img.dtype);
            const g = readSample(bytes, base + 1, img.dtype);
            const b = readSample(bytes, base + (isRgb ? 2 : 0), img.dtype);
            value = 0.299 * r + 0.587 * g + 0.114 * b;
        } else {
            value = readSample(bytes, p * img.channels, img.dtype);
        }
        writeSample(out, p, value >= threshold ? outMax : 0, dtype);
    }
    return buildImage(img.width, img.height, 1, dtype, 'gray', out, `@thresh(${threshold})`, meta);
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
    const dtype: 'uint8' | 'uint16' = img.dtype === 'uint16' ? 'uint16' : 'uint8';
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
    const dtype: 'uint8' | 'uint16' = img.dtype === 'uint16' ? 'uint16' : 'uint8';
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
    const dtype: 'uint8' | 'uint16' = img.dtype === 'uint16' ? 'uint16' : 'uint8';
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
    }
}
