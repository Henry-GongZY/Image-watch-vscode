import { ImageVisualization } from '../core/visualization';
import { FileLoadInput, VisualizationFileLoader } from './types';

const MIME_TYPES: Readonly<Record<string, string>> = {
    bmp: 'image/bmp',
    gif: 'image/gif',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    png: 'image/png',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    webp: 'image/webp'
};

export class EncodedImageLoader implements VisualizationFileLoader {
    public readonly extensions = Object.freeze(Object.keys(MIME_TYPES));

    public async load(input: FileLoadInput): Promise<ImageVisualization> {
        const mimeType = MIME_TYPES[input.extension];
        if (!mimeType) { throw new Error(`Unsupported encoded image format: .${input.extension}`); }

        return {
            id: input.id,
            kind: 'image',
            name: input.name,
            width: 0,
            height: 0,
            channels: 0,
            dtype: 'uint8',
            channelOrder: 'unknown',
            encoding: 'base64',
            base64Data: Buffer.from(input.bytes).toString('base64'),
            isFile: true,
            mimeType,
            source: 'file',
            origin: { providerId: 'file', extractorId: 'encoded-image' }
        };
    }
}
