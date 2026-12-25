import type {
    ChannelOrder,
    DisplayOptions,
    ImageMeta,
    LineProfile,
    LineProfileChannel,
    RoiChannelStats,
    RoiStats,
    ScalarType,
    ToneCurve,
    ValueFormat
} from './types';

export function binaryPixels(message: { pixelData?: unknown }): Uint8Array | null {
    return message.pixelData instanceof ArrayBuffer ? new Uint8Array(message.pixelData) : null;
}

export function b64ToU8(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

export function bytesPerSample(dtype: ScalarType): number {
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

export function isFloatScalar(dtype: ScalarType): boolean {
    return dtype === 'float16' || dtype === 'float32' || dtype === 'float64';
}

export function isSignedScalar(dtype: ScalarType): boolean {
    return dtype === 'int16' || dtype === 'int32';
}

export function prepareHiDpiCanvas(canvas: HTMLCanvasElement, width: number, height: number): {
    context: CanvasRenderingContext2D;
    dpr: number;
    width: number;
    height: number;
} {
    const displayWidth = Math.max(1, Math.round(width));
    const displayHeight = Math.max(1, Math.round(height));
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const backingWidth = Math.max(1, Math.round(displayWidth * dpr));
    const backingHeight = Math.max(1, Math.round(displayHeight * dpr));

    if (canvas.style.width !== `${displayWidth}px`) { canvas.style.width = `${displayWidth}px`; }
    if (canvas.style.height !== `${displayHeight}px`) { canvas.style.height = `${displayHeight}px`; }
    if (canvas.width !== backingWidth) { canvas.width = backingWidth; }
    if (canvas.height !== backingHeight) { canvas.height = backingHeight; }

    const context = canvas.getContext('2d');
    if (!context) {
        throw new Error('Could not acquire 2D canvas context.');
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { context, dpr, width: displayWidth, height: displayHeight };
}

export function pixelChannelValues(
    img: Pick<ImageMeta, 'channels' | 'channelOrder' | 'isFile'> | null | undefined,
    r: number,
    g: number,
    b: number,
    a: number
): number[] {
    const channels = img && !img.isFile ? img.channels : 3;
    if (channels === 1) { return [r]; }
    if (channels === 2) { return [r, g]; }
    const order = img && img.channelOrder ? img.channelOrder : 'bgr';
    const isRgbOrder = order === 'rgb' || order === 'rgba';
    if (channels === 4) { return isRgbOrder ? [r, g, b, a] : [b, g, r, a]; }
    return isRgbOrder ? [r, g, b] : [b, g, r];
}

const SCRATCH_BYTES = new Uint8Array(8);
const SCRATCH_VIEW = new DataView(SCRATCH_BYTES.buffer);
const VIEW_CACHE = new WeakMap<ArrayBufferLike, DataView>();

function getDataViewForUint8(raw: Uint8Array): DataView {
    let view = VIEW_CACHE.get(raw.buffer);
    if (!view) {
        view = new DataView(raw.buffer);
        VIEW_CACHE.set(raw.buffer, view);
    }
    return view;
}

export function sampleValue(raw: ArrayLike<number>, index: number, dtype: ScalarType): number {
    if (dtype === 'uint8' || dtype === 'unknown') {
        return raw[index] ?? 0;
    }
    const stride = bytesPerSample(dtype);
    const offset = index * stride;
    if (raw instanceof Uint8Array) {
        const view = getDataViewForUint8(raw);
        const abs = raw.byteOffset + offset;
        if (abs + stride > raw.byteOffset + raw.byteLength) { return 0; }
        switch (dtype) {
            case 'uint16': return view.getUint16(abs, true);
            case 'int16': return view.getInt16(abs, true);
            case 'int32': return view.getInt32(abs, true);
            case 'float32': return view.getFloat32(abs, true);
            case 'float64': return view.getFloat64(abs, true);
            default: return raw[index] ?? 0;
        }
    }
    for (let i = 0; i < stride; i++) {
        SCRATCH_BYTES[i] = (raw[offset + i] ?? 0) & 0xff;
    }
    switch (dtype) {
        case 'uint16': return SCRATCH_VIEW.getUint16(0, true);
        case 'int16': return SCRATCH_VIEW.getInt16(0, true);
        case 'int32': return SCRATCH_VIEW.getInt32(0, true);
        case 'float32': return SCRATCH_VIEW.getFloat32(0, true);
        case 'float64': return SCRATCH_VIEW.getFloat64(0, true);
        default: return raw[index] ?? 0;
    }
}

export function sampleToDisplayByte(raw: ArrayLike<number>, index: number, dtype: ScalarType): number {
    const value = sampleValue(raw, index, dtype);
    if (dtype === 'uint16') { return Math.max(0, Math.min(255, Math.round(value / 257))); }
    if (isFloatScalar(dtype)) {
        if (!Number.isFinite(value)) { return 0; }
        const scaled = value >= 0 && value <= 1 ? value * 255 : value;
        return Math.max(0, Math.min(255, Math.round(scaled)));
    }
    if (isSignedScalar(dtype)) {
        return Math.max(0, Math.min(255, Math.round(value)));
    }
    return Math.max(0, Math.min(255, Math.round(value)));
}

export function rawChannelValues(
    img: Pick<ImageMeta, 'channels' | 'dtype' | 'isFile'> | null | undefined,
    raw: ArrayLike<number> | null | undefined,
    pixelIndex: number
): number[] | null {
    if (!img || img.isFile || !img.channels || !raw) { return null; }
    const values: number[] = [];
    const base = pixelIndex * img.channels;
    for (let channel = 0; channel < img.channels; channel++) {
        values.push(sampleValue(raw, base + channel, img.dtype));
    }
    return values;
}

export function computeDynamicWindow(
    raw: ArrayLike<number>,
    sampleCount: number,
    dtype: ScalarType,
    opts?: Partial<DisplayOptions>,
    explicitValues?: Float64Array
): { lo: number; hi: number; minVal: number; maxVal: number; sawFinite: boolean } {
    if (opts?.rangeMode === 'manual' &&
        typeof opts.rangeMin === 'number' && Number.isFinite(opts.rangeMin) &&
        typeof opts.rangeMax === 'number' && Number.isFinite(opts.rangeMax) &&
        opts.rangeMax > opts.rangeMin) {
        return { lo: opts.rangeMin, hi: opts.rangeMax, minVal: opts.rangeMin, maxVal: opts.rangeMax, sawFinite: true };
    }

    const total = explicitValues ? explicitValues.length : sampleCount;
    let minVal = Infinity;
    let maxVal = -Infinity;
    let sawFinite = false;

    const readAt = (i: number) => explicitValues ? explicitValues[i] : sampleValue(raw, i, dtype);

    if (opts?.rangeMode === 'p1-99' && total > 0) {
        const step = Math.max(1, Math.floor(total / 65536));
        const finiteSamples: number[] = [];
        for (let i = 0; i < total; i += step) {
            const v = readAt(i);
            if (!Number.isFinite(v)) { continue; }
            sawFinite = true;
            if (v < minVal) { minVal = v; }
            if (v > maxVal) { maxVal = v; }
            finiteSamples.push(v);
        }
        if (finiteSamples.length > 0) {
            finiteSamples.sort((a, b) => a - b);
            const p1 = finiteSamples[Math.floor((finiteSamples.length - 1) * 0.01)];
            const p99 = finiteSamples[Math.ceil((finiteSamples.length - 1) * 0.99)];
            return { lo: p1, hi: p99 > p1 ? p99 : p1 + 1, minVal, maxVal, sawFinite: true };
        }
        return { lo: 0, hi: 1, minVal: 0, maxVal: 0, sawFinite: false };
    }

    for (let i = 0; i < total; i++) {
        const v = readAt(i);
        if (!Number.isFinite(v)) { continue; }
        sawFinite = true;
        if (v < minVal) { minVal = v; }
        if (v > maxVal) { maxVal = v; }
    }

    if (!sawFinite) {
        return { lo: 0, hi: 1, minVal: 0, maxVal: 0, sawFinite: false };
    }
    if (opts?.autoContrast) {
        return { lo: minVal, hi: maxVal > minVal ? maxVal : minVal + 1, minVal, maxVal, sawFinite: true };
    }
    if (dtype === 'uint8') {
        return { lo: 0, hi: 255, minVal, maxVal, sawFinite: true };
    }
    if (dtype === 'uint16') {
        return { lo: 0, hi: 65535, minVal, maxVal, sawFinite: true };
    }
    if (isFloatScalar(dtype)) {
        if (minVal >= 0 && maxVal <= 1) { return { lo: 0, hi: 1, minVal, maxVal, sawFinite: true }; }
        if (minVal >= 0 && maxVal <= 255) { return { lo: 0, hi: 255, minVal, maxVal, sawFinite: true }; }
        return { lo: minVal, hi: maxVal > minVal ? maxVal : minVal + 1, minVal, maxVal, sawFinite: true };
    }
    if (minVal >= 0 && maxVal <= 255) {
        return { lo: 0, hi: 255, minVal, maxVal, sawFinite: true };
    }
    return { lo: minVal, hi: maxVal > minVal ? maxVal : minVal + 1, minVal, maxVal, sawFinite: true };
}

function applyToneCurve(t: number, curve: ToneCurve | undefined, gamma: number | undefined): number {
    const clamped = Math.max(0, Math.min(1, t));
    if (curve === 'log') {
        return Math.log1p(clamped * 255) / Math.log(256);
    }
    if (curve === 'gamma') {
        const g = typeof gamma === 'number' && Number.isFinite(gamma) ? Math.max(0.05, gamma) : 1;
        return Math.pow(clamped, 1 / g);
    }
    return clamped;
}

export function fillRgba(
    px: Uint8ClampedArray | Uint8Array,
    raw: ArrayLike<number>,
    ch: number,
    channelOrder: ChannelOrder | string | undefined,
    dtype: ScalarType
): void {
    fillRgbaWithOptions(px, raw, ch, channelOrder, dtype, {
        channelMode: 'all',
        colormap: 'none',
        channelOrderOverride: 'auto',
        autoContrast: false,
        clipHighlight: false,
        nanHighlight: false,
        rangeMode: 'auto',
        toneCurve: 'linear',
        gamma: 1
    });
}

const COLORMAP_STOPS: Readonly<Record<string, ReadonlyArray<readonly [number, readonly [number, number, number]]>>> = {
    turbo: [
        [0.0, [48, 18, 59]],
        [0.15, [68, 86, 200]],
        [0.35, [34, 179, 232]],
        [0.5, [109, 232, 118]],
        [0.65, [225, 224, 54]],
        [0.85, [246, 111, 27]],
        [1.0, [122, 4, 3]]
    ],
    viridis: [
        [0.0, [68, 1, 84]],
        [0.25, [59, 82, 139]],
        [0.5, [33, 145, 140]],
        [0.75, [94, 201, 98]],
        [1.0, [253, 231, 37]]
    ],
    magma: [
        [0.0, [0, 0, 4]],
        [0.25, [81, 18, 124]],
        [0.5, [183, 55, 121]],
        [0.75, [252, 137, 97]],
        [1.0, [252, 253, 191]]
    ],
    inferno: [
        [0.0, [0, 0, 4]],
        [0.25, [87, 16, 110]],
        [0.5, [188, 55, 84]],
        [0.75, [249, 142, 9]],
        [1.0, [252, 255, 164]]
    ]
};

const COLORMAP_CACHE: Record<string, Uint8Array> = {};

export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
    const hue = ((h % 360) + 360) % 360;
    const c = v * s;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = v - c;
    let r = 0;
    let g = 0;
    let b = 0;
    if (hue < 60) { r = c; g = x; b = 0; }
    else if (hue < 120) { r = x; g = c; b = 0; }
    else if (hue < 180) { r = 0; g = c; b = x; }
    else if (hue < 240) { r = 0; g = x; b = c; }
    else if (hue < 300) { r = x; g = 0; b = c; }
    else { r = c; g = 0; b = x; }
    return [
        Math.round((r + m) * 255),
        Math.round((g + m) * 255),
        Math.round((b + m) * 255)
    ];
}

export function getColormapLut(name: string): Uint8Array | null {
    const key = String(name || 'none').toLowerCase();
    if (key === 'none') { return null; }
    if (COLORMAP_CACHE[key]) { return COLORMAP_CACHE[key]; }
    const lut = new Uint8Array(256 * 3);
    if (key === 'label') {
        lut[0] = 0; lut[1] = 0; lut[2] = 0;
        for (let i = 1; i < 256; i++) {
            const hue = (i * 137.508) % 360;
            const sat = 0.72 + ((i % 3) * 0.12);
            const val = 0.8 + (((i >> 1) % 3) * 0.08);
            const rgb = hsvToRgb(hue, sat, val);
            lut[i * 3] = rgb[0];
            lut[i * 3 + 1] = rgb[1];
            lut[i * 3 + 2] = rgb[2];
        }
        COLORMAP_CACHE[key] = lut;
        return lut;
    }
    if (key === 'jet') {
        for (let i = 0; i < 256; i++) {
            const t = i / 255;
            let r: number;
            let g: number;
            let b: number;
            if (t < 0.125) { r = 0; g = 0; b = 0.5 + t * 4; }
            else if (t < 0.375) { r = 0; g = (t - 0.125) * 4; b = 1; }
            else if (t < 0.625) { r = (t - 0.375) * 4; g = 1; b = 1 - (t - 0.375) * 4; }
            else if (t < 0.875) { r = 1; g = 1 - (t - 0.625) * 4; b = 0; }
            else { r = 1 - (t - 0.875) * 4; g = 0; b = 0; }
            lut[i * 3] = Math.round(Math.max(0, Math.min(1, r)) * 255);
            lut[i * 3 + 1] = Math.round(Math.max(0, Math.min(1, g)) * 255);
            lut[i * 3 + 2] = Math.round(Math.max(0, Math.min(1, b)) * 255);
        }
        COLORMAP_CACHE[key] = lut;
        return lut;
    }
    const stops = COLORMAP_STOPS[key];
    if (!stops) { return null; }
    for (let i = 0; i < 256; i++) {
        const t = i / 255;
        let s0 = stops[0];
        let s1 = stops[stops.length - 1];
        for (let k = 0; k < stops.length - 1; k++) {
            if (t >= stops[k][0] && t <= stops[k + 1][0]) {
                s0 = stops[k];
                s1 = stops[k + 1];
                break;
            }
        }
        const span = s1[0] - s0[0];
        const u = span > 0 ? (t - s0[0]) / span : 0;
        lut[i * 3] = Math.round(s0[1][0] + (s1[1][0] - s0[1][0]) * u);
        lut[i * 3 + 1] = Math.round(s0[1][1] + (s1[1][1] - s0[1][1]) * u);
        lut[i * 3 + 2] = Math.round(s0[1][2] + (s1[1][2] - s0[1][2]) * u);
    }
    COLORMAP_CACHE[key] = lut;
    return lut;
}

export const JET = getColormapLut('jet') as Uint8Array;

function paintNonFinite(px: Uint8ClampedArray | Uint8Array, pixelIndex: number, value: number): void {
    const d = pixelIndex * 4;
    if (Number.isNaN(value)) {
        px[d] = 255; px[d + 1] = 0; px[d + 2] = 255; px[d + 3] = 255;
    } else if (value === Infinity) {
        px[d] = 0; px[d + 1] = 255; px[d + 2] = 255; px[d + 3] = 255;
    } else {
        px[d] = 0; px[d + 1] = 160; px[d + 2] = 255; px[d + 3] = 255;
    }
}

function applyClipOverlay(
    px: Uint8ClampedArray | Uint8Array,
    raw: ArrayLike<number>,
    ch: number,
    dtype: ScalarType,
    pixelCount: number,
    lo: number,
    hi: number,
    singleChannelValues?: Float64Array
): void {
    for (let i = 0; i < pixelCount; i++) {
        let isLow = false;
        let isHigh = false;
        if (singleChannelValues) {
            const v = singleChannelValues[i];
            if (!Number.isFinite(v)) { continue; }
            if (v <= lo) { isLow = true; }
            else if (v >= hi) { isHigh = true; }
        } else {
            const base = i * ch;
            const checkCh = ch === 4 ? 3 : ch;
            let allLow = true;
            let sawNonFinite = false;
            for (let c = 0; c < checkCh; c++) {
                const v = sampleValue(raw, base + c, dtype);
                if (!Number.isFinite(v)) { sawNonFinite = true; allLow = false; continue; }
                if (v >= hi) { isHigh = true; }
                if (v > lo) { allLow = false; }
            }
            if (!sawNonFinite && allLow) { isLow = true; }
        }
        if (isHigh) {
            px[i * 4] = 255; px[i * 4 + 1] = 32; px[i * 4 + 2] = 32; px[i * 4 + 3] = 255;
        } else if (isLow) {
            px[i * 4] = 0; px[i * 4 + 1] = 120; px[i * 4 + 2] = 255; px[i * 4 + 3] = 255;
        }
    }
}

export function fillRgbaWithOptions(
    px: Uint8ClampedArray | Uint8Array,
    raw: ArrayLike<number>,
    ch: number,
    channelOrder: ChannelOrder | string | undefined,
    dtype: ScalarType,
    opts?: Partial<DisplayOptions>
): void {
    const o = opts ?? {};
    const mode = o.channelMode ?? 'all';
    const orderOverride = o.channelOrderOverride ?? 'auto';
    const effectiveOrder = orderOverride === 'bgr' || orderOverride === 'rgb'
        ? (ch === 4 ? (orderOverride === 'rgb' ? 'rgba' : 'bgra') : orderOverride)
        : (channelOrder || 'bgr');
    const isRgbOrder = effectiveOrder === 'rgb' || effectiveOrder === 'rgba';
    const colormap = o.colormap ?? 'none';
    const clipHighlight = Boolean(o.clipHighlight);
    const nanHighlight = o.nanHighlight !== false && isFloatScalar(dtype);
    const n = px.length >>> 2;

    if (mode === 'flow' && ch === 2) {
        const mid = dtype === 'uint16' ? 32768 : (isFloatScalar(dtype) || isSignedScalar(dtype) ? 0 : 128);
        let maxMag = 1e-6;
        for (let i = 0; i < n; i++) {
            const u = sampleValue(raw, i * 2, dtype) - mid;
            const v = sampleValue(raw, i * 2 + 1, dtype) - mid;
            if (!Number.isFinite(u) || !Number.isFinite(v)) { continue; }
            const mag = Math.hypot(u, v);
            if (mag > maxMag) { maxMag = mag; }
        }
        for (let i = 0; i < n; i++) {
            const uRaw = sampleValue(raw, i * 2, dtype);
            const vRaw = sampleValue(raw, i * 2 + 1, dtype);
            if (!Number.isFinite(uRaw) || !Number.isFinite(vRaw)) {
                if (nanHighlight) { paintNonFinite(px, i, Number.isNaN(uRaw) || Number.isNaN(vRaw) ? NaN : (uRaw === Infinity || vRaw === Infinity ? Infinity : -Infinity)); }
                else { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 0; px[i * 4 + 3] = 255; }
                continue;
            }
            const u = uRaw - mid;
            const v = vRaw - mid;
            const hue = (Math.atan2(v, u) * 180 / Math.PI) + 180;
            const mag = Math.min(1, Math.hypot(u, v) / maxMag);
            const rgb = hsvToRgb(hue, 1, mag);
            px[i * 4] = rgb[0]; px[i * 4 + 1] = rgb[1]; px[i * 4 + 2] = rgb[2]; px[i * 4 + 3] = 255;
        }
        return;
    }

    const singleChannelMode = ch === 1 || mode === 'r' || mode === 'g' || mode === 'b' || mode === 'a' || mode === 'luma';
    if (singleChannelMode && (mode !== 'all' || ch === 1)) {
        const values = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            const base = i * ch;
            let val = sampleValue(raw, base, dtype);
            if (ch >= 3 && mode === 'r') { val = sampleValue(raw, base + (isRgbOrder ? 0 : 2), dtype); }
            else if (ch >= 3 && mode === 'g') { val = sampleValue(raw, base + 1, dtype); }
            else if (ch >= 3 && mode === 'b') { val = sampleValue(raw, base + (isRgbOrder ? 2 : 0), dtype); }
            else if (ch === 4 && mode === 'a') { val = sampleValue(raw, base + 3, dtype); }
            else if (ch === 2 && mode === 'g') { val = sampleValue(raw, base + 1, dtype); }
            else if (ch >= 3 && mode === 'luma') {
                const r = sampleValue(raw, base + (isRgbOrder ? 0 : 2), dtype);
                const g = sampleValue(raw, base + 1, dtype);
                const b = sampleValue(raw, base + (isRgbOrder ? 2 : 0), dtype);
                val = 0.299 * r + 0.587 * g + 0.114 * b;
            }
            values[i] = val;
        }

        const lut = colormap !== 'none' ? getColormapLut(colormap) : null;
        if (colormap === 'label' && lut) {
            for (let i = 0; i < n; i++) {
                const v = values[i];
                if (!Number.isFinite(v)) {
                    if (nanHighlight) { paintNonFinite(px, i, v); }
                    else { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 0; px[i * 4 + 3] = 255; }
                    continue;
                }
                const li = (Math.abs(Math.round(v)) % 256) * 3;
                px[i * 4] = lut[li]; px[i * 4 + 1] = lut[li + 1]; px[i * 4 + 2] = lut[li + 2]; px[i * 4 + 3] = 255;
            }
            return;
        }

        const win = computeDynamicWindow(raw, n, dtype, o, values);
        const span = win.hi - win.lo;
        for (let i = 0; i < n; i++) {
            const v = values[i];
            if (!Number.isFinite(v)) {
                if (nanHighlight) { paintNonFinite(px, i, v); }
                else { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 0; px[i * 4 + 3] = 255; }
                continue;
            }
            const t = span > 0 ? (v - win.lo) / span : 0;
            const curved = applyToneCurve(t, o.toneCurve, o.gamma);
            const byteVal = Math.max(0, Math.min(255, Math.round(curved * 255)));
            if (lut) {
                const li = byteVal * 3;
                px[i * 4] = lut[li]; px[i * 4 + 1] = lut[li + 1]; px[i * 4 + 2] = lut[li + 2];
            } else {
                px[i * 4] = byteVal; px[i * 4 + 1] = byteVal; px[i * 4 + 2] = byteVal;
            }
            px[i * 4 + 3] = 255;
        }
        if (clipHighlight) {
            applyClipOverlay(px, raw, ch, dtype, n, win.lo, win.hi, values);
        }
        return;
    }

    const win = computeDynamicWindow(raw, n * ch, dtype, o);
    const span = win.hi - win.lo;
    const toByte = (v: number): number => {
        if (!Number.isFinite(v)) { return 0; }
        const t = span > 0 ? (v - win.lo) / span : 0;
        return Math.max(0, Math.min(255, Math.round(applyToneCurve(t, o.toneCurve, o.gamma) * 255)));
    };

    for (let i = 0; i < n; i++) {
        const base = i * ch;
        let nonFiniteVal: number | null = null;
        if (ch === 2) {
            const c0 = sampleValue(raw, base, dtype);
            const c1 = sampleValue(raw, base + 1, dtype);
            if (!Number.isFinite(c0)) { nonFiniteVal = c0; }
            else if (!Number.isFinite(c1)) { nonFiniteVal = c1; }
            px[i * 4] = toByte(c0);
            px[i * 4 + 1] = toByte(c1);
            px[i * 4 + 2] = 0;
            px[i * 4 + 3] = 255;
        } else {
            const rRaw = sampleValue(raw, base + (isRgbOrder ? 0 : 2), dtype);
            const gRaw = sampleValue(raw, base + 1, dtype);
            const bRaw = sampleValue(raw, base + (isRgbOrder ? 2 : 0), dtype);
            const aRaw = ch === 4 ? sampleValue(raw, base + 3, dtype) : 255;
            if (!Number.isFinite(rRaw)) { nonFiniteVal = rRaw; }
            else if (!Number.isFinite(gRaw)) { nonFiniteVal = gRaw; }
            else if (!Number.isFinite(bRaw)) { nonFiniteVal = bRaw; }
            px[i * 4] = toByte(rRaw);
            px[i * 4 + 1] = toByte(gRaw);
            px[i * 4 + 2] = toByte(bRaw);
            px[i * 4 + 3] = ch === 4 ? (dtype === 'uint8' ? Math.max(0, Math.min(255, aRaw)) : toByte(aRaw)) : 255;
        }
        if (nonFiniteVal !== null && nanHighlight) {
            paintNonFinite(px, i, nonFiniteVal);
        }
    }

    if (clipHighlight) {
        applyClipOverlay(px, raw, ch, dtype, n, win.lo, win.hi);
    }
}

export function formatSampleValue(value: number, dtype: ScalarType, fmt?: ValueFormat): string {
    if (Number.isNaN(value)) { return 'NaN'; }
    if (value === Infinity) { return '+Inf'; }
    if (value === -Infinity) { return '-Inf'; }
    const f = fmt ?? 'dec';
    if (f === 'hex') {
        const pad = dtype === 'uint16' || dtype === 'int16' ? 4 : 2;
        if (value < 0) {
            return `-0x${Math.abs(Math.round(value)).toString(16).toUpperCase().padStart(pad, '0')}`;
        }
        return `0x${Math.round(value).toString(16).toUpperCase().padStart(pad, '0')}`;
    }
    if (f === 'norm') {
        if (isFloatScalar(dtype)) { return value.toFixed(4); }
        const denom = dtype === 'uint16' ? 65535 : (dtype === 'int16' ? 32767 : (dtype === 'int32' ? 2147483647 : 255));
        return (value / denom).toFixed(3);
    }
    if (isFloatScalar(dtype)) {
        if (value === 0) { return '0'; }
        const abs = Math.abs(value);
        if (abs >= 1000 || (abs > 0 && abs < 0.001)) { return value.toExponential(2); }
        return abs >= 10 ? value.toFixed(2) : value.toFixed(4).replace(/\.?0+$/, '') || '0';
    }
    return String(value);
}

export function computeRoiStats(
    raw: ArrayLike<number> | null | undefined,
    width: number,
    height: number,
    channels: number,
    dtype: ScalarType,
    channelOrder: ChannelOrder | string | undefined,
    rect: { x: number; y: number; width: number; height: number } | null | undefined
): RoiStats | null {
    if (!raw || !rect || width <= 0 || height <= 0 || channels <= 0) { return null; }
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect.x)));
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect.y)));
    const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(rect.x + rect.width)));
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(rect.y + rect.height)));
    const rw = x1 - x0;
    const rh = y1 - y0;
    const count = rw * rh;
    const isRgb = channelOrder === 'rgb' || channelOrder === 'rgba';
    const labels = channels === 1
        ? ['V']
        : channels === 2
            ? ['C0', 'C1']
            : (channels === 4
                ? (isRgb ? ['R', 'G', 'B', 'A'] : ['B', 'G', 'R', 'A'])
                : (isRgb ? ['R', 'G', 'B'] : ['B', 'G', 'R']));

    const mins = new Array<number>(channels).fill(Infinity);
    const maxs = new Array<number>(channels).fill(-Infinity);
    const sums = new Array<number>(channels).fill(0);
    const sumSqs = new Array<number>(channels).fill(0);
    const finiteCounts = new Array<number>(channels).fill(0);
    const nanCounts = new Array<number>(channels).fill(0);
    const infCounts = new Array<number>(channels).fill(0);

    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const base = (y * width + x) * channels;
            for (let c = 0; c < channels; c++) {
                const v = sampleValue(raw, base + c, dtype);
                if (Number.isNaN(v)) { nanCounts[c]++; continue; }
                if (!Number.isFinite(v)) { infCounts[c]++; continue; }
                finiteCounts[c]++;
                if (v < mins[c]) { mins[c] = v; }
                if (v > maxs[c]) { maxs[c] = v; }
                sums[c] += v;
                sumSqs[c] += v * v;
            }
        }
    }

    const chStats: RoiChannelStats[] = [];
    for (let c = 0; c < channels; c++) {
        const fc = finiteCounts[c];
        const mean = fc > 0 ? sums[c] / fc : NaN;
        const variance = fc > 0 ? Math.max(0, (sumSqs[c] / fc) - mean * mean) : NaN;
        chStats.push({
            label: labels[c] ?? `C${c}`,
            min: fc > 0 ? mins[c] : NaN,
            max: fc > 0 ? maxs[c] : NaN,
            mean,
            std: fc > 0 ? Math.sqrt(variance) : NaN,
            ...(nanCounts[c] > 0 ? { nanCount: nanCounts[c] } : {}),
            ...(infCounts[c] > 0 ? { infCount: infCounts[c] } : {})
        });
    }
    return { x: x0, y: y0, width: rw, height: rh, count, channels: chStats };
}

