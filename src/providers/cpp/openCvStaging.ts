import { createHash } from 'crypto';
import { ChannelOrder, DapImageDataSource, ImageVisualization, NativeScalarFormat } from '../../core/visualization';
import { DapClient, DapTargetRunningError } from '../../debug/dapClient';
import { ImageRegion, readDapImageRegion, readRawNativeMemoryRegion } from '../../debug/imageRegion';
import { imageWatchLog, imageWatchWarn } from '../../debug/logger';
import { deferNativeCleanup } from '../../debug/nativeResourceCleanup';
import {
    bytesForScalarType,
    encodeNativePixelsForDisplay,
    formatFloatHealthWarning,
    isFloatNativeFormat,
    shouldScaleFloatTo255
} from '../../debug/nativeScalar';
import { isDebugSessionStopped } from '../../debug/sessionState';
import { ExtractionContext } from '../types';
import { selectCppDialect } from './cppDialect';
import { isNullPointer, parseIntegerFromString } from './cppMemoryHelpers';
import { decodeOpenCvFlags, detectOpenCvMajorVersionFromModules, OpenCvMajorVersion } from './openCvFormat';
import { MatMetadata, pointerFromEvaluate } from './openCvMatMetadata';

const CUDA_EVALUATE_ERRORS = /(Operator|Cannot evaluate|No type information|no symbol|undefined|error C|no instance|argument list|cannot be invoked|invalid|ambiguous|not found)/i;
const GPU_BUFFER_WIDTH = 1024;
const GPU_BUFFER_HEIGHT = 1024;
const GPU_BUFFER_CHANNELS = 4;
export const GPU_BUFFER_BYTES = GPU_BUFFER_WIDTH * GPU_BUFFER_HEIGHT * GPU_BUFFER_CHANNELS;
const MAX_SAMPLE_COLUMNS = 16;
const MAX_SAMPLE_ROWS = 8;

export interface NativeMatStaging {
    pointer: string;
    memoryReference: string;
    capacityBytes: number;
    ownsBuffer: boolean;
    allocationModule?: string;
    allocator?: 'fastMalloc' | 'malloc';
    deviceDataPointer?: string;
    deviceRowStride?: number;
    dap: DapClient;
    frameId: number;
    width: number;
    height: number;
    channels: number;
    depth: number;
    elementBytes: number;
    nativeFormat: NativeScalarFormat;
    conversion?: DapImageDataSource['conversion'];
    typeCode: number;
    maxDim: number;
    rowStride: number;
    thumbnailWidth: number;
    thumbnailHeight: number;
    thumbnailStepX: number;
    thumbnailStepY: number;
    bufferChannels: number;
    lock: Promise<void>;
    thumbnailBytes?: Uint8Array;
}

export interface SessionModuleCacheEntry {
    allocModule?: string;
    loadedModules?: string[];
    majorVersion?: OpenCvMajorVersion;
}

export interface FingerprintResult {
    fingerprint: string;
    healthWarning?: string;
}

export function maxStagingDim(channels: number, elementBytes: number): number {
    const pixelBytes = Math.max(1, channels * elementBytes);
    return Math.max(1, Math.min(GPU_BUFFER_WIDTH, Math.floor(Math.sqrt(GPU_BUFFER_BYTES / pixelBytes))));
}

export function traceOpenCv(isGpu: boolean, message: string, details?: unknown, important = false): void {
    if (!isGpu && !important) { return; }
    const prefix = isGpu ? '[Image Watch][GpuMat]' : '[Image Watch][cv::Mat]';
    if (details === undefined) {
        imageWatchLog(`${prefix} ${message}`);
    } else {
        imageWatchWarn(`${prefix} ${message}`, details);
    }
}

export function traceOpenCvNative(message: string, details?: unknown): void {
    if (details === undefined) {
        imageWatchLog(`[Image Watch][OpenCV native] ${message}`);
    } else {
        imageWatchWarn(`[Image Watch][OpenCV native] ${message}`, details);
    }
}

export class OpenCvStagingManager {
    public readonly gpuStaging = new Map<string, NativeMatStaging>();
    public readonly cpuStaging = new Map<string, NativeMatStaging>();
    private readonly moduleCache = new Map<string, SessionModuleCacheEntry>();

    public getSessionMajorVersion(sessionId: string): OpenCvMajorVersion | undefined {
        return this.moduleCache.get(sessionId)?.majorVersion;
    }

