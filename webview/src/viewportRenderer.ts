import type { ImageVisualization } from '../../src/core/visualization';
import { computeHistogramFromRaw } from './histogram';
import {
    b64ToU8,
    binaryPixels,
    fillRgbaWithOptions,
    formatSampleValue,
    prepareHiDpiCanvas,
    sampleValue
} from './imageRenderer';
import type { DisplayImage, DisplayOptions, HistogramData, ViewChangeEvent, ViewState } from './types';

export interface TileDestination {
    x: number;
    y: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

export function alignedTileDestination(
    tile: { left: number; top: number; width: number; height: number },
    scale: number,
    ox: number,
    oy: number,
    dpr: number
): TileDestination {
    const ratio = Math.max(1, dpr || 1);
    const x = Math.round((ox + tile.left * scale) * ratio) / ratio;
    const y = Math.round((oy + tile.top * scale) * ratio) / ratio;
    const right = Math.round((ox + (tile.left + tile.width) * scale) * ratio) / ratio;
    const bottom = Math.round((oy + (tile.top + tile.height) * scale) * ratio) / ratio;
    return { x, y, right, bottom, width: right - x, height: bottom - y };
}

interface TileEntry {
    key: string;
    level: number;
    tileX: number;
    tileY: number;
    status: 'queued' | 'loading' | 'ready' | 'error';
    usedAt: number;
    requestedAt: number;
    priority: number;
    errorEpoch: number;
    width?: number;
    height?: number;
    canvas: HTMLCanvasElement | null;
    raw: Uint8Array | null;
}

interface PendingRegion {
    imageId: string;
    viewEpoch?: number;
    purpose?: 'overview' | 'hover';
    tileEntry?: TileEntry;
    callback?: (raw: Uint8Array, message: Extract<RegionMessage, { type: 'imageRegion' }>) => void;
}

export interface RegionRequest {
    x: number;
    y: number;
    width: number;
    height: number;
    stepX?: number;
    stepY?: number;
}

export type RegionMessage =
    | {
        type: 'imageRegion';
        requestId: string;
        imageId: string;
        width: number;
        height: number;
        pixelData?: unknown;
    }
    | {
        type: 'imageRegionError';
        requestId: string;
        imageId: string;
        message?: string;
    };

export interface ViewportRendererOptions {
    pane: HTMLElement;
    canvas: HTMLCanvasElement;
    pixelBar: HTMLElement;
    tooltip: HTMLElement;
    requestRegion?: (image: DisplayImage, region: RegionRequest) => string;
    onZoom?: (scale: number) => void;
    onViewChange?: (event: ViewChangeEvent) => void;
    onDataChange?: () => void;
    onDrawOverlay?: (ctx: CanvasRenderingContext2D, view: { scale: number; ox: number; oy: number; width: number; height: number; dpr: number }) => void;
}

function defaultRawBytes(image: Pick<ImageVisualization, 'isFile' | 'pixelData' | 'base64Data'>): Uint8Array | null {
    if (image.isFile) { return null; }
    if (image.pixelData instanceof ArrayBuffer) { return new Uint8Array(image.pixelData); }
    if (image.base64Data) { return b64ToU8(image.base64Data); }
    return null;
}

export function drawRawThumbnail(
    canvas: HTMLCanvasElement,
    image: Pick<ImageVisualization, 'width' | 'height' | 'channels' | 'dtype' | 'channelOrder' | 'isFile' | 'pixelData' | 'base64Data'>,
    getRaw: (img: Pick<ImageVisualization, 'isFile' | 'pixelData' | 'base64Data'>) => Uint8Array | null = defaultRawBytes
): void {
    if (!image.base64Data && !image.pixelData) {
        canvas.width = 64;
        canvas.height = 48;
        const ctx = canvas.getContext('2d');
        if (ctx) {
            ctx.fillStyle = '#555';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        return;
    }
    const raw = getRaw(image);
    if (!raw) { return; }
    const ratio = Math.min(1, 64 / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * ratio));
    const height = Math.max(1, Math.round(image.height * ratio));
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }
    const pixels = ctx.createImageData(width, height);
    for (let y = 0; y < height; y++) {
        const sourceY = Math.min(image.height - 1, Math.floor((y + 0.5) / ratio));
        for (let x = 0; x < width; x++) {
            const sourceX = Math.min(image.width - 1, Math.floor((x + 0.5) / ratio));
            const sourceIndex = (sourceY * image.width + sourceX) * image.channels;
            const targetIndex = (y * width + x) * 4;
            const values: number[] = [];
            for (let channel = 0; channel < image.channels; channel++) {
                values.push(sampleValue(raw, sourceIndex + channel, image.dtype));
            }
            const display = (value: number) => (image.dtype === 'uint16' ? Math.round(value / 257) : value);
            const order = image.channelOrder || 'rgb';
            if (image.channels === 1) {
                pixels.data[targetIndex] = pixels.data[targetIndex + 1] = pixels.data[targetIndex + 2] = display(values[0]);
            } else if (image.channels === 2) {
                pixels.data[targetIndex] = display(values[0]);
                pixels.data[targetIndex + 1] = display(values[1]);
                pixels.data[targetIndex + 2] = 0;
            } else if (order === 'rgb' || order === 'rgba') {
                pixels.data[targetIndex] = display(values[0]);
                pixels.data[targetIndex + 1] = display(values[1]);
                pixels.data[targetIndex + 2] = display(values[2]);
            } else {
                pixels.data[targetIndex] = display(values[2]);
                pixels.data[targetIndex + 1] = display(values[1]);
                pixels.data[targetIndex + 2] = display(values[0]);
            }
            pixels.data[targetIndex + 3] = image.channels === 4 ? display(values[3]) : 255;
        }
    }
    ctx.putImageData(pixels, 0, 0);
}

