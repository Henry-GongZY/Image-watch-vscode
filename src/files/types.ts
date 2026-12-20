import { ChannelOrder, ImageVisualization, VisualizationItem } from '../core/visualization';

export interface FileLoadInput {
    id: string;
    name: string;
    extension: string;
    bytes: Uint8Array;
}

export interface FileRawData {
    width: number;
    height: number;
    channels: number;
    dtype: 'uint16';
    channelOrder: ChannelOrder;
    values: Uint16Array;
}

export interface FileLoadResult {
    item?: VisualizationItem;
    image?: ImageVisualization;
    rawData?: FileRawData;
}

export interface VisualizationFileLoader {
    readonly extensions: readonly string[];
    load(input: FileLoadInput): Promise<FileLoadResult>;
}
