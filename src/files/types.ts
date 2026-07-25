import { ImageVisualization } from '../core/visualization';

export interface FileLoadInput {
    id: string;
    name: string;
    extension: string;
    bytes: Uint8Array;
}

export interface VisualizationFileLoader {
    readonly extensions: readonly string[];
    load(input: FileLoadInput): Promise<ImageVisualization>;
}