    public cacheSessionMajorVersion(sessionId: string, majorVersion: OpenCvMajorVersion): void {
        const cached = this.moduleCache.get(sessionId);
        if (cached?.majorVersion === majorVersion) { return; }
        this.moduleCache.set(sessionId, { ...(cached ?? {}), majorVersion });
    }

    public async ensureSessionLoadedModules(context: ExtractionContext): Promise<{
        loadedModules: string[];
        majorVersion?: OpenCvMajorVersion;
    }> {
        const sessionId = context.dap.session.id;
        const cached = this.moduleCache.get(sessionId) ?? {};
        if (cached.loadedModules) {
            return { loadedModules: cached.loadedModules, majorVersion: cached.majorVersion };
        }
        const modulesStarted = Date.now();
        traceOpenCv(true, 'getLoadedModules start');
        const modules = await Promise.resolve().then(() => context.dap.getLoadedModules()).catch(error => {
            traceOpenCv(true, 'getLoadedModules failed', error);
            return [];
        });
        const majorVersion = detectOpenCvMajorVersionFromModules(modules) ?? cached.majorVersion;
        this.moduleCache.set(sessionId, { ...cached, loadedModules: modules, majorVersion });
        traceOpenCv(true, `getLoadedModules ok count=${modules.length} (${Date.now() - modulesStarted} ms)`, modules);
        return { loadedModules: modules, majorVersion };
    }

