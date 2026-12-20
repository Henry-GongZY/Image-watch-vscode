import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import Worker from 'web-worker';
import { ImageVisualization } from '../core/visualization';
import { FileLoadInput, FileLoadResult, FileRawData, VisualizationFileLoader } from './types';

interface LibRawSettings {
    halfSize: boolean;
    outputBps: number;
    outputColor: number;
    useCameraWb: boolean;
    noInterpolation?: boolean;
    noAutoScale?: boolean;
}

interface LibRawMetadata {
    width: number;
    height: number;
    raw_width: number;
    raw_height: number;
    camera_make: string;
    camera_model: string;
    colors?: number;
    filters?: number;
}

interface LibRawImageData {
    width: number;
    height: number;
    colors: number;
    bits: number;
    dataSize: number;
    data: Uint8Array | Uint16Array;
}

interface LibRawDecoder {
    open(bytes: Uint8Array, settings: LibRawSettings): void;
    metadata(fullOutput: boolean): LibRawMetadata | undefined;
    imageData(): LibRawImageData | undefined;
    rawImageData?: () => LibRawRawImageData | undefined;
    dispose?: () => void;
    delete?: () => void;
}

interface LibRawRawImageData {
    raw_width: number;
    raw_height: number;
    top_margin: number;
    left_margin: number;
    width: number;
    height: number;
    data: Uint16Array;
}

interface LibRawModule {
    LibRaw: new () => LibRawDecoder;
}

type LibRawModuleFactory = (options: { wasmBinary: Uint8Array }) => Promise<LibRawModule>;

const dynamicImport = new Function('specifier', 'return import(specifier);') as
    (specifier: string) => Promise<{ default: LibRawModuleFactory }>;

let modulePromise: Promise<LibRawModule> | undefined;

export const LIBRAW_EXTENSIONS = Object.freeze([
    '3fr', 'arw', 'cr2', 'cr3', 'dng', 'erf', 'kdc', 'mef', 'mos', 'mrw',
    'nef', 'nrw', 'orf', 'pef', 'raf', 'raw', 'rw2', 'srw', 'x3f'
]);

export class LibRawLoader implements VisualizationFileLoader {
    public readonly extensions = LIBRAW_EXTENSIONS;

    public async load(input: FileLoadInput): Promise<FileLoadResult> {
        const module = await getLibRawModule();
        const decoder = new module.LibRaw();
        try {
            decoder.open(input.bytes, {
                halfSize: true,
                outputBps: 16,
                outputColor: 1,
                useCameraWb: true
            });
            const metadata = decoder.metadata(true);
            const image = decoder.imageData();
            if (!image) { throw new Error('LibRaw returned no processed image data.'); }
            validateImageData(image);

            const visualization: ImageVisualization = {
                id: input.id,
                kind: 'image',
                name: input.name,
                width: image.width,
                height: image.height,
                channels: image.colors,
                dtype: image.bits === 16 ? 'uint16' : 'uint8',
                channelOrder: image.colors === 1 ? 'gray' : (image.colors === 3 ? 'rgb' : 'rgba'),
                encoding: 'base64',
                base64Data: Buffer.from(
                    image.data.buffer,
                    image.data.byteOffset,
                    image.data.byteLength
                ).toString('base64'),
                isFile: false,
                source: 'file',
                typeInfo: formatTypeInfo(metadata),
                origin: { providerId: 'file', extractorId: 'libraw-wasm', runtime: 'LibRaw 0.22.1' }
            };
            const rawData = input.extension === 'dng'
                ? loadDngRawData(module, decoder, input, metadata, image)
                : undefined;
            if (rawData) {
                visualization.rawSource = toRawSource(rawData);
                return { item: visualization, image: visualization, rawData };
            }

            return { item: visualization, image: visualization };
        } catch (error) {
            throw new Error(`LibRaw could not decode ${input.name}: ${errorMessage(error)}`);
        } finally {
            disposeDecoder(decoder);
        }
    }
}

export function disposeDecoder(decoder: Pick<LibRawDecoder, 'dispose' | 'delete'>): void {
    try {
        if (typeof decoder.dispose === 'function') {
            decoder.dispose();
        } else if (typeof decoder.delete === 'function') {
            decoder.delete();
        }
    } catch {
        // Decoder cleanup must not replace a successful decode or its original error.
    }
}

export function validateImageData(image: LibRawImageData): void {
    if (!Number.isInteger(image.width) || !Number.isInteger(image.height) ||
        image.width <= 0 || image.height <= 0) {
        throw new Error(`invalid output dimensions ${image.width} x ${image.height}`);
    }
    if (![1, 3, 4].includes(image.colors)) {
        throw new Error(`unsupported output channel count ${image.colors}`);
    }
    if (image.bits !== 8 && image.bits !== 16) {
        throw new Error(`unsupported output bit depth ${image.bits}; the renderer supports 8- and 16-bit pixels`);
    }
    const bytesPerSample = image.bits / 8;
    const expectedBytes = image.width * image.height * image.colors * bytesPerSample;
    if (image.data.byteLength !== expectedBytes || image.dataSize !== expectedBytes) {
        throw new Error(`output byte length mismatch: expected ${expectedBytes}, got ${image.data.byteLength}`);
    }
}

