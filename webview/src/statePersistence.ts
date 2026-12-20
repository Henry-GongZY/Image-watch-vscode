import type { DisplayOptions, HistogramScale, VsCodeApi } from './types';

export const DEFAULT_DISPLAY_OPTIONS: DisplayOptions = {
    channelMode: 'all',
    colormap: 'none',
    channelOrderOverride: 'auto',
    autoContrast: false,
    clipHighlight: false,
    nanHighlight: true,
    rangeMode: 'auto',
    rangeMin: null,
    rangeMax: null,
    toneCurve: 'linear',
    gamma: 1,
    valueFormat: 'dec'
};

export interface PersistedPointCloudOptions {
    showBounds: boolean;
    showGrid: boolean;
    ortho: boolean;
}

export interface PersistedWebviewState {
    sidebarWidth?: number;
    currentTab?: 'locals' | 'watch';
    linkView?: boolean;
    histScale?: HistogramScale;
    histogramEnabled?: boolean;
    rgbHistogramEnabled?: boolean;
    displayOptions?: DisplayOptions;
    perImageDisplayOptions?: Record<string, DisplayOptions>;
    pointCloudOptions?: PersistedPointCloudOptions;
}

export const MAX_PER_IMAGE_OPTIONS = 64;

export function cloneDisplayOptions(opts: DisplayOptions): DisplayOptions {
    return {
        channelMode: opts.channelMode,
        colormap: opts.colormap,
        channelOrderOverride: opts.channelOrderOverride,
        autoContrast: Boolean(opts.autoContrast),
        clipHighlight: Boolean(opts.clipHighlight),
        nanHighlight: opts.nanHighlight !== false,
        rangeMode: opts.rangeMode,
        rangeMin: typeof opts.rangeMin === 'number' && Number.isFinite(opts.rangeMin) ? opts.rangeMin : null,
        rangeMax: typeof opts.rangeMax === 'number' && Number.isFinite(opts.rangeMax) ? opts.rangeMax : null,
        toneCurve: opts.toneCurve,
        gamma: typeof opts.gamma === 'number' && Number.isFinite(opts.gamma) && opts.gamma > 0 ? opts.gamma : 1,
        valueFormat: opts.valueFormat
    };
}

export function sanitizeDisplayOptions(raw: unknown): DisplayOptions {
    if (!raw || typeof raw !== 'object') {
        return { ...DEFAULT_DISPLAY_OPTIONS };
    }
    const obj = raw as Partial<DisplayOptions>;
    return cloneDisplayOptions({
        ...DEFAULT_DISPLAY_OPTIONS,
        ...obj
    });
}

export function loadPersistedState(vscode: VsCodeApi<unknown>): PersistedWebviewState {
    if (typeof vscode.getState !== 'function') { return {}; }
    try {
        const raw = vscode.getState();
        if (!raw || typeof raw !== 'object') { return {}; }
        const obj = raw as Partial<PersistedWebviewState>;
        const state: PersistedWebviewState = {};
        if (typeof obj.sidebarWidth === 'number' && Number.isFinite(obj.sidebarWidth)) {
            state.sidebarWidth = Math.max(150, Math.min(500, obj.sidebarWidth));
        }
        if (obj.currentTab === 'locals' || obj.currentTab === 'watch') {
            state.currentTab = obj.currentTab;
        }
        if (typeof obj.linkView === 'boolean') { state.linkView = obj.linkView; }
        if (obj.histScale === 'linear' || obj.histScale === 'log') { state.histScale = obj.histScale; }
        if (typeof obj.histogramEnabled === 'boolean') { state.histogramEnabled = obj.histogramEnabled; }
        if (typeof obj.rgbHistogramEnabled === 'boolean') { state.rgbHistogramEnabled = obj.rgbHistogramEnabled; }
        if (obj.displayOptions) { state.displayOptions = sanitizeDisplayOptions(obj.displayOptions); }
        if (obj.perImageDisplayOptions && typeof obj.perImageDisplayOptions === 'object') {
            const entries: Record<string, DisplayOptions> = {};
            const keys = Object.keys(obj.perImageDisplayOptions).slice(-MAX_PER_IMAGE_OPTIONS);
            for (const key of keys) {
                entries[key] = sanitizeDisplayOptions(obj.perImageDisplayOptions[key]);
            }
            state.perImageDisplayOptions = entries;
        }
        if (obj.pointCloudOptions && typeof obj.pointCloudOptions === 'object') {
            state.pointCloudOptions = {
                showBounds: Boolean(obj.pointCloudOptions.showBounds),
                showGrid: obj.pointCloudOptions.showGrid !== false,
                ortho: Boolean(obj.pointCloudOptions.ortho)
            };
        }
        return state;
    } catch {
        return {};
    }
}

export function savePersistedState(vscode: VsCodeApi<unknown>, state: PersistedWebviewState): void {
    if (typeof vscode.setState !== 'function') { return; }
    try {
        vscode.setState(state);
    } catch {
        // Ignore storage errors in restricted webview contexts.
    }
}

export function serializePerImageOptions(map: Map<string, DisplayOptions>): Record<string, DisplayOptions> {
    const entries = Array.from(map.entries()).slice(-MAX_PER_IMAGE_OPTIONS);
    const out: Record<string, DisplayOptions> = {};
    for (const [id, opts] of entries) {
        out[id] = cloneDisplayOptions(opts);
    }
    return out;
}

export function capPerImageMap(map: Map<string, DisplayOptions>): void {
    while (map.size > MAX_PER_IMAGE_OPTIONS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) { break; }
        map.delete(oldest);
    }
}
