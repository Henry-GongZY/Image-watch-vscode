import type { ImageVisualization } from '../../src/core/visualization';
import { binaryPixels, bytesPerSample, fillRgba } from './imageRenderer';
import type { VisualizationItem } from './types';

export interface PackedThumbnail {
    bytes: Uint8Array;
    width: number;
    height: number;
}

interface PendingThumbnail {
    id: string;
    fingerprint?: string;
    width: number;
    height: number;
    channels: number;
    dtype: ImageVisualization['dtype'];
}

interface QueuedThumbnail {
    id: string;
    width: number;
    height: number;
}

export interface ThumbnailLoaderOptions {
    thumbWidth: number;
    thumbHeight: number;
    maxConcurrent?: number;
    getImages: () => readonly VisualizationItem[];
    requestRegion: (request: {
        requestId: string;
        imageId: string;
        x: number;
        y: number;
        width: number;
        height: number;
        stepX: number;
        stepY: number;
    }) => void;
    onThumbnailReady: (image: ImageVisualization, packed: PackedThumbnail) => void;
}

export function drawPackedThumbnail(
    canvas: HTMLCanvasElement,
    image: Pick<ImageVisualization, 'channels' | 'channelOrder' | 'dtype'>,
    packed: PackedThumbnail
): void {
    canvas.width = packed.width;
    canvas.height = packed.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }
    const pixels = ctx.createImageData(packed.width, packed.height);
    fillRgba(pixels.data, packed.bytes, image.channels, image.channelOrder, image.dtype);
    ctx.putImageData(pixels, 0, 0);
}

export function createThumbnailLoader(options: ThumbnailLoaderOptions) {
    const maxConcurrent = options.maxConcurrent ?? 2;
    let requestCounter = 0;
    let activeCount = 0;
    const queue: QueuedThumbnail[] = [];
    const queued = new Set<string>();
    const pending = new Map<string, PendingThumbnail>();
    const cache = new Map<string, PackedThumbnail>();

    function pump(): void {
        const images = options.getImages();
        while (activeCount < maxConcurrent && queue.length > 0) {
            const request = queue.shift();
            if (!request) { break; }
            const image = images.find(item => item.id === request.id);
            if (!image || image.kind !== 'image' || image.encoding !== 'dap' ||
                image.width !== request.width || image.height !== request.height) {
                queued.delete(request.id);
                continue;
            }
            const step = Math.max(1, Math.ceil(Math.max(image.width / options.thumbWidth, image.height / options.thumbHeight)));
            const width = Math.ceil(image.width / step);
            const height = Math.ceil(image.height / step);
            const requestId = `thumbnail_${++requestCounter}`;
            pending.set(requestId, {
                id: image.id,
                fingerprint: image.contentFingerprint,
                width,
                height,
                channels: image.channels,
                dtype: image.dtype
            });
            activeCount++;
            options.requestRegion({ requestId, imageId: image.id, x: 0, y: 0, width, height, stepX: step, stepY: step });
        }
    }

    function requestRawThumbnail(imgData: ImageVisualization, canvas?: HTMLCanvasElement): void {
        if (imgData.base64Data || imgData.pixelData || imgData.encoding !== 'dap' ||
            !imgData.dataSource || !(imgData.width > 0) || !(imgData.height > 0) ||
            cache.has(imgData.id) || queued.has(imgData.id) ||
            Array.from(pending.values()).some(entry => entry.id === imgData.id)) {
            const cached = cache.get(imgData.id);
            if (cached && canvas) {
                drawPackedThumbnail(canvas, imgData, cached);
            }
            return;
        }
        queued.add(imgData.id);
        queue.push({ id: imgData.id, width: imgData.width, height: imgData.height });
        pump();
    }

    function handleThumbnailMessage(message: {
        type: string;
        requestId?: string;
        width?: number;
        height?: number;
        pixelData?: unknown;
    }): boolean {
        if (typeof message.requestId !== 'string' || !message.requestId.startsWith('thumbnail_')) {
            return false;
        }
        const entry = pending.get(message.requestId);
        if (!entry) { return true; }
        pending.delete(message.requestId);
        queued.delete(entry.id);
        activeCount = Math.max(0, activeCount - 1);

        const image = options.getImages().find(item => item.id === entry.id);
        const isCurrent = Boolean(image && image.kind === 'image' && image.contentFingerprint === entry.fingerprint);
        const bytes = binaryPixels(message);
        if (isCurrent && image && image.kind === 'image' && message.type === 'imageRegion' && bytes &&
            message.width === entry.width && message.height === entry.height) {
            const bytesPerSampleCount = bytesPerSample(entry.dtype);
            const expected = entry.width * entry.height * entry.channels * bytesPerSampleCount;
            if (bytes.length >= expected) {
                const packed: PackedThumbnail = { bytes, width: entry.width, height: entry.height };
                cache.set(entry.id, packed);
                options.onThumbnailReady(image, packed);
            }
        }
        if (image && image.kind === 'image' && !isCurrent) {
            requestRawThumbnail(image);
        }
        pump();
        return true;
    }

    function prune(validIds: ReadonlySet<string>, changedIds: ReadonlySet<string>): void {
        for (const id of cache.keys()) {
            if (!validIds.has(id) || changedIds.has(id)) { cache.delete(id); }
        }
        for (const id of queued) {
            if (!validIds.has(id) || changedIds.has(id)) { queued.delete(id); }
        }
        for (let index = queue.length - 1; index >= 0; index--) {
            if (!validIds.has(queue[index].id) || changedIds.has(queue[index].id)) {
                queue.splice(index, 1);
            }
        }
    }

    return {
        requestRawThumbnail,
        handleThumbnailMessage,
        prune,
        getCache: () => cache
    };
}
