import { computeRoiStats, formatSampleValue, prepareHiDpiCanvas, sampleLineProfile } from './imageRenderer';
import type { ChannelOrder, LineProfile, MeasureDrag, ScalarType } from './types';

export interface MeasureOverlayContext {
    pane: HTMLElement;
    canvas: HTMLCanvasElement;
    statsBox: HTMLElement;
    statsTitle: HTMLElement;
    statsBody: HTMLElement;
    profileCanvas: HTMLCanvasElement;
    drag: MeasureDrag | null;
    imageCoordToScreen: (ix: number, iy: number) => { x: number; y: number };
    source: {
        raw: ArrayLike<number> | null;
        width: number;
        height: number;
        channels: number;
        dtype: ScalarType;
        channelOrder: ChannelOrder | string | undefined;
        originX?: number;
        originY?: number;
        stepX?: number;
        stepY?: number;
        loading?: boolean;
        error?: string;
    } | null;
}

function formatAxisTick(value: number): string {
    if (!Number.isFinite(value)) { return '0'; }
    if (value === 0) { return '0'; }
    const abs = Math.abs(value);
    if (abs >= 1000 || abs < 0.01) { return value.toExponential(1); }
    return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '');
}

export function drawLineProfileChart(canvas: HTMLCanvasElement, profile: LineProfile): void {
    const width = 280;
    const height = 92;
    const prepared = prepareHiDpiCanvas(canvas, width, height);
    const ctx = prepared.context;
    ctx.clearRect(0, 0, width, height);

    const padL = 38;
    const padR = 6;
    const padT = 8;
    const padB = 14;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const baseY = padT + plotH;

    const minV = Number.isFinite(profile.minValue) ? profile.minValue : 0;
    const maxV = Number.isFinite(profile.maxValue) && profile.maxValue > minV ? profile.maxValue : minV + 1;
    const span = maxV - minV;

    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, padT);
    ctx.lineTo(padL, baseY);
    ctx.lineTo(padL + plotW, baseY);
    ctx.stroke();

    ctx.fillStyle = '#aaa';
    ctx.font = '9px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(formatAxisTick(maxV), padL - 3, padT + 2);
    ctx.fillText(formatAxisTick(minV), padL - 3, baseY);

    for (const channel of profile.channels) {
        const values = channel.values;
        if (values.length < 2) { continue; }
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < values.length; i++) {
            const v = values[i];
            if (!Number.isFinite(v)) {
                started = false;
                continue;
            }
            const x = padL + (i / (values.length - 1)) * plotW;
            const t = Math.max(0, Math.min(1, (v - minV) / span));
            const y = baseY - t * plotH;
            if (!started) {
                ctx.moveTo(x, y);
                started = true;
            } else {
                ctx.lineTo(x, y);
            }
        }
        ctx.strokeStyle = channel.color;
        ctx.lineWidth = 1.25;
        ctx.stroke();
    }
}

