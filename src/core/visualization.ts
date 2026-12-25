export type VisualizationKind = 'image' | 'pointCloud' | 'plot' | 'watchStatus';
export type VisualizationSource = 'file' | 'scan' | 'watch';
export type ScalarType = 'uint8' | 'uint16' | 'int16' | 'int32' | 'float16' | 'float32' | 'float64' | 'unknown';
export type NativeScalarFormat =
    | 'uint8'
    | 'int8'
    | 'uint16'
    | 'int16'
    | 'int32'
    | 'uint32'
    | 'int64'
    | 'uint64'
    | 'float16'
    | 'bfloat16'
    | 'float32'
    | 'float64'
    | 'bool'
    | 'float8_e4m3fn'
    | 'float8_e4m3fnuz';
export type WatchStatus = 'normal' | 'refreshing' | 'invalid' | 'error';

export interface VisualizationOrigin {
    providerId: string;
    extractorId: string;
    runtime?: string;
}

export interface VisualizationBase {
    id: string;
    kind: VisualizationKind;
    name: string;
    source: VisualizationSource;
    typeInfo?: string;
    origin?: VisualizationOrigin;
    watchStatus?: WatchStatus;
    watchError?: string;
}

export type ChannelOrder = 'gray' | 'rg' | 'rgb' | 'bgr' | 'rgba' | 'bgra' | 'unknown';

export interface NativeImageBuffer {
    kind: 'opencv-cpu' | 'opencv-gpu';
    stagingKey: string;
    /** Set after a native staging buffer has been allocated. */
    memoryReference?: string;
    capacityBytes?: number;
    rowStride?: number;
    thumbnailWidth?: number;
    thumbnailHeight?: number;
    thumbnailStepX?: number;
    thumbnailStepY?: number;
    matTypeCode?: number;
}

export interface DapImageDataSource {
    kind: 'dap';
    expression: string;
    frameId: number;
    byteLength: number;
    conversion?: 'normalize-uint8' | 'scale-255-uint8' | 'clamp-uint8' | 'cast-float32' | 'cast-int16' | 'cast-uint8' | 'bool-uint8';
    /** Direct debugger memory backing for native containers such as cv::Mat. */
    memoryReference?: string;
    byteOffset?: number;
    rowStride?: number;
    planeStride?: number;
    columnMajor?: boolean;
    elementBytes?: number;
    nativeFormat?: NativeScalarFormat;
    /** Optional debugger-side native buffer that is refreshed per region. */
    nativeBuffer?: NativeImageBuffer;
}

export interface FileImageDataSource {
    kind: 'file';
    width: number;
    height: number;
    channels: number;
    dtype: ScalarType;
    channelOrder: ChannelOrder;
}

export interface ImageVisualization extends VisualizationBase {
    kind: 'image';
    width: number;
    height: number;
    channels: number;
    dtype: ScalarType;
    channelOrder: ChannelOrder;
    encoding: 'base64' | 'raw' | 'dap' | 'file';
    pixelData?: ArrayBuffer;
    base64Data?: string;
    dataSource?: DapImageDataSource;
    rawSource?: FileImageDataSource;
    contentFingerprint?: string;
    defaultAutoContrast?: boolean;
    isFile: boolean;
    mimeType?: string;
}

export interface PointCloudBounds {
    min: [number, number, number];
    max: [number, number, number];
}

export interface PointCloudAttribute {
    name: string;
    components: number;
    dtype: ScalarType;
    encoding: 'base64' | 'raw';
    base64Data?: string;
    rawData?: ArrayBuffer;
}

export interface PointCloudVisualization extends VisualizationBase {
    kind: 'pointCloud';
    pointCount: number;
    totalPointCount?: number;
    bounds?: PointCloudBounds;
    contentFingerprint?: string;
    isFile?: boolean;
    positions: PointCloudAttribute;
    colors?: PointCloudAttribute;
    intensity?: PointCloudAttribute;
}

export type PlotMode = 'line' | 'scatter';

export interface PlotStats {
    count: number;
    totalCount: number;
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
    yMean: number;
    yStd: number;
    nanCount: number;
    infCount: number;
}

export interface PlotVisualization extends VisualizationBase {
    kind: 'plot';
    plotMode: PlotMode;
    pointCount: number;
    totalPointCount?: number;
    /** Float64 LE X coordinates; present for scatter plots or downsampled line plots. */
    xData?: ArrayBuffer;
    /** Float64 LE Y coordinates. */
    yData: ArrayBuffer;
    xLabel?: string;
    yLabel?: string;
    stats: PlotStats;
    contentFingerprint?: string;
    isFile?: boolean;
}

export interface WatchStatusVisualization extends VisualizationBase {
    kind: 'watchStatus';
    source: 'watch';
    watchStatus: Exclude<WatchStatus, 'normal'>;
    watchError?: string;
}

export type VisualizationItem = ImageVisualization | PointCloudVisualization | PlotVisualization | WatchStatusVisualization;

export function isImageVisualization(item: VisualizationItem): item is ImageVisualization {
    return item.kind === 'image';
}

export function isPointCloudVisualization(item: VisualizationItem): item is PointCloudVisualization {
    return item.kind === 'pointCloud';
}

export function isPlotVisualization(item: VisualizationItem): item is PlotVisualization {
    return item.kind === 'plot';
}
