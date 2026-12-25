import { isFloatScalar, isSignedScalar, sampleToDisplayByte, sampleValue } from './imageRenderer';
import type { ChannelOrder, HistogramData, HistogramScale, HistogramView, ScalarType } from './types';

function themeColor(name: string, fallback: string): string {
    if (typeof getComputedStyle === 'undefined' || typeof document === 'undefined') {
        return fallback;
    }
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

export function formatHistogramCount(value: number): string {
    if (value >= 1_000_000) { return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}m`; }
    if (value >= 1_000) { return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`; }
    return Math.round(value).toString();
}

function formatRangeTick(value: number): string {
    if (!Number.isFinite(value)) { return '0'; }
    if (value === 0) { return '0'; }
    const abs = Math.abs(value);
    if (abs >= 10000 || abs < 0.001) { return value.toExponential(1); }
    return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '');
}

function hasWideDynamicRange(dtype: ScalarType): boolean {
    return isFloatScalar(dtype) || isSignedScalar(dtype);
}

export function computeHistogramFromRaw(
    raw: ArrayLike<number>,
    pixelCount: number,
    channels: number,
    dtype: ScalarType,
    channelOrder?: ChannelOrder | string
): HistogramData {
    if (hasWideDynamicRange(dtype)) {
        let lo = Infinity;
        let hi = -Infinity;
        const sampleCount = pixelCount * channels;
        for (let i = 0; i < sampleCount; i++) {
            const v = sampleValue(raw, i, dtype);
            if (!Number.isFinite(v)) { continue; }
            if (v < lo) { lo = v; }
            if (v > hi) { hi = v; }
        }
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
            lo = 0;
            hi = 1;
        } else if (hi <= lo) {
            hi = lo + 1;
        }
        const span = hi - lo;
        const toBin = (v: number): number => Math.max(0, Math.min(255, Math.round(((v - lo) / span) * 255)));

        if (channels === 1) {
            const gray = new Uint32Array(256);
            let maxVal = 0;
            let validCount = 0;
            for (let i = 0; i < pixelCount; i++) {
                const v = sampleValue(raw, i, dtype);
                if (!Number.isFinite(v)) { continue; }
                validCount++;
                const count = ++gray[toBin(v)];
                if (count > maxVal) { maxVal = count; }
            }
            return { mode: 'gray', total: validCount, maxVal, minVal: lo, rangeMax: hi, dtype, gray };
        }

        const rBins = new Uint32Array(256);
        const gBins = new Uint32Array(256);
        const bBins = new Uint32Array(256);
        const lumaBins = new Uint32Array(256);
        const isRgb = channelOrder === 'rgb' || channelOrder === 'rgba';
        let maxVal = 0;
        let validCount = 0;
        for (let i = 0; i < pixelCount; i++) {
            const base = i * channels;
            const rV = sampleValue(raw, base + (channels === 2 ? 0 : (isRgb ? 0 : 2)), dtype);
            const gV = sampleValue(raw, base + 1, dtype);
            const bV = channels === 2 ? lo : sampleValue(raw, base + (isRgb ? 2 : 0), dtype);
            if (!Number.isFinite(rV) || !Number.isFinite(gV) || !Number.isFinite(bV)) { continue; }
            validCount++;
            const rb = toBin(rV);
            const gb = toBin(gV);
            const bb = channels === 2 ? 0 : toBin(bV);
            const cr = ++rBins[rb];
            const cg = ++gBins[gb];
            const cb = ++bBins[bb];
            const luma = Math.max(0, Math.min(255, Math.round(0.299 * rb + 0.587 * gb + 0.114 * bb)));
            const cl = ++lumaBins[luma];
            if (cr > maxVal) { maxVal = cr; }
            if (cg > maxVal) { maxVal = cg; }
            if (cb > maxVal) { maxVal = cb; }
            if (cl > maxVal) { maxVal = cl; }
        }
        return { mode: 'rgb', total: validCount, maxVal, minVal: lo, rangeMax: hi, dtype, r: rBins, g: gBins, b: bBins, luma: lumaBins };
    }

    if (channels === 1) {
        const gray = new Uint32Array(256);
        let maxVal = 0;
        for (let i = 0; i < pixelCount; i++) {
            const v = Math.max(0, Math.min(255, sampleToDisplayByte(raw, i, dtype)));
            const count = ++gray[v];
            if (count > maxVal) { maxVal = count; }
        }
        return { mode: 'gray', total: pixelCount, maxVal, dtype, gray };
    }

    const rBins = new Uint32Array(256);
    const gBins = new Uint32Array(256);
    const bBins = new Uint32Array(256);
    const lumaBins = new Uint32Array(256);
    const isRgb = channelOrder === 'rgb' || channelOrder === 'rgba';
    let maxVal = 0;

    for (let i = 0; i < pixelCount; i++) {
        const base = i * channels;
        let r = 0;
        let g = 0;
        let b = 0;
        if (channels === 2) {
            r = sampleToDisplayByte(raw, base, dtype);
            g = sampleToDisplayByte(raw, base + 1, dtype);
            b = 0;
        } else {
            r = sampleToDisplayByte(raw, base + (isRgb ? 0 : 2), dtype);
            g = sampleToDisplayByte(raw, base + 1, dtype);
            b = sampleToDisplayByte(raw, base + (isRgb ? 2 : 0), dtype);
        }
        const cr = ++rBins[Math.max(0, Math.min(255, r))];
        const cg = ++gBins[Math.max(0, Math.min(255, g))];
        const cb = ++bBins[Math.max(0, Math.min(255, b))];
        const luma = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
        const cl = ++lumaBins[luma];
        if (cr > maxVal) { maxVal = cr; }
        if (cg > maxVal) { maxVal = cg; }
        if (cb > maxVal) { maxVal = cb; }
        if (cl > maxVal) { maxVal = cl; }
    }

    return { mode: 'rgb', total: pixelCount, maxVal, dtype, r: rBins, g: gBins, b: bBins, luma: lumaBins };
}