    public resetCpuStagingForKey(stagingKey: string): void {
        const previousCpuStaging = this.cpuStaging.get(stagingKey);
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
        this.moduleCache.delete(sessionId);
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

    public async readRegion(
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

            const roiBytes = region.width * region.height * image.channels * staging.elementBytes;
            if (stepX !== 1 || stepY !== 1 || roiBytes > staging.capacityBytes) {
                return await this.readResampledThumbnail(staging, dap, image, region);
            }

            if (!isGpu && image.dataSource) {
                return await readDapImageRegion(dap, image.dataSource, region, image.channels, image.dtype);
            }

            const tightRowBytes = region.width * image.channels * staging.elementBytes;
            const roiRowStride = tightRowBytes <= staging.rowStride &&
                region.height * staging.rowStride <= staging.capacityBytes
                ? staging.rowStride
                : tightRowBytes;
            const copied = await this.downloadGpuRegion(
                image.dataSource!.expression,
                staging.pointer,
                region.x,
                region.y,
                region.width,
                region.height,
                staging.typeCode,
                roiRowStride,
                context,
                staging.deviceDataPointer,
                staging.deviceRowStride,
                staging.channels,
                staging.elementBytes
            );
            if (!copied) { return null; }
            return await this.readSharedBuffer(
                staging, dap, region.width, region.height, image.channels, image.dtype, false, roiRowStride);
        });
    }

    public async ensureCpuStaging(
        image: Pick<ImageVisualization, 'name' | 'width' | 'height' | 'channels' | 'dtype' | 'dataSource'>,
        source: NonNullable<DapImageDataSource['nativeBuffer']>,
        dap: DapClient
    ): Promise<NativeMatStaging | null> {
        const key = source.stagingKey;
        let staging = this.cpuStaging.get(key);
        const elementBytes = image.dataSource?.elementBytes ?? bytesForScalarType(image.dtype);
        const nativeFormat: NativeScalarFormat = image.dataSource?.nativeFormat ?? (image.dtype === 'unknown' ? 'uint8' : image.dtype);
        const maxDim = maxStagingDim(image.channels, elementBytes);
        const rowStride = maxDim * image.channels * elementBytes;
        const typeCode = source.matTypeCode ?? ((image.channels - 1) << 3);
        const depth = decodeOpenCvFlags(typeCode, { knownChannels: image.channels })?.depth ?? (typeCode & 0x07);
        if (staging && (staging.bufferChannels !== image.channels || staging.elementBytes !== elementBytes)) {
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
                allocator: allocation.allocator,
                dap,
                frameId: image.dataSource?.frameId ?? 0,
                width: image.width,
                height: image.height,
                channels: image.channels,
                depth,
                elementBytes,
                nativeFormat,
                conversion: image.dataSource?.conversion,
                typeCode,
                maxDim,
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
                staging!.depth = depth;
                staging!.elementBytes = elementBytes;
                staging!.nativeFormat = nativeFormat;
                staging!.conversion = image.dataSource?.conversion;
                staging!.typeCode = typeCode;
                staging!.maxDim = maxDim;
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
            traceOpenCvNative(`CPU thumbnail unavailable for ${image.name}`, error);
            this.cpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            return null;
        }
    }

    public async ensureGpuStaging(
        stagingName: string,
        accessExpression: string,
        metadata: MatMetadata,
        context: ExtractionContext,
        deviceDataPointer?: string
    ): Promise<NativeMatStaging | null> {
        const started = Date.now();
        const key = `${context.dap.session.id}:${stagingName}`;
        const maxDim = maxStagingDim(metadata.channels, metadata.elementBytes);
        const rowStride = maxDim * metadata.channels * metadata.elementBytes;
        const typeCode = metadata.typeCode;
        let staging = this.gpuStaging.get(key);
        const shapeChanged = staging &&
            (staging.bufferChannels !== metadata.channels || staging.elementBytes !== metadata.elementBytes);
        if (shapeChanged && staging) {
            traceOpenCv(true, `shared buffer channel/depth changed; releasing old buffer key=${key}`);
            this.gpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            staging = undefined;
        }

        if (!staging) {
            traceOpenCv(true, `shared buffer allocate start bytes=${GPU_BUFFER_BYTES}`);
            const allocation = await this.allocateGpuHostBuffer(GPU_BUFFER_BYTES, context);
            if (!allocation) {
                traceOpenCv(true, `shared buffer allocate failed (${Date.now() - started} ms)`);
                return null;
            }
            traceOpenCv(true, `shared buffer allocate ok pointer=${allocation.pointer} allocator=${allocation.allocator} module=${allocation.module ?? '<unqualified>'}`);
            staging = {
                pointer: allocation.pointer,
                memoryReference: allocation.pointer,
                capacityBytes: GPU_BUFFER_BYTES,
                ownsBuffer: true,
                allocationModule: allocation.module,
                allocator: allocation.allocator,
                deviceDataPointer,
                deviceRowStride: metadata.rowStride,
                dap: context.dap,
                frameId: context.frameId,
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                depth: metadata.depth,
                elementBytes: metadata.elementBytes,
                nativeFormat: metadata.descriptor.scalarFormat,
                typeCode,
                maxDim,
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
        staging.depth = metadata.depth;
        staging.elementBytes = metadata.elementBytes;
        staging.nativeFormat = metadata.descriptor.scalarFormat;
        staging.typeCode = typeCode;
        staging.maxDim = maxDim;
        staging.rowStride = rowStride;
        staging.deviceDataPointer = deviceDataPointer;
        staging.deviceRowStride = metadata.rowStride;
        try {
            const refreshed = await this.withGpuLock(staging, () =>
                this.refreshGpuThumbnail(staging!, accessExpression, metadata, context));
            if (!refreshed) {
                throw new Error('cv::cuda::resize/GpuMat::download could not create the native thumbnail buffer.');
            }
            traceOpenCv(true, `native thumbnail ready ${staging.thumbnailWidth}x${staging.thumbnailHeight} ` +
                `step=${staging.thumbnailStepX} (${Date.now() - started} ms)`);
            return staging;
        } catch (error) {
            traceOpenCv(true, `shared buffer refresh failed (${Date.now() - started} ms)`, error);
            this.gpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            throw error;
        }
    }

    public async fingerprintNativeThumbnail(
        dap: DapClient,
        staging: NativeMatStaging,
        metadata: MatMetadata,
        dataSource: DapImageDataSource,
        expression: string
    ): Promise<FingerprintResult | null> {
        const rawSource: DapImageDataSource = {
            kind: 'dap',
            expression: 'native shared image buffer',
            frameId: staging.frameId,
            byteLength: staging.thumbnailWidth * staging.thumbnailHeight * metadata.channels * metadata.elementBytes,
            memoryReference: staging.memoryReference,
            rowStride: staging.rowStride,
            elementBytes: metadata.elementBytes,
            nativeFormat: metadata.descriptor.scalarFormat
        };
        const rawThumbnail = await readRawNativeMemoryRegion(
            dap,
            rawSource,
            { x: 0, y: 0, width: staging.thumbnailWidth, height: staging.thumbnailHeight },
            metadata.channels,
            metadata.descriptor.displayDtype
        );
        if (!rawThumbnail) { return null; }
        const format = metadata.descriptor.scalarFormat;
        const targetDtype = metadata.descriptor.displayDtype;
        if (targetDtype === 'uint8' && isFloatNativeFormat(format)) {
            const conversion = shouldScaleFloatTo255(rawThumbnail, format) ? 'scale-255-uint8' : 'clamp-uint8';
            dataSource.conversion = conversion;
            staging.conversion = conversion;
        }
        const warning = formatFloatHealthWarning(rawThumbnail, format);
        const displayThumbnail = encodeNativePixelsForDisplay(rawThumbnail, format, targetDtype, dataSource.conversion);
        staging.thumbnailBytes = displayThumbnail;

        const hash = createHash('sha256');
        hash.update(`${metadata.width}x${metadata.height}:${metadata.channels}:${targetDtype}:` +
            `${metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr')}:`);
        hash.update(displayThumbnail);
        traceOpenCv(true, `fingerprinted native thumbnail for ${expression}`);
        return { fingerprint: hash.digest('hex').slice(0, 24), healthWarning: warning || undefined };
    }

    public async fingerprintDirectNative(
        dap: DapClient,
        metadata: MatMetadata,
        dataSource: DapImageDataSource,
        channelOrder: ChannelOrder
    ): Promise<FingerprintResult | null> {
        const stepX = Math.max(1, Math.ceil(metadata.width / MAX_SAMPLE_COLUMNS));
        const stepY = Math.max(1, Math.ceil(metadata.height / MAX_SAMPLE_ROWS));
        const width = Math.ceil(metadata.width / stepX);
        const height = Math.ceil(metadata.height / stepY);
        const rawSample = await readRawNativeMemoryRegion(
            dap,
            dataSource,
            { x: 0, y: 0, width, height, stepX, stepY },
            metadata.channels,
            metadata.descriptor.displayDtype
        );
        if (!rawSample) { return null; }
        const format = metadata.descriptor.scalarFormat;
        const targetDtype = metadata.descriptor.displayDtype;
        if (targetDtype === 'uint8' && isFloatNativeFormat(format)) {
            dataSource.conversion = shouldScaleFloatTo255(rawSample, format) ? 'scale-255-uint8' : 'clamp-uint8';
        }
        const warning = formatFloatHealthWarning(rawSample, format);
        const displaySample = encodeNativePixelsForDisplay(rawSample, format, targetDtype, dataSource.conversion);
        const hash = createHash('sha256');
        hash.update(`${metadata.width}x${metadata.height}:${metadata.channels}:${targetDtype}:${channelOrder}:`);
        hash.update(displaySample);
        return { fingerprint: hash.digest('hex').slice(0, 24), healthWarning: warning || undefined };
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
        const sampleBytes = image.channels * bytesForScalarType(image.dtype);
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
        useThumbnailCache = false,
        rowStrideOverride?: number
    ): Promise<Uint8Array | null> {
        if (useThumbnailCache && width === staging.thumbnailWidth && height === staging.thumbnailHeight && staging.thumbnailBytes) {
            return staging.thumbnailBytes;
        }
        const source: DapImageDataSource = {
            kind: 'dap',
            expression: 'native shared image buffer',
            frameId: staging.frameId,
            byteLength: width * height * channels * staging.elementBytes,
            memoryReference: staging.memoryReference,
            rowStride: rowStrideOverride ?? staging.rowStride,
            elementBytes: staging.elementBytes,
            nativeFormat: staging.nativeFormat,
            conversion: staging.conversion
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

    private async refreshCpuThumbnail(
        staging: NativeMatStaging,
        expression: string,
        image: Pick<ImageVisualization, 'width' | 'height' | 'channels'>,
        context: ExtractionContext
    ): Promise<boolean> {
        const step = Math.max(1, Math.ceil(Math.max(image.width, image.height) / staging.maxDim));
        const width = Math.ceil(image.width / step);
        const height = Math.ceil(image.height / step);
        if (width > staging.maxDim || height > staging.maxDim) { return false; }
        const output = `cv::Mat(${height}, ${width}, ${staging.typeCode}, (void*)${staging.pointer}, (size_t)${staging.rowStride})`;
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
        context: ExtractionContext,
        deviceDataPointer?: string,
        deviceRowStride?: number,
        channels?: number,
        elementBytes?: number
    ): Promise<boolean> {
        const dialect = selectCppDialect(context.dap.session);
        // Prefer cudaMemcpy2D on GDB / CodeLLDB when device data pointer is available;
        // MSVC (cppvsdbg) cannot invoke functions in CUDA runtime modules without PDB info.
        if (!dialect.supportsModuleContextOperator && deviceDataPointer && !isNullPointer(deviceDataPointer)) {
            const pixelBytes = Math.max(1, (channels ?? 1) * (elementBytes ?? 1));
            const srcRowStride = deviceRowStride && deviceRowStride > 0 ? deviceRowStride : width * pixelBytes;
            const srcOffset = y * srcRowStride + x * pixelBytes;
            const widthBytes = width * pixelBytes;
            const copyExpr = `(int)cudaMemcpy2D((void*)${hostPointer}, (size_t)${rowStride}, ` +
                `(const void*)((const char*)${deviceDataPointer} + ${srcOffset}), (size_t)${srcRowStride}, ` +
                `(size_t)${widthBytes}, (size_t)${height}, 2)`;
            const startedCopy = Date.now();
            traceOpenCv(true, `cudaMemcpy2D x=${x} y=${y} width=${width} height=${height}`);
            try {
                const copyResult = await this.evaluateSideEffect(copyExpr, context);
                const copyText = String(copyResult.result ?? '').trim();
                const ok = !CUDA_EVALUATE_ERRORS.test(copyText) && parseIntegerFromString(copyText) === 0;
                traceOpenCv(true, `cudaMemcpy2D ${ok ? 'accepted' : 'rejected'} (${Date.now() - startedCopy} ms)`, copyResult);
                if (ok) { return true; }
            } catch (error) {
                traceOpenCv(true, `cudaMemcpy2D failed (${Date.now() - startedCopy} ms), falling back to GpuMat::download`, error);
            }
        }

        const matExpression = `cv::Mat(${height}, ${width}, ${typeCode}, (void*)${hostPointer}, (size_t)${rowStride})`;
        const roiExpression = `(${expression}).rowRange(${y}, ${y + height}).colRange(${x}, ${x + width})`;
        const started = Date.now();
        traceOpenCv(true, `GpuMat ROI download x=${x} y=${y} width=${width} height=${height}`);
        try {
            const result = await this.evaluateSideEffect(`(${roiExpression}).download(${matExpression})`, context);
            const text = String(result.result ?? '').trim();
            const success = !CUDA_EVALUATE_ERRORS.test(text) && text !== '';
            traceOpenCv(true, `GpuMat ROI download ${success ? 'accepted' : 'rejected'} (${Date.now() - started} ms)`, result);
            return success;
        } catch (error) {
            traceOpenCv(true, `GpuMat ROI download failed (${Date.now() - started} ms)`, error);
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
        traceOpenCv(true, `native GPU thumbnail resize width=${width} height=${height}`);
        try {
            const result = await this.evaluateSideEffect(resizeExpression, context);
            const text = String(result.result ?? '').trim();
            const success = !CUDA_EVALUATE_ERRORS.test(text) && text !== '';
            traceOpenCv(true, `native GPU thumbnail resize ${success ? 'accepted' : 'rejected'} ` +
                `(${Date.now() - started} ms)`, result);
            return success;
        } catch (error) {
            traceOpenCv(true, `native GPU thumbnail resize failed (${Date.now() - started} ms)`, error);
            return false;
        }
    }

    private async refreshGpuThumbnail(
        staging: NativeMatStaging,
        expression: string,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<boolean> {
        const step = Math.max(1, Math.ceil(Math.max(metadata.width, metadata.height) / staging.maxDim));
        const width = Math.ceil(metadata.width / step);
        const height = Math.ceil(metadata.height / step);
        if (width > staging.maxDim || height > staging.maxDim) { return false; }

        if (step > 1 && !metadata.descriptor.supportsGpuResize) {
            traceOpenCv(true, `cv::cuda::resize does not support ${metadata.descriptor.name}; skipping oversized GPU thumbnail`);
            return false;
        }
        const success = step === 1
            ? await this.downloadGpuRegion(
                expression,
                staging.pointer,
                0,
                0,
                width,
                height,
                staging.typeCode,
                staging.rowStride,
                context,
                staging.deviceDataPointer,
                staging.deviceRowStride,
                metadata.channels,
                metadata.elementBytes
            )
            : await this.resizeGpuToHost(expression, staging.pointer, width, height,
                staging.typeCode, staging.rowStride, context);
        if (!success) { return false; }
        staging.thumbnailWidth = width;
        staging.thumbnailHeight = height;
        staging.thumbnailStepX = step;
        staging.thumbnailStepY = step;
        staging.thumbnailBytes = undefined;
        return true;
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
                const freeContext = selectCppDialect(staging.dap.session).sideEffectEvalContext;
                const freeExpr = staging.allocator === 'malloc'
                    ? `(void)free((void*)${staging.pointer})`
                    : `(void)${module}cv::fastFree((void*)${staging.pointer})`;
                await staging.dap.evaluate(freeExpr, frameId, freeContext);
                traceOpenCv(true, `staging release ok pointer=${staging.pointer}`);
            } catch (error) {
                if (error instanceof DapTargetRunningError) { return false; }
                // A timeout may mean free already ran: retrying could double-free.
                traceOpenCv(true, `staging release failed pointer=${staging.pointer}`, error);
            }
            return true;
        }));
    }

    private async allocateGpuHostBuffer(
        totalBytes: number,
        context: ExtractionContext
    ): Promise<{ pointer: string; module?: string; allocator: 'fastMalloc' | 'malloc' } | null> {
        const sessionId = context.dap.session.id;
        const { loadedModules: modules, majorVersion } = await this.ensureSessionLoadedModules(context);
        const cached = this.moduleCache.get(sessionId) ?? {};
        const supportsModuleOperator = selectCppDialect(context.dap.session).supportsModuleContextOperator;
        const opencvModules = supportsModuleOperator
            ? modules
                .map(module => module.trim().split(/[\\/]/).pop() ?? module.trim())
                .filter(module => /^(?:lib)?opencv_/i.test(module))
            : [];
        const candidates = supportsModuleOperator
            ? [cached.allocModule, '', ...opencvModules]
                .filter((module, index, all) => module !== undefined && all.indexOf(module) === index)
            : [''];
        for (const module of candidates) {
            const contextOperator = supportsModuleOperator && module ? `{,,${module}}` : '';
            const attemptStarted = Date.now();
            traceOpenCv(true, `fastMalloc attempt module=${module || '<unqualified>'} bytes=${totalBytes}`);
            try {
                const result = await this.evaluateSideEffect(
                    `(long long)${contextOperator}cv::fastMalloc(${totalBytes})`,
                    context
                );
                const pointer = pointerFromEvaluate(result);
                if (pointer && !/^0x0+$/i.test(pointer)) {
                    traceOpenCv(true, `fastMalloc success module=${module || '<unqualified>'} pointer=${pointer} (${Date.now() - attemptStarted} ms)`);
                    this.moduleCache.set(sessionId, { ...cached, loadedModules: modules, majorVersion, allocModule: module });
                    return { pointer, module, allocator: 'fastMalloc' };
                }
                traceOpenCv(true, `fastMalloc returned unusable result module=${module || '<unqualified>'} (${Date.now() - attemptStarted} ms)`, result);
            } catch (error) {
                traceOpenCv(true, `fastMalloc failed module=${module || '<unqualified>'} (${Date.now() - attemptStarted} ms)`, error);
            }
        }
        if (!supportsModuleOperator) {
            traceOpenCv(true, `malloc fallback attempt bytes=${totalBytes}`);
            try {
                const result = await this.evaluateSideEffect(`(long long)malloc(${totalBytes})`, context);
                const pointer = pointerFromEvaluate(result);
                if (pointer && !/^0x0+$/i.test(pointer)) {
                    traceOpenCv(true, `malloc fallback success pointer=${pointer}`);
                    return { pointer, allocator: 'malloc' };
                }
            } catch (error) {
                traceOpenCv(true, 'malloc fallback failed', error);
            }
        }
        traceOpenCv(true, 'host staging allocation exhausted all candidates');
        return null;
    }

    private async evaluateSideEffect(
        expression: string,
        context: ExtractionContext
    ): Promise<Awaited<ReturnType<DapClient['evaluate']>>> {
        const primaryContext = selectCppDialect(context.dap.session).sideEffectEvalContext;
        if (primaryContext === 'watch') {
            return await context.dap.evaluate(expression, context.frameId, 'watch');
        }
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
}
