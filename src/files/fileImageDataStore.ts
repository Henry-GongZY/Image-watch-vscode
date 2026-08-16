import { FileRawData } from './types';

export interface FileImageRegion {
    x: number;
    y: number;
    width: number;
    height: number;
    stepX?: number;
    stepY?: number;
}

export class FileImageDataStore {
    private readonly data = new Map<string, FileRawData>();

    public add(id: string, rawData: FileRawData): void {
        this.data.set(id, rawData);
    }

    public remove(id: string): void {
        this.data.delete(id);
    }

    public clear(): void {
        this.data.clear();
    }

    public readRegion(id: string, region: FileImageRegion): Uint8Array | null {
        const rawData = this.data.get(id);
        if (!rawData || !Number.isInteger(rawData.channels) || rawData.channels <= 0) { return null; }

        const stepX = region.stepX ?? 1;
        const stepY = region.stepY ?? 1;
        const lastX = region.x + (region.width - 1) * stepX;
        const lastY = region.y + (region.height - 1) * stepY;
        const sampleCount = rawData.width * rawData.height * rawData.channels;
        if (rawData.values.length !== sampleCount ||
            !Number.isInteger(region.x) || !Number.isInteger(region.y) ||
            !Number.isInteger(region.width) || !Number.isInteger(region.height) ||
            region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0 ||
            !Number.isInteger(stepX) || !Number.isInteger(stepY) || stepX <= 0 || stepY <= 0 ||
            lastX >= rawData.width || lastY >= rawData.height) {
            return null;
        }

        const bytesPerSample = 2;
        const rowSamples = region.width * rawData.channels;
        const output = new Uint8Array(region.height * rowSamples * bytesPerSample);
        const outputView = new DataView(output.buffer);
        for (let outputY = 0; outputY < region.height; outputY++) {
            const sourceY = region.y + outputY * stepY;
            for (let outputX = 0; outputX < region.width; outputX++) {
                const sourcePixel = (sourceY * rawData.width + region.x + outputX * stepX) * rawData.channels;
                const targetPixel = (outputY * rowSamples + outputX * rawData.channels) * bytesPerSample;
                for (let channel = 0; channel < rawData.channels; channel++) {
                    outputView.setUint16(
                        targetPixel + channel * bytesPerSample,
                        rawData.values[sourcePixel + channel],
                        true
                    );
                }
            }
        }
        return output;
    }
}
