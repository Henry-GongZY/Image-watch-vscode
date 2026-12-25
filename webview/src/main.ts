import type {
    ChannelOrder,
    ImageVisualization,
    ScalarType,
    VisualizationItem
} from '../../src/core/visualization';
import type {
    DisplayMode,
    ExtensionToWebviewMessage,
    WebviewToExtensionMessage
} from '../../src/shared/webviewProtocol';
import { createEncodedCanvasView, drawFileThumbnail } from './encodedCanvasView';
import {
    buildHistogramView,
    computeHistogramFromRaw,
    computeHistogramFromRgba,
    drawHistogramCanvas
} from './histogram';
import { b64ToU8, binaryPixels, fillRgbaWithOptions } from './imageRenderer';
import { renderMeasureOverlay } from './measureOverlay';
import { createPlotRenderer, drawPlotThumbnail } from './plotRenderer';
import { createPointCloudRenderer, drawPointCloudThumbnail } from './pointCloudRenderer';
import { createSidebarController } from './sidebarController';
import {
    capPerImageMap,
    cloneDisplayOptions,
    DEFAULT_DISPLAY_OPTIONS,
    loadPersistedState,
    savePersistedState,
    serializePerImageOptions
} from './statePersistence';
import { createThumbnailLoader, drawPackedThumbnail } from './thumbnailLoader';
import type {
    ChannelMode,
    ChannelOrderOverride,
    ColormapName,
    DisplayImage,
    DisplayOptions,
    HistogramScale,
    HistogramView,
    MeasureDrag,
    MeasureTool,
    RangeMode,
    ToneCurve,
    ValueFormat,
    ViewState
} from './types';
import { createViewportRenderer, drawRawThumbnail } from './viewportRenderer';

function byId<T extends HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

function setDisplay(el: HTMLElement, mode: 'none' | 'block' | 'flex'): void {
    el.style.display = mode;
    el.hidden = mode === 'none';
}

interface EffectiveImageMeta {
    width: number;
    height: number;
    channels: number;
    dtype: ScalarType;
    channelOrder: ChannelOrder;
    isFile: boolean;
}

interface LazyMeasureBuffer {
    imageId: string;
    raw: Uint8Array;
    originX: number;
    originY: number;
    width: number;
    height: number;
    stepX: number;
    stepY: number;
}

interface PendingMeasureRequest {
    requestId: string;
    imageId: string;
    originX: number;
    originY: number;
    stepX: number;
    stepY: number;
}

const vscode = acquireVsCodeApi<WebviewToExtensionMessage>();

const sidebar = byId<HTMLDivElement>('sidebar');
const sidebarFilter = byId<HTMLInputElement>('sidebarFilter');
const imgList = byId<HTMLDivElement>('imgList');
const previewPane = byId<HTMLDivElement>('previewPane');
const previewEmpty = byId<HTMLDivElement>('previewEmpty');
const imgToolsBar = byId<HTMLDivElement>('imgToolsBar');
const imgChannelMode = byId<HTMLSelectElement>('imgChannelMode');
const imgColormap = byId<HTMLSelectElement>('imgColormap');
const imgRangeMode = byId<HTMLSelectElement>('imgRangeMode');
const imgRangeMin = byId<HTMLInputElement>('imgRangeMin');
const imgRangeMax = byId<HTMLInputElement>('imgRangeMax');
const imgToneCurve = byId<HTMLSelectElement>('imgToneCurve');
const imgGamma = byId<HTMLInputElement>('imgGamma');
const btnAutoContrast = byId<HTMLButtonElement>('btnAutoContrast');
const btnClipHighlight = byId<HTMLButtonElement>('btnClipHighlight');
const btnNanHighlight = byId<HTMLButtonElement>('btnNanHighlight');
const btnHistogram = byId<HTMLButtonElement>('btnHistogram');
const imgOrderOverride = byId<HTMLSelectElement>('imgOrderOverride');
const imgValueFmt = byId<HTMLSelectElement>('imgValueFmt');
const imgMeasureTool = byId<HTMLSelectElement>('imgMeasureTool');
const btnResetDisplay = byId<HTMLButtonElement>('btnResetDisplay');
const btnActualSize = byId<HTMLButtonElement>('btnActualSize');
const btnFit = byId<HTMLButtonElement>('btnFit');
const btnPin = byId<HTMLButtonElement>('btnPin');
const btnCopyImage = byId<HTMLButtonElement>('btnCopyImage');
const btnExport = byId<HTMLButtonElement>('btnExport');
const rawModeSwitch = byId<HTMLDivElement>('rawModeSwitch');
const modeSrgb = byId<HTMLButtonElement>('modeSrgb');
const modeRaw = byId<HTMLButtonElement>('modeRaw');
const canvasWrap = byId<HTMLDivElement>('canvasWrap');
const previewCv = byId<HTMLCanvasElement>('previewCv');
const viewportCv = byId<HTMLCanvasElement>('viewportCv');
const measureOverlayCv = byId<HTMLCanvasElement>('measureOverlayCv');
const pcCv = byId<HTMLCanvasElement>('pcCv');
const pcOverlayCv = byId<HTMLCanvasElement>('pcOverlayCv');
const pcControls = byId<HTMLDivElement>('pcControls');
const pcColorMode = byId<HTMLSelectElement>('pcColorMode');
const pcPointSize = byId<HTMLInputElement>('pcPointSize');
const pcViewXY = byId<HTMLButtonElement>('pcViewXY');
const pcViewXZ = byId<HTMLButtonElement>('pcViewXZ');
const pcViewYZ = byId<HTMLButtonElement>('pcViewYZ');
const pcGridBtn = byId<HTMLButtonElement>('pcGridBtn');
const pcOrthoBtn = byId<HTMLButtonElement>('pcOrthoBtn');
const pcBboxBtn = byId<HTMLButtonElement>('pcBboxBtn');
const pcRulerBtn = byId<HTMLButtonElement>('pcRulerBtn');
const pcResetBtn = byId<HTMLButtonElement>('pcResetBtn');
const pcPinBtn = byId<HTMLButtonElement>('pcPinBtn');
const pcExportBtn = byId<HTMLButtonElement>('pcExportBtn');
const plotCv = byId<HTMLCanvasElement>('plotCv');
const plotControls = byId<HTMLDivElement>('plotControls');
const plotStyleBtn = byId<HTMLButtonElement>('plotStyleBtn');
const plotResetBtn = byId<HTMLButtonElement>('plotResetBtn');
const plotPinBtn = byId<HTMLButtonElement>('plotPinBtn');
const plotExportBtn = byId<HTMLButtonElement>('plotExportBtn');
const pixelOverlayCv = byId<HTMLCanvasElement>('pixelOverlayCv');
const zoomLbl = byId<HTMLDivElement>('zoomLbl');
const histPanel = byId<HTMLDivElement>('histPanel');
const histCv = byId<HTMLCanvasElement>('histCv');
const histTotal = byId<HTMLSpanElement>('histTotal');
const histReadout = byId<HTMLDivElement>('histReadout');
const histLinear = byId<HTMLButtonElement>('histLinear');
const histLog = byId<HTMLButtonElement>('histLog');
const roiStatsBox = byId<HTMLDivElement>('roiStatsBox');
const roiStatsTitle = byId<HTMLSpanElement>('roiStatsTitle');
const roiStatsBody = byId<HTMLDivElement>('roiStatsBody');
const roiCopyBtn = byId<HTMLButtonElement>('roiCopyBtn');
const profileCv = byId<HTMLCanvasElement>('profileCv');
const pixelBar = byId<HTMLDivElement>('pixelBar');
const statusTxt = byId<HTMLSpanElement>('statusTxt');
const tooltip = byId<HTMLDivElement>('tooltip');
const contextMenu = byId<HTMLDivElement>('contextMenu');
const ctxLinkView = byId<HTMLDivElement>('ctxLinkView');
const ctxHistogram = byId<HTMLDivElement>('ctxHistogram');
const ctxHeatmap = byId<HTMLDivElement>('ctxHeatmap');
const ctxPin = byId<HTMLDivElement>('ctxPin');
const ctxCopyImage = byId<HTMLDivElement>('ctxCopyImage');
const ctxExportRendered = byId<HTMLDivElement>('ctxExportRendered');
const ctxExport = byId<HTMLDivElement>('ctxExport');
const tabLocals = byId<HTMLButtonElement>('tabLocals');
const tabWatch = byId<HTMLButtonElement>('tabWatch');
const watchInputArea = byId<HTMLDivElement>('watchInputArea');
const watchInp = byId<HTMLInputElement>('watchInp');
const watchSuggestions = byId<HTMLDataListElement>('watchSuggestions');
const watchAddBtn = byId<HTMLButtonElement>('watchAddBtn');
const resizeHandle = byId<HTMLDivElement>('resizeHandle');
const btnLoad = byId<HTMLButtonElement>('btnLoad');
const btnScan = byId<HTMLButtonElement>('btnScan');
const btnRefresh = byId<HTMLButtonElement>('btnRefresh');
const btnClear = byId<HTMLButtonElement>('btnClear');