export function sampleLineProfile(
    raw: ArrayLike<number> | null | undefined,
    width: number,
    height: number,
    channels: number,
    dtype: ScalarType,
    channelOrder: ChannelOrder | string | undefined,
    x0: number,
    y0: number,
    x1: number,
    y1: number
): LineProfile | null {
    if (!raw || width <= 0 || height <= 0 || channels <= 0) { return null; }
    const distance = Math.hypot(x1 - x0, y1 - y0);
    const samples = Math.max(2, Math.min(512, Math.ceil(distance) + 1));
    const isRgb = channelOrder === 'rgb' || channelOrder === 'rgba';

    const specs: Array<{ label: string; color: string; index: number }> = channels === 1
        ? [{ label: 'V', color: '#4daafc', index: 0 }]
        : channels === 2
            ? [
                { label: 'C0', color: '#ff5c5c', index: 0 },
                { label: 'C1', color: '#4ade80', index: 1 }
            ]
            : [
                { label: 'R', color: '#ff5c5c', index: isRgb ? 0 : 2 },
                { label: 'G', color: '#4ade80', index: 1 },
                { label: 'B', color: '#60a5fa', index: isRgb ? 2 : 0 }
            ];

    const outChannels: LineProfileChannel[] = specs.map(spec => ({
        label: spec.label,
        color: spec.color,
        values: []
    }));

    let minFinite = Infinity;
    let maxFinite = -Infinity;
    for (let i = 0; i < samples; i++) {
        const t = i / (samples - 1);
        const ix = Math.max(0, Math.min(width - 1, Math.round(x0 + (x1 - x0) * t)));
        const iy = Math.max(0, Math.min(height - 1, Math.round(y0 + (y1 - y0) * t)));
        const base = (iy * width + ix) * channels;
        for (let c = 0; c < specs.length; c++) {
            const v = sampleValue(raw, base + specs[c].index, dtype);
            outChannels[c].values.push(v);
            if (Number.isFinite(v)) {
                if (v < minFinite) { minFinite = v; }
                if (v > maxFinite) { maxFinite = v; }
            }
        }
    }

    let minValue = 0;
    let maxValue = 255;
    if (dtype === 'uint16') {
        minValue = 0;
        maxValue = 65535;
    } else if (dtype !== 'uint8' && dtype !== 'unknown') {
        if (Number.isFinite(minFinite) && Number.isFinite(maxFinite)) {
            minValue = minFinite;
            maxValue = maxFinite > minFinite ? maxFinite : minFinite + 1;
        } else {
            minValue = 0;
            maxValue = 1;
        }
    }

    return { distance, minValue, maxValue, channels: outChannels };
}
