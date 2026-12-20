import { computeRoiStats, prepareHiDpiCanvas, sampleLineProfile } from './imageRenderer';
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
    } | null;
}

export function drawLineProfileChart(canvas: HTMLCanvasElement, profile: LineProfile): void {
    const width = 280;
    const height = 92;
    const prepared = prepareHiDpiCanvas(canvas, width, height);
    const ctx = prepared.context;
    ctx.clearRect(0, 0, width, height);

    const padL = 28;
    const padR = 6;
    const padT = 8;
    const padB = 14;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const baseY = padT + plotH;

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
    ctx.fillText(String(profile.maxValue), padL - 3, padT + 2);
    ctx.fillText('0', padL - 3, baseY);

    const maxV = Math.max(1, profile.maxValue);
    for (const channel of profile.channels) {
        const values = channel.values;
        if (values.length < 2) { continue; }
        ctx.beginPath();
        for (let i = 0; i < values.length; i++) {
            const x = padL + (i / (values.length - 1)) * plotW;
            const y = baseY - (values[i] / maxV) * plotH;
            if (i === 0) { ctx.moveTo(x, y); } else { ctx.lineTo(x, y); }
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
        const text = `Ruler (${drag.x0.toFixed(1)},${drag.y0.toFixed(1)}) -> (${drag.x1.toFixed(1)},${drag.y1.toFixed(1)})\n` +
            `dx=${dx.toFixed(1)}  dy=${dy.toFixed(1)}\n` +
            `dist=${dist.toFixed(2)} px  angle=${angle.toFixed(1)} deg`;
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
                drag.x0,
                drag.y0,
                drag.x1,
                drag.y1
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
        statsBox.style.display = 'none';
        return '';
    }

    const stats = computeRoiStats(
        source.raw,
        source.width,
        source.height,
        source.channels,
        source.dtype,
        source.channelOrder,
        {
            x: Math.min(drag.x0, drag.x1),
            y: Math.min(drag.y0, drag.y1),
            width: Math.max(1, Math.abs(drag.x1 - drag.x0)),
            height: Math.max(1, Math.abs(drag.y1 - drag.y0))
        }
    );
    if (!stats) { return ''; }
    const lines = [`(${stats.x},${stats.y}) ${stats.width}x${stats.height} (${stats.count} px)`];
    for (const ch of stats.channels) {
        lines.push(`${ch.label}: min=${ch.min} max=${ch.max} mean=${ch.mean.toFixed(1)} std=${ch.std.toFixed(1)}`);
    }
    const text = lines.join('\n');
    statsBox.style.display = 'block';
    statsBox.hidden = false;
    statsTitle.textContent = 'ROI Stats';
    statsBody.textContent = text;
    return text;
}