let items: VisualizationItem[] = [];
let selectedId: string | null = null;
let currentTab: 'locals' | 'watch' = 'locals';
let requestCounter = 0;

const displayModes = new Map<string, DisplayMode>();
const rawBytesCache = new Map<string, { fingerprint?: string; bytes: Uint8Array }>();

const initialState = loadPersistedState(vscode);
let sidebarWidth = initialState.sidebarWidth ?? 260;
if (initialState.sidebarWidth) {
    sidebar.style.width = `${sidebarWidth}px`;
}
if (initialState.currentTab) {
    currentTab = initialState.currentTab;
    tabLocals.classList.toggle('active', currentTab === 'locals');
    tabWatch.classList.toggle('active', currentTab === 'watch');
    setDisplay(watchInputArea, currentTab === 'watch' ? 'block' : 'none');
}

let linkView = initialState.linkView ?? false;
const linkedViews = new Map<string, ViewState>();
let histogramEnabled = initialState.histogramEnabled ?? false;
let rgbHistogramEnabled = initialState.rgbHistogramEnabled ?? false;
let histScale: HistogramScale = initialState.histScale ?? 'linear';
let histogramView: HistogramView | null = null;
const perImageDisplayOptions = new Map<string, DisplayOptions>(
    initialState.perImageDisplayOptions ? Object.entries(initialState.perImageDisplayOptions) : []
);
const initialPointCloudOptions = initialState.pointCloudOptions ?? { showBounds: false, showGrid: true, ortho: false };

const displayOptions: DisplayOptions = initialState.displayOptions
    ? cloneDisplayOptions(initialState.displayOptions)
    : { ...DEFAULT_DISPLAY_OPTIONS };

let measureTool: MeasureTool = 'pan';
let measureDrag: MeasureDrag | null = null;
let measuring = false;
let lastMeasureText = '';
let lazyMeasureBuffer: LazyMeasureBuffer | null = null;
let pendingMeasureRequest: PendingMeasureRequest | null = null;
let lazyMeasureError = '';

function clearLazyMeasure(): void {
    lazyMeasureBuffer = null;
    pendingMeasureRequest = null;
    lazyMeasureError = '';
}

function getItemById(id: string | null): VisualizationItem | null {
    if (!id) { return null; }
    return items.find(item => item.id === id) ?? null;
}

function getSelectedItem(): VisualizationItem | null {
    return getItemById(selectedId);
}

function getDisplayMode(item: ImageVisualization): DisplayMode {
    if (!item.rawSource) { return 'srgb'; }
    return displayModes.get(item.id) ?? 'srgb';
}

function usesViewport(item: ImageVisualization): boolean {
    return !item.isFile || getDisplayMode(item) === 'raw';
}

function getEffectiveMeta(item: ImageVisualization): EffectiveImageMeta {
    const mode = getDisplayMode(item);
    if (item.rawSource && mode === 'raw') {
        return {
            width: item.rawSource.width,
            height: item.rawSource.height,
            channels: item.rawSource.channels,
            dtype: item.rawSource.dtype,
            channelOrder: item.rawSource.channelOrder,
            isFile: false
        };
    }
    if (item.isFile) {
        const decoded = encodedView.getDecodedMeta(item.id);
        if (decoded && decoded.width > 0 && decoded.height > 0) {
            return {
                width: decoded.width,
                height: decoded.height,
                channels: item.channels > 0 ? item.channels : decoded.channels,
                dtype: item.dtype,
                channelOrder: item.channelOrder !== 'unknown' ? item.channelOrder : decoded.channelOrder,
                isFile: true
            };
        }
    }
    return {
        width: item.width,
        height: item.height,
        channels: item.channels,
        dtype: item.dtype,
        channelOrder: item.channelOrder,
        isFile: item.isFile
    };
}

function isSelectedSingleChannel(): boolean {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return false; }
    return getEffectiveMeta(item).channels === 1;
}

function shouldShowHistogram(): boolean {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return false; }
    return rgbHistogramEnabled || (histogramEnabled && isSelectedSingleChannel());
}

function makeDisplayImage(item: ImageVisualization): DisplayImage {
    const mode = getDisplayMode(item);
    if (item.rawSource && mode === 'raw') {
        return {
            ...item,
            width: item.rawSource.width,
            height: item.rawSource.height,
            channels: item.rawSource.channels,
            dtype: item.rawSource.dtype,
            channelOrder: item.rawSource.channelOrder,
            encoding: 'dap',
            base64Data: undefined,
            pixelData: undefined,
            displayMode: 'raw'
        };
    }
    return { ...item, displayMode: mode };
}

function getRawBytesForImage(image: DisplayImage): Uint8Array | null {
    if (image.isFile) { return null; }
    if (image.pixelData instanceof ArrayBuffer) { return new Uint8Array(image.pixelData); }
    if (!image.base64Data) { return null; }
    const cached = rawBytesCache.get(image.id);
    if (cached && cached.fingerprint === image.contentFingerprint) {
        return cached.bytes;
    }
    const bytes = b64ToU8(image.base64Data);
    rawBytesCache.set(image.id, { fingerprint: image.contentFingerprint, bytes });
    return bytes;
}

function linkKey(width: number, height: number): string {
    return `${width}x${height}`;
}

function saveLinkedView(width: number, height: number, view: ViewState | null): void {
    if (!view || !(width > 0) || !(height > 0)) { return; }
    linkedViews.set(linkKey(width, height), { scale: view.scale, ox: view.ox, oy: view.oy });
}

function getLinkedView(width: number, height: number): ViewState | null {
    if (!linkView || !(width > 0) || !(height > 0)) { return null; }
    return linkedViews.get(linkKey(width, height)) ?? null;
}

function updateZoomLabel(scale: number): void {
    zoomLbl.textContent = `${scale.toFixed(2)}x`;
    setDisplay(zoomLbl, 'block');
}

const thumbnailLoader = createThumbnailLoader({
    thumbWidth: 64,
    thumbHeight: 48,
    maxConcurrent: 2,
    getImages: () => items,
    requestRegion: req => {
        vscode.postMessage({
            type: 'readImageRegion',
            requestId: req.requestId,
            imageId: req.imageId,
            x: req.x,
            y: req.y,
            width: req.width,
            height: req.height,
            stepX: req.stepX,
            stepY: req.stepY,
            mode: 'srgb'
        });
    },
    onThumbnailReady: (image, packed) => {
        const canvas = sidebarController.getThumbCanvas(image.id);
        if (canvas) {
            drawPackedThumbnail(canvas, image, packed);
        }
    }
});

