import type { PlotVisualization } from '../../src/core/visualization';

export type PlotStyleMode = 'auto' | 'line' | 'points' | 'line+points';

export interface PlotRendererDeps {
    pane: HTMLDivElement;
    canvas: HTMLCanvasElement;
    controls: HTMLDivElement;
    pixelBar: HTMLDivElement;
    styleBtn: HTMLButtonElement;
    resetBtn: HTMLButtonElement;
}

interface PlotBounds {
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
}

interface PlotRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

const PAD_LEFT = 56;
const PAD_RIGHT = 20;
const PAD_TOP = 38;
const PAD_BOTTOM = 46;

function decodeFloat64(buf: ArrayBuffer | undefined): Float64Array | null {
    if (!(buf instanceof ArrayBuffer)) { return null; }
    const count = Math.floor(buf.byteLength / 8);
    if (count <= 0) { return null; }
    const copy = new Uint8Array(count * 8);
    copy.set(new Uint8Array(buf, 0, count * 8));
    return new Float64Array(copy.buffer, 0, count);
}

export function decodePlotSeries(plot: PlotVisualization): { x: Float64Array; y: Float64Array } {
    const rawY = decodeFloat64(plot.yData);
    const count = rawY ? Math.min(plot.pointCount, rawY.length) : 0;
    const y = rawY && rawY.length === count ? rawY : (rawY ? rawY.subarray(0, count) : new Float64Array(0));
    const rawX = decodeFloat64(plot.xData);
    if (rawX && rawX.length >= count) {
        return { x: rawX.length === count ? rawX : rawX.subarray(0, count), y };
    }
    const x = new Float64Array(count);
    for (let i = 0; i < count; i++) { x[i] = i; }
    return { x, y };
}

function niceStep(span: number, targetTicks: number): number {
    if (!(span > 0) || !Number.isFinite(span)) { return 1; }
    const raw = span / Math.max(1, targetTicks);
    const exp = Math.floor(Math.log10(raw));
    const base = Math.pow(10, exp);
    const frac = raw / base;
    if (frac <= 1) { return base; }
    if (frac <= 2) { return 2 * base; }
    if (frac <= 5) { return 5 * base; }
    return 10 * base;
}

function formatAxisNumber(value: number): string {
    if (!Number.isFinite(value)) { return String(value); }
    const abs = Math.abs(value);
    if (abs === 0) { return '0'; }
    if (abs >= 1e5 || abs < 1e-3) { return value.toExponential(2); }
    if (Number.isInteger(value)) { return String(value); }
    if (abs >= 100) { return value.toFixed(1); }
    if (abs >= 1) { return value.toFixed(2); }
    return value.toFixed(4);
}

function computePaddedBounds(plot: PlotVisualization): PlotBounds {
    let xMin = Number.isFinite(plot.stats.xMin) ? plot.stats.xMin : 0;
    let xMax = Number.isFinite(plot.stats.xMax) ? plot.stats.xMax : 1;
    let yMin = Number.isFinite(plot.stats.yMin) ? plot.stats.yMin : 0;
    let yMax = Number.isFinite(plot.stats.yMax) ? plot.stats.yMax : 1;

    if (xMax <= xMin) {
        const pad = Math.max(1, Math.abs(xMin) * 0.1);
        xMin -= pad;
        xMax += pad;
    } else {
        const xPad = (xMax - xMin) * 0.04;
        xMin -= xPad;
        xMax += xPad;
    }
    if (yMax <= yMin) {
        const pad = Math.max(1, Math.abs(yMin) * 0.1);
        yMin -= pad;
        yMax += pad;
    } else {
        const yPad = (yMax - yMin) * 0.08;
        yMin -= yPad;
        yMax += yPad;
    }
    return { xMin, xMax, yMin, yMax };
}

function effectiveStyle(style: PlotStyleMode, plotMode: PlotVisualization['plotMode']): 'line' | 'points' | 'line+points' {
    if (style !== 'auto') { return style; }
    return plotMode === 'scatter' ? 'points' : 'line';
}

