import { createHash } from 'crypto';
import { DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { isValidImageSize } from '../../core/imageLayout';
import { fingerprintDapImage } from '../../debug/imageFingerprint';
import { DapClient, DapTargetRunningError } from '../../debug/dapClient';
import { deferNativeCleanup } from '../../debug/nativeResourceCleanup';
import { isDebugSessionStopped } from '../../debug/sessionState';
import { ImageRegion, readDapImageRegion } from '../../debug/imageRegion';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import { imageWatchLog, imageWatchWarn } from '../../debug/logger';

const CUDA_EVALUATE_ERRORS = /(Operator|Cannot evaluate|No type information|no symbol|undefined|error C|no instance|argument list|cannot be invoked|invalid|ambiguous|not found)/i;
const GPU_BUFFER_WIDTH = 1024;
const GPU_BUFFER_HEIGHT = 1024;
const GPU_BUFFER_CHANNELS = 4;
const GPU_BUFFER_BYTES = GPU_BUFFER_WIDTH * GPU_BUFFER_HEIGHT * GPU_BUFFER_CHANNELS;

interface MatMetadata {
    width: number;
    height: number;
    channels: number;
    elementBytes: number;
    rowStride: number;
    depth: number;
    channelShift: number;
}

interface MatFlagsMetadata {
    channels: number;
    depth: number;
    elementBytes: number;
    channelShift: number;
}

interface NativeMatStaging {
    pointer: string;
    memoryReference: string;
    capacityBytes: number;
    ownsBuffer: boolean;
    allocationModule?: string;
    dap: DapClient;
    frameId: number;
    width: number;
    height: number;
    channels: number;
    typeCode: number;
    rowStride: number;
    thumbnailWidth: number;
    thumbnailHeight: number;
    thumbnailStepX: number;
    thumbnailStepY: number;
    bufferChannels: number;
    lock: Promise<void>;
    thumbnailBytes?: Uint8Array;
}

export class OpenCvMatExtractor implements ContainerExtractor {
    public readonly id = 'opencv-mat';
    private readonly gpuStaging = new Map<string, NativeMatStaging>();
    private readonly cpuStaging = new Map<string, NativeMatStaging>();
    private readonly gpuModuleCache = new Map<string, { allocModule?: string; loadedModules?: string[] }>();

    public canExtract(target: ExtractionTarget): boolean {
        if (!target.type) { return true; }
        return /GpuMat|cv::.*Mat/i.test(target.type);
    }

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        const started = Date.now();
        const gpu = this.isGpuMat(target.type);
        this.trace(gpu, `extract start expression=${target.expression} type=${target.type ?? '<unknown>'} ` +
            `source=${context.source} frameId=${context.frameId} variablesReference=${target.variablesReference ?? 0}`);
        try {
            const children = target.variablesReference
                ? await context.dap.getVariables(target.variablesReference)
                : [];
            this.trace(gpu, `children loaded count=${children.length}`);
            const metadata = await this.readMetadata(target.expression, children, context);
            if (!metadata || metadata.elementBytes !== 1 || !isValidImageSize(metadata)) {
                this.trace(gpu, 'extract skipped: invalid or unsupported metadata', metadata);
                return null;
            }

            const byteCount = metadata.width * metadata.height * metadata.channels;
            this.trace(gpu, `metadata width=${metadata.width} height=${metadata.height} channels=${metadata.channels} ` +
                `depth=${metadata.depth} elementBytes=${metadata.elementBytes} rowStride=${metadata.rowStride} byteCount=${byteCount}`);
            if (!Number.isSafeInteger(byteCount) || byteCount <= 0) {
                this.trace(gpu, `extract skipped: byteCount outside safe range (${byteCount})`);
                return null;
            }

            const isGpu = this.isGpuMat(target.type);
            const dataChild = this.findDataChild(children);
            let memoryReference: string | undefined;
            let rowStride = metadata.rowStride;
            let staging: NativeMatStaging | null = null;
            let nativeBuffer: NonNullable<DapImageDataSource['nativeBuffer']> | undefined;
            const matTypeCode = ((metadata.channels - 1) << metadata.channelShift) | metadata.depth;
            if (isGpu) {
                staging = await this.ensureGpuStaging(target.expression, metadata, context);
                if (!staging) {
                    this.trace(true, 'extract skipped: GPU staging unavailable');
                    return null;
                }
                memoryReference = staging.memoryReference;
                rowStride = staging.rowStride;
                nativeBuffer = {
                    kind: 'opencv-gpu',
                    stagingKey: `${context.dap.session.id}:${target.expression}`,
                    memoryReference: staging.memoryReference,
                    capacityBytes: staging.capacityBytes,
                    rowStride: staging.rowStride,
                    thumbnailWidth: staging.thumbnailWidth,
                    thumbnailHeight: staging.thumbnailHeight,
                    thumbnailStepX: staging.thumbnailStepX,
                    thumbnailStepY: staging.thumbnailStepY,
                    matTypeCode
                };
            } else {
                memoryReference = dataChild?.memoryReference ?? target.variable?.memoryReference;
                if (!memoryReference) { memoryReference = this.pointerResult(dataChild?.value); }
                if (!memoryReference && context.source !== 'scan') {
                    const pointer = await context.dap.evaluate(`${target.expression}.data`, context.frameId, 'watch');
                    memoryReference = pointer.memoryReference ?? this.pointerResult(pointer.result);
                }
                // Keep CPU Mat extraction lazy. The marker lets the first
                // sampled viewport request promote itself to a native,
                // bounded thumbnail without doing that work for variables
                // that the user never opens.
                nativeBuffer = {
                    kind: 'opencv-cpu',
                    stagingKey: `${context.dap.session.id}:${target.expression}`,
                    matTypeCode
                };
                const previousCpuStaging = this.cpuStaging.get(nativeBuffer.stagingKey);
                if (previousCpuStaging) {
                    // A watch refresh can happen without a new debug session.
                    // Retain the allocation, but force the next overview to
                    // refresh its contents for the new stopped frame/value.
                    previousCpuStaging.thumbnailWidth = 0;
                    previousCpuStaging.thumbnailHeight = 0;
                    previousCpuStaging.thumbnailStepX = 0;
                    previousCpuStaging.thumbnailStepY = 0;
                    previousCpuStaging.thumbnailBytes = undefined;
                }
            }
            if (!memoryReference || /^0x0+$/i.test(memoryReference)) {
                this.trace(gpu, 'extract skipped: memory reference unavailable');
                return null;
            }

            const dataSource: DapImageDataSource = {
                kind: 'dap',
                expression: target.expression,
                frameId: context.frameId,
                byteLength: byteCount,
                memoryReference,
                rowStride,
                elementBytes: metadata.elementBytes,
                nativeBuffer
            };
            let contentFingerprint: string | null = null;
            if (isGpu) {
                contentFingerprint = await this.fingerprintNativeThumbnail(
                    context.dap, staging!, metadata, target.expression);
            } else if (Math.max(metadata.width, metadata.height) > GPU_BUFFER_WIDTH) {
                // For very large CPU Mats, the thumbnail is needed by the UI
                // immediately after extraction anyway. Generate it once here
                // so fingerprinting and the first overview share the same
                // packed bytes instead of doing sampled DAP reads followed by
                // a second native resize/read sequence.
                const cpuImage = {
                    name: target.expression,
                    width: metadata.width,
                    height: metadata.height,
                    channels: metadata.channels,
                    dtype: 'uint8' as const,
                    dataSource
                } as Pick<ImageVisualization, 'name' | 'width' | 'height' | 'channels' | 'dtype' | 'dataSource'>;
                staging = await this.ensureCpuStaging(cpuImage, nativeBuffer!, context.dap);
                if (staging) {
                    contentFingerprint = await this.fingerprintNativeThumbnail(
                        context.dap, staging, metadata, target.expression);
                }
            }
            if (!contentFingerprint) {
                contentFingerprint = await fingerprintDapImage(context.dap, {
                    width: metadata.width,
                    height: metadata.height,
                    channels: metadata.channels,
                    dtype: 'uint8',
                    channelOrder: metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr'),
                    dataSource
                });
            }
            this.trace(gpu, `fingerprint ${contentFingerprint ? 'ok' : 'failed'} (${Date.now() - started} ms)`);
            if (!contentFingerprint) { return null; }

            return {
                id: context.createId(this.id, target.expression),
                kind: 'image',
                name: target.expression,
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                dtype: 'uint8',
                channelOrder: metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr'),
                encoding: 'dap',
                dataSource,
                contentFingerprint,
                isFile: false,
                source: context.source,
                typeInfo: target.type,
                origin: {
                    providerId: 'cpp',
                    extractorId: isGpu ? 'opencv-gpumat' : this.id,
                    runtime: selectCppDialect(context.dap.session).id
                }
            };
        } catch (error) {
            this.trace(gpu, `extract failed after ${Date.now() - started} ms`, error);
            console.warn('[Image Watch] OpenCV image extraction failed', target.expression, error);
            if (this.isGpuMat(target.type) && context.source === 'watch') {
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`GpuMat staging failed for ${target.expression}: ${detail}`);
            }
            return null;
        }
    }

    public async disposeSession(sessionId: string): Promise<void> {
        const entries = [
            ...Array.from(this.gpuStaging.entries()),
            ...Array.from(this.cpuStaging.entries())
        ].filter(([key]) => key.startsWith(`${sessionId}:`));
        for (const [key, staging] of entries) {
            this.gpuStaging.delete(key);
            this.cpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
        }
        this.gpuModuleCache.delete(sessionId);
    }

    public async retainNativeBuffers(keys: ReadonlySet<string>): Promise<void> {
        const releases: Promise<void>[] = [];
        for (const buffers of [this.cpuStaging, this.gpuStaging]) {
            for (const [key, staging] of buffers) {
                if (keys.has(key)) { continue; }
                buffers.delete(key);
                staging.thumbnailBytes = undefined;
                releases.push(this.releaseGpuStaging(staging));
            }
        }
        await Promise.all(releases);
    }

    public async readImageRegion(
        image: ImageVisualization,
        session: import('vscode').DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null> {
        const source = image.dataSource?.nativeBuffer;
        if (!source || (source.kind !== 'opencv-gpu' && source.kind !== 'opencv-cpu')) { return null; }
        const isGpu = source.kind === 'opencv-gpu';
        const dap = new DapClient(session);
        const stepX = region.stepX ?? 1;
        const stepY = region.stepY ?? 1;

        // Exact CPU tiles can be read directly from the Mat's original host
        // memory. This avoids allocating/evaluating a staging buffer merely
        // because the user zoomed before the overview finished loading.
        if (!isGpu && stepX === 1 && stepY === 1 && image.dataSource) {
            const direct = await readDapImageRegion(dap, image.dataSource, region, image.channels, image.dtype);
            if (direct) { return direct; }
        }

        let staging = (isGpu ? this.gpuStaging : this.cpuStaging).get(source.stagingKey);
        if (!staging && !isGpu) {
            staging = (await this.ensureCpuStaging(image, source, dap)) ?? undefined;
        }
        if (!staging || !staging.ownsBuffer || (isGpu && staging.memoryReference !== source.memoryReference) ||
            !Number.isInteger(region.x) || !Number.isInteger(region.y) ||
            !Number.isInteger(region.width) || !Number.isInteger(region.height) ||
            region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0) {
            return null;
        }
        const lastX = region.x + (region.width - 1) * stepX;
        const lastY = region.y + (region.height - 1) * stepY;
        if (!Number.isInteger(stepX) || !Number.isInteger(stepY) || stepX <= 0 || stepY <= 0 ||
            lastX >= staging.width || lastY >= staging.height) {
            return null;
        }

        const context = { dap, frameId: staging.frameId } as ExtractionContext;
        return await this.withGpuLock(staging, async () => {
            const thumbnail = stepX === source.thumbnailStepX && stepY === source.thumbnailStepY &&
                region.x === 0 && region.y === 0 &&
                region.width === source.thumbnailWidth && region.height === source.thumbnailHeight;
            if (thumbnail) {
                return await this.readSharedBuffer(staging, dap, region.width, region.height, image.channels, image.dtype, true);
            }

            if (stepX !== 1 || stepY !== 1 || region.width > GPU_BUFFER_WIDTH || region.height > GPU_BUFFER_HEIGHT) {
                return await this.readResampledThumbnail(staging, dap, image, region);
            }

            if (!isGpu && image.dataSource) {
                return await readDapImageRegion(dap, image.dataSource, region, image.channels, image.dtype);
            }

            const typeCode = staging.typeCode;
            const copied = await this.downloadGpuRegion(
                image.dataSource!.expression,
                staging.pointer,
                region.x,
                region.y,
                region.width,
                region.height,
                typeCode,
                staging.rowStride,
                context
            );
            if (!copied) { return null; }
            return await this.readSharedBuffer(staging, dap, region.width, region.height, image.channels, image.dtype, false);
        });
    }

    private async readResampledThumbnail(
        staging: NativeMatStaging,
        dap: DapClient,
        image: ImageVisualization,
        region: ImageRegion
    ): Promise<Uint8Array | null> {
        if (!staging.thumbnailWidth || !staging.thumbnailHeight || !staging.thumbnailStepX ||
            !staging.thumbnailStepY) { return null; }
        const thumbnail = await this.readSharedBuffer(
            staging, dap, staging.thumbnailWidth, staging.thumbnailHeight, image.channels, image.dtype, true);
        if (!thumbnail) { return null; }
        const sampleBytes = image.channels * (image.dtype === 'uint16' ? 2 : 1);
        const output = new Uint8Array(region.width * region.height * sampleBytes);
        for (let y = 0; y < region.height; y++) {
            const sourceY = Math.min(staging.thumbnailHeight - 1,
                Math.floor((region.y + y * (region.stepY ?? 1)) / staging.thumbnailStepY));
            for (let x = 0; x < region.width; x++) {
                const sourceX = Math.min(staging.thumbnailWidth - 1,
                    Math.floor((region.x + x * (region.stepX ?? 1)) / staging.thumbnailStepX));
                const sourceStart = (sourceY * staging.thumbnailWidth + sourceX) * sampleBytes;
                const targetStart = (y * region.width + x) * sampleBytes;
                output.set(thumbnail.subarray(sourceStart, sourceStart + sampleBytes), targetStart);
            }
        }
        return output;
    }

    private async readSharedBuffer(
        staging: NativeMatStaging,
        dap: DapClient,
        width: number,
        height: number,
        channels: number,
        dtype: ImageVisualization['dtype'],
        useThumbnailCache = false
    ): Promise<Uint8Array | null> {
        if (useThumbnailCache && width === staging.thumbnailWidth && height === staging.thumbnailHeight && staging.thumbnailBytes) {
            return staging.thumbnailBytes;
        }
        const source: DapImageDataSource = {
            kind: 'dap',
            expression: 'native shared image buffer',
            frameId: staging.frameId,
            byteLength: width * height * channels,
            memoryReference: staging.memoryReference,
            rowStride: staging.rowStride,
            elementBytes: dtype === 'uint16' ? 2 : 1
        };
        const bytes = await readDapImageRegion(dap, source, { x: 0, y: 0, width, height }, channels, dtype);
        if (useThumbnailCache && bytes && width === staging.thumbnailWidth && height === staging.thumbnailHeight) {
            // The fingerprint, sidebar thumbnail and main overview all use
            // this same bounded buffer. Keep one packed copy in the extension
            // so only the first consumer pays the DAP transfer cost.
            staging.thumbnailBytes = bytes;
        }
        return bytes;
    }

    private async ensureCpuStaging(
        image: Pick<ImageVisualization, 'name' | 'width' | 'height' | 'channels' | 'dtype' | 'dataSource'>,
        source: NonNullable<DapImageDataSource['nativeBuffer']>,
        dap: DapClient
    ): Promise<NativeMatStaging | null> {
        const key = source.stagingKey;
        let staging = this.cpuStaging.get(key);
        const rowStride = GPU_BUFFER_WIDTH * image.channels * (image.dataSource?.elementBytes ?? 1);
        const typeCode = source.matTypeCode ?? ((image.channels - 1) << 3);
        if (staging && staging.bufferChannels !== image.channels) {
            this.cpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            staging = undefined;
        }
        if (!staging) {
            const context = { dap, frameId: image.dataSource?.frameId ?? 0 } as ExtractionContext;
            const allocation = await this.allocateGpuHostBuffer(GPU_BUFFER_BYTES, context);
            if (!allocation) { return null; }
            staging = {
                pointer: allocation.pointer,
                memoryReference: allocation.pointer,
                capacityBytes: GPU_BUFFER_BYTES,
                ownsBuffer: true,
                allocationModule: allocation.module,
                dap,
                frameId: image.dataSource?.frameId ?? 0,
                width: image.width,
                height: image.height,
                channels: image.channels,
                typeCode,
                rowStride,
                thumbnailWidth: 0,
                thumbnailHeight: 0,
                thumbnailStepX: 0,
                thumbnailStepY: 0,
                bufferChannels: image.channels,
                lock: Promise.resolve()
            };
            this.cpuStaging.set(key, staging);
        }

        const requestedFrameId = image.dataSource?.frameId ?? staging.frameId;
        const sameFrame = staging.frameId === requestedFrameId;
        const sameShape = staging.width === image.width && staging.height === image.height &&
            staging.channels === image.channels && staging.typeCode === typeCode;
        staging.dap = dap;
        if (sameFrame && sameShape && staging.thumbnailWidth > 0 && staging.thumbnailHeight > 0) {
            source.memoryReference = staging.memoryReference;
            source.capacityBytes = staging.capacityBytes;
            source.rowStride = staging.rowStride;
            source.thumbnailWidth = staging.thumbnailWidth;
            source.thumbnailHeight = staging.thumbnailHeight;
            source.thumbnailStepX = staging.thumbnailStepX;
            source.thumbnailStepY = staging.thumbnailStepY;
            return staging;
        }
        const context = { dap, frameId: staging.frameId } as ExtractionContext;
        try {
            const refreshed = await this.withGpuLock(staging, async () => {
                // A sidebar thumbnail and the main overview can arrive in the
                // same event-loop turn. Recheck after acquiring the lock so
                // the second request does not resize the same Mat again.
                if (staging!.frameId === requestedFrameId &&
                    staging!.width === image.width && staging!.height === image.height &&
                    staging!.channels === image.channels && staging!.typeCode === typeCode &&
                    staging!.thumbnailWidth > 0 && staging!.thumbnailHeight > 0) {
                    return true;
                }
                staging!.frameId = requestedFrameId;
                staging!.width = image.width;
                staging!.height = image.height;
                staging!.channels = image.channels;
                staging!.typeCode = typeCode;
                staging!.rowStride = rowStride;
                return await this.refreshCpuThumbnail(
                    staging!, image.dataSource!.expression, image, { ...context, frameId: requestedFrameId });
            });
            if (!refreshed) { throw new Error('cv::resize rejected by the C++ debug adapter'); }
            source.memoryReference = staging.memoryReference;
            source.capacityBytes = staging.capacityBytes;
            source.rowStride = staging.rowStride;
            source.thumbnailWidth = staging.thumbnailWidth;
            source.thumbnailHeight = staging.thumbnailHeight;
            source.thumbnailStepX = staging.thumbnailStepX;
            source.thumbnailStepY = staging.thumbnailStepY;
            return staging;
        } catch (error) {
            this.traceNative(`CPU thumbnail unavailable for ${image.name}`, error);
            this.cpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            return null;
        }
    }

    private async refreshCpuThumbnail(
        staging: NativeMatStaging,
        expression: string,
        image: Pick<ImageVisualization, 'width' | 'height' | 'channels'>,
        context: ExtractionContext
    ): Promise<boolean> {
        const step = Math.max(1, Math.ceil(Math.max(image.width, image.height) / GPU_BUFFER_WIDTH));
        const width = Math.ceil(image.width / step);
        const height = Math.ceil(image.height / step);
        if (width > GPU_BUFFER_WIDTH || height > GPU_BUFFER_HEIGHT) { return false; }
        const typeCode = staging.typeCode;
        const output = `cv::Mat(${height}, ${width}, ${typeCode}, (void*)${staging.pointer}, (size_t)${staging.rowStride})`;
        const resizeExpression = `([&]() -> bool { cv::resize((${expression}), ${output}, ` +
            `cv::Size(${width}, ${height}), 0.0, 0.0, cv::INTER_AREA); return true; })()`;
        try {
            const result = await this.evaluateSideEffect(resizeExpression, context);
            const text = String(result.result ?? '').trim();
            const success = !CUDA_EVALUATE_ERRORS.test(text) && text !== '';
            if (success) {
                staging.thumbnailWidth = width;
                staging.thumbnailHeight = height;
                staging.thumbnailStepX = step;
                staging.thumbnailStepY = step;
                staging.thumbnailBytes = undefined;
            }
            return success;
        } catch {
            return false;
        }
    }

    private async downloadGpuRegion(
        expression: string,
        hostPointer: string,
        x: number,
        y: number,
        width: number,
        height: number,
        typeCode: number,
        rowStride: number,
        context: ExtractionContext
    ): Promise<boolean> {
        const matExpression = `cv::Mat(${height}, ${width}, ${typeCode}, (void*)${hostPointer}, (size_t)${rowStride})`;
        const roiExpression = `(${expression}).rowRange(${y}, ${y + height}).colRange(${x}, ${x + width})`;
        const started = Date.now();
        this.trace(true, `GpuMat ROI download x=${x} y=${y} width=${width} height=${height}`);
        try {
            const result = await this.evaluateSideEffect(`(${roiExpression}).download(${matExpression})`, context);
            const text = String(result.result ?? '').trim();
            const success = !CUDA_EVALUATE_ERRORS.test(text) && text !== '';
            this.trace(true, `GpuMat ROI download ${success ? 'accepted' : 'rejected'} (${Date.now() - started} ms)`, result);
            return success;
        } catch (error) {
            this.trace(true, `GpuMat ROI download failed (${Date.now() - started} ms)`, error);
            return false;
        }
    }

    private async resizeGpuToHost(
        expression: string,
        hostPointer: string,
        width: number,
        height: number,
        typeCode: number,
        rowStride: number,
        context: ExtractionContext
    ): Promise<boolean> {
        const output = `cv::Mat(${height}, ${width}, ${typeCode}, (void*)${hostPointer}, (size_t)${rowStride})`;
        const resizeExpression = `([&]() -> bool { cv::cuda::GpuMat resized; ` +
            `cv::cuda::resize((${expression}), resized, cv::Size(${width}, ${height}), ` +
            `0.0, 0.0, cv::INTER_AREA); resized.download(${output}); return true; })()`;
        const started = Date.now();
        this.trace(true, `native GPU thumbnail resize width=${width} height=${height}`);
        try {
            const result = await this.evaluateSideEffect(resizeExpression, context);
            const text = String(result.result ?? '').trim();
            const success = !CUDA_EVALUATE_ERRORS.test(text) && text !== '';
            this.trace(true, `native GPU thumbnail resize ${success ? 'accepted' : 'rejected'} ` +
                `(${Date.now() - started} ms)`, result);
            return success;
        } catch (error) {
            this.trace(true, `native GPU thumbnail resize failed (${Date.now() - started} ms)`, error);
            return false;
        }
    }

    private async fingerprintNativeThumbnail(
        dap: DapClient,
        staging: NativeMatStaging,
        metadata: MatMetadata,
        expression: string
    ): Promise<string | null> {
        const thumbnail = await this.readSharedBuffer(
            staging, dap, staging.thumbnailWidth, staging.thumbnailHeight, metadata.channels, 'uint8', true);
        if (!thumbnail) { return null; }
        const hash = createHash('sha256');
        hash.update(`${metadata.width}x${metadata.height}:${metadata.channels}:uint8:` +
            `${metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr')}:`);
        hash.update(thumbnail);
        this.trace(true, `fingerprinted native thumbnail for ${expression}`);
        return hash.digest('hex').slice(0, 24);
    }

    private async withGpuLock<T>(staging: NativeMatStaging, operation: () => Promise<T>): Promise<T> {
        const previous = staging.lock;
        let release!: () => void;
        staging.lock = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    private async ensureGpuStaging(
        expression: string,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<NativeMatStaging | null> {
        const started = Date.now();
        const key = `${context.dap.session.id}:${expression}`;
        const rowStride = GPU_BUFFER_WIDTH * metadata.channels * metadata.elementBytes;
        const typeCode = ((metadata.channels - 1) << metadata.channelShift) | metadata.depth;
        let staging = this.gpuStaging.get(key);
        const shapeChanged = staging && staging.bufferChannels !== metadata.channels;
        if (shapeChanged && staging) {
            this.trace(true, `shared buffer channel count changed; releasing old buffer key=${key}`);
            this.gpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            staging = undefined;
        }

        if (!staging) {
            this.trace(true, `shared buffer allocate start bytes=${GPU_BUFFER_BYTES}`);
            const allocation = await this.allocateGpuHostBuffer(GPU_BUFFER_BYTES, context);
            if (!allocation) {
                this.trace(true, `shared buffer allocate failed (${Date.now() - started} ms)`);
                return null;
            }
            this.trace(true, `shared buffer allocate ok pointer=${allocation.pointer} module=${allocation.module ?? '<unqualified>'}`);
            staging = {
                pointer: allocation.pointer,
                memoryReference: allocation.pointer,
                capacityBytes: GPU_BUFFER_BYTES,
                ownsBuffer: true,
                allocationModule: allocation.module,
                dap: context.dap,
                frameId: context.frameId,
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                typeCode,
                rowStride,
                thumbnailWidth: 0,
                thumbnailHeight: 0,
                thumbnailStepX: 0,
                thumbnailStepY: 0,
                bufferChannels: metadata.channels,
                lock: Promise.resolve()
            };
            this.gpuStaging.set(key, staging);
        }

        staging.dap = context.dap;
        staging.frameId = context.frameId;
        staging.width = metadata.width;
        staging.height = metadata.height;
        staging.channels = metadata.channels;
        staging.typeCode = typeCode;
        staging.rowStride = rowStride;
        try {
            const refreshed = await this.withGpuLock(staging, () =>
                this.refreshGpuThumbnail(staging!, expression, metadata, context));
            if (!refreshed) {
                throw new Error('cv::cuda::resize/GpuMat::download could not create the native thumbnail buffer.');
            }
            this.trace(true, `native thumbnail ready ${staging.thumbnailWidth}x${staging.thumbnailHeight} ` +
                `step=${staging.thumbnailStepX} (${Date.now() - started} ms)`);
            return staging;
        } catch (error) {
            this.trace(true, `shared buffer refresh failed (${Date.now() - started} ms)`, error);
            this.gpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            throw error;
        }
    }

    private async refreshGpuThumbnail(
        staging: NativeMatStaging,
        expression: string,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<boolean> {
        const step = Math.max(1, Math.ceil(Math.max(metadata.width, metadata.height) / GPU_BUFFER_WIDTH));
        const width = Math.ceil(metadata.width / step);
        const height = Math.ceil(metadata.height / step);
        if (width > GPU_BUFFER_WIDTH || height > GPU_BUFFER_HEIGHT) { return false; }

        const typeCode = staging.typeCode;
        const success = step === 1
            ? await this.downloadGpuRegion(expression, staging.pointer, 0, 0, width, height,
                typeCode, staging.rowStride, context)
            : await this.resizeGpuToHost(expression, staging.pointer, width, height,
                typeCode, staging.rowStride, context);
        if (!success) { return false; }
        staging.thumbnailWidth = width;
        staging.thumbnailHeight = height;
        staging.thumbnailStepX = step;
        staging.thumbnailStepY = step;
        staging.thumbnailBytes = undefined;
        return true;
    }

    private async releaseGpuStaging(staging: NativeMatStaging): Promise<void> {
        if (!staging.ownsBuffer) { return; }
        staging.ownsBuffer = false;
        staging.thumbnailBytes = undefined;
        const sessionId = staging.dap.session.id;
        await deferNativeCleanup(sessionId, () => this.withGpuLock(staging, async () => {
            if (!isDebugSessionStopped(sessionId)) { return false; }
            const module = staging.allocationModule ? `{,,${staging.allocationModule}}` : '';
            try {
                // Frame ids can change between deletion and the next pause.
                const frameId = await staging.dap.getActiveFrameId();
                if (frameId === null) { return false; }
                // Never retry a possibly executed free in another evaluation context.
                await staging.dap.evaluate(`(void)${module}cv::fastFree((void*)${staging.pointer})`, frameId, 'repl');
                this.trace(true, `staging release ok pointer=${staging.pointer}`);
            } catch (error) {
                if (error instanceof DapTargetRunningError) { return false; }
                // A timeout may mean free already ran: retrying could double-free.
                this.trace(true, `staging release failed pointer=${staging.pointer}`, error);
            }
            return true;
        }));
    }

    private async allocateGpuHostBuffer(
        totalBytes: number,
        context: ExtractionContext
    ): Promise<{ pointer: string; module?: string } | null> {
        const sessionId = context.dap.session.id;
        const cached = this.gpuModuleCache.get(sessionId) ?? {};
        let modules = cached.loadedModules;
        if (!modules) {
            const modulesStarted = Date.now();
            this.trace(true, 'getLoadedModules start');
            modules = await Promise.resolve().then(() => context.dap.getLoadedModules()).catch(error => {
                this.trace(true, 'getLoadedModules failed', error);
                return [];
            });
            this.gpuModuleCache.set(sessionId, { ...cached, loadedModules: modules });
            this.trace(true, `getLoadedModules ok count=${modules.length} (${Date.now() - modulesStarted} ms)`, modules);
        }
        const opencvModules = modules.filter(module => /^opencv_/i.test(module));
        const candidates = [cached.allocModule, '', ...opencvModules]
            .filter((module, index, all) => module !== undefined && all.indexOf(module) === index);
        for (const module of candidates) {
            const contextOperator = module ? `{,,${module}}` : '';
            const attemptStarted = Date.now();
            this.trace(true, `fastMalloc attempt module=${module || '<unqualified>'} bytes=${totalBytes}`);
            try {
                const result = await this.evaluateSideEffect(
                    `(long long)${contextOperator}cv::fastMalloc(${totalBytes})`,
                    context
                );
                const pointer = this.pointerFromEvaluate(result);
                if (pointer && !/^0x0+$/i.test(pointer)) {
                    this.trace(true, `fastMalloc success module=${module || '<unqualified>'} pointer=${pointer} (${Date.now() - attemptStarted} ms)`);
                    this.gpuModuleCache.set(sessionId, { ...cached, loadedModules: modules, allocModule: module });
                    return { pointer, module };
                }
                this.trace(true, `fastMalloc returned unusable result module=${module || '<unqualified>'} (${Date.now() - attemptStarted} ms)`, result);
            } catch (error) {
                this.trace(true, `fastMalloc failed module=${module || '<unqualified>'} (${Date.now() - attemptStarted} ms)`, error);
                // Try the next loaded OpenCV module.
            }
        }
        this.trace(true, 'fastMalloc exhausted all candidates');
        return null;
    }

    private async evaluateSideEffect(
        expression: string,
        context: ExtractionContext
    ): Promise<Awaited<ReturnType<DapClient['evaluate']>>> {
        try {
            return await context.dap.evaluate(expression, context.frameId, 'repl');
        } catch (replError) {
            try {
                return await context.dap.evaluate(expression, context.frameId, 'watch');
            } catch {
                throw replError;
            }
        }
    }

    private isGpuMat(type?: string): boolean {
        return /GpuMat/i.test(type ?? '');
    }

    private async readMetadata(
        expression: string,
        children: readonly DapVariable[],
        context: ExtractionContext
    ): Promise<MatMetadata | null> {
        let height = this.childInteger(children, ['rows']);
        let width = this.childInteger(children, ['cols']);
        const flags = this.findChildInteger(children, ['flags']);
        let channels = this.childInteger(children, ['channels', 'channels()']);
        let elementBytes = this.childInteger(children, ['elemsize1()', 'elemsize1']);
        let depth = 0;
        let channelShift = 3;
        const flagsMetadata = flags !== null ? this.decodeMatFlags(flags) : null;
        if (flagsMetadata) {
            depth = flagsMetadata.depth;
            channelShift = flagsMetadata.channelShift;
            if (!channels) { channels = flagsMetadata.channels; }
            if (!elementBytes) { elementBytes = flagsMetadata.elementBytes; }
        }
        if (context.source !== 'scan') {
            height ||= await this.evaluateInteger(`${expression}.rows`, context);
            width ||= await this.evaluateInteger(`${expression}.cols`, context);
            channels ||= await this.evaluateInteger(`${expression}.channels()`, context);
            elementBytes ||= await this.evaluateInteger(`${expression}.elemSize1()`, context);
        }
        if (!width || !height || !channels) { return null; }

        let rowStride = await this.readRowStride(children, context);
        if (context.source !== 'scan' && !rowStride) {
            rowStride = await this.evaluateFirstInteger([
                `${expression}.step[0]`, `${expression}.step.p[0]`, `${expression}.step`
            ], context);
        }
        // Some Natvis views omit flags/elemSize1 during passive scans while
        // still exposing rows, cols, channels, and an exact 8-bit row stride.
        if (!elementBytes && context.source === 'scan' && rowStride === width * channels) {
            elementBytes = 1;
        }
        if (!elementBytes) { return null; }

        const rowBytes = width * channels * elementBytes;
        if (!Number.isSafeInteger(rowBytes) || rowBytes <= 0) { return null; }
        rowStride ||= rowBytes;
        if (rowStride < rowBytes) { return null; }
        return { width, height, channels, elementBytes, rowStride, depth, channelShift };
    }

    private decodeMatFlags(flags: number): MatFlagsMetadata | null {
        // OpenCV 4 stores the channel count after three depth bits. OpenCV 5
        // expanded the depth enum and moved the channel bits to bit five.
        // Prefer the newer layout, but reject candidates that would describe
        // an unsupported channel count or depth so OpenCV 4 remains valid.
        const layouts = [
            { channelShift: 5, depthMask: 0x1f },
            { channelShift: 3, depthMask: 0x07 }
        ];
        for (const layout of layouts) {
            const channels = ((flags >> layout.channelShift) & 0x7f) + 1;
            const depth = flags & layout.depthMask;
            const elementBytes = this.bytesForDepth(depth);
            if (channels >= 1 && channels <= 4 && elementBytes > 0) {
                return { channels, depth, elementBytes, channelShift: layout.channelShift };
            }
        }
        return null;
    }

    private async readRowStride(children: readonly DapVariable[], context: ExtractionContext): Promise<number> {
        const direct = this.childPlainInteger(children, ['step', 'step[0]', 'step.p[0]']);
        if (direct > 0) { return direct; }
        const step = children.find(child => child.name.toLowerCase() === 'step');
        if (!step?.variablesReference) { return 0; }
        const stepChildren = await context.dap.getVariables(step.variablesReference, 16);
        const nestedDirect = this.childPlainInteger(stepChildren, ['[0]', '0', 'step[0]']);
        if (nestedDirect > 0) { return nestedDirect; }
        const buffer = stepChildren.find(child => child.name.toLowerCase() === 'buf');
        if (!buffer?.variablesReference) { return 0; }
        const bufferChildren = await context.dap.getVariables(buffer.variablesReference, 2);
        return this.childPlainInteger(bufferChildren, ['[0]', '0']);
    }

    private findDataChild(children: readonly DapVariable[]): DapVariable | undefined {
        return children.find(child => {
            const name = child.name.toLowerCase();
            return name === 'data' || name === 'data.ptr';
        });
    }

    private findChildInteger(children: readonly DapVariable[], names: readonly string[]): number | null {
        for (const child of children) {
            if (names.includes(child.name.toLowerCase())) {
                const value = this.parseInteger(child.value);
                if (value !== null) { return value; }
            }
        }
        return null;
    }

    private childInteger(children: readonly DapVariable[], names: readonly string[]): number {
        return this.findChildInteger(children, names) ?? 0;
    }

    private childPlainInteger(children: readonly DapVariable[], names: readonly string[]): number {
        for (const child of children) {
            if (names.includes(child.name.toLowerCase())) {
                const value = this.parsePlainInteger(child.value);
                if (value !== null) { return value; }
            }
        }
        return 0;
    }

    private async evaluateInteger(expression: string, context: ExtractionContext): Promise<number> {
        try {
            const dialect = selectCppDialect(context.dap.session);
            const result = await context.dap.evaluate(dialect.integer(expression), context.frameId, 'watch');
            return this.parseInteger(result.result) ?? 0;
        } catch {
            return 0;
        }
    }

    private async evaluateFirstInteger(expressions: readonly string[], context: ExtractionContext): Promise<number> {
        for (const expression of expressions) {
            const value = await this.evaluateInteger(expression, context);
            if (value > 0) { return value; }
        }
        return 0;
    }

    private bytesForDepth(depth: number): number {
        switch (depth) {
            case 0:
            case 1: return 1;
            case 2:
            case 3: return 2;
            case 4:
            case 5: return 4;
            case 6: return 8;
            default: return 0;
        }
    }

    private parseInteger(value: unknown): number | null {
        const text = String(value ?? '').trim();
        const hex = text.match(/0x[0-9a-f]+/i);
        if (hex) { return parseInt(hex[0], 16); }
        const decimal = text.match(/-?\d+/);
        if (!decimal) { return null; }
        const parsed = parseInt(decimal[0], 10);
        return Number.isFinite(parsed) ? parsed : null;
    }

    private parsePlainInteger(value: unknown): number | null {
        const text = String(value ?? '').trim();
        if (/^0x[0-9a-f]+$/i.test(text)) { return parseInt(text, 16); }
        if (!/^-?\d+$/.test(text)) { return null; }
        const parsed = parseInt(text, 10);
        return Number.isFinite(parsed) ? parsed : null;
    }

    private pointerResult(value: unknown): string | undefined {
        const match = String(value ?? '').match(/0x[0-9a-f]+/i);
        return match?.[0];
    }

    private pointerFromEvaluate(value: { result?: unknown; memoryReference?: string }): string | undefined {
        const pointer = this.pointerResult(value.result);
        if (pointer) { return pointer; }
        const decimal = String(value.result ?? '').trim().match(/^\d+$/);
        if (decimal) {
            const parsed = Number(decimal[0]);
            if (Number.isSafeInteger(parsed) && parsed > 0) { return `0x${parsed.toString(16)}`; }
        }
        const reference = value.memoryReference?.trim();
        return this.pointerResult(reference);
    }

    private trace(isGpu: boolean, message: string, details?: unknown): void {
        if (!isGpu) { return; }
        if (details === undefined) {
            imageWatchLog(`[Image Watch][GpuMat] ${message}`);
        } else {
            imageWatchWarn(`[Image Watch][GpuMat] ${message}`, details);
        }
    }

    private traceNative(message: string, details?: unknown): void {
        if (details === undefined) {
            imageWatchLog(`[Image Watch][OpenCV native] ${message}`);
        } else {
            imageWatchWarn(`[Image Watch][OpenCV native] ${message}`, details);
        }
    }
}