const viewportRenderer = createViewportRenderer({
    pane: previewPane,
    canvas: viewportCv,
    pixelBar,
    tooltip,
    requestRegion: (image, region) => {
        const requestId = `vp_${++requestCounter}`;
        vscode.postMessage({
            type: 'readImageRegion',
            requestId,
            imageId: image.id,
            x: region.x,
            y: region.y,
            width: region.width,
            height: region.height,
            stepX: region.stepX,
            stepY: region.stepY,
            mode: image.displayMode
        });
        return requestId;
    },
    onZoom: scale => updateZoomLabel(scale),
    onViewChange: event => {
        if (linkView) {
            saveLinkedView(event.width, event.height, { scale: event.scale, ox: event.ox, oy: event.oy });
        }
        updateMeasureOverlay();
    },
    onDataChange: () => {
        refreshHistogram();
        updateMeasureOverlay();
    }
}, getRawBytesForImage);

const pointCloudRenderer = createPointCloudRenderer({
    pane: previewPane,
    canvas: pcCv,
    overlayCanvas: pcOverlayCv,
    controls: pcControls,
    pixelBar,
    colorSelect: pcColorMode,
    sizeInput: pcPointSize,
    resetBtn: pcResetBtn
});
pointCloudRenderer.setShowBounds(initialPointCloudOptions.showBounds);
pointCloudRenderer.setShowGrid(initialPointCloudOptions.showGrid);
pointCloudRenderer.setOrtho(initialPointCloudOptions.ortho);
pcBboxBtn.classList.toggle('active', initialPointCloudOptions.showBounds);
pcGridBtn.classList.toggle('active', initialPointCloudOptions.showGrid);
pcOrthoBtn.classList.toggle('active', initialPointCloudOptions.ortho);

const plotRenderer = createPlotRenderer({
    pane: previewPane,
    canvas: plotCv,
    controls: plotControls,
    pixelBar,
    styleBtn: plotStyleBtn,
    resetBtn: plotResetBtn
});

const sidebarController = createSidebarController({
    sidebarFilter,
    imgList,
    watchInp,
    watchSuggestions,
    watchAddBtn,
    getItems: () => items,
    getSelectedId: () => selectedId,
    getCurrentTab: () => currentTab,
    getEffectiveMeta,
    getDisplayMode,
    createThumbElement: (item, registerThumb) => createThumbForItem(item, registerThumb),
    onSelectItem: id => selectItem(id),
    onPostMessage: message => vscode.postMessage(message)
});

const encodedView = createEncodedCanvasView({
    previewPane,
    canvasWrap,
    previewCv,
    pixelOverlayCv,
    pixelBar,
    tooltip,
    getSelectedItem,
    getEffectiveMeta,
    getDisplayOptions: () => displayOptions,
    usesViewport,
    isLinkView: () => linkView,
    getLinkedView,
    saveLinkedView,
    getThumbCanvas: id => sidebarController.getThumbCanvas(id),
    setDisplay,
    onZoom: updateZoomLabel,
    onTransform: () => updateMeasureOverlay(),
    onReady: () => refreshHistogram()
});

function persistUiState(): void {
    savePersistedState(vscode, {
        sidebarWidth,
        currentTab,
        linkView,
        histScale,
        histogramEnabled,
        rgbHistogramEnabled,
        displayOptions: cloneDisplayOptions(displayOptions),
        perImageDisplayOptions: serializePerImageOptions(perImageDisplayOptions),
        pointCloudOptions: {
            showBounds: pointCloudRenderer.getShowBounds(),
            showGrid: pointCloudRenderer.getShowGrid(),
            ortho: pointCloudRenderer.getOrtho()
        }
    });
}

function createThumbForItem(
    item: VisualizationItem,
    registerThumb: (id: string, canvas: HTMLCanvasElement) => void
): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.className = 'thumb-wrap';

    if (item.kind === 'watchStatus') {
        const label = document.createElement('span');
        label.className = 'watch-status-thumb';
        label.textContent = item.watchStatus === 'refreshing' ? '...' : (item.watchStatus === 'error' ? 'ERR' : 'N/A');
        wrap.appendChild(label);
        return wrap;
    }

    const canvas = document.createElement('canvas');
    canvas.className = 'thumb-cv';
    registerThumb(item.id, canvas);
    wrap.appendChild(canvas);

    if (item.kind === 'pointCloud') {
        drawPointCloudThumbnail(canvas, item);
        return wrap;
    }

    if (item.kind === 'plot') {
        drawPlotThumbnail(canvas, item);
        return wrap;
    }

    if (item.isFile && item.encoding === 'base64' && item.base64Data) {
        encodedView.loadEncodedImage(item, img => {
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                const target = sidebarController.getThumbCanvas(item.id) ?? canvas;
                drawFileThumbnail(target, img);
            }
        });
        return wrap;
    }

    if (item.encoding === 'dap' && !item.base64Data && !item.pixelData) {
        thumbnailLoader.requestRawThumbnail(item, canvas);
    } else {
        drawRawThumbnail(canvas, item, img => getRawBytesForImage({
            ...img,
            id: item.id,
            kind: 'image',
            name: item.name,
            source: item.source,
            width: item.width,
            height: item.height,
            channels: item.channels,
            dtype: item.dtype,
            channelOrder: item.channelOrder,
            encoding: item.encoding,
            displayMode: 'srgb'
        }));
    }
    return wrap;
}

function imageCoordToScreen(ix: number, iy: number): { x: number; y: number } {
    const item = getSelectedItem();
    if (item && item.kind === 'image' && usesViewport(item)) {
        return viewportRenderer.imageToScreen(ix, iy);
    }
    return encodedView.imageToScreen(ix, iy);
}

function screenToImageCoord(sx: number, sy: number): { x: number; y: number } | null {
    const item = getSelectedItem();
    if (item && item.kind === 'image' && usesViewport(item)) {
        return viewportRenderer.screenToImage(sx, sy);
    }
    return encodedView.screenToImage(sx, sy);
}

function requestLazyMeasureRegion(item: ImageVisualization, drag: MeasureDrag): void {
    const meta = getEffectiveMeta(item);
    if (meta.width <= 0 || meta.height <= 0) { return; }
    const x0 = Math.max(0, Math.min(meta.width - 1, Math.floor(Math.min(drag.x0, drag.x1))));
    const y0 = Math.max(0, Math.min(meta.height - 1, Math.floor(Math.min(drag.y0, drag.y1))));
    const x1 = Math.max(x0, Math.min(meta.width - 1, Math.ceil(Math.max(drag.x0, drag.x1))));
    const y1 = Math.max(y0, Math.min(meta.height - 1, Math.ceil(Math.max(drag.y0, drag.y1))));
    const spanW = x1 - x0 + 1;
    const spanH = y1 - y0 + 1;
    const step = Math.max(1, Math.ceil(Math.max(spanW, spanH) / 512));
    const width = Math.max(1, Math.ceil(spanW / step));
    const height = Math.max(1, Math.ceil(spanH / step));
    const requestId = `measure_${++requestCounter}`;
    lazyMeasureBuffer = null;
    lazyMeasureError = '';
    pendingMeasureRequest = {
        requestId,
        imageId: item.id,
        originX: x0,
        originY: y0,
        stepX: step,
        stepY: step
    };
    vscode.postMessage({
        type: 'readImageRegion',
        requestId,
        imageId: item.id,
        x: x0,
        y: y0,
        width,
        height,
        stepX: step,
        stepY: step,
        mode: getDisplayMode(item)
    });
    updateMeasureOverlay();
}

