import type {
    ChannelOrder,
    ImageVisualization,
    ScalarType,
    VisualizationItem
} from '../../src/core/visualization';
import {
    fillRgbaWithOptions,
    formatSampleValue,
    pixelChannelValues,
    prepareHiDpiCanvas,
    rawChannelValues
} from './imageRenderer';
import type { DisplayOptions, ViewState } from './types';

export interface DecodedFileMeta {
    width: number;
    height: number;
    channels: number;
    channelOrder: ChannelOrder;
    mimeType?: string;
}

export interface CachedRgba {
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
}

export interface FileEffectiveMeta {
    width: number;
    height: number;
    channels: number;
    dtype: ScalarType;
    channelOrder: ChannelOrder;
    isFile: boolean;
}

interface EncodedImageEntry {
    img: HTMLImageElement;
    dataUrl: string;
    loaded: boolean;
    callbacks: Array<(img: HTMLImageElement) => void>;
}

export interface EncodedCanvasViewDeps {
    previewPane: HTMLElement;
    canvasWrap: HTMLElement;
    previewCv: HTMLCanvasElement;
    pixelOverlayCv: HTMLCanvasElement;
    pixelBar: HTMLElement;
    tooltip: HTMLElement;
    getSelectedItem: () => VisualizationItem | null;
    getEffectiveMeta: (item: ImageVisualization) => FileEffectiveMeta;
    getDisplayOptions: () => DisplayOptions;
    usesViewport: (item: ImageVisualization) => boolean;
    isLinkView: () => boolean;
    getLinkedView: (width: number, height: number) => ViewState | null;
    saveLinkedView: (width: number, height: number, view: ViewState | null) => void;
    getThumbCanvas: (id: string) => HTMLCanvasElement | undefined;
    setDisplay: (el: HTMLElement, mode: 'none' | 'block' | 'flex') => void;
    onZoom: (scale: number) => void;
    onTransform: () => void;
    onReady: () => void;
}

export function drawFileThumbnail(canvas: HTMLCanvasElement, img: HTMLImageElement): void {
    const ratio = Math.min(1, 64 / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    canvas.width = Math.max(1, Math.round((img.naturalWidth || 64) * ratio));
    canvas.height = Math.max(1, Math.round((img.naturalHeight || 48) * ratio));
    const ctx = canvas.getContext('2d');
    if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    }
}

function hasDefaultDisplayOptions(opts: DisplayOptions): boolean {
    return opts.channelMode === 'all' &&
        opts.colormap === 'none' &&
        opts.channelOrderOverride === 'auto' &&
        !opts.autoContrast &&
        !opts.clipHighlight &&
        opts.rangeMode === 'auto' &&
        opts.toneCurve === 'linear' &&
        opts.gamma === 1;
}

