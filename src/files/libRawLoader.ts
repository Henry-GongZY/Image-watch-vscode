import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import Worker from 'web-worker';
import { ImageVisualization } from '../core/visualization';
import { FileLoadInput, VisualizationFileLoader } from './types';

interface LibRawSettings {
    halfSize: boolean;
    outputBps: number;
    outputColor: number;
    useCameraWb: boolean;
}

interface LibRawMetadata {
    width: number;
    height: number;
    raw_width: number;
    raw_height: number;
    camera_make: string;
    camera_model: string;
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
    delete(): void;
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

    public async load(input: FileLoadInput): Promise<ImageVisualization> {
        const module = await getLibRawModule();
        const decoder = new module.LibRaw();
        try {
            decoder.open(input.bytes, {
                halfSize: true,
                outputBps: 16,
                outputColor: 1,
                useCameraWb: true
            });
            const metadata = decoder.metadata(false);
            const image = decoder.imageData();
            if (!image) { throw new Error('LibRaw returned no processed image data.'); }
            validateImageData(image);

            return {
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
        } catch (error) {
            throw new Error(`LibRaw could not decode ${input.name}: ${errorMessage(error)}`);
        } finally {
            decoder.delete();
        }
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