function updateMeasureOverlay(): void {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image' || !measureDrag) {
        lastMeasureText = renderMeasureOverlay({
            pane: previewPane,
            canvas: measureOverlayCv,
            statsBox: roiStatsBox,
            statsTitle: roiStatsTitle,
            statsBody: roiStatsBody,
            profileCanvas: profileCv,
            drag: null,
            imageCoordToScreen,
            source: null
        });
        return;
    }

    const meta = getEffectiveMeta(item);
    let raw: ArrayLike<number> | null = null;
    let sourceWidth = meta.width;
    let sourceHeight = meta.height;
    let originX = 0;
    let originY = 0;
    let stepX = 1;
    let stepY = 1;
    let loading = false;
    let error: string | undefined;
    let channels = meta.channels;
    let dtype: ScalarType = meta.dtype;
    let channelOrder: ChannelOrder = meta.channelOrder;

    if (usesViewport(item)) {
        raw = viewportRenderer.getRawBuffer();
        if (!raw) {
            if (lazyMeasureBuffer && lazyMeasureBuffer.imageId === item.id) {
                raw = lazyMeasureBuffer.raw;
                sourceWidth = lazyMeasureBuffer.width;
                sourceHeight = lazyMeasureBuffer.height;
                originX = lazyMeasureBuffer.originX;
                originY = lazyMeasureBuffer.originY;
                stepX = lazyMeasureBuffer.stepX;
                stepY = lazyMeasureBuffer.stepY;
            } else if (pendingMeasureRequest && pendingMeasureRequest.imageId === item.id) {
                loading = true;
            } else if (lazyMeasureError) {
                error = lazyMeasureError;
            }
        }
    } else {
        const cached = encodedView.getRgba(item.id);
        if (cached) {
            raw = cached.rgba;
            sourceWidth = cached.width;
            sourceHeight = cached.height;
            channels = 4;
            dtype = 'uint8';
            channelOrder = 'rgba';
        }
    }

    const effectiveOrder = displayOptions.channelOrderOverride === 'bgr' || displayOptions.channelOrderOverride === 'rgb'
        ? (channels === 4 ? (displayOptions.channelOrderOverride === 'rgb' ? 'rgba' : 'bgra') : displayOptions.channelOrderOverride)
        : channelOrder;

    lastMeasureText = renderMeasureOverlay({
        pane: previewPane,
        canvas: measureOverlayCv,
        statsBox: roiStatsBox,
        statsTitle: roiStatsTitle,
        statsBody: roiStatsBody,
        profileCanvas: profileCv,
        drag: measureDrag,
        imageCoordToScreen,
        source: {
            raw,
            width: sourceWidth,
            height: sourceHeight,
            channels,
            dtype,
            channelOrder: effectiveOrder,
            originX,
            originY,
            stepX,
            stepY,
            loading,
            error
        }
    });
}

function computeActiveHistogramView(): HistogramView | null {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return null; }

    if (usesViewport(item)) {
        const data = viewportRenderer.getHistogramData();
        if (data) {
            return buildHistogramView(data);
        }
        const raw = viewportRenderer.getRawBuffer();
        const meta = getEffectiveMeta(item);
        if (raw && meta.width > 0 && meta.height > 0 && meta.channels > 0) {
            return buildHistogramView(computeHistogramFromRaw(raw, meta.width * meta.height, meta.channels, meta.dtype, meta.channelOrder));
        }
        return null;
    }

    const cached = encodedView.getRgba(item.id);
    if (!cached) { return null; }
    return buildHistogramView(computeHistogramFromRgba(cached.rgba));
}

function refreshHistogram(): void {
    if (!shouldShowHistogram()) {
        setDisplay(histPanel, 'none');
        histogramView = null;
        return;
    }
    const nextView = computeActiveHistogramView();
    if (!nextView) {
        setDisplay(histPanel, 'none');
        histogramView = null;
        return;
    }
    histogramView = nextView;
    histTotal.textContent = `${nextView.data.total.toLocaleString()} px`;
    setDisplay(histPanel, 'block');
    drawHistogramCanvas(histCv, nextView, histScale, -1, histReadout);
}

function setHistogramScale(scale: HistogramScale): void {
    histScale = scale;
    histLinear.classList.toggle('active', scale === 'linear');
    histLinear.setAttribute('aria-pressed', String(scale === 'linear'));
    histLog.classList.toggle('active', scale === 'log');
    histLog.setAttribute('aria-pressed', String(scale === 'log'));
    if (histogramView && shouldShowHistogram()) {
        drawHistogramCanvas(histCv, histogramView, histScale, histogramView.hoverBin, histReadout);
    }
    persistUiState();
}

function syncToolbarButtons(): void {
    imgChannelMode.value = displayOptions.channelMode;
    imgColormap.value = displayOptions.colormap;
    imgRangeMode.value = displayOptions.rangeMode;
    const isManual = displayOptions.rangeMode === 'manual';
    setDisplay(imgRangeMin, isManual ? 'block' : 'none');
    setDisplay(imgRangeMax, isManual ? 'block' : 'none');
    if (isManual) {
        if (displayOptions.rangeMin !== null && document.activeElement !== imgRangeMin) {
            imgRangeMin.value = String(displayOptions.rangeMin);
        }
        if (displayOptions.rangeMax !== null && document.activeElement !== imgRangeMax) {
            imgRangeMax.value = String(displayOptions.rangeMax);
        }
    }
    imgToneCurve.value = displayOptions.toneCurve;
    const isGamma = displayOptions.toneCurve === 'gamma';
    setDisplay(imgGamma, isGamma ? 'block' : 'none');
    if (isGamma && document.activeElement !== imgGamma) {
        imgGamma.value = String(displayOptions.gamma);
    }
    imgOrderOverride.value = displayOptions.channelOrderOverride;
    imgValueFmt.value = displayOptions.valueFormat;
    imgMeasureTool.value = measureTool;
    btnAutoContrast.classList.toggle('active', displayOptions.autoContrast);
    btnClipHighlight.classList.toggle('active', displayOptions.clipHighlight);
    btnNanHighlight.classList.toggle('active', displayOptions.nanHighlight);
    btnHistogram.classList.toggle('active', rgbHistogramEnabled);
    ctxHeatmap.classList.toggle('checked', displayOptions.colormap === 'jet');
    ctxHistogram.classList.toggle('checked', histogramEnabled || rgbHistogramEnabled);
    ctxLinkView.classList.toggle('checked', linkView);
}

function showRawModeButtons(item: ImageVisualization): void {
    if (!item.rawSource) {
        setDisplay(rawModeSwitch, 'none');
        return;
    }
    const mode = getDisplayMode(item);
    setDisplay(rawModeSwitch, 'flex');
    modeSrgb.classList.toggle('active', mode === 'srgb');
    modeRaw.classList.toggle('active', mode === 'raw');
}

function clearPreview(): void {
    viewportRenderer.clear();
    pointCloudRenderer.clear();
    plotRenderer.clear();
    encodedView.clear();
    measureDrag = null;
    clearLazyMeasure();
    setDisplay(canvasWrap, 'none');
    setDisplay(viewportCv, 'none');
    setDisplay(pixelOverlayCv, 'none');
    setDisplay(measureOverlayCv, 'none');
    setDisplay(pcCv, 'none');
    setDisplay(pcOverlayCv, 'none');
    setDisplay(pcControls, 'none');
    setDisplay(plotCv, 'none');
    setDisplay(plotControls, 'none');
    setDisplay(imgToolsBar, 'none');
    setDisplay(rawModeSwitch, 'none');
    setDisplay(histPanel, 'none');
    setDisplay(roiStatsBox, 'none');
    setDisplay(profileCv, 'none');
    setDisplay(zoomLbl, 'none');
    setDisplay(pixelBar, 'none');
    setDisplay(previewEmpty, 'flex');
    pixelBar.textContent = '';
    tooltip.style.display = 'none';
}