export function validateRawImageData(image: LibRawRawImageData): void {
    if (![image.raw_width, image.raw_height, image.width, image.height].every(value =>
        Number.isInteger(value) && value > 0)) {
        throw new Error(`invalid raw dimensions ${image.raw_width} x ${image.raw_height}`);
    }
    if (!Number.isInteger(image.top_margin) || !Number.isInteger(image.left_margin) ||
        image.top_margin < 0 || image.left_margin < 0 ||
        image.top_margin + image.height > image.raw_height ||
        image.left_margin + image.width > image.raw_width) {
        throw new Error('invalid raw visible-area margins');
    }
    const expectedBytes = image.raw_width * image.raw_height * 2;
    if (image.data.byteLength !== expectedBytes) {
        throw new Error(`raw byte length mismatch: expected ${expectedBytes}, got ${image.data.byteLength}`);
    }
}

function loadDngRawData(
    module: LibRawModule,
    decoder: LibRawDecoder,
    input: FileLoadInput,
    metadata: LibRawMetadata | undefined,
    image: LibRawImageData
): FileRawData | undefined {
    try {
        const raw = decoder.rawImageData ? decoder.rawImageData() : undefined;
        if (raw) {
            validateRawImageData(raw);
            return {
                width: raw.raw_width,
                height: raw.raw_height,
                channels: 1,
                dtype: 'uint16',
                channelOrder: 'gray',
                values: new Uint16Array(raw.data)
            };
        }
        if (isDirectColorDng(metadata, image)) {
            return loadDirectColorDngData(module, input);
        }
    } catch {
        // A missing raw plane must not make the LibRaw-rendered image unusable.
    }
    return undefined;
}

function isDirectColorDng(metadata: LibRawMetadata | undefined, image: LibRawImageData): boolean {
    return image.colors > 1 && metadata?.colors === image.colors && metadata.filters === 0;
}

function loadDirectColorDngData(module: LibRawModule, input: FileLoadInput): FileRawData | undefined {
    const decoder = new module.LibRaw();
    try {
        decoder.open(input.bytes, {
            halfSize: true,
            outputBps: 16,
            outputColor: 0,
            useCameraWb: false,
            noInterpolation: true,
            noAutoScale: true
        });
        const image = decoder.imageData();
        if (!image) { return undefined; }
        validateImageData(image);
        if (image.bits !== 16 || image.colors < 2) { return undefined; }
        return {
            width: image.width,
            height: image.height,
            channels: image.colors,
            dtype: 'uint16',
            channelOrder: image.colors === 3 ? 'rgb' : 'rgba',
            values: copyUint16Values(image.data)
        };
    } catch {
        return undefined;
    } finally {
        disposeDecoder(decoder);
    }
}

function copyUint16Values(data: Uint8Array | Uint16Array): Uint16Array {
    if (data instanceof Uint16Array) { return new Uint16Array(data); }
    if (data.byteLength % 2 !== 0) { throw new Error('16-bit image data has an odd byte length'); }
    const values = new Uint16Array(data.byteLength / 2);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let index = 0; index < values.length; index++) {
        values[index] = view.getUint16(index * 2, true);
    }
    return values;
}

function toRawSource(rawData: FileRawData): NonNullable<ImageVisualization['rawSource']> {
    return {
        kind: 'file',
        width: rawData.width,
        height: rawData.height,
        channels: rawData.channels,
        dtype: rawData.dtype,
        channelOrder: rawData.channelOrder
    };
}

function formatTypeInfo(metadata: LibRawMetadata | undefined): string {
    if (!metadata) { return 'RAW (LibRaw)'; }
    const camera = [metadata.camera_make, metadata.camera_model].filter(Boolean).join(' ').trim();
    const dimensions = metadata.raw_width > 0 && metadata.raw_height > 0
        ? `${metadata.raw_width} x ${metadata.raw_height}`
        : `${metadata.width} x ${metadata.height}`;
    return [camera, `RAW ${dimensions}`].filter(Boolean).join(' | ');
}

async function getLibRawModule(): Promise<LibRawModule> {
    modulePromise ??= initializeLibRawModule();
    return modulePromise;
}

async function initializeLibRawModule(): Promise<LibRawModule> {
    const entryPath = require.resolve('libraw-wasm');
    const distDirectory = path.dirname(entryPath);
    const modulePath = path.join(distDirectory, 'libraw.js');
    const wasmPath = path.join(distDirectory, 'libraw.wasm');

    const workerGlobal = globalThis as typeof globalThis & { Worker?: typeof Worker };
    workerGlobal.Worker ??= Worker;

    const [{ default: factory }, wasmBinary] = await Promise.all([
        dynamicImport(pathToFileURL(modulePath).href),
        fs.promises.readFile(wasmPath)
    ]);
    return factory({ wasmBinary });
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
