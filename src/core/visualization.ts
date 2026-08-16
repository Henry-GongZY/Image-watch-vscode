export type VisualizationKind = 'image' | 'pointCloud' | 'watchStatus';
export type VisualizationSource = 'file' | 'scan' | 'watch';
export type ScalarType = 'uint8' | 'uint16' | 'int16' | 'int32' | 'float16' | 'float32' | 'float64' | 'unknown';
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

export type ChannelOrder = 'gray' | 'rgb' | 'bgr' | 'rgba' | 'bgra' | 'unknown';

export interface DapImageDataSource {
    kind: 'dap';
    expression: string;
    frameId: number;
    byteLength: number;
    conversion?: 'normalize-uint8';
    /** Direct debugger memory backing for native containers such as cv::Mat. */
    memoryReference?: string;
    byteOffset?: number;
    rowStride?: number;
    elementBytes?: number;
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
    encoding: 'base64' | 'dap' | 'file';
    base64Data?: string;
    dataSource?: DapImageDataSource;
    rawSource?: FileImageDataSource;
    contentFingerprint?: string;
    isFile: boolean;
    mimeType?: string;
}

export interface PointCloudAttribute {
    name: string;
    components: number;
    dtype: ScalarType;
    encoding: 'base64';
    base64Data: string;
}

export interface PointCloudVisualization extends VisualizationBase {
    kind: 'pointCloud';
    pointCount: number;
    positions: PointCloudAttribute;
    colors?: PointCloudAttribute;
    intensity?: PointCloudAttribute;
}

export interface WatchStatusVisualization extends VisualizationBase {
    kind: 'watchStatus';
    source: 'watch';
    watchStatus: Exclude<WatchStatus, 'normal'>;
    watchError?: string;
}

export type VisualizationItem = ImageVisualization | PointCloudVisualization | WatchStatusVisualization;

export function isImageVisualization(item: VisualizationItem): item is ImageVisualization {
    return item.kind === 'image';
}