function showItem(item: VisualizationItem | null): void {
    if (!item || item.kind === 'watchStatus') {
        clearPreview();
        return;
    }

    if (item.kind === 'plot') {
        viewportRenderer.clear();
        pointCloudRenderer.clear();
        encodedView.clear();
        measureDrag = null;
        clearLazyMeasure();
        setDisplay(previewEmpty, 'none');
        setDisplay(canvasWrap, 'none');
        setDisplay(viewportCv, 'none');
        setDisplay(pixelOverlayCv, 'none');
        setDisplay(measureOverlayCv, 'none');
        setDisplay(imgToolsBar, 'none');
        setDisplay(rawModeSwitch, 'none');
        setDisplay(histPanel, 'none');
        setDisplay(roiStatsBox, 'none');
        setDisplay(profileCv, 'none');
        setDisplay(zoomLbl, 'none');
        setDisplay(pcCv, 'none');
        setDisplay(pcOverlayCv, 'none');
        setDisplay(pcControls, 'none');
        setDisplay(plotCv, 'block');
        setDisplay(plotControls, 'flex');
        setDisplay(pixelBar, 'block');
        plotRenderer.setPlot(item);
        return;
    }

    if (item.kind === 'pointCloud') {
        viewportRenderer.clear();
        plotRenderer.clear();
        encodedView.clear();
        measureDrag = null;
        clearLazyMeasure();
        setDisplay(previewEmpty, 'none');
        setDisplay(canvasWrap, 'none');
        setDisplay(viewportCv, 'none');
        setDisplay(pixelOverlayCv, 'none');
        setDisplay(measureOverlayCv, 'none');
        setDisplay(imgToolsBar, 'none');
        setDisplay(rawModeSwitch, 'none');
        setDisplay(histPanel, 'none');
        setDisplay(roiStatsBox, 'none');
        setDisplay(profileCv, 'none');
        setDisplay(zoomLbl, 'none');
        setDisplay(plotCv, 'none');
        setDisplay(plotControls, 'none');
        setDisplay(pcCv, 'block');
        setDisplay(pcOverlayCv, 'block');
        setDisplay(pcControls, 'flex');
        setDisplay(pixelBar, 'block');
        pointCloudRenderer.setPointCloud(item);
        return;
    }

    plotRenderer.clear();
    setDisplay(plotCv, 'none');
    setDisplay(plotControls, 'none');
    showRawModeButtons(item);
    const savedPerImage = perImageDisplayOptions.get(item.id);
    Object.assign(
        displayOptions,
        savedPerImage
            ? cloneDisplayOptions(savedPerImage)
            : { ...DEFAULT_DISPLAY_OPTIONS, autoContrast: Boolean(item.defaultAutoContrast) }
    );
    measureDrag = null;
    clearLazyMeasure();
    updateMeasureOverlay();
    syncToolbarButtons();

    if (usesViewport(item)) {
        pointCloudRenderer.clear();
        encodedView.clear();
        setDisplay(previewEmpty, 'none');
        setDisplay(canvasWrap, 'none');
        setDisplay(pixelOverlayCv, 'none');
        setDisplay(pcCv, 'none');
        setDisplay(pcOverlayCv, 'none');
        setDisplay(pcControls, 'none');
        setDisplay(imgToolsBar, 'flex');
        setDisplay(viewportCv, 'block');
        setDisplay(pixelBar, 'block');
        const displayImg = makeDisplayImage(item);
        viewportRenderer.setDisplayOptions(displayOptions);
        viewportRenderer.setImage(displayImg, getLinkedView(displayImg.width, displayImg.height));
        refreshHistogram();
        return;
    }

    setDisplay(viewportCv, 'none');
    setDisplay(pcCv, 'none');
    setDisplay(pcOverlayCv, 'none');
    setDisplay(pcControls, 'none');
    viewportRenderer.clear();
    pointCloudRenderer.clear();
    setDisplay(previewEmpty, 'none');
    setDisplay(imgToolsBar, 'flex');
    setDisplay(canvasWrap, 'block');
    setDisplay(pixelBar, 'block');
    setDisplay(rawModeSwitch, item.rawSource ? 'flex' : 'none');
    encodedView.showFileImage(item);
}

function selectItem(id: string | null): void {
    selectedId = id;
    sidebarController.renderList();
    showItem(getSelectedItem());
}

function switchTab(tab: 'locals' | 'watch'): void {
    currentTab = tab;
    tabLocals.classList.toggle('active', tab === 'locals');
    tabWatch.classList.toggle('active', tab === 'watch');
    setDisplay(watchInputArea, tab === 'watch' ? 'block' : 'none');
    sidebarController.renderList();
    persistUiState();
}

function applyDisplayOptions(): void {
    syncToolbarButtons();
    const item = getSelectedItem();
    if (item && item.kind === 'image') {
        perImageDisplayOptions.set(item.id, cloneDisplayOptions(displayOptions));
        capPerImageMap(perImageDisplayOptions);
        if (usesViewport(item)) {
            viewportRenderer.setDisplayOptions(displayOptions);
        } else {
            encodedView.redrawActive();
        }
        updateMeasureOverlay();
    }
    persistUiState();
}

function captureRenderedPngCanvas(): { item: VisualizationItem; canvas: HTMLCanvasElement } | null {
    const item = getSelectedItem();
    if (!item || item.kind === 'watchStatus') { return null; }

    if (item.kind === 'plot') {
        const w = Math.max(1, plotCv.width || previewPane.clientWidth || 640);
        const h = Math.max(1, plotCv.height || previewPane.clientHeight || 480);
        const out = document.createElement('canvas');
        out.width = w;
        out.height = h;
        const ctx = out.getContext('2d');
        if (!ctx) { return null; }
        ctx.drawImage(plotCv, 0, 0, w, h);
        return { item, canvas: out };
    }

    if (item.kind === 'pointCloud') {
        const w = Math.max(1, pcCv.width || previewPane.clientWidth || 640);
        const h = Math.max(1, pcCv.height || previewPane.clientHeight || 480);
        const out = document.createElement('canvas');
        out.width = w;
        out.height = h;
        const ctx = out.getContext('2d');
        if (!ctx) { return null; }
        ctx.drawImage(pcCv, 0, 0, w, h);
        if (pcOverlayCv.width > 0 && pcOverlayCv.height > 0) {
            ctx.drawImage(pcOverlayCv, 0, 0, w, h);
        }
        return { item, canvas: out };
    }

    if (usesViewport(item)) {
        const meta = getEffectiveMeta(item);
        const raw = viewportRenderer.getRawBuffer();
        if (raw && meta.width > 0 && meta.height > 0) {
            const out = document.createElement('canvas');
            out.width = meta.width;
            out.height = meta.height;
            const ctx = out.getContext('2d');
            if (!ctx) { return null; }
            const pixels = ctx.createImageData(meta.width, meta.height);
            fillRgbaWithOptions(pixels.data, raw, meta.channels, meta.channelOrder, meta.dtype, displayOptions);
            ctx.putImageData(pixels, 0, 0);
            return { item, canvas: out };
        }
        const overview = viewportRenderer.getOverviewCanvas();
        if (overview && overview.width > 0 && overview.height > 0) {
            const out = document.createElement('canvas');
            out.width = overview.width;
            out.height = overview.height;
            const ctx = out.getContext('2d');
            if (!ctx) { return null; }
            ctx.drawImage(overview, 0, 0);
            return { item, canvas: out };
        }
        const out = document.createElement('canvas');
        out.width = Math.max(1, viewportCv.width || 1);
        out.height = Math.max(1, viewportCv.height || 1);
        const ctx = out.getContext('2d');
        if (!ctx) { return null; }
        ctx.drawImage(viewportCv, 0, 0);
        return { item, canvas: out };
    }

    if (!encodedView.isLoaded() || previewCv.width <= 0 || previewCv.height <= 0) { return null; }
    const out = document.createElement('canvas');
    out.width = previewCv.width;
    out.height = previewCv.height;
    const ctx = out.getContext('2d');
    if (!ctx) { return null; }
    ctx.drawImage(previewCv, 0, 0);
    return { item, canvas: out };
}

function canvasToPngDataUrl(canvas: HTMLCanvasElement): string | null {
    if (typeof canvas.toDataURL === 'function') {
        const url = canvas.toDataURL('image/png');
        if (url && url.startsWith('data:image/png;base64,')) {
            return url;
        }
    }
    return null;
}