export function drawPlotThumbnail(canvas: HTMLCanvasElement, plot: PlotVisualization): void {
    const w = 64;
    const h = 48;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }

    ctx.fillStyle = '#1e1e1e';
    ctx.fillRect(0, 0, w, h);

    const series = decodePlotSeries(plot);
    const n = series.y.length;
    if (n === 0) { return; }

    const bounds = computePaddedBounds(plot);
    const xSpan = bounds.xMax - bounds.xMin || 1;
    const ySpan = bounds.yMax - bounds.yMin || 1;
    const padX = 4;
    const padY = 6;
    const innerW = w - padX * 2;
    const innerH = h - padY * 2;
    const toSx = (v: number) => padX + ((v - bounds.xMin) / xSpan) * innerW;
    const toSy = (v: number) => padY + (1 - (v - bounds.yMin) / ySpan) * innerH;

    if (plot.plotMode === 'scatter') {
        ctx.fillStyle = '#4fc1ff';
        const step = Math.max(1, Math.ceil(n / 120));
        for (let i = 0; i < n; i += step) {
            const xv = series.x[i];
            const yv = series.y[i];
            if (!Number.isFinite(xv) || !Number.isFinite(yv)) { continue; }
            ctx.fillRect(toSx(xv) - 1, toSy(yv) - 1, 2, 2);
        }
    } else {
        ctx.strokeStyle = '#4fc1ff';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        let penDown = false;
        const step = Math.max(1, Math.ceil(n / 128));
        for (let i = 0; i < n; i += step) {
            const xv = series.x[i];
            const yv = series.y[i];
            if (!Number.isFinite(xv) || !Number.isFinite(yv)) {
                penDown = false;
                continue;
            }
            const sx = toSx(xv);
            const sy = toSy(yv);
            if (!penDown) {
                ctx.moveTo(sx, sy);
                penDown = true;
            } else {
                ctx.lineTo(sx, sy);
            }
        }
        ctx.stroke();
    }

    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '9px monospace';
    ctx.fillText(plot.plotMode === 'scatter' ? '2D' : '1D', 3, 10);
}

