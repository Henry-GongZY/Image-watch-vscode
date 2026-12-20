import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { ChannelOrder, DapImageDataSource, ImageVisualization, NativeScalarFormat } from '../../core/visualization';
import { inferImageLayout, isValidImageSize } from '../../core/imageLayout';
import { DapClient, DapTargetRunningError } from '../../debug/dapClient';
import { readMemoryBytes } from '../../debug/memory';
import { deferNativeCleanup } from '../../debug/nativeResourceCleanup';
import { isDebugSessionStopped } from '../../debug/sessionState';
import { ImageRegion, readDapImageRegion, readRawNativeMemoryRegion } from '../../debug/imageRegion';
import { bytesForScalarType, encodeNativePixelsForDisplay, formatFloatHealthWarning, isFloatNativeFormat, shouldScaleFloatTo255 } from '../../debug/nativeScalar';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import { imageWatchLog, imageWatchWarn } from '../../debug/logger';
import {
    decodeOpenCvFlags,
    detectOpenCvMajorVersionFromModules,
    formatOpenCvTypeLabel,
    getOpenCvDepthDescriptor,
    isAmbiguousOpenCvFlags,
    isExcludedOpenCvHelperType,
    isExplicitOpenCvMatType,
    isOpenCvMatType,
    isOpenCvUMatType,
    isOptionalType,
    isPrimitiveCppType,
    isSmartPointerType,
    isStlContainerType,
    isSupportedOpenCvChannels,
    OpenCvDepthDescriptor,
    OpenCvMajorVersion
} from './openCvFormat';

const CUDA_EVALUATE_ERRORS = /(Operator|Cannot evaluate|No type information|no symbol|undefined|error C|no instance|argument list|cannot be invoked|invalid|ambiguous|not found)/i;
const GPU_BUFFER_WIDTH = 1024;
const GPU_BUFFER_HEIGHT = 1024;
const GPU_BUFFER_CHANNELS = 4;
const GPU_BUFFER_BYTES = GPU_BUFFER_WIDTH * GPU_BUFFER_HEIGHT * GPU_BUFFER_CHANNELS;
const MAX_SAMPLE_COLUMNS = 16;
const MAX_SAMPLE_ROWS = 8;

interface MatMetadata {
    width: number;
    height: number;
    channels: number;
    elementBytes: number;
    rowStride: number;
    planeStride?: number;
    extraByteOffset?: number;
    dims?: number;
    shapeLabel?: string;
    depth: number;
    channelShift: 3 | 5;
    typeCode: number;
    descriptor: OpenCvDepthDescriptor;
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

export class OpenCvMatExtractor implements ContainerExtractor {
    public readonly id = 'opencv-mat';
    private readonly gpuStaging = new Map<string, NativeMatStaging>();
    private readonly cpuStaging = new Map<string, NativeMatStaging>();
    private readonly floatHealthWarnings = new WeakMap<DapImageDataSource, string>();
    private readonly gpuModuleCache = new Map<string, {
        allocModule?: string;
        loadedModules?: string[];
        majorVersion?: OpenCvMajorVersion;
    }>();