function exportActiveRenderedPng(): void {
    const captured = captureRenderedPngCanvas();
    if (!captured) {
        statusTxt.textContent = 'Nothing rendered to export.';
        return;
    }
    const url = canvasToPngDataUrl(captured.canvas);
    if (!url) {
        statusTxt.textContent = 'Rendered PNG encoding unavailable.';
        return;
    }
    const pngBase64 = url.slice('data:image/png;base64,'.length);
    vscode.postMessage({ type: 'exportRenderedPng', id: captured.item.id, pngBase64 });
}

function copyActiveRenderedImage(): void {
    const captured = captureRenderedPngCanvas();
    if (!captured) {
        statusTxt.textContent = 'Nothing rendered to copy.';
        return;
    }
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const canWriteClipboard = Boolean(
        nav?.clipboard &&
        typeof nav.clipboard.write === 'function' &&
        typeof ClipboardItem !== 'undefined' &&
        typeof captured.canvas.toBlob === 'function'
    );
    if (!canWriteClipboard) {
        statusTxt.textContent = 'Clipboard image copy unavailable; use Export Rendered PNG.';
        return;
    }
    captured.canvas.toBlob(blob => {
        if (!blob) {
            statusTxt.textContent = 'Failed to encode PNG for clipboard.';
            return;
        }
        nav!.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(
            () => { statusTxt.textContent = 'Copied rendered PNG to clipboard.'; },
            () => { statusTxt.textContent = 'Clipboard write denied; use Export Rendered PNG.'; }
        );
    }, 'image/png');
}

function hideContextMenu(): void {
    contextMenu.classList.remove('show');
}

function showContextMenu(x: number, y: number): void {
    const singleChannel = isSelectedSingleChannel();
    setDisplay(ctxHistogram, singleChannel ? 'flex' : 'none');
    setDisplay(ctxHeatmap, singleChannel ? 'flex' : 'none');
    syncToolbarButtons();
    contextMenu.style.left = `${x}px`;
    contextMenu.style.top = `${y}px`;
    contextMenu.classList.add('show');
}

function updateItems(nextItems: VisualizationItem[]): void {
    const previousById = new Map(items.map(item => [item.id, item]));
    const validIds = new Set(nextItems.map(item => item.id));
    const changedIds = new Set<string>();

    for (const item of nextItems) {
        const prev = previousById.get(item.id);
        if (!prev || prev.kind !== item.kind) {
            changedIds.add(item.id);
        } else if (item.kind === 'image' && prev.kind === 'image' &&
            (prev.contentFingerprint !== item.contentFingerprint || prev.width !== item.width || prev.height !== item.height)) {
            changedIds.add(item.id);
        } else if (item.kind === 'plot' && prev.kind === 'plot' &&
            (prev.contentFingerprint !== item.contentFingerprint || prev.pointCount !== item.pointCount || prev.plotMode !== item.plotMode)) {
            changedIds.add(item.id);
        }
    }

    encodedView.prune(validIds);
    for (const id of displayModes.keys()) {
        if (!validIds.has(id)) { displayModes.delete(id); }
    }
    for (const id of rawBytesCache.keys()) {
        if (!validIds.has(id)) { rawBytesCache.delete(id); }
    }
    for (const id of perImageDisplayOptions.keys()) {
        if (!validIds.has(id)) { perImageDisplayOptions.delete(id); }
    }
    thumbnailLoader.prune(validIds, changedIds);

    items = nextItems;
    sidebarController.refreshWatchSuggestions();

    const currentSelected = getSelectedItem();
    if (!currentSelected) {
        const firstRenderable = nextItems.find(item => item.kind !== 'watchStatus') ?? nextItems[0] ?? null;
        selectedId = firstRenderable ? firstRenderable.id : null;
    }

    sidebarController.renderList();

    const selected = getSelectedItem();
    if (!selected || selected.kind === 'watchStatus') {
        clearPreview();
        return;
    }
    if (selected.kind === 'pointCloud' || selected.kind === 'plot') {
        showItem(selected);
        return;
    }
    const prevSelected = previousById.get(selected.id);
    const shouldReloadPreview = !prevSelected ||
        changedIds.has(selected.id) ||
        (usesViewport(selected) && !viewportRenderer.isActive(makeDisplayImage(selected))) ||
        (!usesViewport(selected) && encodedView.getActiveId() !== selected.id);
    if (shouldReloadPreview) {
        showItem(selected);
    } else {
        showRawModeButtons(selected);
        refreshHistogram();
    }
}

function stopOverlayPropagation(element: HTMLElement): void {
    for (const eventName of ['mousedown', 'dblclick', 'mousemove', 'wheel', 'contextmenu']) {
        element.addEventListener(eventName, event => {
            event.stopPropagation();
        });
    }
}

// Topbar & tab controls
btnLoad.addEventListener('click', () => vscode.postMessage({ type: 'loadImage' }));
btnScan.addEventListener('click', () => vscode.postMessage({ type: 'addFromDebug' }));
btnRefresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
btnClear.addEventListener('click', () => vscode.postMessage({ type: 'clear' }));
tabLocals.addEventListener('click', () => switchTab('locals'));
tabWatch.addEventListener('click', () => switchTab('watch'));

// Image toolbar controls
imgChannelMode.addEventListener('change', () => {
    displayOptions.channelMode = imgChannelMode.value as ChannelMode;
    applyDisplayOptions();
});
imgColormap.addEventListener('change', () => {
    displayOptions.colormap = imgColormap.value as ColormapName;
    applyDisplayOptions();
});
imgRangeMode.addEventListener('change', () => {
    const mode = imgRangeMode.value as RangeMode;
    displayOptions.rangeMode = mode;
    if (mode === 'manual') {
        const minParsed = Number.parseFloat(imgRangeMin.value);
        const maxParsed = Number.parseFloat(imgRangeMax.value);
        displayOptions.rangeMin = Number.isFinite(minParsed) ? minParsed : displayOptions.rangeMin;
        displayOptions.rangeMax = Number.isFinite(maxParsed) ? maxParsed : displayOptions.rangeMax;
    }
    applyDisplayOptions();
});
const onManualRangeInput = () => {
    const minParsed = Number.parseFloat(imgRangeMin.value);
    const maxParsed = Number.parseFloat(imgRangeMax.value);
    displayOptions.rangeMin = Number.isFinite(minParsed) ? minParsed : null;
    displayOptions.rangeMax = Number.isFinite(maxParsed) ? maxParsed : null;
    if (displayOptions.rangeMode === 'manual') {
        applyDisplayOptions();
    }
};
imgRangeMin.addEventListener('input', onManualRangeInput);
imgRangeMax.addEventListener('input', onManualRangeInput);
imgToneCurve.addEventListener('change', () => {
    displayOptions.toneCurve = imgToneCurve.value as ToneCurve;
    applyDisplayOptions();
});
imgGamma.addEventListener('input', () => {
    const parsed = Number.parseFloat(imgGamma.value);
    if (Number.isFinite(parsed) && parsed > 0) {
        displayOptions.gamma = Math.max(0.1, Math.min(5, parsed));
        if (displayOptions.toneCurve === 'gamma') {
            applyDisplayOptions();
        }
    }
});
btnAutoContrast.addEventListener('click', () => {
    displayOptions.autoContrast = !displayOptions.autoContrast;
    applyDisplayOptions();
});
btnClipHighlight.addEventListener('click', () => {
    displayOptions.clipHighlight = !displayOptions.clipHighlight;
    applyDisplayOptions();
});
btnNanHighlight.addEventListener('click', () => {
    displayOptions.nanHighlight = !displayOptions.nanHighlight;
    applyDisplayOptions();
});
btnHistogram.addEventListener('click', () => {
    rgbHistogramEnabled = !rgbHistogramEnabled;
    if (!rgbHistogramEnabled) {
        histogramEnabled = false;
    }
    syncToolbarButtons();
    refreshHistogram();
    persistUiState();
});
imgOrderOverride.addEventListener('change', () => {
    displayOptions.channelOrderOverride = imgOrderOverride.value as ChannelOrderOverride;
    applyDisplayOptions();
});
imgValueFmt.addEventListener('change', () => {
    displayOptions.valueFormat = imgValueFmt.value as ValueFormat;
    applyDisplayOptions();
});
imgMeasureTool.addEventListener('change', () => {
    measureTool = imgMeasureTool.value as MeasureTool;
    if (measureTool === 'pan') {
        measureDrag = null;
        measuring = false;
        clearLazyMeasure();
        updateMeasureOverlay();
    }
});
btnResetDisplay.addEventListener('click', () => {
    const item = getSelectedItem();
    Object.assign(
        displayOptions,
        DEFAULT_DISPLAY_OPTIONS,
        item && item.kind === 'image' ? { autoContrast: Boolean(item.defaultAutoContrast) } : undefined
    );
    if (item && item.kind === 'image') {
        perImageDisplayOptions.delete(item.id);
    }
    applyDisplayOptions();
});
btnActualSize.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return; }
    if (usesViewport(item)) {
        viewportRenderer.setActualSize();
    } else {
        encodedView.setActualSize();
    }
});
btnFit.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return; }
    if (usesViewport(item)) {
        viewportRenderer.fit();
    } else {
        encodedView.fit();
    }
});
btnPin.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind === 'watchStatus') { return; }
    vscode.postMessage({
        type: 'pinItem',
        id: item.id,
        mode: item.kind === 'image' ? getDisplayMode(item) : undefined
    });
});
btnCopyImage.addEventListener('click', () => copyActiveRenderedImage());
btnExport.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind === 'watchStatus') { return; }
    vscode.postMessage({
        type: 'exportItem',
        id: item.id,
        mode: item.kind === 'image' ? getDisplayMode(item) : undefined
    });
});