export function computeHistogramFromRgba(rgba: Uint8ClampedArray | Uint8Array): HistogramData {
    const pixelCount = rgba.length >>> 2;
    const rBins = new Uint32Array(256);
    const gBins = new Uint32Array(256);
    const bBins = new Uint32Array(256);
    const lumaBins = new Uint32Array(256);
    let maxVal = 0;

    for (let i = 0; i < pixelCount; i++) {
        const base = i * 4;
        const r = rgba[base];
        const g = rgba[base + 1];
        const b = rgba[base + 2];
        const cr = ++rBins[r];
        const cg = ++gBins[g];
        const cb = ++bBins[b];
        const luma = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
        const cl = ++lumaBins[luma];
        if (cr > maxVal) { maxVal = cr; }
        if (cg > maxVal) { maxVal = cg; }
        if (cb > maxVal) { maxVal = cb; }
        if (cl > maxVal) { maxVal = cl; }
    }

    return { mode: 'rgb', total: pixelCount, maxVal, r: rBins, g: gBins, b: bBins, luma: lumaBins };
}

function meanOfBins(bins: Uint32Array | undefined, total: number): number {
    if (!bins || total <= 0) { return 0; }
    let weighted = 0;
    for (let i = 0; i < 256; i++) {
        weighted += bins[i] * i;
    }
    return weighted / total;
}

function mapBinToValue(data: HistogramData, bin: number): number {
    if (data.minVal !== undefined && data.rangeMax !== undefined && data.rangeMax > data.minVal) {
        return data.minVal + (bin / 255) * (data.rangeMax - data.minVal);
    }
    return bin;
}