export function createPlotRenderer(deps: PlotRendererDeps) {
    const { pane, canvas, controls, pixelBar, styleBtn, resetBtn } = deps;

    let activePlot: PlotVisualization | null = null;
    let series: { x: Float64Array; y: Float64Array } | null = null;
    let baseBounds: PlotBounds = { xMin: 0, xMax: 1, yMin: 0, yMax: 1 };
    let viewBounds: PlotBounds = { xMin: 0, xMax: 1, yMin: 0, yMax: 1 };
    let styleMode: PlotStyleMode = 'auto';
    let dragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartBounds: PlotBounds | null = null;
    let hoverIdx = -1;
    let cssW = 640;
    let cssH = 480;

    function plotRect(): PlotRect {
        return {
            left: PAD_LEFT,
            top: PAD_TOP,
            width: Math.max(40, cssW - PAD_LEFT - PAD_RIGHT),
            height: Math.max(40, cssH - PAD_TOP - PAD_BOTTOM)
        };
    }

    function updateStyleLabel(): void {
        if (!activePlot) {
            styleBtn.textContent = 'Line';
            return;
        }
        const eff = effectiveStyle(styleMode, activePlot.plotMode);
        styleBtn.textContent = eff === 'line' ? 'Line' : (eff === 'points' ? 'Points' : 'Line+Pts');
    }

    function updateStatusBar(): void {
        if (!activePlot || !series) {
            pixelBar.textContent = '';
            return;
        }
        const s = activePlot.stats;
        const countLabel = activePlot.totalPointCount && activePlot.totalPointCount > activePlot.pointCount
            ? `${activePlot.pointCount.toLocaleString()}/${activePlot.totalPointCount.toLocaleString()}`
            : activePlot.pointCount.toLocaleString();
        const base = `${activePlot.plotMode === 'scatter' ? '2D Scatter' : '1D Line'}  n=${countLabel}` +
            `  y=[${formatAxisNumber(s.yMin)}, ${formatAxisNumber(s.yMax)}]` +
            `  mean=${formatAxisNumber(s.yMean)}  std=${formatAxisNumber(s.yStd)}` +
            (s.nanCount > 0 ? `  NaN=${s.nanCount}` : '') +
            (s.infCount > 0 ? `  Inf=${s.infCount}` : '');
        if (hoverIdx >= 0 && hoverIdx < series.y.length) {
            const xv = series.x[hoverIdx];
            const yv = series.y[hoverIdx];
            pixelBar.textContent = `(${formatAxisNumber(xv)}, ${formatAxisNumber(yv)})  [#${hoverIdx}]   |   ${base}`;
        } else {
            pixelBar.textContent = base;
        }
    }

    function resize(): void {
        const w = Math.max(100, pane.clientWidth || 640);
        const h = Math.max(100, pane.clientHeight || 480);
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1;
        cssW = w;
        cssH = h;
        canvas.width = Math.max(1, Math.round(w * dpr));
        canvas.height = Math.max(1, Math.round(h * dpr));
        if (activePlot) {
            draw();
        }
    }

    function draw(): void {
        if (!activePlot || !series) { return; }
        const ctx = canvas.getContext('2d');
        if (!ctx) { return; }
        const dpr = cssW > 0 ? canvas.width / cssW : 1;
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        ctx.fillStyle = '#1e1e1e';
        ctx.fillRect(0, 0, cssW, cssH);

        const rect = plotRect();
        const xSpan = viewBounds.xMax - viewBounds.xMin || 1;
        const ySpan = viewBounds.yMax - viewBounds.yMin || 1;
        const toSx = (v: number) => rect.left + ((v - viewBounds.xMin) / xSpan) * rect.width;
        const toSy = (v: number) => rect.top + (1 - (v - viewBounds.yMin) / ySpan) * rect.height;

        // Gridlines & ticks
        const xStep = niceStep(xSpan, Math.max(3, Math.floor(rect.width / 90)));
        const yStep = niceStep(ySpan, Math.max(3, Math.floor(rect.height / 60)));

        ctx.lineWidth = 1;
        ctx.font = '11px monospace';

        const xStart = Math.ceil(viewBounds.xMin / xStep) * xStep;
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.fillStyle = '#aaaaaa';
        for (let xv = xStart; xv <= viewBounds.xMax + xStep * 1e-6; xv += xStep) {
            const sx = toSx(xv);
            if (sx < rect.left - 1 || sx > rect.left + rect.width + 1) { continue; }
            ctx.beginPath();
            ctx.moveTo(sx, rect.top);
            ctx.lineTo(sx, rect.top + rect.height);
            ctx.stroke();
            ctx.fillText(formatAxisNumber(Math.abs(xv) < xStep * 1e-9 ? 0 : xv), sx - 12, rect.top + rect.height + 14);
        }

        const yStart = Math.ceil(viewBounds.yMin / yStep) * yStep;
        for (let yv = yStart; yv <= viewBounds.yMax + yStep * 1e-6; yv += yStep) {
            const sy = toSy(yv);
            if (sy < rect.top - 1 || sy > rect.top + rect.height + 1) { continue; }
            ctx.beginPath();
            ctx.moveTo(rect.left, sy);
            ctx.lineTo(rect.left + rect.width, sy);
            ctx.stroke();
            ctx.fillText(formatAxisNumber(Math.abs(yv) < yStep * 1e-9 ? 0 : yv), 6, sy + 4);
        }

        // Zero axes
        ctx.strokeStyle = 'rgba(255,255,255,0.28)';
        if (viewBounds.xMin <= 0 && viewBounds.xMax >= 0) {
            const zx = toSx(0);
            ctx.beginPath();
            ctx.moveTo(zx, rect.top);
            ctx.lineTo(zx, rect.top + rect.height);
            ctx.stroke();
        }
        if (viewBounds.yMin <= 0 && viewBounds.yMax >= 0) {
            const zy = toSy(0);
            ctx.beginPath();
            ctx.moveTo(rect.left, zy);
            ctx.lineTo(rect.left + rect.width, zy);
            ctx.stroke();
        }

        // Plot border
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.strokeRect(rect.left, rect.top, rect.width, rect.height);

        // Clip data area
        ctx.save();
        ctx.beginPath();
        ctx.rect(rect.left, rect.top, rect.width, rect.height);
        ctx.clip();

        const eff = effectiveStyle(styleMode, activePlot.plotMode);
        const n = series.y.length;

        if (eff === 'line' || eff === 'line+points') {
            ctx.strokeStyle = '#4fc1ff';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            let penDown = false;
            for (let i = 0; i < n; i++) {
                const xv = series.x[i];
                const yv = series.y[i];
                if (!Number.isFinite(xv) || !Number.isFinite(yv)) {
                    penDown = false;
                    continue;
                }
                const sx = toSx(xv);
                const sy = toSy(yv);
                if (!penDown) {
                    ctx.moveTo(sx, sy);
                    penDown = true;
                } else {
                    ctx.lineTo(sx, sy);
                }
            }
            ctx.stroke();
        }

        if (eff === 'points' || eff === 'line+points') {
            ctx.fillStyle = eff === 'points' ? '#4fc1ff' : '#ffd580';
            const radius = eff === 'points' ? 2.8 : 2.2;
            const stride = n > 10_000 ? Math.ceil(n / 10_000) : 1;
            for (let i = 0; i < n; i += stride) {
                const xv = series.x[i];
                const yv = series.y[i];
                if (!Number.isFinite(xv) || !Number.isFinite(yv)) { continue; }
                const sx = toSx(xv);
                const sy = toSy(yv);
                if (sx < rect.left - 4 || sx > rect.left + rect.width + 4 ||
                    sy < rect.top - 4 || sy > rect.top + rect.height + 4) {
                    continue;
                }
                ctx.beginPath();
                ctx.arc(sx, sy, radius, 0, Math.PI * 2);
                ctx.fill();
            }
        }

        // Hover crosshair and point highlight
        if (hoverIdx >= 0 && hoverIdx < n) {
            const xv = series.x[hoverIdx];
            const yv = series.y[hoverIdx];
            if (Number.isFinite(xv) && Number.isFinite(yv)) {
                const hx = toSx(xv);
                const hy = toSy(yv);
                ctx.strokeStyle = 'rgba(255,213,128,0.45)';
                ctx.lineWidth = 1;
                ctx.setLineDash([4, 3]);
                ctx.beginPath();
                ctx.moveTo(hx, rect.top);
                ctx.lineTo(hx, rect.top + rect.height);
                ctx.moveTo(rect.left, hy);
                ctx.lineTo(rect.left + rect.width, hy);
                ctx.stroke();
                ctx.setLineDash([]);

                ctx.fillStyle = '#ffd580';
                ctx.beginPath();
                ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        ctx.restore();

        // Axis labels
        ctx.fillStyle = '#cccccc';
        ctx.font = '11px monospace';
        const xLabel = activePlot.xLabel ?? (activePlot.plotMode === 'scatter' ? 'X' : 'Index');
        const yLabel = activePlot.yLabel ?? 'Y';
        ctx.fillText(xLabel, rect.left + rect.width / 2 - (xLabel.length * 3.5), rect.top + rect.height + 30);
        ctx.fillText(`${activePlot.name} — ${yLabel}`, rect.left, Math.max(14, rect.top - 12));

        ctx.restore();
        updateStatusBar();
    }

    function findNearestPoint(mx: number, my: number): number {
        if (!series || !activePlot) { return -1; }
        const rect = plotRect();
        if (mx < rect.left || mx > rect.left + rect.width || my < rect.top || my > rect.top + rect.height) {
            return -1;
        }
        const xSpan = viewBounds.xMax - viewBounds.xMin || 1;
        const ySpan = viewBounds.yMax - viewBounds.yMin || 1;
        const toSx = (v: number) => rect.left + ((v - viewBounds.xMin) / xSpan) * rect.width;
        const toSy = (v: number) => rect.top + (1 - (v - viewBounds.yMin) / ySpan) * rect.height;
        const n = series.y.length;
        let bestIdx = -1;
        let bestDistSq = 24 * 24;
        for (let i = 0; i < n; i++) {
            const xv = series.x[i];
            const yv = series.y[i];
            if (!Number.isFinite(xv) || !Number.isFinite(yv)) { continue; }
            const dx = toSx(xv) - mx;
            const dy = toSy(yv) - my;
            const distSq = activePlot.plotMode === 'line' ? dx * dx + (dy * dy) * 0.25 : dx * dx + dy * dy;
            if (distSq < bestDistSq) {
                bestDistSq = distSq;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    function resetView(): void {
        viewBounds = { ...baseBounds };
        hoverIdx = -1;
        draw();
    }

    function toggleStyle(): void {
        if (!activePlot) { return; }
        const eff = effectiveStyle(styleMode, activePlot.plotMode);
        if (activePlot.plotMode === 'scatter') {
            styleMode = eff === 'points' ? 'line+points' : (eff === 'line+points' ? 'line' : 'points');
        } else {
            styleMode = eff === 'line' ? 'line+points' : (eff === 'line+points' ? 'points' : 'line');
        }
        updateStyleLabel();
        draw();
    }

    function setPlot(plot: PlotVisualization): void {
        const samePlot = activePlot?.id === plot.id && activePlot?.plotMode === plot.plotMode;
        activePlot = plot;
        series = decodePlotSeries(plot);
        baseBounds = computePaddedBounds(plot);
        if (!samePlot) {
            styleMode = 'auto';
            viewBounds = { ...baseBounds };
            hoverIdx = -1;
        }
        updateStyleLabel();
        canvas.style.display = 'block';
        canvas.hidden = false;
        controls.style.display = 'flex';
        controls.hidden = false;
        resize();
    }

    function clear(): void {
        activePlot = null;
        series = null;
        hoverIdx = -1;
        dragging = false;
        dragStartBounds = null;
        canvas.style.display = 'none';
        canvas.hidden = true;
        controls.style.display = 'none';
        controls.hidden = true;
    }

    canvas.addEventListener('mousedown', (event: MouseEvent) => {
        if (!activePlot || event.button !== 0) { return; }
        dragging = true;
        dragStartX = event.clientX;
        dragStartY = event.clientY;
        dragStartBounds = { ...viewBounds };
        event.preventDefault();
    });

    canvas.addEventListener('mousemove', (event: MouseEvent) => {
        if (!activePlot) { return; }
        const rect = canvas.getBoundingClientRect();
        const pr = plotRect();
        if (dragging && dragStartBounds) {
            const dxPx = event.clientX - dragStartX;
            const dyPx = event.clientY - dragStartY;
            const dxData = (dxPx / pr.width) * (dragStartBounds.xMax - dragStartBounds.xMin);
            const dyData = (dyPx / pr.height) * (dragStartBounds.yMax - dragStartBounds.yMin);
            viewBounds = {
                xMin: dragStartBounds.xMin - dxData,
                xMax: dragStartBounds.xMax - dxData,
                yMin: dragStartBounds.yMin + dyData,
                yMax: dragStartBounds.yMax + dyData
            };
            draw();
            return;
        }
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;
        const nearest = findNearestPoint(mx, my);
        if (nearest !== hoverIdx) {
            hoverIdx = nearest;
            draw();
        }
    });

    canvas.addEventListener('mouseleave', () => {
        if (hoverIdx !== -1) {
            hoverIdx = -1;
            draw();
        }
    });

    canvas.addEventListener('wheel', (event: WheelEvent) => {
        if (!activePlot) { return; }
        event.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const pr = plotRect();
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;
        const fx = Math.max(0, Math.min(1, (mx - pr.left) / pr.width));
        const fy = Math.max(0, Math.min(1, 1 - (my - pr.top) / pr.height));
        const zoom = event.deltaY > 0 ? 1.15 : 1 / 1.15;
        const zoomX = !event.altKey;
        const zoomY = !event.shiftKey;
        if (zoomX) {
            const xSpan = viewBounds.xMax - viewBounds.xMin;
            const anchorX = viewBounds.xMin + fx * xSpan;
            const nextXSpan = Math.max(1e-12, xSpan * zoom);
            viewBounds.xMin = anchorX - fx * nextXSpan;
            viewBounds.xMax = viewBounds.xMin + nextXSpan;
        }
        if (zoomY) {
            const ySpan = viewBounds.yMax - viewBounds.yMin;
            const anchorY = viewBounds.yMin + fy * ySpan;
            const nextYSpan = Math.max(1e-12, ySpan * zoom);
            viewBounds.yMin = anchorY - fy * nextYSpan;
            viewBounds.yMax = viewBounds.yMin + nextYSpan;
        }
        draw();
    }, { passive: false });

    canvas.addEventListener('dblclick', () => {
        if (!activePlot) { return; }
        resetView();
    });

    if (typeof window !== 'undefined') {
        window.addEventListener('mouseup', () => {
            dragging = false;
            dragStartBounds = null;
        });
    }

    styleBtn.addEventListener('click', () => toggleStyle());
    resetBtn.addEventListener('click', () => resetView());

    return {
        setPlot,
        clear,
        resetView,
        toggleStyle,
        resize,
        isActive: () => activePlot !== null,
        getCanvas: () => canvas
    };
}