// DNG RAW mode toggle
function setSelectedDisplayMode(mode: DisplayMode): void {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image' || !item.rawSource) { return; }
    if (getDisplayMode(item) === mode) { return; }
    displayModes.set(item.id, mode);
    showItem(item);
}
modeSrgb.addEventListener('click', () => setSelectedDisplayMode('srgb'));
modeRaw.addEventListener('click', () => setSelectedDisplayMode('raw'));

// Point cloud controls
pcViewXY.addEventListener('click', () => pointCloudRenderer.setViewPreset('xy'));
pcViewXZ.addEventListener('click', () => pointCloudRenderer.setViewPreset('xz'));
pcViewYZ.addEventListener('click', () => pointCloudRenderer.setViewPreset('yz'));
pcGridBtn.addEventListener('click', () => {
    const next = !pointCloudRenderer.getShowGrid();
    pointCloudRenderer.setShowGrid(next);
    pcGridBtn.classList.toggle('active', next);
    persistUiState();
});
pcOrthoBtn.addEventListener('click', () => {
    const next = !pointCloudRenderer.getOrtho();
    pointCloudRenderer.setOrtho(next);
    pcOrthoBtn.classList.toggle('active', next);
    persistUiState();
});
pcBboxBtn.addEventListener('click', () => {
    const next = !pointCloudRenderer.getShowBounds();
    pointCloudRenderer.setShowBounds(next);
    pcBboxBtn.classList.toggle('active', next);
    persistUiState();
});
pcRulerBtn.addEventListener('click', () => {
    const next = !pointCloudRenderer.getRulerMode();
    pointCloudRenderer.setRulerMode(next);
    pcRulerBtn.classList.toggle('active', next);
});
pcPinBtn.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'pointCloud') { return; }
    vscode.postMessage({ type: 'pinItem', id: item.id });
});
pcExportBtn.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'pointCloud') { return; }
    vscode.postMessage({ type: 'exportItem', id: item.id });
});

// Plot controls
plotPinBtn.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'plot') { return; }
    vscode.postMessage({ type: 'pinItem', id: item.id });
});
plotExportBtn.addEventListener('click', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'plot') { return; }
    vscode.postMessage({ type: 'exportItem', id: item.id });
});

// Histogram controls
histLinear.addEventListener('click', () => setHistogramScale('linear'));
histLog.addEventListener('click', () => setHistogramScale('log'));
histCv.addEventListener('mousemove', event => {
    if (!histogramView || !histogramView.plot) { return; }
    const rect = histCv.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const { left, width } = histogramView.plot;
    if (width <= 0 || x < left || x > left + width) { return; }
    const bin = Math.max(0, Math.min(255, Math.round(((x - left) / width) * 255)));
    if (bin !== histogramView.hoverBin) {
        drawHistogramCanvas(histCv, histogramView, histScale, bin, histReadout);
    }
});
histCv.addEventListener('mouseleave', () => {
    if (histogramView && histogramView.hoverBin !== -1) {
        drawHistogramCanvas(histCv, histogramView, histScale, -1, histReadout);
    }
});

roiCopyBtn.addEventListener('click', () => {
    if (lastMeasureText) {
        vscode.postMessage({ type: 'copyText', text: lastMeasureText });
    }
});

for (const overlay of [imgToolsBar, rawModeSwitch, histPanel, roiStatsBox, pcControls, plotControls]) {
    stopOverlayPropagation(overlay);
}

// Context menu
previewPane.addEventListener('contextmenu', event => {
    event.preventDefault();
    showContextMenu(event.clientX, event.clientY);
});
ctxLinkView.addEventListener('click', () => {
    linkView = !linkView;
    if (linkView) {
        const item = getSelectedItem();
        if (item && item.kind === 'image') {
            const meta = getEffectiveMeta(item);
            const view = usesViewport(item) ? viewportRenderer.getViewState() : encodedView.getViewState();
            saveLinkedView(meta.width, meta.height, view);
        }
    }
    syncToolbarButtons();
    persistUiState();
    hideContextMenu();
});
ctxHistogram.addEventListener('click', () => {
    const next = !(histogramEnabled || rgbHistogramEnabled);
    histogramEnabled = next;
    if (!next) {
        rgbHistogramEnabled = false;
    }
    syncToolbarButtons();
    refreshHistogram();
    persistUiState();
    hideContextMenu();
});
ctxHeatmap.addEventListener('click', () => {
    const nextJet = displayOptions.colormap !== 'jet';
    displayOptions.colormap = nextJet ? 'jet' : 'none';
    syncToolbarButtons();
    const item = getSelectedItem();
    if (item && item.kind === 'image') {
        perImageDisplayOptions.set(item.id, cloneDisplayOptions(displayOptions));
        capPerImageMap(perImageDisplayOptions);
        if (usesViewport(item)) {
            viewportRenderer.setHeatmap(nextJet);
        } else {
            encodedView.redrawActive();
        }
    }
    persistUiState();
    hideContextMenu();
});
ctxPin.addEventListener('click', () => {
    const item = getSelectedItem();
    if (item && item.kind !== 'watchStatus') {
        vscode.postMessage({
            type: 'pinItem',
            id: item.id,
            mode: item.kind === 'image' ? getDisplayMode(item) : undefined
        });
    }
    hideContextMenu();
});
ctxCopyImage.addEventListener('click', () => {
    copyActiveRenderedImage();
    hideContextMenu();
});
ctxExportRendered.addEventListener('click', () => {
    exportActiveRenderedPng();
    hideContextMenu();
});
ctxExport.addEventListener('click', () => {
    const item = getSelectedItem();
    if (item && item.kind !== 'watchStatus') {
        vscode.postMessage({
            type: 'exportItem',
            id: item.id,
            mode: item.kind === 'image' ? getDisplayMode(item) : undefined
        });
    }
    hideContextMenu();
});

