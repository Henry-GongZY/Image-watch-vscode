import type { ChannelOrder, ImageMeta, LineProfile, LineProfileChannel, RoiChannelStats, RoiStats, ScalarType, ValueFormat, DisplayOptions } from './types';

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

export function sampleValue(raw: ArrayLike<number>, index: number, dtype: ScalarType): number {
    if (dtype !== 'uint16') { return raw[index] ?? 0; }
    const byteIndex = index * 2;
    return (raw[byteIndex] ?? 0) | ((raw[byteIndex + 1] ?? 0) << 8);
}

export function sampleToDisplayByte(raw: ArrayLike<number>, index: number, dtype: ScalarType): number {
    const value = sampleValue(raw, index, dtype);
    return dtype === 'uint16' ? Math.round(value / 257) : value;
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

export function fillRgba(
    px: Uint8ClampedArray | Uint8Array,
    raw: ArrayLike<number>,
    ch: number,
    channelOrder: ChannelOrder | string | undefined,
    dtype: ScalarType
): void {
    const n = px.length >>> 2;
    const isRgbOrder = channelOrder === 'rgb' || channelOrder === 'rgba';
    for (let i = 0; i < n; i++) {
        const sampleIndex = i * ch;
        if (ch === 1) {
            const value = sampleToDisplayByte(raw, sampleIndex, dtype);
            px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = value;
            px[i * 4 + 3] = 255;
        } else if (ch === 2) {
            px[i * 4] = sampleToDisplayByte(raw, sampleIndex, dtype);
            px[i * 4 + 1] = sampleToDisplayByte(raw, sampleIndex + 1, dtype);
            px[i * 4 + 2] = 0;
            px[i * 4 + 3] = 255;
        } else if (ch === 3) {
            if (isRgbOrder) {
                px[i * 4] = sampleToDisplayByte(raw, sampleIndex, dtype);
                px[i * 4 + 1] = sampleToDisplayByte(raw, sampleIndex + 1, dtype);
                px[i * 4 + 2] = sampleToDisplayByte(raw, sampleIndex + 2, dtype);
            } else {
                px[i * 4] = sampleToDisplayByte(raw, sampleIndex + 2, dtype);
                px[i * 4 + 1] = sampleToDisplayByte(raw, sampleIndex + 1, dtype);
                px[i * 4 + 2] = sampleToDisplayByte(raw, sampleIndex, dtype);
            }
            px[i * 4 + 3] = 255;
        } else if (ch === 4) {
            if (isRgbOrder) {
                px[i * 4] = sampleToDisplayByte(raw, sampleIndex, dtype);
                px[i * 4 + 1] = sampleToDisplayByte(raw, sampleIndex + 1, dtype);
                px[i * 4 + 2] = sampleToDisplayByte(raw, sampleIndex + 2, dtype);
            } else {
                px[i * 4] = sampleToDisplayByte(raw, sampleIndex + 2, dtype);
                px[i * 4 + 1] = sampleToDisplayByte(raw, sampleIndex + 1, dtype);
                px[i * 4 + 2] = sampleToDisplayByte(raw, sampleIndex, dtype);
            }
            px[i * 4 + 3] = sampleToDisplayByte(raw, sampleIndex + 3, dtype);
        }
    }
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

export function getColormapLut(name: string): Uint8Array | null {
    const key = String(name || 'none').toLowerCase();
    if (key === 'none') { return null; }
    if (COLORMAP_CACHE[key]) { return COLORMAP_CACHE[key]; }
    const lut = new Uint8Array(256 * 3);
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

function applyClipOverlay(
    px: Uint8ClampedArray | Uint8Array,
    raw: ArrayLike<number>,
    ch: number,
    dtype: ScalarType,
    pixelCount: number,
    singleChannelValues?: Float32Array
): void {
    const maxSample = dtype === 'uint16' ? 65535 : 255;
    for (let i = 0; i < pixelCount; i++) {
        let isLow = false;
        let isHigh = false;
        if (singleChannelValues) {
            const v = singleChannelValues[i];
            if (v <= 0) { isLow = true; }
            else if (v >= maxSample) { isHigh = true; }
        } else {
            const base = i * ch;
            const checkCh = ch === 4 ? 3 : ch;
            let allZero = true;
            for (let c = 0; c < checkCh; c++) {
                const v = sampleValue(raw, base + c, dtype);
                if (v >= maxSample) { isHigh = true; }
                if (v > 0) { allZero = false; }
            }
            if (allZero) { isLow = true; }
        }
        if (isHigh) {
            px[i * 4] = 255;
            px[i * 4 + 1] = 32;
            px[i * 4 + 2] = 32;
            px[i * 4 + 3] = 255;
        } else if (isLow) {
            px[i * 4] = 0;
            px[i * 4 + 1] = 120;
            px[i * 4 + 2] = 255;
            px[i * 4 + 3] = 255;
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
    const autoContrast = Boolean(o.autoContrast);
    const clipHighlight = Boolean(o.clipHighlight);
    const n = px.length >>> 2;

    if (mode === 'flow' && ch === 2) {
        const mid = dtype === 'uint16' ? 32768 : 128;
        let maxMag = 1;
        for (let i = 0; i < n; i++) {
            const u = sampleValue(raw, i * 2, dtype) - mid;
            const v = sampleValue(raw, i * 2 + 1, dtype) - mid;
            const mag = Math.hypot(u, v);
            if (mag > maxMag) { maxMag = mag; }
        }
        for (let i = 0; i < n; i++) {
            const u = sampleValue(raw, i * 2, dtype) - mid;
            const v = sampleValue(raw, i * 2 + 1, dtype) - mid;
            const hue = (Math.atan2(v, u) * 180 / Math.PI) + 180;
            const mag = Math.min(1, Math.hypot(u, v) / maxMag);
            const rgb = hsvToRgb(hue, 1, mag);
            px[i * 4] = rgb[0];
            px[i * 4 + 1] = rgb[1];
            px[i * 4 + 2] = rgb[2];
            px[i * 4 + 3] = 255;
        }
        return;
    }

    const singleChannelMode = ch === 1 || mode === 'r' || mode === 'g' || mode === 'b' || mode === 'a' || mode === 'luma';
    if (singleChannelMode && (mode !== 'all' || ch === 1)) {
        const values = new Float32Array(n);
        let minVal = Infinity;
        let maxVal = -Infinity;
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
            if (val < minVal) { minVal = val; }
            if (val > maxVal) { maxVal = val; }
        }
        const lut = colormap !== 'none' ? getColormapLut(colormap) : null;
        const span = maxVal - minVal;
        const divisor = dtype === 'uint16' ? 257 : 1;
        for (let i = 0; i < n; i++) {
            const byteVal = autoContrast
                ? (span > 0 ? Math.max(0, Math.min(255, Math.round(((values[i] - minVal) / span) * 255))) : 0)
                : Math.max(0, Math.min(255, Math.round(values[i] / divisor)));
            if (lut) {
                const li = byteVal * 3;
                px[i * 4] = lut[li];
                px[i * 4 + 1] = lut[li + 1];
                px[i * 4 + 2] = lut[li + 2];
            } else {
                px[i * 4] = byteVal;
                px[i * 4 + 1] = byteVal;
                px[i * 4 + 2] = byteVal;
            }
            px[i * 4 + 3] = 255;
        }
        if (clipHighlight) {
            applyClipOverlay(px, raw, ch, dtype, n, values);
        }
        return;
    }

    fillRgba(px, raw, ch, effectiveOrder, dtype);
    if (autoContrast) {
        let minVal = 255;
        let maxVal = 0;
        for (let i = 0; i < n; i++) {
            const base = i * 4;
            for (let c = 0; c < 3; c++) {
                if (px[base + c] < minVal) { minVal = px[base + c]; }
                if (px[base + c] > maxVal) { maxVal = px[base + c]; }
            }
        }
        const span = maxVal - minVal;
        if (span > 0) {
            for (let i = 0; i < n; i++) {
                const base = i * 4;
                for (let c = 0; c < 3; c++) {
                    px[base + c] = Math.max(0, Math.min(255, Math.round(((px[base + c] - minVal) / span) * 255)));
                }
            }
        }
    }
    if (clipHighlight) {
        applyClipOverlay(px, raw, ch, dtype, n);
    }
}

export function formatSampleValue(value: number, dtype: ScalarType, fmt?: ValueFormat): string {
    const f = fmt ?? 'dec';
    if (f === 'hex') {
        const pad = dtype === 'uint16' ? 4 : 2;
        return `0x${Math.max(0, Math.round(value)).toString(16).toUpperCase().padStart(pad, '0')}`;
    }
    if (f === 'norm') {
        const denom = dtype === 'uint16' ? 65535 : 255;
        return (value / denom).toFixed(3);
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

    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const base = (y * width + x) * channels;
            for (let c = 0; c < channels; c++) {
                const v = sampleValue(raw, base + c, dtype);
                if (v < mins[c]) { mins[c] = v; }
                if (v > maxs[c]) { maxs[c] = v; }
                sums[c] += v;
                sumSqs[c] += v * v;
            }
        }
    }

    const chStats: RoiChannelStats[] = [];
    for (let c = 0; c < channels; c++) {
        const mean = count > 0 ? sums[c] / count : 0;
        const variance = count > 0 ? Math.max(0, (sumSqs[c] / count) - mean * mean) : 0;
        chStats.push({
            label: labels[c] ?? `C${c}`,
            min: mins[c],
            max: maxs[c],
            mean,
            std: Math.sqrt(variance)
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
    const maxValue = dtype === 'uint16' ? 65535 : 255;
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

    for (let i = 0; i < samples; i++) {
        const t = i / (samples - 1);
        const ix = Math.max(0, Math.min(width - 1, Math.round(x0 + (x1 - x0) * t)));
        const iy = Math.max(0, Math.min(height - 1, Math.round(y0 + (y1 - y0) * t)));
        const base = (iy * width + ix) * channels;
        for (let c = 0; c < specs.length; c++) {
            outChannels[c].values.push(sampleValue(raw, base + specs[c].index, dtype));
        }
    }

    return { distance, maxValue, channels: outChannels };
}
