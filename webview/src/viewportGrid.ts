import type { ImageVisualization } from '../../src/core/visualization';
import {
    b64ToU8,
    fillRgbaWithOptions,
    formatSampleValue,
    bytesPerSample
} from './imageRenderer';
import { DEFAULT_DISPLAY_OPTIONS } from './statePersistence';
import type { DisplayOptions } from './types';

export interface TileDestination {
    x: number;
    y: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

export function alignedTileDestination(
    tile: { left: number; top: number; width: number; height: number },
    scale: number,
    ox: number,
    oy: number,
    dpr: number
): TileDestination {
    const ratio = Math.max(1, dpr || 1);
    const x = Math.round((ox + tile.left * scale) * ratio) / ratio;
    const y = Math.round((oy + tile.top * scale) * ratio) / ratio;
    const right = Math.round((ox + (tile.left + tile.width) * scale) * ratio) / ratio;
    const bottom = Math.round((oy + (tile.top + tile.height) * scale) * ratio) / ratio;
    return { x, y, right, bottom, width: right - x, height: bottom - y };
}

function defaultRawBytes(image: Pick<ImageVisualization, 'isFile' | 'pixelData' | 'base64Data'>): Uint8Array | null {
    if (image.isFile) { return null; }
    if (image.pixelData instanceof ArrayBuffer) { return new Uint8Array(image.pixelData); }
    if (image.base64Data) { return b64ToU8(image.base64Data); }
    return null;
}

export function drawRawThumbnail(
    canvas: HTMLCanvasElement,
    image: Pick<ImageVisualization, 'width' | 'height' | 'channels' | 'dtype' | 'channelOrder' | 'isFile' | 'pixelData' | 'base64Data'>,
    getRaw: (img: Pick<ImageVisualization, 'isFile' | 'pixelData' | 'base64Data'>) => Uint8Array | null = defaultRawBytes
): void {
    if (!image.base64Data && !image.pixelData) {
        canvas.width = 64;
        canvas.height = 48;
        const ctx = canvas.getContext('2d');
        if (ctx) {
            ctx.fillStyle = '#555';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        return;
    }
    const raw = getRaw(image);
    if (!raw) { return; }
    const ratio = Math.min(1, 64 / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * ratio));
    const height = Math.max(1, Math.round(image.height * ratio));
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }
    const pixels = ctx.createImageData(width, height);
    const bps = bytesPerSample(image.dtype);
    const ch = image.channels;
    const sampled = new Uint8Array(width * height * ch * bps);
    for (let y = 0; y < height; y++) {
        const sourceY = Math.min(image.height - 1, Math.floor((y + 0.5) / ratio));
        for (let x = 0; x < width; x++) {
            const sourceX = Math.min(image.width - 1, Math.floor((x + 0.5) / ratio));
            const srcOff = (sourceY * image.width + sourceX) * ch * bps;
            const dstOff = (y * width + x) * ch * bps;
            sampled.set(raw.subarray(srcOff, srcOff + ch * bps), dstOff);
        }
    }
    fillRgbaWithOptions(pixels.data, sampled, ch, image.channelOrder, image.dtype, DEFAULT_DISPLAY_OPTIONS);
    ctx.putImageData(pixels, 0, 0);
}