export function createEncodedCanvasView(deps: EncodedCanvasViewDeps) {
    const {
        previewPane,
        canvasWrap,
        previewCv,
        pixelOverlayCv,
        pixelBar,
        tooltip,
        setDisplay
    } = deps;

    const decodedFileMeta = new Map<string, DecodedFileMeta>();
    const imageCache = new Map<string, EncodedImageEntry>();
    const imageRgbaCache = new Map<string, CachedRgba>();

    const fileCanvas = {
        loaded: false,
        scale: 1,
        ox: 0,
        oy: 0,
        width: 0,
        height: 0,
        dragging: false,
        lx: 0,
        ly: 0,
        activeId: null as string | null
    };

    function loadEncodedImage(item: ImageVisualization, onReady: (img: HTMLImageElement) => void): void {
        const mime = item.mimeType || 'image/png';
        const dataUrl = `data:${mime};base64,${item.base64Data ?? ''}`;
        const existing = imageCache.get(item.id);
        if (existing && existing.dataUrl === dataUrl) {
            if (existing.loaded || existing.img.naturalWidth > 0) {
                onReady(existing.img);
            } else {
                existing.callbacks.push(onReady);
            }
            return;
        }

        const img = new Image();
        const entry: EncodedImageEntry = {
            img,
            dataUrl,
            loaded: false,
            callbacks: [onReady]
        };
        imageCache.set(item.id, entry);
        img.onload = () => {
            entry.loaded = true;
            const w = img.naturalWidth;
            const h = img.naturalHeight;
            if (w > 0 && h > 0) {
                decodedFileMeta.set(item.id, {
                    width: w,
                    height: h,
                    channels: 4,
                    channelOrder: 'rgba',
                    mimeType: item.mimeType
                });
                const dimsNode = document.getElementById(`dims_${item.id}`);
                if (dimsNode) {
                    dimsNode.textContent = `${w} x ${h}`;
                }
            }
            const callbacks = entry.callbacks.splice(0, entry.callbacks.length);
            for (const cb of callbacks) {
                cb(img);
            }
        };
        img.src = dataUrl;
    }

    function drawPixelGridOverlay(): void {
        const item = deps.getSelectedItem();
        if (!item || item.kind !== 'image' || deps.usesViewport(item) || !fileCanvas.loaded || fileCanvas.scale < 10) {
            setDisplay(pixelOverlayCv, 'none');
            return;
        }
        const pw = previewPane.clientWidth || 800;
        const ph = previewPane.clientHeight || 600;
        setDisplay(pixelOverlayCv, 'block');
        const prepared = prepareHiDpiCanvas(pixelOverlayCv, pw, ph);
        const ctx = prepared.context;
        ctx.clearRect(0, 0, pw, ph);
        const x0 = Math.max(0, Math.floor(-fileCanvas.ox / fileCanvas.scale));
        const y0 = Math.max(0, Math.floor(-fileCanvas.oy / fileCanvas.scale));
        const x1 = Math.min(fileCanvas.width, Math.ceil((pw - fileCanvas.ox) / fileCanvas.scale));
        const y1 = Math.min(fileCanvas.height, Math.ceil((ph - fileCanvas.oy) / fileCanvas.scale));
        ctx.beginPath();
        for (let x = x0; x <= x1; x++) {
            const sx = Math.round(fileCanvas.ox + x * fileCanvas.scale) + 0.5;
            ctx.moveTo(sx, fileCanvas.oy + y0 * fileCanvas.scale);
            ctx.lineTo(sx, fileCanvas.oy + y1 * fileCanvas.scale);
        }
        for (let y = y0; y <= y1; y++) {
            const sy = Math.round(fileCanvas.oy + y * fileCanvas.scale) + 0.5;
            ctx.moveTo(fileCanvas.ox + x0 * fileCanvas.scale, sy);
            ctx.lineTo(fileCanvas.ox + x1 * fileCanvas.scale, sy);
        }
        ctx.strokeStyle = 'rgba(232,232,232,0.5)';
        ctx.lineWidth = 1;
        ctx.stroke();

        const cached = imageRgbaCache.get(item.id);
        if (!cached) { return; }
        const fontSize = Math.max(9, Math.min(12, Math.floor(fileCanvas.scale / 5)));
        const lineHeight = fontSize + 1;
        const labelHeight = 3 * lineHeight + 4;
        if (fileCanvas.scale < Math.max(42, labelHeight + 6)) { return; }
        ctx.font = `${fontSize}px Consolas, "Courier New", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const labelWidth = Math.ceil(ctx.measureText('255').width) + 8;
        const fmt = deps.getDisplayOptions().valueFormat;
        for (let y = y0; y < y1; y++) {
            if (y < 0 || y >= cached.height) { continue; }
            for (let x = x0; x < x1; x++) {
                if (x < 0 || x >= cached.width) { continue; }
                const sx = Math.round(fileCanvas.ox + x * fileCanvas.scale);
                const sy = Math.round(fileCanvas.oy + y * fileCanvas.scale);
                const sw = Math.round(fileCanvas.ox + (x + 1) * fileCanvas.scale) - sx;
                const sh = Math.round(fileCanvas.oy + (y + 1) * fileCanvas.scale) - sy;
                if (labelWidth + 6 > sw || labelHeight + 6 > sh) { continue; }
                const base = (y * cached.width + x) * 4;
                const values = [cached.rgba[base], cached.rgba[base + 1], cached.rgba[base + 2]];
                const labelX = Math.round(sx + (sw - labelWidth) / 2);
                const labelY = Math.round(sy + (sh - labelHeight) / 2);
                ctx.fillStyle = 'rgba(238,238,238,0.72)';
                ctx.fillRect(labelX, labelY, labelWidth, labelHeight);
                ctx.strokeStyle = 'rgba(20,20,20,0.32)';
                ctx.strokeRect(labelX + 0.5, labelY + 0.5, labelWidth - 1, labelHeight - 1);
                ctx.fillStyle = 'rgba(12,12,12,0.96)';
                for (let i = 0; i < 3; i++) {
                    ctx.fillText(
                        formatSampleValue(values[i], 'uint8', fmt),
                        labelX + labelWidth / 2,
                        labelY + 2 + lineHeight * (i + 0.5)
                    );
                }
            }
        }
    }

    function renderTransform(): void {
        canvasWrap.style.transform = `translate(${fileCanvas.ox}px, ${fileCanvas.oy}px) scale(${fileCanvas.scale})`;
        if (fileCanvas.loaded) {
            deps.onZoom(fileCanvas.scale);
        }
        drawPixelGridOverlay();
        deps.onTransform();
    }

    function fit(): void {
        if (!fileCanvas.loaded || !(fileCanvas.width > 0) || !(fileCanvas.height > 0)) { return; }
        const pw = previewPane.clientWidth || 800;
        const ph = previewPane.clientHeight || 600;
        fileCanvas.scale = Math.min(pw / fileCanvas.width, ph / fileCanvas.height);
        fileCanvas.ox = (pw - fileCanvas.width * fileCanvas.scale) / 2;
        fileCanvas.oy = (ph - fileCanvas.height * fileCanvas.scale) / 2;
        if (deps.isLinkView()) {
            deps.saveLinkedView(fileCanvas.width, fileCanvas.height, { scale: fileCanvas.scale, ox: fileCanvas.ox, oy: fileCanvas.oy });
        }
        renderTransform();
    }

    function setActualSize(): void {
        if (!fileCanvas.loaded) { return; }
        const pw = previewPane.clientWidth || 800;
        const ph = previewPane.clientHeight || 600;
        fileCanvas.scale = 1;
        fileCanvas.ox = (pw - fileCanvas.width) * 0.5;
        fileCanvas.oy = (ph - fileCanvas.height) * 0.5;
        renderTransform();
    }

    function drawFileImageToCanvas(item: ImageVisualization, img: HTMLImageElement): void {
        const w = img.naturalWidth || item.width;
        const h = img.naturalHeight || item.height;
        if (!(w > 0) || !(h > 0)) { return; }
        previewCv.width = w;
        previewCv.height = h;
        const ctx = previewCv.getContext('2d');
        if (!ctx) { return; }
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        const imgData = ctx.getImageData(0, 0, w, h);
        const rgbaCopy = new Uint8ClampedArray(imgData.data);
        imageRgbaCache.set(item.id, { width: w, height: h, rgba: rgbaCopy });

        const displayOptions = deps.getDisplayOptions();
        if (!hasDefaultDisplayOptions(displayOptions)) {
            const out = ctx.createImageData(w, h);
            fillRgbaWithOptions(out.data, rgbaCopy, 4, 'rgba', 'uint8', displayOptions);
            ctx.putImageData(out, 0, 0);
        }
    }

    function redrawActive(): void {
        const item = deps.getSelectedItem();
        if (!item || item.kind !== 'image' || deps.usesViewport(item)) { return; }
        const cached = imageRgbaCache.get(item.id);
        if (!cached) { return; }
        previewCv.width = cached.width;
        previewCv.height = cached.height;
        const ctx = previewCv.getContext('2d');
        if (!ctx) { return; }
        const out = ctx.createImageData(cached.width, cached.height);
        const displayOptions = deps.getDisplayOptions();
        if (hasDefaultDisplayOptions(displayOptions)) {
            out.data.set(cached.rgba);
        } else {
            fillRgbaWithOptions(out.data, cached.rgba, 4, 'rgba', 'uint8', displayOptions);
        }
        ctx.putImageData(out, 0, 0);
    }

    function showFileImage(item: ImageVisualization): void {
        loadEncodedImage(item, img => {
            const w = img.naturalWidth;
            const h = img.naturalHeight;
            if (!(w > 0) || !(h > 0)) { return; }
            const thumb = deps.getThumbCanvas(item.id);
            if (thumb) {
                drawFileThumbnail(thumb, img);
            }
            const selected = deps.getSelectedItem();
            if (selected?.id === item.id && !deps.usesViewport(item)) {
                const sameActive = fileCanvas.activeId === item.id && fileCanvas.loaded;
                fileCanvas.width = w;
                fileCanvas.height = h;
                fileCanvas.loaded = true;
                fileCanvas.activeId = item.id;
                drawFileImageToCanvas(item, img);
                const linked = deps.getLinkedView(w, h);
                if (linked) {
                    fileCanvas.scale = linked.scale;
                    fileCanvas.ox = linked.ox;
                    fileCanvas.oy = linked.oy;
                    renderTransform();
                } else if (!sameActive) {
                    fit();
                } else {
                    renderTransform();
                }
                deps.onReady();
            }
        });
    }

    function handleHover(event: MouseEvent): void {
        const item = deps.getSelectedItem();
        if (!item || item.kind !== 'image' || deps.usesViewport(item) || !fileCanvas.loaded) { return; }
        const rect = previewPane.getBoundingClientRect();
        const ix = Math.floor((event.clientX - rect.left - fileCanvas.ox) / fileCanvas.scale);
        const iy = Math.floor((event.clientY - rect.top - fileCanvas.oy) / fileCanvas.scale);
        if (ix < 0 || iy < 0 || ix >= fileCanvas.width || iy >= fileCanvas.height) {
            pixelBar.textContent = '';
            tooltip.style.display = 'none';
            return;
        }

        const meta = deps.getEffectiveMeta(item);
        const cached = imageRgbaCache.get(item.id);
        const r = cached ? cached.rgba[(iy * cached.width + ix) * 4] : 0;
        const g = cached ? cached.rgba[(iy * cached.width + ix) * 4 + 1] : 0;
        const b = cached ? cached.rgba[(iy * cached.width + ix) * 4 + 2] : 0;
        const a = cached ? cached.rgba[(iy * cached.width + ix) * 4 + 3] : 255;

        const values = rawChannelValues(meta, null, iy * meta.width + ix) ??
            pixelChannelValues(meta, r, g, b, a);
        const displayOptions = deps.getDisplayOptions();
        const fv = (v: number) => formatSampleValue(v, meta.dtype, displayOptions.valueFormat);
        const order = displayOptions.channelOrderOverride === 'bgr' || displayOptions.channelOrderOverride === 'rgb'
            ? displayOptions.channelOrderOverride
            : (meta.isFile ? 'rgba' : meta.channelOrder);
        let info = `(${ix}, ${iy})   `;
        if (values.length === 1) {
            info += `val = ${fv(values[0])}`;
        } else if (values.length === 2) {
            info += `C0:${fv(values[0])}  C1:${fv(values[1])}`;
        } else if (order === 'rgb' || order === 'rgba') {
            info += `R:${fv(values[0])}  G:${fv(values[1])}  B:${fv(values[2])}`;
        } else {
            info += `B:${fv(values[0])}  G:${fv(values[1])}  R:${fv(values[2])}`;
        }
        if (values.length === 4) {
            info += `  A:${fv(values[3])}`;
        }
        pixelBar.textContent = info;
        tooltip.textContent = info;
        tooltip.style.display = 'block';
        tooltip.style.left = `${event.clientX + 14}px`;
        tooltip.style.top = `${event.clientY - 28}px`;
    }

    function handleMouseDown(event: MouseEvent): boolean {
        if (!fileCanvas.loaded) { return false; }
        fileCanvas.dragging = true;
        fileCanvas.lx = event.clientX;
        fileCanvas.ly = event.clientY;
        event.preventDefault();
        return true;
    }

    function handlePan(event: MouseEvent): boolean {
        if (!fileCanvas.dragging) { return false; }
        fileCanvas.ox += event.clientX - fileCanvas.lx;
        fileCanvas.oy += event.clientY - fileCanvas.ly;
        fileCanvas.lx = event.clientX;
        fileCanvas.ly = event.clientY;
        if (deps.isLinkView()) {
            deps.saveLinkedView(fileCanvas.width, fileCanvas.height, { scale: fileCanvas.scale, ox: fileCanvas.ox, oy: fileCanvas.oy });
        }
        renderTransform();
        return true;
    }

    function handleMouseUp(): void {
        fileCanvas.dragging = false;
    }

    function handleWheel(event: WheelEvent): boolean {
        if (!fileCanvas.loaded) { return false; }
        event.preventDefault();
        const rect = previewPane.getBoundingClientRect();
        const px = event.clientX - rect.left;
        const py = event.clientY - rect.top;
        const ix = (px - fileCanvas.ox) / fileCanvas.scale;
        const iy = (py - fileCanvas.oy) / fileCanvas.scale;
        fileCanvas.scale = Math.max(0.01, Math.min(128, fileCanvas.scale * (event.deltaY < 0 ? 1.18 : 1 / 1.18)));
        fileCanvas.ox = px - ix * fileCanvas.scale;
        fileCanvas.oy = py - iy * fileCanvas.scale;
        if (deps.isLinkView()) {
            deps.saveLinkedView(fileCanvas.width, fileCanvas.height, { scale: fileCanvas.scale, ox: fileCanvas.ox, oy: fileCanvas.oy });
        }
        renderTransform();
        return true;
    }

    function clear(): void {
        fileCanvas.loaded = false;
        fileCanvas.activeId = null;
    }

    function prune(validIds: ReadonlySet<string>): void {
        for (const id of imageCache.keys()) {
            if (!validIds.has(id)) {
                imageCache.delete(id);
                imageRgbaCache.delete(id);
                decodedFileMeta.delete(id);
            }
        }
    }

    return {
        loadEncodedImage,
        drawPixelGridOverlay,
        renderTransform,
        fit,
        setActualSize,
        drawFileImageToCanvas,
        redrawActive,
        showFileImage,
        handleHover,
        handleWheel,
        handleMouseDown,
        handlePan,
        handleMouseUp,
        screenToImage: (sx: number, sy: number) => (fileCanvas.loaded && fileCanvas.scale > 0
            ? { x: (sx - fileCanvas.ox) / fileCanvas.scale, y: (sy - fileCanvas.oy) / fileCanvas.scale }
            : null),
        imageToScreen: (ix: number, iy: number) => ({
            x: fileCanvas.ox + ix * fileCanvas.scale,
            y: fileCanvas.oy + iy * fileCanvas.scale
        }),
        clear,
        prune,
        getDecodedMeta: (id: string) => decodedFileMeta.get(id),
        getRgba: (id: string) => imageRgbaCache.get(id),
        getViewState: (): ViewState | null => (fileCanvas.loaded
            ? { scale: fileCanvas.scale, ox: fileCanvas.ox, oy: fileCanvas.oy }
            : null),
        getActiveId: () => fileCanvas.activeId,
        isLoaded: () => fileCanvas.loaded,
        isDragging: () => fileCanvas.dragging
    };
}
