import type {
    ChannelOrder,
    ImageVisualization,
    ScalarType,
    VisualizationItem
} from '../../src/core/visualization';
import type { DisplayMode } from '../../src/shared/webviewProtocol';

export type ChannelMode = 'all' | 'r' | 'g' | 'b' | 'a' | 'luma' | 'flow';
export type ColormapName = 'none' | 'jet' | 'turbo' | 'viridis' | 'magma' | 'inferno' | 'label';
export type RangeMode = 'auto' | 'p1-99' | 'manual';
export type ToneCurve = 'linear' | 'log' | 'gamma';
export type ChannelOrderOverride = 'auto' | 'bgr' | 'rgb';
export type ValueFormat = 'dec' | 'hex' | 'norm';
export type MeasureTool = 'pan' | 'roi' | 'ruler';
export type PointCloudViewPreset = 'iso' | 'xy' | 'xz' | 'yz';
export type PointCloudColorMode = 'auto' | 'rgb' | 'height' | 'intensity' | 'solid';
export type HistogramScale = 'linear' | 'log';

export interface DisplayOptions {
    channelMode: ChannelMode;
    colormap: ColormapName;
    channelOrderOverride: ChannelOrderOverride;
    autoContrast: boolean;
    clipHighlight: boolean;
    nanHighlight: boolean;
    rangeMode: RangeMode;
    rangeMin: number | null;
    rangeMax: number | null;
    toneCurve: ToneCurve;
    gamma: number;
    valueFormat: ValueFormat;
}

export interface DisplayImage extends ImageVisualization {
    displayMode: DisplayMode;
}

export interface ViewState {
    scale: number;
    ox: number;
    oy: number;
}

export interface ViewChangeEvent extends ViewState {
    imageId: string;
    width: number;
    height: number;
}

export interface MeasureDrag {
    tool: 'roi' | 'ruler';
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

export interface RoiChannelStats {
    label: string;
    min: number;
    max: number;
    mean: number;
    std: number;
    nanCount?: number;
    infCount?: number;
}

export interface RoiStats {
    x: number;
    y: number;
    width: number;
    height: number;
    count: number;
    channels: RoiChannelStats[];
}

export interface LineProfileChannel {
    label: string;
    color: string;
    values: number[];
}

export interface LineProfile {
    distance: number;
    minValue: number;
    maxValue: number;
    channels: LineProfileChannel[];
}

export interface HistogramData {
    mode: 'gray' | 'rgb';
    total: number;
    maxVal: number;
    minVal?: number;
    rangeMax?: number;
    dtype?: ScalarType;
    gray?: Uint32Array;
    r?: Uint32Array;
    g?: Uint32Array;
    b?: Uint32Array;
    luma?: Uint32Array;
}

export interface HistogramView {
    data: HistogramData;
    mean: number;
    median: number;
    peak: number;
    meanR: number;
    meanG: number;
    meanB: number;
    plot: { left: number; width: number; top: number; bottom: number } | null;
    hoverBin: number;
}

export interface VsCodeApi<T = unknown> {
    postMessage(message: T): void;
    getState?(): unknown;
    setState?(state: unknown): void;
}

export type ImageMeta = Pick<ImageVisualization, 'width' | 'height' | 'channels' | 'dtype' | 'channelOrder' | 'isFile'>;
export type { ChannelOrder, ScalarType, VisualizationItem, DisplayMode };

declare global {
    function acquireVsCodeApi<T = unknown>(): VsCodeApi<T>;
}