    private isUMatInspectionEnabled(): boolean {
        return Boolean(vscode.workspace?.getConfiguration?.('imageWatch')?.get<boolean>('enableOpenCvUMat', false));
    }

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        const type = target.type?.trim();
        if (isOpenCvUMatType(type)) {
            return context?.source === 'watch' && this.isUMatInspectionEnabled();
        }
        if (context?.source === 'watch') {
            if (!type) { return true; }
            if (isExcludedOpenCvHelperType(type) || isPrimitiveCppType(type)) { return false; }
            return true;
        }
        if (context?.source === 'scan') {
            if (!type) { return true; }
            if (isExcludedOpenCvHelperType(type) || isPrimitiveCppType(type) || isStlContainerType(type)) {
                return false;
            }
            return isOpenCvMatType(type) || Boolean(target.variablesReference);
        }
        return isOpenCvMatType(target.type);
    }

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        const started = Date.now();
        const gpu = this.isGpuMat(target.type);
        const isUMat = isOpenCvUMatType(target.type);
        if (isUMat && (context.source !== 'watch' || !this.isUMatInspectionEnabled())) {
            return null;
        }
        const logSkip = gpu || isUMat || context.source === 'watch' || isExplicitOpenCvMatType(target.type);
        this.trace(gpu, `extract start expression=${target.expression} type=${target.type ?? '<unknown>'} ` +
            `source=${context.source} frameId=${context.frameId} variablesReference=${target.variablesReference ?? 0}`);
        try {
            const children = await this.loadMatChildren(target, context);
            this.trace(gpu, `children loaded count=${children.length}`);
            const dataChild = this.findDataChild(children);
            let accessExpression = this.valueExpression(target.expression, target.type);
            let preEvaluatedFlags: number | null = null;
            if (context.source !== 'scan' && isOptionalType(target.type) && !dataChild) {
                const resolvedOptional = await this.resolveOptionalAccessExpression(target.expression, context);
                if (resolvedOptional) {
                    accessExpression = resolvedOptional.expression;
                    preEvaluatedFlags = resolvedOptional.flags;
                }
            }
            const metadata = await this.readMetadata(
                accessExpression,
                children,
                context,
                target.type,
                preEvaluatedFlags,
                Boolean(dataChild)
            );
            if (!metadata || !isSupportedOpenCvChannels(metadata.channels) || !isValidImageSize(metadata)) {
                this.trace(gpu, `extract skipped for ${target.expression}: invalid or unsupported metadata`, metadata, logSkip);
                return null;
            }

            const byteCount = metadata.width * metadata.height * metadata.channels * metadata.elementBytes;
            this.trace(gpu, `metadata width=${metadata.width} height=${metadata.height} channels=${metadata.channels} ` +
                `depth=${metadata.depth} (${metadata.descriptor.name}) elementBytes=${metadata.elementBytes} ` +
                `rowStride=${metadata.rowStride} byteCount=${byteCount}`);
            if (!Number.isSafeInteger(byteCount) || byteCount <= 0) {
                this.trace(gpu, `extract skipped for ${target.expression}: byteCount outside safe range (${byteCount})`, undefined, logSkip);
                return null;
            }

            const isGpu = this.isGpuMat(target.type);
            const displayDtype = metadata.descriptor.displayDtype;
            const nativeFormat = metadata.descriptor.scalarFormat;
            const needsDisplayConversion = nativeFormat !== displayDtype;
            const channelOrder: ChannelOrder = metadata.channels === 1
                ? 'gray'
                : (metadata.channels === 2 ? 'rg' : (metadata.channels === 4 ? 'bgra' : 'bgr'));
            let memoryReference: string | undefined;
            let rowStride = metadata.rowStride;
            let byteOffset = metadata.extraByteOffset ?? 0;
            let staging: NativeMatStaging | null = null;
            let nativeBuffer: NonNullable<DapImageDataSource['nativeBuffer']> | undefined;
            const matTypeCode = metadata.typeCode;
            const looksLikePrettyPrintedMat = !dataChild &&
                children.some(c => c.name.toLowerCase() === 'rows') &&
                children.some(c => c.name.toLowerCase() === 'cols');
            if (isGpu) {
                staging = await this.ensureGpuStaging(target.expression, accessExpression, metadata, context);
                if (!staging) {
                    this.trace(true, `extract skipped for ${target.expression}: GPU staging unavailable`, undefined, true);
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
            } else if (isUMat) {
                const resolvedUMat = await this.resolveUMatMemory(accessExpression, children, context);
                memoryReference = resolvedUMat?.memoryReference;
                byteOffset = resolvedUMat?.byteOffset ?? 0;
            } else {
                // Never fall back to target.variable?.memoryReference: that points to
                // the cv::Mat header on the stack (&mat), not the pixel buffer.
                memoryReference = dataChild?.memoryReference ?? this.pointerResult(dataChild?.value);
                if (!memoryReference && (context.source !== 'scan' ||
                    ((isExplicitOpenCvMatType(target.type) || looksLikePrettyPrintedMat) && !dataChild))) {
                    const pointer = await context.dap.evaluate(`${accessExpression}.data`, context.frameId, 'watch');
                    memoryReference = pointer.memoryReference ?? this.pointerResult(pointer.result);
                }
                // Keep CPU Mat extraction lazy. The marker lets the first
                // sampled viewport request promote itself to a native,
                // bounded thumbnail without doing that work for variables
                // that the user never opens.
                if (metadata.descriptor.supportsCpuResize &&
                    !metadata.planeStride &&
                    (metadata.dims ?? 2) <= 2 &&
                    metadata.channels !== 2) {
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
            }
            if (!memoryReference || /^0x0+$/i.test(memoryReference)) {
                this.trace(gpu, `extract skipped for ${target.expression}: memory reference unavailable`, undefined, logSkip);
                return null;
            }

            const dataSource: DapImageDataSource = {
                kind: 'dap',
                expression: accessExpression,
                frameId: context.frameId,
                byteLength: byteCount,
                conversion: displayDtype === 'uint8' && needsDisplayConversion && !isFloatNativeFormat(nativeFormat) ? 'clamp-uint8' : undefined,
                memoryReference,
                byteOffset: byteOffset > 0 ? byteOffset : undefined,
                rowStride,
                planeStride: metadata.planeStride,
                elementBytes: metadata.elementBytes,
                nativeFormat,
                nativeBuffer
            };
            let contentFingerprint: string | null = null;
            const maxDim = this.maxStagingDim(metadata.channels, metadata.elementBytes);
            if (isGpu) {
                contentFingerprint = await this.fingerprintNativeThumbnail(
                    context.dap, staging!, metadata, dataSource, target.expression);
            } else if (metadata.descriptor.supportsCpuResize &&
                nativeBuffer && Math.max(metadata.width, metadata.height) > maxDim) {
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
                    dtype: displayDtype,
                    dataSource
                } as Pick<ImageVisualization, 'name' | 'width' | 'height' | 'channels' | 'dtype' | 'dataSource'>;
                staging = await this.ensureCpuStaging(cpuImage, nativeBuffer, context.dap);
                if (staging) {
                    contentFingerprint = await this.fingerprintNativeThumbnail(
                        context.dap, staging, metadata, dataSource, target.expression);
                }
            }
            if (!contentFingerprint) {
                contentFingerprint = await this.fingerprintDirectNative(
                    context.dap, metadata, dataSource, channelOrder);
            }
            this.trace(
                gpu,
                `fingerprint ${contentFingerprint ? 'ok' : `failed for ${target.expression}`} (${Date.now() - started} ms)`,
                undefined,
                !contentFingerprint && logSkip
            );
            if (!contentFingerprint) { return null; }

            const baseLabel = formatOpenCvTypeLabel(target.type, metadata.descriptor, metadata.channels);
            const healthWarning = this.floatHealthWarnings.get(dataSource) ?? '';
            this.floatHealthWarnings.delete(dataSource);
            const typeInfo = `${metadata.shapeLabel ? `${baseLabel} [${metadata.shapeLabel}]` : baseLabel}${healthWarning}`;
            return {
                id: context.createId(this.id, target.expression),
                kind: 'image',
                name: target.expression,
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                dtype: displayDtype,
                channelOrder,
                encoding: 'dap',
                dataSource,
                contentFingerprint,
                isFile: false,
                source: context.source,
                typeInfo,
                origin: {
                    providerId: 'cpp',
                    extractorId: isGpu ? 'opencv-gpumat' : (isUMat ? 'opencv-umat' : this.id),
                    runtime: selectCppDialect(context.dap.session).id
                }
            };
        } catch (error) {
            this.trace(gpu, `extract failed for ${target.expression} after ${Date.now() - started} ms`, error, true);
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
            const typeCode = staging.typeCode;
            const copied = await this.downloadGpuRegion(
                image.dataSource!.expression,
                staging.pointer,
                region.x,
                region.y,
                region.width,
                region.height,
                typeCode,
                roiRowStride,
                context
            );
            if (!copied) { return null; }
            return await this.readSharedBuffer(
                staging, dap, region.width, region.height, image.channels, image.dtype, false, roiRowStride);
        });
    }

    private maxStagingDim(channels: number, elementBytes: number): number {
        const pixelBytes = Math.max(1, channels * elementBytes);
        return Math.max(1, Math.min(GPU_BUFFER_WIDTH, Math.floor(Math.sqrt(GPU_BUFFER_BYTES / pixelBytes))));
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

    private async ensureCpuStaging(
        image: Pick<ImageVisualization, 'name' | 'width' | 'height' | 'channels' | 'dtype' | 'dataSource'>,
        source: NonNullable<DapImageDataSource['nativeBuffer']>,
        dap: DapClient
    ): Promise<NativeMatStaging | null> {
        const key = source.stagingKey;
        let staging = this.cpuStaging.get(key);
        const elementBytes = image.dataSource?.elementBytes ?? bytesForScalarType(image.dtype);
        const nativeFormat: NativeScalarFormat = image.dataSource?.nativeFormat ?? (image.dtype === 'unknown' ? 'uint8' : image.dtype);
        const maxDim = this.maxStagingDim(image.channels, elementBytes);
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
        const step = Math.max(1, Math.ceil(Math.max(image.width, image.height) / staging.maxDim));
        const width = Math.ceil(image.width / step);
        const height = Math.ceil(image.height / step);
        if (width > staging.maxDim || height > staging.maxDim) { return false; }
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
        dataSource: DapImageDataSource,
        expression: string
    ): Promise<string | null> {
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
        if (warning) { this.floatHealthWarnings.set(dataSource, warning); }
        const displayThumbnail = encodeNativePixelsForDisplay(rawThumbnail, format, targetDtype, dataSource.conversion);
        staging.thumbnailBytes = displayThumbnail;

        const hash = createHash('sha256');
        hash.update(`${metadata.width}x${metadata.height}:${metadata.channels}:${targetDtype}:` +
            `${metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr')}:`);
        hash.update(displayThumbnail);
        this.trace(true, `fingerprinted native thumbnail for ${expression}`);
        return hash.digest('hex').slice(0, 24);
    }

    private async fingerprintDirectNative(
        dap: DapClient,
        metadata: MatMetadata,
        dataSource: DapImageDataSource,
        channelOrder: ChannelOrder
    ): Promise<string | null> {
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
        if (warning) { this.floatHealthWarnings.set(dataSource, warning); }
        const displaySample = encodeNativePixelsForDisplay(rawSample, format, targetDtype, dataSource.conversion);
        const hash = createHash('sha256');
        hash.update(`${metadata.width}x${metadata.height}:${metadata.channels}:${targetDtype}:${channelOrder}:`);
        hash.update(displaySample);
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
        stagingName: string,
        accessExpression: string,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<NativeMatStaging | null> {
        const started = Date.now();
        const key = `${context.dap.session.id}:${stagingName}`;
        const maxDim = this.maxStagingDim(metadata.channels, metadata.elementBytes);
        const rowStride = maxDim * metadata.channels * metadata.elementBytes;
        const typeCode = metadata.typeCode;
        let staging = this.gpuStaging.get(key);
        const shapeChanged = staging &&
            (staging.bufferChannels !== metadata.channels || staging.elementBytes !== metadata.elementBytes);
        if (shapeChanged && staging) {
            this.trace(true, `shared buffer channel/depth changed; releasing old buffer key=${key}`);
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
        try {
            const refreshed = await this.withGpuLock(staging, () =>
                this.refreshGpuThumbnail(staging!, accessExpression, metadata, context));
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
        const step = Math.max(1, Math.ceil(Math.max(metadata.width, metadata.height) / staging.maxDim));
        const width = Math.ceil(metadata.width / step);
        const height = Math.ceil(metadata.height / step);
        if (width > staging.maxDim || height > staging.maxDim) { return false; }

        const typeCode = staging.typeCode;
        if (step > 1 && !metadata.descriptor.supportsGpuResize) {
            this.trace(true, `cv::cuda::resize does not support ${metadata.descriptor.name}; skipping oversized GPU thumbnail`);
            return false;
        }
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
                const freeContext = selectCppDialect(staging.dap.session).sideEffectEvalContext;
                await staging.dap.evaluate(`(void)${module}cv::fastFree((void*)${staging.pointer})`, frameId, freeContext);
                this.trace(true, `staging release ok pointer=${staging.pointer}`);
            } catch (error) {
                if (error instanceof DapTargetRunningError) { return false; }
                // A timeout may mean free already ran: retrying could double-free.
                this.trace(true, `staging release failed pointer=${staging.pointer}`, error);
            }
            return true;
        }));
    }

    private async ensureSessionLoadedModules(context: ExtractionContext): Promise<{
        loadedModules: string[];
        majorVersion?: OpenCvMajorVersion;
    }> {
        const sessionId = context.dap.session.id;
        const cached = this.gpuModuleCache.get(sessionId) ?? {};
        if (cached.loadedModules) {
            return { loadedModules: cached.loadedModules, majorVersion: cached.majorVersion };
        }
        const modulesStarted = Date.now();
        this.trace(true, 'getLoadedModules start');
        const modules = await Promise.resolve().then(() => context.dap.getLoadedModules()).catch(error => {
            this.trace(true, 'getLoadedModules failed', error);
            return [];
        });
        const majorVersion = detectOpenCvMajorVersionFromModules(modules) ?? cached.majorVersion;
        this.gpuModuleCache.set(sessionId, { ...cached, loadedModules: modules, majorVersion });
        this.trace(true, `getLoadedModules ok count=${modules.length} (${Date.now() - modulesStarted} ms)`, modules);
        return { loadedModules: modules, majorVersion };
    }

    private cacheSessionMajorVersion(sessionId: string, majorVersion: OpenCvMajorVersion): void {
        const cached = this.gpuModuleCache.get(sessionId);
        if (cached?.majorVersion === majorVersion) { return; }
        this.gpuModuleCache.set(sessionId, { ...(cached ?? {}), majorVersion });
    }

    private async allocateGpuHostBuffer(
        totalBytes: number,
        context: ExtractionContext
    ): Promise<{ pointer: string; module?: string } | null> {
        const sessionId = context.dap.session.id;
        const { loadedModules: modules, majorVersion } = await this.ensureSessionLoadedModules(context);
        const cached = this.gpuModuleCache.get(sessionId) ?? {};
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
            this.trace(true, `fastMalloc attempt module=${module || '<unqualified>'} bytes=${totalBytes}`);
            try {
                const result = await this.evaluateSideEffect(
                    `(long long)${contextOperator}cv::fastMalloc(${totalBytes})`,
                    context
                );
                const pointer = this.pointerFromEvaluate(result);
                if (pointer && !/^0x0+$/i.test(pointer)) {
                    this.trace(true, `fastMalloc success module=${module || '<unqualified>'} pointer=${pointer} (${Date.now() - attemptStarted} ms)`);
                    this.gpuModuleCache.set(sessionId, { ...cached, loadedModules: modules, majorVersion, allocModule: module });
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

    private isGpuMat(type?: string): boolean {
        return /GpuMat/i.test(type ?? '');
    }

    private valueExpression(expression: string, type?: string): string {
        if (type && (/\*\s*(?:const|volatile)?\s*$/.test(type.trim()) || isSmartPointerType(type))) {
            return `(*(${expression}))`;
        }
        return expression;
    }

    private async resolveOptionalAccessExpression(
        expression: string,
        context: ExtractionContext
    ): Promise<{ expression: string; flags: number } | null> {
        const candidates = [
            `(${expression})._M_payload._M_payload._M_value`,
            `(${expression}).__val_`,
            `(${expression})._Value`,
            `(*(${expression}))`
        ];
        for (const candidate of candidates) {
            const evaluatedFlags = await this.evaluateOptionalInteger(`${candidate}.flags`, context);
            if (evaluatedFlags !== null && evaluatedFlags >= 0) {
                return { expression: candidate, flags: evaluatedFlags };
            }
        }
        return null;
    }

    private async loadMatChildren(target: ExtractionTarget, context: ExtractionContext): Promise<readonly DapVariable[]> {
        if (!target.variablesReference) { return []; }
        const visited = new Set<number>([target.variablesReference]);
        let children = await context.dap.getVariables(target.variablesReference);
        // Subclasses such as cv::Mat_<T> expose cv::Mat as a base-class child,
        // Natvis/pretty-printers fold raw fields under [Raw View]/[raw]/[members],
        // and pointers/smart pointers wrap the inner object (GDB 15.1 DAP names
        // dereferenced pointer children "value"). Unwrap up to 4 hops with cycle
        // protection without ever expanding the raw pixel data pointer.
        for (let depth = 0; depth < 4; depth++) {
            const hasFlags = children.some(child => child.name.toLowerCase() === 'flags');
            if (hasFlags && this.findDataChild(children)) {
                return children;
            }

            const rawView = children.find(child =>
                child.variablesReference > 0 &&
                !visited.has(child.variablesReference) &&
                /^\[(?:raw view|raw|members)\]$/i.test(child.name.trim())
            );
            if (rawView) {
                visited.add(rawView.variablesReference);
                const rawChildren = await context.dap.getVariables(rawView.variablesReference);
                const rawNames = new Set(rawChildren.map(child => child.name.toLowerCase()));
                children = [
                    ...rawChildren,
                    ...children.filter(child => child !== rawView && !rawNames.has(child.name.toLowerCase()))
                ];
                continue;
            }

            const hasMatFields = children.some(child => {
                const name = child.name.toLowerCase();
                return name === 'rows' || name === 'cols' || name === 'flags';
            });
            if (hasMatFields) { return children; }

            const unwrapTarget = children.find(child => {
                if (child.variablesReference <= 0 || visited.has(child.variablesReference)) { return false; }
                const name = child.name.trim();
                if (/^data(?:\.ptr)?$/i.test(name) || /^\[data\]$/i.test(name)) { return false; }
                if (/^(?:(?:class|struct)\s+)?(?:cv::)?Mat$/i.test(name)) { return true; }
                if (child.type && isExplicitOpenCvMatType(child.type) &&
                    (/^(?:\*.*|\[0\]|value|deref)$/i.test(name) || /^(?:(?:class|struct)\s+)?(?:cv::)?Mat$/i.test(child.type.trim()))) {
                    return true;
                }
                if (/^(?:_M_ptr|_Ptr|__ptr_|__value_|px|ptr|\[ptr\]|obj)$/i.test(name)) {
                    const childType = child.type?.trim() ?? '';
                    return !isExcludedOpenCvHelperType(childType) && !/(?:char|void)\s*\*/i.test(childType);
                }
                return false;
            });
            if (!unwrapTarget) { return children; }
            visited.add(unwrapTarget.variablesReference);
            children = await context.dap.getVariables(unwrapTarget.variablesReference);
        }
        return children;
    }

    private async readMetadata(
        expression: string,
        children: readonly DapVariable[],
        context: ExtractionContext,
        targetType?: string,
        preEvaluatedFlags: number | null = null,
        hasDataChild = false
    ): Promise<MatMetadata | null> {
        let height = this.childInteger(children, ['rows']);
        let width = this.childInteger(children, ['cols']);
        let flags = this.findChildInteger(children, ['flags']) ?? preEvaluatedFlags;
        let channels = this.childInteger(children, ['channels', 'channels()']);
        let elementBytes = this.childInteger(children, ['elemsize1()', 'elemsize1']);
        let rowStride = await this.readRowStride(children, context);

        const sessionId = context.dap.session.id;
        const hasDummyField = children.some(child => child.name.toLowerCase() === 'dummy');
        if (hasDummyField) {
            this.cacheSessionMajorVersion(sessionId, 5);
        }
        let majorVersion = hasDummyField ? 5 : this.gpuModuleCache.get(sessionId)?.majorVersion;
        if (majorVersion === undefined && flags !== null && isAmbiguousOpenCvFlags(flags)) {
            majorVersion = (await this.ensureSessionLoadedModules(context)).majorVersion;
        }
        let decoded = flags !== null
            ? decodeOpenCvFlags(flags, {
                majorVersion,
                hasDummyField,
                knownChannels: channels || undefined,
                knownElementBytes: elementBytes || undefined,
                width,
                rowStride
            })
            : null;

        let channelShift: 3 | 5 = decoded?.channelShift ?? (hasDummyField || majorVersion === 5 ? 5 : 3);
        let typeCode: number | undefined = decoded?.typeCode;
        let descriptor: OpenCvDepthDescriptor | undefined = decoded?.descriptor;
        if (decoded) {
            if (!channels) { channels = decoded.channels; }
            if (!elementBytes) { elementBytes = decoded.elementBytes; }
            const typeBits = flags !== null ? (flags & 0x0fff) : decoded.typeCode;
            if (typeBits >= 64 || decoded.descriptor.openCv5Only) {
                this.cacheSessionMajorVersion(sessionId, 5);
                majorVersion = 5;
            } else if (typeBits >= 16 && typeBits <= 31) {
                this.cacheSessionMajorVersion(sessionId, 4);
                majorVersion = 4;
            }
        }

        // When a GDB/LLDB pretty-printer hides raw flags/step/data during scan,
        // read ONLY pure side-effect-free struct fields (never inline methods).
        const looksLikePrettyPrintedMat = !hasDataChild &&
            width > 0 &&
            height > 0 &&
            children.some(child => child.name.toLowerCase() === 'rows') &&
            children.some(child => child.name.toLowerCase() === 'cols');
        const isPrettyPrintedMatInScan = context.source === 'scan' &&
            flags === null &&
            !hasDataChild &&
            width > 0 &&
            height > 0 &&
            (isExplicitOpenCvMatType(targetType) || looksLikePrettyPrintedMat);
        if (isPrettyPrintedMatInScan) {
            const evaluatedFlags = await this.evaluateOptionalInteger(`${expression}.flags`, context);
            if (evaluatedFlags !== null && evaluatedFlags >= 0) {
                flags = evaluatedFlags;
                if (majorVersion === undefined && isAmbiguousOpenCvFlags(evaluatedFlags)) {
                    majorVersion = (await this.ensureSessionLoadedModules(context)).majorVersion;
                }
                decoded = decodeOpenCvFlags(evaluatedFlags, {
                    majorVersion,
                    hasDummyField,
                    knownChannels: channels || undefined,
                    knownElementBytes: elementBytes || undefined,
                    width,
                    rowStride
                });
                if (decoded) {
                    channelShift = decoded.channelShift;
                    typeCode = decoded.typeCode;
                    descriptor = decoded.descriptor;
                    if (!channels) { channels = decoded.channels; }
                    if (!elementBytes) { elementBytes = decoded.elementBytes; }
                    const typeBits = evaluatedFlags & 0x0fff;
                    if (typeBits >= 64 || decoded.descriptor.openCv5Only) {
                        this.cacheSessionMajorVersion(sessionId, 5);
                        majorVersion = 5;
                    } else if (typeBits >= 15 && typeBits <= 31) {
                        this.cacheSessionMajorVersion(sessionId, 4);
                        majorVersion = 4;
                    }
                }
            }
            if (!rowStride && decoded) {
                rowStride = await this.evaluateFirstInteger([
                    `${expression}.step.buf[0]`,
                    `${expression}.step.p[0]`
                ], context);
            }
        }

        if (context.source !== 'scan') {
            if (height <= 0) { height = await this.evaluateInteger(`${expression}.rows`, context); }
            if (width <= 0) { width = await this.evaluateInteger(`${expression}.cols`, context); }
            if (flags === null && !decoded) {
                const evaluatedFlags = await this.evaluateOptionalInteger(`${expression}.flags`, context);
                if (evaluatedFlags !== null && evaluatedFlags >= 0) {
                    flags = evaluatedFlags;
                    if (majorVersion === undefined && isAmbiguousOpenCvFlags(evaluatedFlags)) {
                        majorVersion = (await this.ensureSessionLoadedModules(context)).majorVersion;
                    }
                    decoded = decodeOpenCvFlags(evaluatedFlags, {
                        majorVersion,
                        hasDummyField,
                        knownChannels: channels || undefined,
                        knownElementBytes: elementBytes || undefined,
                        width,
                        rowStride
                    });
                    if (decoded) {
                        channelShift = decoded.channelShift;
                        typeCode = decoded.typeCode;
                        descriptor = decoded.descriptor;
                        if (!channels) { channels = decoded.channels; }
                        if (!elementBytes) { elementBytes = decoded.elementBytes; }
                        const typeBits = evaluatedFlags & 0x0fff;
                        if (typeBits >= 64 || decoded.descriptor.openCv5Only) {
                            this.cacheSessionMajorVersion(sessionId, 5);
                            majorVersion = 5;
                        } else if (typeBits >= 15 && typeBits <= 31) {
                            this.cacheSessionMajorVersion(sessionId, 4);
                            majorVersion = 4;
                        }
                    }
                }
            }
            if (!decoded && flags !== null) {
                channels ||= await this.evaluateInteger(`${expression}.channels()`, context);
                if (channels > 0) {
                    decoded = decodeOpenCvFlags(flags, {
                        majorVersion,
                        hasDummyField,
                        knownChannels: channels,
                        knownElementBytes: elementBytes || undefined,
                        width,
                        rowStride
                    });
                    if (decoded) {
                        channelShift = decoded.channelShift;
                        typeCode = decoded.typeCode;
                        descriptor = decoded.descriptor;
                        if (!elementBytes) { elementBytes = decoded.elementBytes; }
                        if (decoded.descriptor.openCv5Only || decoded.typeCode >= 64) {
                            this.cacheSessionMajorVersion(sessionId, 5);
                            majorVersion = 5;
                        }
                    }
                }
            }
            if (!decoded) {
                const evaluatedType = await this.evaluateOptionalInteger(`${expression}.type()`, context);
                if (evaluatedType !== null && evaluatedType >= 0) {
                    if (majorVersion === undefined && isAmbiguousOpenCvFlags(evaluatedType)) {
                        majorVersion = (await this.ensureSessionLoadedModules(context)).majorVersion;
                    }
                    if (!channels && isAmbiguousOpenCvFlags(evaluatedType) && majorVersion === undefined) {
                        channels = await this.evaluateInteger(`${expression}.channels()`, context);
                    }
                    decoded = decodeOpenCvFlags(evaluatedType, {
                        majorVersion,
                        hasDummyField,
                        knownChannels: channels || undefined,
                        knownElementBytes: elementBytes || undefined,
                        width,
                        rowStride
                    });
                    if (decoded) {
                        channelShift = decoded.channelShift;
                        typeCode = decoded.typeCode;
                        descriptor = decoded.descriptor;
                        if (!channels) { channels = decoded.channels; }
                        if (!elementBytes) { elementBytes = decoded.elementBytes; }
                        const typeBits = evaluatedType & 0x0fff;
                        if (typeBits >= 64 || decoded.descriptor.openCv5Only) {
                            this.cacheSessionMajorVersion(sessionId, 5);
                            majorVersion = 5;
                        } else if (typeBits >= 15 && typeBits <= 31) {
                            this.cacheSessionMajorVersion(sessionId, 4);
                            majorVersion = 4;
                        }
                    }
                }
            }
            channels ||= await this.evaluateInteger(`${expression}.channels()`, context);
            if (!descriptor) {
                const evaluatedDepth = await this.evaluateOptionalInteger(`${expression}.depth()`, context);
                if (evaluatedDepth !== null) {
                    descriptor = getOpenCvDepthDescriptor(evaluatedDepth);
                    if (descriptor && !elementBytes) { elementBytes = descriptor.elementBytes; }
                    if (descriptor?.openCv5Only) {
                        this.cacheSessionMajorVersion(sessionId, 5);
                        majorVersion = 5;
                        channelShift = 5;
                    }
                }
            }
            elementBytes ||= await this.evaluateInteger(`${expression}.elemSize1()`, context);
            if (!descriptor && elementBytes === 1) {
                descriptor = getOpenCvDepthDescriptor(0);
            }
            if (!rowStride) {
                rowStride = await this.evaluateFirstInteger([
                    `${expression}.step.buf[0]`,
                    `${expression}.step.p[0]`,
                    `${expression}.step[0]`,
                    `${expression}.step`
                ], context);
            }
            if (typeCode === undefined && channels > 1 && majorVersion === undefined) {
                majorVersion = (await this.ensureSessionLoadedModules(context)).majorVersion;
                if (majorVersion === 5) { channelShift = 5; }
            }
        }

        // Handle multi-dimensional OpenCV matrices (dims > 2, e.g. 3D/4D DNN blobs)
        // where rows == -1 and cols == -1 and the true extents live in size.p[0..dims-1].
        let dims = this.childInteger(children, ['dims']);
        if (dims <= 0 && context.source !== 'scan' && (width <= 0 || height <= 0)) {
            dims = await this.evaluateInteger(`${expression}.dims`, context);
        }
        let planeStride: number | undefined;
        let extraByteOffset: number | undefined;
        let shapeLabel: string | undefined;
        if (dims > 2 && dims <= 4 && (width <= 0 || height <= 0) && descriptor && elementBytes) {
            const multiDim = await this.readMultiDimShape(expression, children, dims, channels, elementBytes, context);
            if (multiDim) {
                width = multiDim.width;
                height = multiDim.height;
                channels = multiDim.channels;
                rowStride = multiDim.rowStride;
                planeStride = multiDim.planeStride;
                extraByteOffset = multiDim.extraByteOffset;
                shapeLabel = multiDim.shapeLabel;
            }
        }

        // Some Natvis views omit flags/elemSize1 during passive scans while
        // still exposing rows, cols, channels, and an exact 8-bit row stride.
        if (!descriptor && !elementBytes && context.source === 'scan' &&
            width > 0 && channels > 0 && rowStride === width * channels) {
            elementBytes = 1;
            descriptor = getOpenCvDepthDescriptor(0);
        }
        if (width <= 0 || height <= 0 || !isSupportedOpenCvChannels(channels) || !descriptor || !elementBytes) {
            return null;
        }

        const rowBytes = planeStride ? (width * elementBytes) : (width * channels * elementBytes);
        if (!Number.isSafeInteger(rowBytes) || rowBytes <= 0) { return null; }
        rowStride ||= rowBytes;
        if (rowStride < rowBytes) { return null; }
        const resolvedTypeCode = typeCode ?? (((channels - 1) << channelShift) | descriptor.depth);
        return {
            width,
            height,
            channels,
            elementBytes,
            rowStride,
            planeStride,
            extraByteOffset,
            dims: dims > 2 ? dims : undefined,
            shapeLabel,
            depth: descriptor.depth,
            channelShift,
            typeCode: resolvedTypeCode,
            descriptor
        };
    }

    private async resolveUMatMemory(
        expression: string,
        children: readonly DapVariable[],
        context: ExtractionContext
    ): Promise<{ memoryReference: string; byteOffset: number } | null> {
        let offset = Math.max(0, this.childInteger(children, ['offset']));
        const uChild = children.find(child => child.name.toLowerCase() === 'u');
        if (uChild?.variablesReference) {
            const uChildren = await context.dap.getVariables(uChild.variablesReference, 32);
            const uData = this.findDataChild(uChildren);
            const ptr = uData?.memoryReference ?? this.pointerResult(uData?.value);
            if (ptr && !/^0x0+$/i.test(ptr)) {
                return { memoryReference: ptr, byteOffset: offset };
            }
        }
        try {
            // 0 == cv::ACCESS_READ; materialize host buffer only when opted in via imageWatch.enableOpenCvUMat.
            await context.dap.evaluate(`(${expression}).getMat(0)`, context.frameId, 'watch');
            const ptrRes = await context.dap.evaluate(`(${expression}).u->data`, context.frameId, 'watch');
            const ptr = ptrRes.memoryReference ?? this.pointerResult(ptrRes.result);
            if (!ptr || /^0x0+$/i.test(ptr)) { return null; }
            offset = Math.max(0, await this.evaluateInteger(`(${expression}).offset`, context));
            return { memoryReference: ptr, byteOffset: offset };
        } catch {
            return null;
        }
    }

    private async readMultiDimShape(
        expression: string,
        children: readonly DapVariable[],
        dims: number,
        rawChannels: number,
        elementBytes: number,
        context: ExtractionContext
    ): Promise<{
        width: number;
        height: number;
        channels: number;
        rowStride: number;
        planeStride?: number;
        extraByteOffset?: number;
        shapeLabel: string;
    } | null> {
        const shape = await this.readIntArrayFromMember(children, 'size', `${expression}.size.p`, dims, context);
        if (!shape || shape.some(d => !Number.isInteger(d) || d <= 0)) { return null; }
        const steps = await this.readSizeTArrayFromMember(children, 'step', `${expression}.step.p`, dims, context);

        let sliceOffset = 0;
        let effectiveShape = shape;
        let effectiveSteps = steps;
        const appliedSlices: number[] = [];
        if (context.sliceIndices && context.sliceIndices.length > 0) {
            const count = context.sliceIndices.length;
            if (dims - count < 2) { return null; }
            for (let axis = 0; axis < count; axis++) {
                const idx = context.sliceIndices[axis];
                if (!Number.isInteger(idx) || idx < 0 || idx >= shape[axis]) { return null; }
                let axisStride = steps?.[axis];
                if (!axisStride || axisStride <= 0) {
                    axisStride = rawChannels * elementBytes;
                    for (let k = axis + 1; k < dims; k++) {
                        axisStride *= shape[k];
                    }
                }
                sliceOffset += idx * axisStride;
                appliedSlices.push(idx);
            }
            effectiveShape = shape.slice(count);
            effectiveSteps = steps ? steps.slice(count) : null;
        }
        const effDims = effectiveShape.length;
        const sliceTag = appliedSlices.length > 0 ? `[${appliedSlices.join(',')}]` : undefined;

        if (rawChannels === 1) {
            const layout = inferImageLayout(effectiveShape);
            if (!layout) { return null; }
            const isPlanar = layout.transform === 'nchw-first' || layout.transform === 'chw';
            if (isPlanar) {
                const rowStride = effectiveSteps?.[effDims - 2] || (layout.width * elementBytes);
                const planeStride = effectiveSteps?.[effDims - 3] || (rowStride * layout.height);
                return {
                    width: layout.width,
                    height: layout.height,
                    channels: layout.channels,
                    rowStride,
                    planeStride,
                    extraByteOffset: sliceOffset > 0 ? sliceOffset : undefined,
                    shapeLabel: sliceTag
                        ? `${shape.join('x')} ${sliceTag}`
                        : `${shape.join('x')} ${effDims === 4 ? 'NCHW[0]' : 'CHW'}`
                };
            }
            const rowStride = effectiveSteps?.[effDims - 2] || (layout.width * layout.channels * elementBytes);
            return {
                width: layout.width,
                height: layout.height,
                channels: layout.channels,
                rowStride,
                extraByteOffset: sliceOffset > 0 ? sliceOffset : undefined,
                shapeLabel: sliceTag
                    ? `${shape.join('x')} ${sliceTag}`
                    : `${shape.join('x')} ${effDims === 4 ? 'NHWC[0]' : 'HWC'}`
            };
        }

        const height = effectiveShape[effDims - 2];
        const width = effectiveShape[effDims - 1];
        const rowStride = effectiveSteps?.[effDims - 2] || (width * rawChannels * elementBytes);
        return {
            width,
            height,
            channels: rawChannels,
            rowStride,
            extraByteOffset: sliceOffset > 0 ? sliceOffset : undefined,
            shapeLabel: sliceTag ? `${shape.join('x')} ${sliceTag}` : `${shape.join('x')} [0]`
        };
    }

    private async readIntArrayFromMember(
        children: readonly DapVariable[],
        memberName: string,
        evalPrefix: string,
        count: number,
        context: ExtractionContext
    ): Promise<number[] | null> {
        const container = children.find(child => child.name.toLowerCase() === memberName);
        if (container?.variablesReference) {
            const sub = await context.dap.getVariables(container.variablesReference, 8);
            const pChild = sub.find(child => child.name.toLowerCase() === 'p');
            const pRef = pChild?.memoryReference ?? this.pointerResult(pChild?.value);
            if (pRef && !/^0x0+$/i.test(pRef)) {
                const raw = await readMemoryBytes(context.dap, pRef, count * 4);
                if (raw && raw.length >= count * 4) {
                    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                    return Array.from({ length: count }, (_, i) => view.getInt32(i * 4, true));
                }
            }
        }
        if (context.source === 'scan') { return null; }
        const values: number[] = [];
        for (let i = 0; i < count; i++) {
            const v = await this.evaluateOptionalInteger(`${evalPrefix}[${i}]`, context);
            if (v === null) { return null; }
            values.push(v);
        }
        return values;
    }

    private async readSizeTArrayFromMember(
        children: readonly DapVariable[],
        memberName: string,
        evalPrefix: string,
        count: number,
        context: ExtractionContext
    ): Promise<number[] | null> {
        const container = children.find(child => child.name.toLowerCase() === memberName);
        if (container?.variablesReference) {
            const sub = await context.dap.getVariables(container.variablesReference, 8);
            const pChild = sub.find(child => child.name.toLowerCase() === 'p');
            const pRef = pChild?.memoryReference ?? this.pointerResult(pChild?.value);
            if (pRef && !/^0x0+$/i.test(pRef)) {
                const raw = await readMemoryBytes(context.dap, pRef, count * 8);
                if (raw && raw.length >= count * 8) {
                    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                    return Array.from({ length: count }, (_, i) => Number(view.getBigUint64(i * 8, true)));
                }
            }
        }
        if (context.source === 'scan') { return null; }
        const values: number[] = [];
        for (let i = 0; i < count; i++) {
            const v = await this.evaluateOptionalInteger(`${evalPrefix}[${i}]`, context);
            if (v === null) { return null; }
            values.push(v);
        }
        return values;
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
            return name === 'data' || name === 'data.ptr' || name === '[data]';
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

    private async evaluateOptionalInteger(expression: string, context: ExtractionContext): Promise<number | null> {
        try {
            const dialect = selectCppDialect(context.dap.session);
            const result = await context.dap.evaluate(dialect.integer(expression), context.frameId, 'watch');
            return this.parseInteger(result.result);
        } catch {
            return null;
        }
    }

    private async evaluateInteger(expression: string, context: ExtractionContext): Promise<number> {
        return (await this.evaluateOptionalInteger(expression, context)) ?? 0;
    }

    private async evaluateFirstInteger(expressions: readonly string[], context: ExtractionContext): Promise<number> {
        for (const expression of expressions) {
            const value = await this.evaluateInteger(expression, context);
            if (value > 0) { return value; }
        }
        return 0;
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

    private trace(isGpu: boolean, message: string, details?: unknown, important = false): void {
        if (!isGpu && !important) { return; }
        const prefix = isGpu ? '[Image Watch][GpuMat]' : '[Image Watch][cv::Mat]';
        if (details === undefined) {
            imageWatchLog(`${prefix} ${message}`);
        } else {
            imageWatchWarn(`${prefix} ${message}`, details);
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