export function buildHistogramView(data: HistogramData): HistogramView | null {
    if (data.total <= 0 || data.maxVal <= 0) { return null; }
    let mean = 0;
    let median = 0;
    let peak = 0;
    if (data.mode === 'gray' && data.gray) {
        let weighted = 0;
        let peakCount = -1;
        let cumulative = 0;
        let medianFound = false;
        for (let i = 0; i < 256; i++) {
            const count = data.gray[i];
            weighted += count * i;
            if (count > peakCount) {
                peakCount = count;
                peak = i;
            }
            cumulative += count;
            if (!medianFound && cumulative >= data.total / 2) {
                median = i;
                medianFound = true;
            }
        }
        mean = weighted / data.total;
    }
    return {
        data,
        mean,
        median,
        peak,
        meanR: meanOfBins(data.r, data.total),
        meanG: meanOfBins(data.g, data.total),
        meanB: meanOfBins(data.b, data.total),
        plot: null,
        hoverBin: -1
    };
}

function levelFor(count: number, maxVal: number, scale: HistogramScale): number {
    return scale === 'log' ? Math.log1p(count) / Math.log1p(maxVal) : count / maxVal;
}

function axisCountFor(level: number, maxVal: number, scale: HistogramScale): number {
    return scale === 'log' ? Math.expm1(level * Math.log1p(maxVal)) : level * maxVal;
}

function setReadout(readoutEl: HTMLElement, view: HistogramView, hoverBin: number): void {
    readoutEl.textContent = '';
    const hasCustomRange = view.data.minVal !== undefined && view.data.rangeMax !== undefined && view.data.rangeMax > view.data.minVal;
    const fmtVal = (bin: number): string => (hasCustomRange ? formatRangeTick(mapBinToValue(view.data, bin)) : String(Math.round(bin)));
    if (hoverBin >= 0) {
        readoutEl.classList.add('hover');
        if (view.data.mode === 'gray' && view.data.gray) {
            const count = view.data.gray[hoverBin];
            const pct = (count / view.data.total) * 100;
            readoutEl.textContent = `Value ${fmtVal(hoverBin)}   ${count.toLocaleString()} px   ${pct.toFixed(pct < 0.1 ? 2 : 1)}%`;
        } else {
            const r = view.data.r?.[hoverBin] ?? 0;
            const g = view.data.g?.[hoverBin] ?? 0;
            const b = view.data.b?.[hoverBin] ?? 0;
            readoutEl.textContent = `${hasCustomRange ? `Val ${fmtVal(hoverBin)}` : `Bin ${hoverBin}`}   R:${r.toLocaleString()}  G:${g.toLocaleString()}  B:${b.toLocaleString()}`;
        }
        return;
    }

    readoutEl.classList.remove('hover');
    const fmtMean = (bin: number): string => (hasCustomRange ? formatRangeTick(mapBinToValue(view.data, bin)) : bin.toFixed(1));
    const labels = view.data.mode === 'gray'
        ? [`Mean ${fmtMean(view.mean)}`, `Median ${fmtVal(view.median)}`, `Peak ${fmtVal(view.peak)}`]
        : [`R ${fmtMean(view.meanR)}`, `G ${fmtMean(view.meanG)}`, `B ${fmtMean(view.meanB)}`];
    for (const label of labels) {
        const span = document.createElement('span');
        span.textContent = label;
        readoutEl.appendChild(span);
    }
}