export function renderMeasureOverlay(context: MeasureOverlayContext): string {
    const { pane, canvas, statsBox, statsTitle, statsBody, profileCanvas, drag, imageCoordToScreen, source } = context;
    if (!drag) {
        canvas.style.display = 'none';
        canvas.hidden = true;
        statsBox.style.display = 'none';
        statsBox.hidden = true;
        profileCanvas.style.display = 'none';
        profileCanvas.hidden = true;
        return '';
    }

    const pw = pane.clientWidth || 800;
    const ph = pane.clientHeight || 600;
    canvas.style.display = 'block';
    canvas.hidden = false;
    const prepared = prepareHiDpiCanvas(canvas, pw, ph);
    const ctx = prepared.context;
    ctx.clearRect(0, 0, pw, ph);

    const p0 = imageCoordToScreen(drag.x0, drag.y0);
    const p1 = imageCoordToScreen(drag.x1, drag.y1);
    const originX = source?.originX ?? 0;
    const originY = source?.originY ?? 0;
    const stepX = Math.max(1, source?.stepX ?? 1);
    const stepY = Math.max(1, source?.stepY ?? 1);

    if (drag.tool === 'ruler') {
        ctx.strokeStyle = 'rgba(80,220,255,0.95)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        for (const pt of [p0, p1]) {
            ctx.fillStyle = '#50dcff';
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
            ctx.fill();
        }
        const dx = drag.x1 - drag.x0;
        const dy = drag.y1 - drag.y0;
        const dist = Math.hypot(dx, dy);
        const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
        let text = `Ruler (${drag.x0.toFixed(1)},${drag.y0.toFixed(1)}) -> (${drag.x1.toFixed(1)},${drag.y1.toFixed(1)})\n` +
            `dx=${dx.toFixed(1)}  dy=${dy.toFixed(1)}\n` +
            `dist=${dist.toFixed(2)} px  angle=${angle.toFixed(1)} deg`;
        if (!source?.raw && source?.loading) {
            text += '\nLoading intensity profile...';
        } else if (!source?.raw && source?.error) {
            text += `\n${source.error}`;
        }
        statsBox.style.display = 'block';
        statsBox.hidden = false;
        statsTitle.textContent = 'Ruler & Profile';
        statsBody.textContent = text;

        if (source?.raw) {
            const profile = sampleLineProfile(
                source.raw,
                source.width,
                source.height,
                source.channels,
                source.dtype,
                source.channelOrder,
                (drag.x0 - originX) / stepX,
                (drag.y0 - originY) / stepY,
                (drag.x1 - originX) / stepX,
                (drag.y1 - originY) / stepY
            );
            if (profile) {
                profileCanvas.style.display = 'block';
                profileCanvas.hidden = false;
                drawLineProfileChart(profileCanvas, profile);
            } else {
                profileCanvas.style.display = 'none';
                profileCanvas.hidden = true;
            }
        } else {
            profileCanvas.style.display = 'none';
            profileCanvas.hidden = true;
        }
        return text;
    }

    profileCanvas.style.display = 'none';
    profileCanvas.hidden = true;
    const lx = Math.min(p0.x, p1.x);
    const ty = Math.min(p0.y, p1.y);
    const rw = Math.abs(p1.x - p0.x);
    const rh = Math.abs(p1.y - p0.y);
    ctx.save();
    if (typeof ctx.setLineDash === 'function') { ctx.setLineDash([5, 4]); }
    ctx.strokeStyle = 'rgba(255,220,70,0.95)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(lx, ty, rw, rh);
    ctx.fillStyle = 'rgba(255,220,70,0.12)';
    ctx.fillRect(lx, ty, rw, rh);
    ctx.restore();

    if (!source?.raw) {
        if (source?.loading || source?.error) {
            const text = source.loading ? 'Loading ROI stats...' : (source.error ?? '');
            statsBox.style.display = 'block';
            statsBox.hidden = false;
            statsTitle.textContent = 'ROI Stats';
            statsBody.textContent = text;
            return text;
        }
        statsBox.style.display = 'none';
        return '';
    }

    const fullX = Math.floor(Math.min(drag.x0, drag.x1));
    const fullY = Math.floor(Math.min(drag.y0, drag.y1));
    const fullW = Math.max(1, Math.ceil(Math.abs(drag.x1 - drag.x0)));
    const fullH = Math.max(1, Math.ceil(Math.abs(drag.y1 - drag.y0)));
    const localRect = {
        x: (Math.min(drag.x0, drag.x1) - originX) / stepX,
        y: (Math.min(drag.y0, drag.y1) - originY) / stepY,
        width: Math.max(1, Math.abs(drag.x1 - drag.x0) / stepX),
        height: Math.max(1, Math.abs(drag.y1 - drag.y0) / stepY)
    };
    const stats = computeRoiStats(
        source.raw,
        source.width,
        source.height,
        source.channels,
        source.dtype,
        source.channelOrder,
        localRect
    );
    if (!stats) { return ''; }
    const isSubsampled = stepX > 1 || stepY > 1;
    const header = isSubsampled || originX > 0 || originY > 0
        ? `(${fullX},${fullY}) ${fullW}x${fullH} (${stats.count} sampled px${isSubsampled ? `, step ${stepX}x${stepY}` : ''})`
        : `(${stats.x},${stats.y}) ${stats.width}x${stats.height} (${stats.count} px)`;
    const lines = [header];
    const fmt = (v: number) => (Number.isFinite(v) ? formatSampleValue(v, source.dtype, 'dec') : 'NaN');
    for (const ch of stats.channels) {
        let line = `${ch.label}: min=${fmt(ch.min)} max=${fmt(ch.max)} mean=${Number.isFinite(ch.mean) ? ch.mean.toFixed(source.dtype === 'float32' || source.dtype === 'float64' ? 3 : 1) : 'NaN'} std=${Number.isFinite(ch.std) ? ch.std.toFixed(source.dtype === 'float32' || source.dtype === 'float64' ? 3 : 1) : 'NaN'}`;
        if ((ch.nanCount ?? 0) > 0 || (ch.infCount ?? 0) > 0) {
            const notes: string[] = [];
            if ((ch.nanCount ?? 0) > 0) { notes.push(`NaN:${ch.nanCount}`); }
            if ((ch.infCount ?? 0) > 0) { notes.push(`Inf:${ch.infCount}`); }
            line += ` [${notes.join(' ')}]`;
        }
        lines.push(line);
    }
    const text = lines.join('\n');
    statsBox.style.display = 'block';
    statsBox.hidden = false;
    statsTitle.textContent = 'ROI Stats';
    statsBody.textContent = text;
    return text;
}