export function createViewportRenderer(
    options: ViewportRendererOptions,
    rawResolver: (img: DisplayImage) => Uint8Array | null = defaultRawBytes
) {
    const { pane, canvas, pixelBar, tooltip } = options;
    const TILE_SIZE = 256;
    const MAX_TILES = 72;
    const MAX_PENDING_TILES = 4;
    const MIN_VISIBLE_PX = 48;

    const state: {
        image: DisplayImage | null;
        raw: Uint8Array | null;
        overview: HTMLCanvasElement | null;
        loaded: boolean;
        scale: number;
        ox: number;
        oy: number;
        dragging: boolean;
        lx: number;
        ly: number;
        frame: number;
        tiles: Map<string, TileEntry>;
        tileQueue: TileEntry[];
        visibleKeys: Set<string>;
        pending: Map<string, PendingRegion>;
        overviewPending: boolean;
        queueFrame: number;
        queueBusy: boolean;
        renderSerial: number;
        viewEpoch: number;
        frameSnapshot: { canvas: HTMLCanvasElement; width: number; height: number; ox: number; oy: number; scale: number } | null;
        frameBuffer: HTMLCanvasElement | null;
        frameBufferContext: CanvasRenderingContext2D | null;
        hasRenderedFrame: boolean;
        hoverPendingKey: string;
        hoverKey: string;
        hoverX: number;
        hoverY: number;
        heatmap: boolean;
        displayOptions: DisplayOptions;
        histogramData: HistogramData | null;
    } = {
        image: null,
        raw: null,
        overview: null,
        loaded: false,
        scale: 1,
        ox: 0,
        oy: 0,
        dragging: false,
        lx: 0,
        ly: 0,
        frame: 0,
        tiles: new Map(),
        tileQueue: [],
        visibleKeys: new Set(),
        pending: new Map(),
        overviewPending: false,
        queueFrame: 0,
        queueBusy: false,
        renderSerial: 0,
        viewEpoch: 0,
        frameSnapshot: null,
        frameBuffer: null,
        frameBufferContext: null,
        hasRenderedFrame: false,
        hoverPendingKey: '',
        hoverKey: '',
        hoverX: 0,
        hoverY: 0,
        heatmap: false,
        displayOptions: {
            channelMode: 'all',
            colormap: 'none',
            channelOrderOverride: 'auto',
            autoContrast: false,
            clipHighlight: false,
            valueFormat: 'dec'
        },
        histogramData: null
    };

    if (typeof document !== 'undefined') {
        state.frameBuffer = document.createElement('canvas');
        state.frameBufferContext = state.frameBuffer.getContext('2d');
    }

    function isActive(image: DisplayImage | null | undefined): boolean {
        return Boolean(image && state.image && image.id === state.image.id &&
            (!image.isFile || image.displayMode === 'raw'));
    }

    function size() {
        return { width: pane.clientWidth || 400, height: pane.clientHeight || 300 };
    }

    function resizeCanvas() {
        const viewport = size();
        const prepared = prepareHiDpiCanvas(canvas, viewport.width, viewport.height);
        if (state.frameBuffer && (state.frameBuffer.width !== viewport.width || state.frameBuffer.height !== viewport.height)) {
            state.frameBuffer.width = viewport.width;
            state.frameBuffer.height = viewport.height;
            state.frameSnapshot = null;
            state.hasRenderedFrame = false;
        }
        return { width: viewport.width, height: viewport.height, context: prepared.context, dpr: prepared.dpr };
    }

    function drawTileEntry(
        ctx: CanvasRenderingContext2D,
        entry: TileEntry,
        targetLevel: number,
        tileX: number,
        tileY: number,
        drawWidth: number,
        drawHeight: number,
        dpr: number
    ): void {
        const targetScale = 2 ** targetLevel;
        const targetWorldSize = TILE_SIZE * targetScale;
        const targetX = tileX * targetWorldSize;
        const targetY = tileY * targetWorldSize;
        const targetWidth = drawWidth * targetScale;
        const targetHeight = drawHeight * targetScale;
        const ratio = Math.max(1, dpr || 1);
        const left = Math.round((state.ox + targetX * state.scale) * ratio) / ratio;
        const top = Math.round((state.oy + targetY * state.scale) * ratio) / ratio;
        const right = Math.round((state.ox + (targetX + targetWidth) * state.scale) * ratio) / ratio;
        const bottom = Math.round((state.oy + (targetY + targetHeight) * state.scale) * ratio) / ratio;
        const destinationWidth = right - left;
        const destinationHeight = bottom - top;
        if (destinationWidth <= 0 || destinationHeight <= 0 || !entry.canvas) { return; }
        if (entry.level === targetLevel) {
            ctx.drawImage(entry.canvas, 0, 0, entry.width || drawWidth, entry.height || drawHeight,
                left, top, destinationWidth, destinationHeight);
            return;
        }

        const sourceWorldSize = TILE_SIZE * (2 ** entry.level);
        const sourceX = entry.tileX * sourceWorldSize;
        const sourceY = entry.tileY * sourceWorldSize;
        const sx = ((targetX - sourceX) / sourceWorldSize) * TILE_SIZE;
        const sy = ((targetY - sourceY) / sourceWorldSize) * TILE_SIZE;
        const sw = (targetWidth / sourceWorldSize) * TILE_SIZE;
        const sh = (targetHeight / sourceWorldSize) * TILE_SIZE;
        ctx.drawImage(entry.canvas, sx, sy, sw, sh, left, top, destinationWidth, destinationHeight);
    }

    function drawOverview(ctx: CanvasRenderingContext2D): boolean {
        if (!state.overview || !state.image) { return false; }
        const previousSmoothing = ctx.imageSmoothingEnabled;
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(state.overview, state.ox, state.oy, state.image.width * state.scale, state.image.height * state.scale);
        ctx.imageSmoothingEnabled = previousSmoothing;
        return true;
    }

    function drawFrameSnapshot(ctx: CanvasRenderingContext2D): boolean {
        const snapshot = state.frameSnapshot;
        if (!snapshot || !snapshot.canvas.width || !snapshot.scale) { return false; }
        const ratio = state.scale / snapshot.scale;
        ctx.save();
        ctx.translate(state.ox - snapshot.ox * ratio, state.oy - snapshot.oy * ratio);
        ctx.scale(ratio, ratio);
        const previousSmoothing = ctx.imageSmoothingEnabled;
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(snapshot.canvas, 0, 0, snapshot.width, snapshot.height);
        ctx.imageSmoothingEnabled = previousSmoothing;
        ctx.restore();
        return true;
    }

    function captureFrameSnapshot(width: number, height: number): void {
        if (!state.hasRenderedFrame || !state.frameBuffer || !state.frameBufferContext ||
            !width || !height || !canvas.width || !canvas.height) {
            return;
        }
        state.frameBufferContext.setTransform(1, 0, 0, 1, 0, 0);
        state.frameBufferContext.clearRect(0, 0, width, height);
        state.frameBufferContext.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, width, height);
        state.frameSnapshot = {
            canvas: state.frameBuffer,
            width,
            height,
            ox: state.ox,
            oy: state.oy,
            scale: state.scale
        };
    }

    function beginViewChange(): void {
        if (!state.frameSnapshot && state.hasRenderedFrame) {
            const viewport = size();
            captureFrameSnapshot(viewport.width, viewport.height);
        }
        state.viewEpoch++;
        state.renderSerial++;
    }

    function clampPan(): void {
        if (!state.image) { return; }
        const viewport = size();
        const imageWidth = state.image.width * state.scale;
        const imageHeight = state.image.height * state.scale;
        const visibleWidth = Math.min(MIN_VISIBLE_PX, imageWidth);
        const visibleHeight = Math.min(MIN_VISIBLE_PX, imageHeight);
        state.ox = Math.min(viewport.width - visibleWidth, Math.max(visibleWidth - imageWidth, state.ox));
        state.oy = Math.min(viewport.height - visibleHeight, Math.max(visibleHeight - imageHeight, state.oy));
    }

    function getViewState(): ViewState | null {
        if (!state.image || !state.loaded) { return null; }
        return { scale: state.scale, ox: state.ox, oy: state.oy };
    }

    function notifyViewChange(): void {
        const view = getViewState();
        if (!view || !state.image) { return; }
        options.onZoom?.(view.scale);
        options.onViewChange?.({
            imageId: state.image.id,
            width: state.image.width,
            height: state.image.height,
            scale: view.scale,
            ox: view.ox,
            oy: view.oy
        });
    }

    function setViewState(view: ViewState | null | undefined): boolean {
        if (!state.image || !view || !Number.isFinite(view.scale) || view.scale <= 0 ||
            !Number.isFinite(view.ox) || !Number.isFinite(view.oy)) {
            return false;
        }
        const nextScale = Math.min(128, view.scale);
        const changed = state.scale !== nextScale || state.ox !== view.ox || state.oy !== view.oy;
        if (changed) { beginViewChange(); }
        state.scale = nextScale;
        state.ox = view.ox;
        state.oy = view.oy;
        clampPan();
        notifyViewChange();
        scheduleDraw();
        return true;
    }

    function fit(): void {
        if (!state.image) { return; }
        const viewport = size();
        const nextScale = Math.min(viewport.width / state.image.width, viewport.height / state.image.height);
        const nextOx = (viewport.width - state.image.width * nextScale) / 2;
        const nextOy = (viewport.height - state.image.height * nextScale) / 2;
        if (state.scale !== nextScale || state.ox !== nextOx || state.oy !== nextOy) { beginViewChange(); }
        state.scale = nextScale;
        state.ox = nextOx;
        state.oy = nextOy;
        clampPan();
        notifyViewChange();
        scheduleDraw();
    }

    function canvasFromPacked(raw: Uint8Array, width: number, height: number): HTMLCanvasElement {
        const output = document.createElement('canvas');
        output.width = width;
        output.height = height;
        const ctx = output.getContext('2d');
        if (!ctx || !state.image) { return output; }
        const pixels = ctx.createImageData(width, height);
        const activeOpts: DisplayOptions = {
            ...state.displayOptions,
            colormap: state.displayOptions.colormap !== 'none'
                ? state.displayOptions.colormap
                : (state.heatmap ? 'jet' : 'none')
        };
        fillRgbaWithOptions(pixels.data, raw, state.image.channels, state.image.channelOrder, state.image.dtype, activeOpts);
        ctx.putImageData(pixels, 0, 0);
        return output;
    }

    function requestRegion(region: RegionRequest, callback: (raw: Uint8Array, message: Extract<RegionMessage, { type: 'imageRegion' }>) => void, purpose: 'overview' | 'hover'): void {
        if (!state.image || !options.requestRegion) { return; }
        const requestId = options.requestRegion(state.image, region);
        if (requestId) {
            state.pending.set(requestId, { imageId: state.image.id, callback, purpose });
        }
    }

    function requestOverview(): void {
        if (!state.image || state.raw || state.overview || state.overviewPending) { return; }
        const step = Math.max(1, Math.ceil(Math.max(state.image.width, state.image.height) / 1024));
        const width = Math.ceil(state.image.width / step);
        const height = Math.ceil(state.image.height / step);
        state.overviewPending = true;
        requestRegion({ x: 0, y: 0, width, height, stepX: step, stepY: step }, (raw, message) => {
            state.overviewPending = false;
            if (!state.image) { return; }
            state.overview = canvasFromPacked(raw, message.width, message.height);
            state.histogramData = computeHistogramFromRaw(
                raw,
                message.width * message.height,
                state.image.channels,
                state.image.dtype,
                state.image.channelOrder
            );
            scheduleDraw();
            options.onDataChange?.();
        }, 'overview');
    }

    function tileKey(level: number, tileX: number, tileY: number): string {
        return `${level}:${tileX}:${tileY}`;
    }

    function cacheTile(entry: TileEntry, raw: Uint8Array, width: number, height: number): TileEntry {
        entry.canvas = canvasFromPacked(raw, width, height);
        entry.raw = raw;
        entry.width = width;
        entry.height = height;
        entry.status = 'ready';
        entry.usedAt = Date.now();
        if (state.tiles.size > MAX_TILES) {
            let oldestKey: string | null = null;
            let oldestTime = Infinity;
            for (const [candidateKey, candidate] of state.tiles) {
                if (candidate.status === 'ready' && !state.visibleKeys.has(candidate.key) && candidate.usedAt < oldestTime) {
                    oldestKey = candidateKey;
                    oldestTime = candidate.usedAt;
                }
            }
            if (oldestKey) { state.tiles.delete(oldestKey); }
        }
        return entry;
    }

    function makeRawTile(tileX: number, tileY: number): TileEntry | null {
        if (!state.image || !state.raw) { return null; }
        const left = tileX * TILE_SIZE;
        const top = tileY * TILE_SIZE;
        const width = Math.min(TILE_SIZE, state.image.width - left);
        const height = Math.min(TILE_SIZE, state.image.height - top);
        const key = tileKey(0, tileX, tileY);
        const existing = state.tiles.get(key);
        if (existing?.status === 'ready') {
            existing.usedAt = Date.now();
            return existing;
        }
        const bytesPerSample = state.image.dtype === 'uint16' ? 2 : 1;
        const raw = new Uint8Array(width * height * state.image.channels * bytesPerSample);
        const rowBytes = width * state.image.channels * bytesPerSample;
        for (let y = 0; y < height; y++) {
            const sourceStart = ((top + y) * state.image.width + left) * state.image.channels * bytesPerSample;
            raw.set(state.raw.subarray(sourceStart, sourceStart + rowBytes), y * rowBytes);
        }
        const entry: TileEntry = existing ?? {
            key,
            level: 0,
            tileX,
            tileY,
            status: 'queued',
            usedAt: Date.now(),
            requestedAt: state.renderSerial,
            priority: 0,
            errorEpoch: -1,
            canvas: null,
            raw: null
        };
        state.tiles.set(key, entry);
        return cacheTile(entry, raw, width, height);
    }

    function scheduleTileWork(): void {
        if (state.queueFrame) { return; }
        state.queueFrame = requestAnimationFrame(processTileWork);
    }

    function requestTile(level: number, tileX: number, tileY: number, priority = Number.POSITIVE_INFINITY): TileEntry | null {
        if (!state.image) { return null; }
        const key = tileKey(level, tileX, tileY);
        const existing = state.tiles.get(key);
        if (existing) {
            existing.usedAt = Date.now();
            if (existing.status === 'error' && existing.errorEpoch !== state.viewEpoch) {
                existing.status = 'queued';
                existing.requestedAt = state.renderSerial;
                existing.priority = priority;
                state.tileQueue.push(existing);
                scheduleTileWork();
            } else if (existing.status === 'queued') {
                existing.requestedAt = state.renderSerial;
                existing.priority = Math.min(existing.priority, priority);
            }
            return existing;
        }
        const scale = 2 ** level;
        const left = tileX * TILE_SIZE * scale;
        const top = tileY * TILE_SIZE * scale;
        if (left >= state.image.width || top >= state.image.height) { return null; }
        const entry: TileEntry = {
            key,
            level,
            tileX,
            tileY,
            status: 'queued',
            usedAt: Date.now(),
            requestedAt: state.renderSerial,
            priority,
            errorEpoch: -1,
            canvas: null,
            raw: null
        };
        state.tiles.set(key, entry);
        state.tileQueue.push(entry);
        scheduleTileWork();
        return entry;
    }

    function processTileWork(): void {
        state.queueFrame = 0;
        if (state.queueBusy || !state.image || !options.requestRegion) { return; }
        state.queueBusy = true;
        state.tileQueue.sort((a, b) => a.priority - b.priority || b.requestedAt - a.requestedAt);
        let pendingTiles = Array.from(state.pending.values()).filter(item => item.tileEntry).length;
        while (state.tileQueue.length && pendingTiles < MAX_PENDING_TILES) {
            const entry = state.tileQueue.shift();
            if (!entry || entry.status !== 'queued' || state.tiles.get(entry.key) !== entry) { continue; }
            if (!state.visibleKeys.has(entry.key)) {
                state.tiles.delete(entry.key);
                continue;
            }
            const scale = 2 ** entry.level;
            const left = entry.tileX * TILE_SIZE * scale;
            const top = entry.tileY * TILE_SIZE * scale;
            const width = Math.min(TILE_SIZE, Math.ceil((state.image.width - left) / scale));
            const height = Math.min(TILE_SIZE, Math.ceil((state.image.height - top) / scale));
            const requestId = options.requestRegion(state.image, { x: left, y: top, width, height, stepX: scale, stepY: scale });
            if (!requestId) {
                entry.status = 'error';
                entry.errorEpoch = state.viewEpoch;
                continue;
            }
            entry.status = 'loading';
            state.pending.set(requestId, { imageId: state.image.id, viewEpoch: state.viewEpoch, tileEntry: entry });
            pendingTiles++;
        }
        state.queueBusy = false;
        if (state.tileQueue.length && pendingTiles < MAX_PENDING_TILES) { scheduleTileWork(); }
    }

    function readSample(x: number, y: number, channel: number): number | null {
        if (!state.image) { return null; }
        if (state.raw) {
            return sampleValue(state.raw, (y * state.image.width + x) * state.image.channels + channel, state.image.dtype);
        }
        const tileX = Math.floor(x / TILE_SIZE);
        const tileY = Math.floor(y / TILE_SIZE);
        const tile = state.tiles.get(tileKey(0, tileX, tileY));
        if (!tile || tile.status !== 'ready' || !tile.raw || !tile.width || !tile.height) { return null; }
        const left = tileX * TILE_SIZE;
        const top = tileY * TILE_SIZE;
        if (x < left || y < top || x >= left + tile.width || y >= top + tile.height) { return null; }
        const pixelIndex = (y - top) * tile.width + (x - left);
        return sampleValue(tile.raw, pixelIndex * state.image.channels + channel, state.image.dtype);
    }

    function cachedFallbackTile(targetLevel: number, tileX: number, tileY: number): TileEntry | null {
        for (let level = targetLevel + 1; level <= 8; level++) {
            const divisor = 2 ** (level - targetLevel);
            const entry = state.tiles.get(tileKey(level, Math.floor(tileX / divisor), Math.floor(tileY / divisor)));
            if (entry?.status === 'ready') { return entry; }
        }
        return null;
    }

    function canRequestFallbackTile(): boolean {
        return !state.image?.dataSource?.memoryReference;
    }

    function makeOverviewFromRaw(): HTMLCanvasElement | null {
        if (!state.image || !state.raw) { return null; }
        const ratio = Math.min(1, 1024 / Math.max(state.image.width, state.image.height));
        const width = Math.max(1, Math.round(state.image.width * ratio));
        const height = Math.max(1, Math.round(state.image.height * ratio));
        const output = document.createElement('canvas');
        output.width = width;
        output.height = height;
        const ctx = output.getContext('2d');
        if (!ctx) { return output; }
        const pixels = ctx.createImageData(width, height);
        const bytesPerSample = state.image.dtype === 'uint16' ? 2 : 1;
        const ch = state.image.channels;
        const sampled = new Uint8Array(width * height * ch * bytesPerSample);
        for (let y = 0; y < height; y++) {
            const sourceY = Math.min(state.image.height - 1, Math.floor((y + 0.5) / ratio));
            for (let x = 0; x < width; x++) {
                const sourceX = Math.min(state.image.width - 1, Math.floor((x + 0.5) / ratio));
                const srcOff = (sourceY * state.image.width + sourceX) * ch * bytesPerSample;
                const dstOff = (y * width + x) * ch * bytesPerSample;
                sampled.set(state.raw.subarray(srcOff, srcOff + ch * bytesPerSample), dstOff);
            }
        }
        const activeOpts: DisplayOptions = {
            ...state.displayOptions,
            colormap: state.displayOptions.colormap !== 'none'
                ? state.displayOptions.colormap
                : (state.heatmap ? 'jet' : 'none')
        };
        fillRgbaWithOptions(pixels.data, sampled, ch, state.image.channelOrder, state.image.dtype, activeOpts);
        ctx.putImageData(pixels, 0, 0);
        state.histogramData = computeHistogramFromRaw(
            state.raw,
            state.image.width * state.image.height,
            state.image.channels,
            state.image.dtype,
            state.image.channelOrder
        );
        return output;
    }

    function visibleRect() {
        const viewport = size();
        const iw = state.image?.width ?? 0;
        const ih = state.image?.height ?? 0;
        return {
            x0: Math.max(0, Math.floor(-state.ox / state.scale)),
            y0: Math.max(0, Math.floor(-state.oy / state.scale)),
            x1: Math.min(iw, Math.ceil((viewport.width - state.ox) / state.scale)),
            y1: Math.min(ih, Math.ceil((viewport.height - state.oy) / state.scale))
        };
    }

    function drawGrid(ctx: CanvasRenderingContext2D, rect: { x0: number; y0: number; x1: number; y1: number }): void {
        if (!state.image || state.scale < 10) { return; }
        ctx.beginPath();
        for (let x = rect.x0; x <= rect.x1; x++) {
            const screenX = Math.round(state.ox + x * state.scale) + 0.5;
            ctx.moveTo(screenX, state.oy + rect.y0 * state.scale);
            ctx.lineTo(screenX, state.oy + rect.y1 * state.scale);
        }
        for (let y = rect.y0; y <= rect.y1; y++) {
            const screenY = Math.round(state.oy + y * state.scale) + 0.5;
            ctx.moveTo(state.ox + rect.x0 * state.scale, screenY);
            ctx.lineTo(state.ox + rect.x1 * state.scale, screenY);
        }
        ctx.strokeStyle = 'rgba(232,232,232,0.58)';
        ctx.lineWidth = 1;
        ctx.stroke();

        const fontSize = Math.max(9, Math.min(12, Math.floor(state.scale / 5)));
        const lineHeight = fontSize + 1;
        const valueCount = Math.max(1, Math.min(4, state.image.channels || 3));
        const labelHeight = valueCount * lineHeight + 4;
        if (state.scale < Math.max(42, labelHeight + 6)) { return; }
        ctx.font = `${fontSize}px Consolas, "Courier New", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const labelWidth = Math.ceil(ctx.measureText(state.image.dtype === 'uint16' ? '65535' : '255').width) + 8;
        for (let y = rect.y0; y < rect.y1; y++) {
            for (let x = rect.x0; x < rect.x1; x++) {
                const values: number[] = [];
                let complete = true;
                for (let channel = 0; channel < state.image.channels; channel++) {
                    const value = readSample(x, y, channel);
                    if (value === null) { complete = false; } else { values.push(value); }
                }
                if (!complete) { continue; }
                const sx = Math.round(state.ox + x * state.scale);
                const sy = Math.round(state.oy + y * state.scale);
                const sw = Math.round(state.ox + (x + 1) * state.scale) - sx;
                const sh = Math.round(state.oy + (y + 1) * state.scale) - sy;
                if (labelWidth + 6 > sw || labelHeight + 6 > sh) { continue; }
                const labelX = Math.round(sx + (sw - labelWidth) / 2);
                const labelY = Math.round(sy + (sh - labelHeight) / 2);
                ctx.fillStyle = 'rgba(238,238,238,0.72)';
                ctx.fillRect(labelX, labelY, labelWidth, labelHeight);
                ctx.strokeStyle = 'rgba(20,20,20,0.32)';
                ctx.strokeRect(labelX + 0.5, labelY + 0.5, labelWidth - 1, labelHeight - 1);
                ctx.fillStyle = 'rgba(12,12,12,0.96)';
                for (let index = 0; index < values.length; index++) {
                    ctx.fillText(String(values[index]), labelX + labelWidth / 2, labelY + 2 + lineHeight * (index + 0.5));
                }
            }
        }
    }

    function draw(): void {
        state.frame = 0;
        if (!state.image || !state.loaded) { return; }
        const viewport = resizeCanvas();
        const ctx = viewport.context;
        ctx.clearRect(0, 0, viewport.width, viewport.height);
        if (state.scale < 1) {
            if (state.overview) {
                drawOverview(ctx);
            } else {
                drawFrameSnapshot(ctx);
                requestOverview();
            }
            options.onDrawOverlay?.(ctx, { scale: state.scale, ox: state.ox, oy: state.oy, width: viewport.width, height: viewport.height, dpr: viewport.dpr });
            state.hasRenderedFrame = true;
            state.frameSnapshot = null;
            return;
        }

        drawOverview(ctx);
        drawFrameSnapshot(ctx);

        const rect = visibleRect();
        const tx0 = Math.floor(rect.x0 / TILE_SIZE);
        const ty0 = Math.floor(rect.y0 / TILE_SIZE);
        const tx1 = Math.floor(Math.max(rect.x0, rect.x1 - 1) / TILE_SIZE);
        const ty1 = Math.floor(Math.max(rect.y0, rect.y1 - 1) / TILE_SIZE);
        const centerX = (tx0 + tx1) / 2;
        const centerY = (ty0 + ty1) / 2;
        state.visibleKeys.clear();
        const targets: Array<{ tileX: number; tileY: number; drawWidth: number; drawHeight: number; distance: number }> = [];
        for (let tileY = ty0; tileY <= ty1; tileY++) {
            for (let tileX = tx0; tileX <= tx1; tileX++) {
                const left = tileX * TILE_SIZE;
                const top = tileY * TILE_SIZE;
                const drawWidth = Math.min(TILE_SIZE, state.image.width - left);
                const drawHeight = Math.min(TILE_SIZE, state.image.height - top);
                if (drawWidth <= 0 || drawHeight <= 0) { continue; }
                const exactKey = tileKey(0, tileX, tileY);
                state.visibleKeys.add(exactKey);
                targets.push({ tileX, tileY, drawWidth, drawHeight, distance: (tileX - centerX) ** 2 + (tileY - centerY) ** 2 });
            }
        }

        ctx.imageSmoothingEnabled = false;
        for (const target of targets) {
            let tile: TileEntry | null = null;
            if (state.raw) {
                tile = makeRawTile(target.tileX, target.tileY);
            } else {
                tile = state.tiles.get(tileKey(0, target.tileX, target.tileY)) ?? null;
                if (tile?.status !== 'ready') {
                    tile = cachedFallbackTile(0, target.tileX, target.tileY);
                }
            }
            if (tile?.status === 'ready') {
                tile.usedAt = Date.now();
                if (tile.level !== 0) { state.visibleKeys.add(tile.key); }
                drawTileEntry(ctx, tile, 0, target.tileX, target.tileY, target.drawWidth, target.drawHeight, viewport.dpr);
            }
            if (!state.raw) {
                const exact = requestTile(0, target.tileX, target.tileY, target.distance + 0.5);
                if (exact) { state.visibleKeys.add(exact.key); }
                if (!tile && canRequestFallbackTile()) {
                    const fallback = requestTile(1, Math.floor(target.tileX / 2), Math.floor(target.tileY / 2), target.distance);
                    if (fallback) { state.visibleKeys.add(fallback.key); }
                }
            }
        }
        drawGrid(ctx, rect);
        options.onDrawOverlay?.(ctx, { scale: state.scale, ox: state.ox, oy: state.oy, width: viewport.width, height: viewport.height, dpr: viewport.dpr });
        state.hasRenderedFrame = true;
        state.frameSnapshot = null;
    }

    function scheduleDraw(): void {
        if (!state.frame) { state.frame = requestAnimationFrame(draw); }
    }

    function formatPixel(x: number, y: number, values: number[]): string {
        if (!state.image) { return ''; }
        const fmt = state.displayOptions.valueFormat;
        const fv = (v: number) => formatSampleValue(v, state.image!.dtype, fmt);
        const order = state.displayOptions.channelOrderOverride === 'bgr' || state.displayOptions.channelOrderOverride === 'rgb'
            ? state.displayOptions.channelOrderOverride
            : (state.image.channelOrder || 'rgb');
        let info = `(${x}, ${y})   `;
        if (state.image.channels === 1) { info += `val = ${fv(values[0])}`; }
        else if (state.image.channels === 2) { info += `C0:${fv(values[0])}  C1:${fv(values[1])}`; }
        else if (order === 'rgb' || order === 'rgba') { info += `R:${fv(values[0])}  G:${fv(values[1])}  B:${fv(values[2])}`; }
        else { info += `B:${fv(values[0])}  G:${fv(values[1])}  R:${fv(values[2])}`; }
        if (state.image.channels === 4) { info += `  A:${fv(values[3])}`; }
        return info;
    }

    function showHover(x: number, y: number, values: number[], event: { clientX: number; clientY: number }): void {
        const info = formatPixel(x, y, values);
        pixelBar.textContent = info;
        tooltip.textContent = info;
        tooltip.style.display = 'block';
        tooltip.style.left = `${event.clientX + 14}px`;
        tooltip.style.top = `${event.clientY - 28}px`;
    }

    function rebuildAfterDisplayChange(): void {
        if (!state.image) { return; }
        beginViewChange();
        state.tileQueue.length = 0;
        state.pending.clear();
        state.tiles.clear();
        state.overview = state.raw ? makeOverviewFromRaw() : null;
        if (!state.raw) {
            state.overviewPending = false;
            requestOverview();
        }
        scheduleDraw();
    }

    function setImage(image: DisplayImage, initialView?: ViewState | null): void {
        clear();
        state.image = image;
        state.raw = image.pixelData || image.base64Data ? rawResolver(image) : null;
        state.overview = state.raw ? makeOverviewFromRaw() : null;
        state.loaded = true;
        if (!setViewState(initialView)) { fit(); }
        if (!state.raw) { requestOverview(); }
        options.onDataChange?.();
    }

    function setHeatmap(enabled: boolean): void {
        const next = Boolean(enabled);
        const nextColormap = next ? 'jet' : 'none';
        if (state.heatmap === next && state.displayOptions.colormap === nextColormap) { return; }
        state.heatmap = next;
        state.displayOptions.colormap = nextColormap;
        rebuildAfterDisplayChange();
    }

    function setDisplayOptions(partial: Partial<DisplayOptions>): void {
        const next: DisplayOptions = { ...state.displayOptions, ...partial };
        const changed = next.channelMode !== state.displayOptions.channelMode ||
            next.colormap !== state.displayOptions.colormap ||
            next.channelOrderOverride !== state.displayOptions.channelOrderOverride ||
            next.autoContrast !== state.displayOptions.autoContrast ||
            next.clipHighlight !== state.displayOptions.clipHighlight ||
            next.valueFormat !== state.displayOptions.valueFormat;
        state.displayOptions = next;
        state.heatmap = next.colormap === 'jet';
        if (changed) { rebuildAfterDisplayChange(); }
    }

    function setActualSize(): void {
        if (!state.image) { return; }
        const viewport = size();
        beginViewChange();
        state.scale = 1;
        state.ox = (viewport.width - state.image.width) * 0.5;
        state.oy = (viewport.height - state.image.height) * 0.5;
        clampPan();
        notifyViewChange();
        scheduleDraw();
    }

    function clear(): void {
        if (state.frame) { cancelAnimationFrame(state.frame); }
        if (state.queueFrame) { cancelAnimationFrame(state.queueFrame); }
        state.frame = 0;
        state.image = null;
        state.raw = null;
        state.overview = null;
        state.loaded = false;
        state.histogramData = null;
        state.tiles.clear();
        state.tileQueue.length = 0;
        state.visibleKeys.clear();
        state.pending.clear();
        state.queueFrame = 0;
        state.queueBusy = false;
        state.viewEpoch++;
        state.renderSerial++;
        state.frameSnapshot = null;
        state.hasRenderedFrame = false;
        state.dragging = false;
        state.hoverKey = '';
        state.overviewPending = false;
        state.hoverPendingKey = '';
        pixelBar.textContent = '';
        tooltip.style.display = 'none';
    }

    function handleRegionMessage(message: RegionMessage): void {
        const pending = state.pending.get(message.requestId);
        if (!pending || !state.image || pending.imageId !== state.image.id || message.imageId !== state.image.id) { return; }
        state.pending.delete(message.requestId);
        const fail = (errorMessage?: string): void => {
            if (pending.purpose === 'overview') { state.overviewPending = false; }
            if (pending.purpose === 'hover') { state.hoverPendingKey = ''; }
            if (pending.tileEntry) {
                pending.tileEntry.status = 'error';
                pending.tileEntry.errorEpoch = pending.viewEpoch ?? state.viewEpoch;
                scheduleDraw();
                scheduleTileWork();
            }
            if (pending.purpose === 'hover') { pixelBar.textContent = errorMessage || 'Failed to load image data.'; }
        };
        if (message.type === 'imageRegionError') {
            fail(message.message);
            return;
        }
        const raw = binaryPixels(message);
        if (!raw) {
            fail();
            return;
        }
        if (pending.tileEntry) {
            const entry = pending.tileEntry;
            if (state.tiles.get(entry.key) !== entry) { return; }
            cacheTile(entry, raw, message.width, message.height);
            scheduleTileWork();
            scheduleDraw();
            return;
        }
        pending.callback?.(raw, message);
    }

    function point(event: { clientX: number; clientY: number }) {
        const rect = pane.getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    function handleWheel(event: { clientX: number; clientY: number; deltaY: number; preventDefault: () => void }): boolean {
        if (!state.loaded) { return false; }
        event.preventDefault();
        const p = point(event);
        const ix = (p.x - state.ox) / state.scale;
        const iy = (p.y - state.oy) / state.scale;
        beginViewChange();
        state.scale = Math.max(0.01, Math.min(128, state.scale * (event.deltaY < 0 ? 1.18 : 1 / 1.18)));
        state.ox = p.x - ix * state.scale;
        state.oy = p.y - iy * state.scale;
        clampPan();
        notifyViewChange();
        scheduleDraw();
        return true;
    }

    function handleMouseDown(event: { button: number; clientX: number; clientY: number; preventDefault: () => void }): boolean {
        if (event.button !== 0 || !state.loaded) { return false; }
        state.dragging = true;
        state.lx = event.clientX;
        state.ly = event.clientY;
        event.preventDefault();
        return true;
    }

    function handlePan(event: { clientX: number; clientY: number }): boolean {
        if (!state.dragging) { return false; }
        beginViewChange();
        state.ox += event.clientX - state.lx;
        state.oy += event.clientY - state.ly;
        state.lx = event.clientX;
        state.ly = event.clientY;
        clampPan();
        notifyViewChange();
        scheduleDraw();
        return true;
    }

    function handleMouseUp(): void {
        state.dragging = false;
    }

    function handleHover(event: { clientX: number; clientY: number }): boolean {
        if (!state.loaded || !state.image) { return false; }
        const p = point(event);
        const x = Math.floor((p.x - state.ox) / state.scale);
        const y = Math.floor((p.y - state.oy) / state.scale);
        if (x < 0 || y < 0 || x >= state.image.width || y >= state.image.height) {
            pixelBar.textContent = '';
            tooltip.style.display = 'none';
            state.hoverKey = '';
            return true;
        }
        const key = `${state.image.id}:${x}:${y}`;
        state.hoverKey = key;
        state.hoverX = event.clientX;
        state.hoverY = event.clientY;
        const values: number[] = [];
        for (let channel = 0; channel < state.image.channels; channel++) {
            const value = readSample(x, y, channel);
            if (value === null) {
                pixelBar.textContent = `Loading (${x}, ${y})...`;
                if (state.hoverPendingKey === key) { return true; }
                state.hoverPendingKey = key;
                requestRegion({ x, y, width: 1, height: 1 }, (raw) => {
                    state.hoverPendingKey = '';
                    if (state.hoverKey !== key || !state.image) { return; }
                    const loadedValues: number[] = [];
                    for (let index = 0; index < state.image.channels; index++) {
                        loadedValues.push(sampleValue(raw, index, state.image.dtype));
                    }
                    showHover(x, y, loadedValues, { clientX: state.hoverX, clientY: state.hoverY });
                }, 'hover');
                return true;
            }
            values.push(value);
        }
        showHover(x, y, values, event);
        return true;
    }

    return {
        isActive,
        isDragging: () => state.dragging,
        getViewState,
        setViewState,
        setImage,
        clear,
        fit,
        setActualSize,
        getOverviewCanvas: () => state.overview,
        getRawBuffer: () => state.raw,
        screenToImage: (sx: number, sy: number) => (state.image && state.loaded ? { x: (sx - state.ox) / state.scale, y: (sy - state.oy) / state.scale } : null),
        imageToScreen: (ix: number, iy: number) => ({ x: state.ox + ix * state.scale, y: state.oy + iy * state.scale }),
        handleWheel,
        handleMouseDown,
        handlePan,
        handleMouseUp,
        handleHover,
        handleRegionMessage,
        setHeatmap,
        setDisplayOptions,
        getDisplayOptions: () => ({ ...state.displayOptions }),
        getHistogramBins: () => state.histogramData?.gray ?? null,
        getHistogramData: () => state.histogramData,
        redraw: () => scheduleDraw()
    };
}