function strokeBins(
    ctx: CanvasRenderingContext2D,
    bins: Uint32Array,
    color: string,
    padL: number,
    plotW: number,
    baseY: number,
    plotH: number,
    maxVal: number,
    scale: HistogramScale,
    dashed = false,
    fill = false
): void {
    ctx.save();
    if (dashed && typeof ctx.setLineDash === 'function') {
        ctx.setLineDash([3, 3]);
    }
    if (fill) {
        ctx.beginPath();
        ctx.moveTo(padL, baseY);
        for (let i = 0; i < 256; i++) {
            const x = padL + (i / 255) * plotW;
            const y = baseY - levelFor(bins[i], maxVal, scale) * plotH;
            ctx.lineTo(x, y);
        }
        ctx.lineTo(padL + plotW, baseY);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.16;
        ctx.fill();
        ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
        const x = padL + (i / 255) * plotW;
        const y = baseY - levelFor(bins[i], maxVal, scale) * plotH;
        if (i === 0) { ctx.moveTo(x, y); } else { ctx.lineTo(x, y); }
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
}

export function drawHistogramCanvas(
    canvas: HTMLCanvasElement,
    view: HistogramView,
    scale: HistogramScale,
    hoverBin: number,
    readoutEl: HTMLElement
): void {
    const width = Math.max(140, Math.round(canvas.clientWidth || 320));
    const height = 148;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const physicalW = Math.round(width * dpr);
    const physicalH = Math.round(height * dpr);
    if (canvas.width !== physicalW) { canvas.width = physicalW; }
    if (canvas.height !== physicalH) { canvas.height = physicalH; }

    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const padL = width < 210 ? 30 : 38;
    const padR = 8;
    const padT = 8;
    const padB = 22;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const baseY = padT + plotH;
    const accent = themeColor('--vscode-charts-blue', '#4daafc');
    const textColor = themeColor('--vscode-descriptionForeground', '#a0a0a0');
    const gridColor = themeColor('--vscode-editorWidget-border', 'rgba(255,255,255,.16)');

    ctx.font = `9px ${themeColor('--vscode-editor-font-family', 'monospace')}`;
    ctx.lineWidth = 1;
    ctx.strokeStyle = gridColor;
    ctx.fillStyle = textColor;

    for (const level of [0, 0.5, 1]) {
        const y = Math.round(baseY - level * plotH) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(formatHistogramCount(axisCountFor(level, view.data.maxVal, scale)), padL - 6, y);
    }

    const hasCustomRange = view.data.minVal !== undefined && view.data.rangeMax !== undefined && view.data.rangeMax > view.data.minVal;
    const xTicks = width < 210 ? [0, 128, 255] : [0, 64, 128, 192, 255];
    for (const value of xTicks) {
        const x = padL + (value / 255) * plotW;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, padT);
        ctx.lineTo(Math.round(x) + 0.5, baseY);
        ctx.stroke();
        ctx.textBaseline = 'top';
        ctx.textAlign = value === 0 ? 'left' : (value === 255 ? 'right' : 'center');
        const label = hasCustomRange ? formatRangeTick(mapBinToValue(view.data, value)) : String(value);
        ctx.fillText(label, x, baseY + 6);
    }

    if (view.data.mode === 'gray' && view.data.gray) {
        strokeBins(ctx, view.data.gray, accent, padL, plotW, baseY, plotH, view.data.maxVal, scale, false, true);
    } else {
        if (view.data.r) { strokeBins(ctx, view.data.r, '#ff5c5c', padL, plotW, baseY, plotH, view.data.maxVal, scale); }
        if (view.data.g) { strokeBins(ctx, view.data.g, '#4ade80', padL, plotW, baseY, plotH, view.data.maxVal, scale); }
        if (view.data.b) { strokeBins(ctx, view.data.b, '#60a5fa', padL, plotW, baseY, plotH, view.data.maxVal, scale); }
        if (view.data.luma) { strokeBins(ctx, view.data.luma, '#d4d4d4', padL, plotW, baseY, plotH, view.data.maxVal, scale, true); }
    }

    if (hoverBin >= 0) {
        const x = padL + (hoverBin / 255) * plotW;
        ctx.save();
        if (typeof ctx.setLineDash === 'function') { ctx.setLineDash([3, 3]); }
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, padT);
        ctx.lineTo(Math.round(x) + 0.5, baseY);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();

        if (view.data.mode === 'gray' && view.data.gray) {
            const y = baseY - levelFor(view.data.gray[hoverBin], view.data.maxVal, scale) * plotH;
            ctx.beginPath();
            ctx.arc(x, y, 3, 0, Math.PI * 2);
            ctx.fillStyle = accent;
            ctx.fill();
        }
    }

    view.plot = { left: padL, width: plotW, top: padT, bottom: baseY };
    view.hoverBin = hoverBin;
    setReadout(readoutEl, view, hoverBin);
}