// Preview pane pan / zoom / measure / hover
previewPane.addEventListener('mousedown', event => {
    hideContextMenu();
    const item = getSelectedItem();
    if (!item || item.kind !== 'image' || event.button !== 0) { return; }

    if (measureTool !== 'pan') {
        const rect = previewPane.getBoundingClientRect();
        const pt = screenToImageCoord(event.clientX - rect.left, event.clientY - rect.top);
        if (pt) {
            measuring = true;
            clearLazyMeasure();
            measureDrag = { tool: measureTool, x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y };
            updateMeasureOverlay();
            event.preventDefault();
        }
        return;
    }

    if (usesViewport(item)) {
        if (viewportRenderer.handleMouseDown(event)) {
            previewPane.style.cursor = 'grabbing';
        }
    } else if (encodedView.handleMouseDown(event)) {
        previewPane.style.cursor = 'grabbing';
    }
});

previewPane.addEventListener('mousemove', event => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return; }

    if (measuring && measureDrag) {
        const rect = previewPane.getBoundingClientRect();
        const pt = screenToImageCoord(event.clientX - rect.left, event.clientY - rect.top);
        if (pt) {
            measureDrag.x1 = pt.x;
            measureDrag.y1 = pt.y;
            updateMeasureOverlay();
        }
        return;
    }

    if (usesViewport(item)) {
        if (viewportRenderer.handlePan(event)) { return; }
        viewportRenderer.handleHover(event);
    } else if (!encodedView.handlePan(event)) {
        encodedView.handleHover(event);
    }
});

previewPane.addEventListener('wheel', event => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return; }
    if (usesViewport(item)) {
        viewportRenderer.handleWheel(event);
    } else {
        encodedView.handleWheel(event);
    }
}, { passive: false });

previewPane.addEventListener('dblclick', () => {
    const item = getSelectedItem();
    if (!item || item.kind !== 'image') { return; }
    if (usesViewport(item)) {
        viewportRenderer.fit();
    } else {
        encodedView.fit();
    }
});

// External file drag-and-drop into previewPane
previewPane.addEventListener('dragover', event => {
    if (sidebarController.getDraggedItemId() !== null) { return; }
    event.preventDefault();
    previewPane.classList.add('drop-active');
});
previewPane.addEventListener('dragleave', () => {
    previewPane.classList.remove('drop-active');
});
previewPane.addEventListener('drop', event => {
    previewPane.classList.remove('drop-active');
    if (sidebarController.getDraggedItemId() !== null) { return; }
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) { return; }
    event.preventDefault();
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (!file || typeof FileReader === 'undefined') { continue; }
        const reader = new FileReader();
        reader.onload = () => {
            if (reader.result instanceof ArrayBuffer) {
                vscode.postMessage({
                    type: 'loadDroppedFile',
                    name: file.name,
                    data: reader.result
                });
            }
        };
        reader.readAsArrayBuffer(file);
    }
});

// Sidebar resize handle
let resizingSidebar = false;
resizeHandle.addEventListener('mousedown', event => {
    resizingSidebar = true;
    resizeHandle.classList.add('active');
    event.preventDefault();
});

window.addEventListener('mousemove', event => {
    if (resizingSidebar) {
        const nextWidth = Math.max(150, Math.min(500, event.clientX));
        sidebarWidth = nextWidth;
        sidebar.style.width = `${nextWidth}px`;
        return;
    }
    if (measuring && measureDrag) {
        const rect = previewPane.getBoundingClientRect();
        const pt = screenToImageCoord(event.clientX - rect.left, event.clientY - rect.top);
        if (pt) {
            measureDrag.x1 = pt.x;
            measureDrag.y1 = pt.y;
            updateMeasureOverlay();
        }
    }
});

window.addEventListener('mouseup', () => {
    if (resizingSidebar) {
        resizingSidebar = false;
        resizeHandle.classList.remove('active');
        persistUiState();
    }
    if (measuring) {
        measuring = false;
        const item = getSelectedItem();
        if (item && item.kind === 'image' && measureDrag && usesViewport(item) && !viewportRenderer.getRawBuffer()) {
            requestLazyMeasureRegion(item, measureDrag);
        }
    }
    if (viewportRenderer.isDragging()) {
        viewportRenderer.handleMouseUp();
        previewPane.style.cursor = 'crosshair';
    }
    if (encodedView.isDragging()) {
        encodedView.handleMouseUp();
        previewPane.style.cursor = 'crosshair';
    }
});

window.addEventListener('click', event => {
    const target = event.target as HTMLElement | null;
    if (target && !contextMenu.contains?.(target)) {
        hideContextMenu();
    }
});

window.addEventListener('keydown', event => {
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName?.toUpperCase();
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
        return;
    }
    if (event.key === 'Escape') {
        hideContextMenu();
        if (measureDrag) {
            measureDrag = null;
            measuring = false;
            clearLazyMeasure();
            updateMeasureOverlay();
        }
        if (pointCloudRenderer.isActive()) {
            pointCloudRenderer.clearMeasurements();
        }
        sidebarController.cancelEditing();
        return;
    }
    if (event.key === 'f' || event.key === 'F') {
        btnFit.click?.();
        return;
    }
    if (event.key === '1') {
        btnActualSize.click?.();
        return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const list = sidebarController.visibleItems();
        if (list.length === 0) { return; }
        const index = list.findIndex(item => item.id === selectedId);
        const nextIndex = event.key === 'ArrowDown'
            ? Math.min(list.length - 1, index + 1)
            : Math.max(0, index - 1);
        if (nextIndex !== index && list[nextIndex]) {
            event.preventDefault();
            selectItem(list[nextIndex].id);
        }
    }
});

// Messages from extension host
window.addEventListener('message', event => {
    const message = event.data as ExtensionToWebviewMessage;
    if (!message || typeof message !== 'object') { return; }
    if (message.type === 'updateImages') {
        updateItems(message.images);
    } else if (message.type === 'switchTab' && (message.tab === 'watch' || message.tab === 'locals')) {
        switchTab(message.tab);
    } else if (message.type === 'status') {
        statusTxt.textContent = message.message;
    } else if (message.type === 'imageRegion' || message.type === 'imageRegionError') {
        if (message.requestId.startsWith('measure_')) {
            const pending = pendingMeasureRequest;
            if (!pending || pending.requestId !== message.requestId) { return; }
            pendingMeasureRequest = null;
            if (message.type === 'imageRegionError') {
                lazyMeasureError = message.message || 'Failed to read region data.';
            } else {
                const raw = binaryPixels(message);
                if (raw && message.imageId === pending.imageId) {
                    lazyMeasureBuffer = {
                        imageId: pending.imageId,
                        raw,
                        originX: pending.originX,
                        originY: pending.originY,
                        width: message.width,
                        height: message.height,
                        stepX: pending.stepX,
                        stepY: pending.stepY
                    };
                } else {
                    lazyMeasureError = 'Region data unavailable.';
                }
            }
            updateMeasureOverlay();
            return;
        }
        if (thumbnailLoader.handleThumbnailMessage(message)) { return; }
        viewportRenderer.handleRegionMessage(message);
    }
});

// Resize observers
if (typeof ResizeObserver !== 'undefined') {
    const previewObserver = new ResizeObserver(() => {
        const item = getSelectedItem();
        if (!item || item.kind === 'watchStatus') { return; }
        if (item.kind === 'pointCloud') {
            pointCloudRenderer.resize();
        } else if (item.kind === 'plot') {
            plotRenderer.resize();
        } else if (usesViewport(item)) {
            viewportRenderer.redraw();
        } else {
            encodedView.drawPixelGridOverlay();
        }
        updateMeasureOverlay();
    });
    previewObserver.observe(previewPane);

    const histObserver = new ResizeObserver(() => {
        if (histogramView && shouldShowHistogram()) {
            drawHistogramCanvas(histCv, histogramView, histScale, histogramView.hoverBin, histReadout);
        }
    });
    histObserver.observe(histPanel);
}

histLinear.classList.toggle('active', histScale === 'linear');
histLinear.setAttribute('aria-pressed', String(histScale === 'linear'));
histLog.classList.toggle('active', histScale === 'log');
histLog.setAttribute('aria-pressed', String(histScale === 'log'));
sidebarController.refreshWatchSuggestions();
syncToolbarButtons();
