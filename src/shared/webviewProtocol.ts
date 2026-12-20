import { VisualizationItem } from '../core/visualization';

export type DisplayMode = 'srgb' | 'raw';

export type ExtensionToWebviewMessage =
    | { type: 'updateImages'; images: VisualizationItem[] }
    | { type: 'switchTab'; tab: 'watch' | 'locals' }
    | { type: 'status'; message: string }
    | {
        type: 'imageRegion';
        requestId: string;
        imageId: string;
        x: number;
        y: number;
        width: number;
        height: number;
        stepX: number;
        stepY: number;
        mode: DisplayMode;
        pixelData: ArrayBuffer;
    }
    | {
        type: 'imageRegionError';
        requestId: string;
        imageId: string;
        message: string;
    };

export type WebviewToExtensionMessage =
    | { type: 'loadImage' }
    | { type: 'loadDroppedFile'; name: string; data: ArrayBuffer | Uint8Array }
    | { type: 'addFromDebug' }
    | { type: 'addWatchExpression'; expression: string }
    | { type: 'renameWatchExpression'; oldExpression: string; newExpression: string }
    | { type: 'removeImage'; id: string }
    | { type: 'reorderVisualizations'; orderedIds: string[] }
    | { type: 'clear' }
    | { type: 'refresh' }
    | {
        type: 'readImageRegion';
        requestId: string;
        imageId: string;
        x: number;
        y: number;
        width: number;
        height: number;
        stepX?: number;
        stepY?: number;
        mode?: DisplayMode;
    }
    | { type: 'pinItem'; id: string; mode?: DisplayMode }
    | { type: 'exportItem'; id: string; mode?: DisplayMode }
    | { type: 'exportRenderedPng'; id: string; pngBase64: string }
    | { type: 'copyText'; text: string };