export function drawViewportGrid(
    ctx: CanvasRenderingContext2D,
    image: Pick<ImageVisualization, 'channels' | 'dtype'>,
    view: { scale: number; ox: number; oy: number },
    rect: { x0: number; y0: number; x1: number; y1: number },
    displayOptions: Pick<DisplayOptions, 'valueFormat'>,
    readSample: (x: number, y: number, channel: number) => number | null
): void {
    if (view.scale < 10) { return; }
    ctx.beginPath();
    for (let x = rect.x0; x <= rect.x1; x++) {
        const screenX = Math.round(view.ox + x * view.scale) + 0.5;
        ctx.moveTo(screenX, view.oy + rect.y0 * view.scale);
        ctx.lineTo(screenX, view.oy + rect.y1 * view.scale);
    }
    for (let y = rect.y0; y <= rect.y1; y++) {
        const screenY = Math.round(view.oy + y * view.scale) + 0.5;
        ctx.moveTo(view.ox + rect.x0 * view.scale, screenY);
        ctx.lineTo(view.ox + rect.x1 * view.scale, screenY);
    }
    ctx.strokeStyle = 'rgba(232,232,232,0.58)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const fontSize = Math.max(9, Math.min(12, Math.floor(view.scale / 5)));
    const lineHeight = fontSize + 1;
    const valueCount = Math.max(1, Math.min(4, image.channels || 3));
    const labelHeight = valueCount * lineHeight + 4;
    if (view.scale < Math.max(42, labelHeight + 6)) { return; }
    ctx.font = `${fontSize}px Consolas, "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const sampleProbe = image.dtype === 'uint16'
        ? '65535'
        : (image.dtype === 'int16' || image.dtype === 'int32' || image.dtype === 'float32' || image.dtype === 'float64'
            ? '-1.23e+2'
            : '255');
    const labelWidth = Math.ceil(ctx.measureText(sampleProbe).width) + 8;
    for (let y = rect.y0; y < rect.y1; y++) {
        for (let x = rect.x0; x < rect.x1; x++) {
            const values: number[] = [];
            let complete = true;
            for (let channel = 0; channel < image.channels; channel++) {
                const value = readSample(x, y, channel);
                if (value === null) { complete = false; } else { values.push(value); }
            }
            if (!complete) { continue; }
            const sx = Math.round(view.ox + x * view.scale);
            const sy = Math.round(view.oy + y * view.scale);
            const sw = Math.round(view.ox + (x + 1) * view.scale) - sx;
            const sh = Math.round(view.oy + (y + 1) * view.scale) - sy;
            if (labelWidth + 6 > sw || labelHeight + 6 > sh) { continue; }
            const labelX = Math.round(sx + (sw - labelWidth) / 2);
            const labelY = Math.round(sy + (sh - labelHeight) / 2);
            ctx.fillStyle = 'rgba(238,238,238,0.72)';
            ctx.fillRect(labelX, labelY, labelWidth, labelHeight);
            ctx.strokeStyle = 'rgba(20,20,20,0.32)';
            ctx.strokeRect(labelX + 0.5, labelY + 0.5, labelWidth - 1, labelHeight - 1);
            ctx.fillStyle = 'rgba(12,12,12,0.96)';
            for (let index = 0; index < values.length; index++) {
                ctx.fillText(
                    formatSampleValue(values[index], image.dtype, displayOptions.valueFormat),
                    labelX + labelWidth / 2,
                    labelY + 2 + lineHeight * (index + 0.5)
                );
            }
        }
    }
}

export function formatViewportPixel(
    image: Pick<ImageVisualization, 'channels' | 'dtype' | 'channelOrder'>,
    x: number,
    y: number,
    values: number[],
    displayOptions: Pick<DisplayOptions, 'valueFormat' | 'channelOrderOverride'>
): string {
    const fmt = displayOptions.valueFormat;
    const fv = (v: number) => formatSampleValue(v, image.dtype, fmt);
    const order = displayOptions.channelOrderOverride === 'bgr' || displayOptions.channelOrderOverride === 'rgb'
        ? displayOptions.channelOrderOverride
        : (image.channelOrder || 'rgb');
    let info = `(${x}, ${y})   `;
    if (image.channels === 1) { info += `val = ${fv(values[0])}`; }
    else if (image.channels === 2) { info += `C0:${fv(values[0])}  C1:${fv(values[1])}`; }
    else if (order === 'rgb' || order === 'rgba') { info += `R:${fv(values[0])}  G:${fv(values[1])}  B:${fv(values[2])}`; }
    else { info += `B:${fv(values[0])}  G:${fv(values[1])}  R:${fv(values[2])}`; }
    if (image.channels === 4) { info += `  A:${fv(values[3])}`; }
    return info;
}
