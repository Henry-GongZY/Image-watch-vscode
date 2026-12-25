import * as vscode from 'vscode';
import { isValidImageSize } from '../../core/imageLayout';
import { ChannelOrder, DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { ImageRegion } from '../../debug/imageRegion';
import { isFloatNativeFormat } from '../../debug/nativeScalar';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import { isNullPointer, resolveCppDerefExpression, unwrapCppPointerType } from './cppMemoryHelpers';
import {
    formatOpenCvTypeLabel,
    isExcludedOpenCvHelperType,
    isExplicitOpenCvMatType,
    isOpenCvMatType,
    isOpenCvUMatType,
    isOptionalType,
    isPrimitiveCppType,
    isStlContainerType,
    isSupportedOpenCvChannels
} from './openCvFormat';
import {
    findDataChild,
    isGpuMatType,
    loadMatChildren,
    pointerResult,
    readMatMetadata,
    resolveOptionalAccessExpression,
    resolveUMatMemory,
    valueExpression
} from './openCvMatMetadata';
import {
    FingerprintResult,
    maxStagingDim,
    NativeMatStaging,
    OpenCvStagingManager,
    traceOpenCv
} from './openCvStaging';

export class OpenCvMatExtractor implements ContainerExtractor {
    public readonly id = 'opencv-mat';
    private readonly staging = new OpenCvStagingManager();
    private readonly warnedGpuSessions = new Set<string>();
    // Exposed for memory-lifecycle tests verifying staging cleanup directly.
    public readonly gpuStaging: Map<string, NativeMatStaging> = this.staging.gpuStaging;

    private isUMatInspectionEnabled(): boolean {
        return Boolean(vscode.workspace?.getConfiguration?.('imageWatch')?.get<boolean>('enableOpenCvUMat', false));
    }

    private warnGpuUnavailable(session: vscode.DebugSession, expression: string): void {
        if (this.warnedGpuSessions.has(session.id)) { return; }
        this.warnedGpuSessions.add(session.id);
        const dialect = selectCppDialect(session);
        const hint = dialect.supportsModuleContextOperator
            ? 'cppvsdbg (MSVC) cannot invoke functions in modules without debug info (CRT/CUDA runtime); use GDB (Linux) or CodeLLDB (macOS/Linux) for GpuMat visualization.'
            : 'Ensure cudaMemcpy2D or GpuMat::download() is callable in the current debug session.';
        vscode.window.showWarningMessage(`Image Watch: GPU download unavailable for '${expression}'. ${hint}`);
    }

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        const type = target.type?.trim();
        if (isOpenCvUMatType(type)) {
            return context?.source === 'watch' && this.isUMatInspectionEnabled();
        }
        if (isExplicitOpenCvMatType(type)) {
            return true;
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
        const gpu = isGpuMatType(target.type);
        const isUMat = isOpenCvUMatType(target.type);
        if (isUMat && (context.source !== 'watch' || !this.isUMatInspectionEnabled())) {
            return null;
        }
        const logSkip = gpu || isUMat || context.source === 'watch' || isExplicitOpenCvMatType(target.type);
        traceOpenCv(gpu, `extract start expression=${target.expression} type=${target.type ?? '<unknown>'} ` +
            `source=${context.source} frameId=${context.frameId} variablesReference=${target.variablesReference ?? 0}`);
        try {
            const children = await loadMatChildren(target, context);
            const ptrInfo = unwrapCppPointerType(target.type);
            if (ptrInfo.kind === 'weakPtr' && children.length === 0 && target.variablesReference) {
                return null;
            }
            traceOpenCv(gpu, `children loaded count=${children.length}`);
            const dataChild = findDataChild(children);
            let accessExpression = valueExpression(target.expression, target.type);
            if (ptrInfo.kind === 'weakPtr') {
                const resolved = await resolveCppDerefExpression(target.expression, target.type, context);
                if (resolved) {
                    accessExpression = resolved;
                } else if (context.source !== 'scan' || children.length === 0) {
                    return null;
                }
            }
            let preEvaluatedFlags: number | null = null;
            if (context.source !== 'scan' && isOptionalType(target.type) && !dataChild) {
                const resolvedOptional = await resolveOptionalAccessExpression(target.expression, context);
                if (resolvedOptional) {
                    accessExpression = resolvedOptional.expression;
                    preEvaluatedFlags = resolvedOptional.flags;
                }
            }
            const metadata = await readMatMetadata(
                accessExpression,
                children,
                context,
                {
                    getSessionMajorVersion: sessionId => this.staging.getSessionMajorVersion(sessionId),
                    cacheSessionMajorVersion: (sessionId, major) => this.staging.cacheSessionMajorVersion(sessionId, major),
                    ensureSessionLoadedModules: ctx => this.staging.ensureSessionLoadedModules(ctx)
                },
                target.type,
                preEvaluatedFlags,
                Boolean(dataChild)
            );
            if (!metadata || !isSupportedOpenCvChannels(metadata.channels) || !isValidImageSize(metadata)) {
                traceOpenCv(gpu, `extract skipped for ${target.expression}: invalid or unsupported metadata`, metadata, logSkip);
                return null;
            }

            const byteCount = metadata.width * metadata.height * metadata.channels * metadata.elementBytes;
            traceOpenCv(gpu, `metadata width=${metadata.width} height=${metadata.height} channels=${metadata.channels} ` +
                `depth=${metadata.depth} (${metadata.descriptor.name}) elementBytes=${metadata.elementBytes} ` +
                `rowStride=${metadata.rowStride} byteCount=${byteCount}`);
            if (!Number.isSafeInteger(byteCount) || byteCount <= 0) {
                traceOpenCv(gpu, `extract skipped for ${target.expression}: byteCount outside safe range (${byteCount})`, undefined, logSkip);
                return null;
            }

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
            if (gpu) {
                let deviceDataPointer = pointerResult(dataChild?.value) ?? dataChild?.memoryReference;
                if ((!deviceDataPointer || isNullPointer(deviceDataPointer)) && context.source !== 'scan') {
                    try {
                        const devRes = await context.dap.evaluate(`(const void*)((${accessExpression}).data)`, context.frameId, 'watch');
                        deviceDataPointer = pointerResult(devRes.result) ?? devRes.memoryReference;
                    } catch {
                        // Fall back to GpuMat::download() without cudaMemcpy2D.
                    }
                }
                const validDevicePtr = deviceDataPointer && !isNullPointer(deviceDataPointer) ? deviceDataPointer : undefined;
                staging = await this.staging.ensureGpuStaging(target.expression, accessExpression, metadata, context, validDevicePtr);
                if (!staging) {
                    this.warnGpuUnavailable(context.dap.session, target.expression);
                    traceOpenCv(true, `extract skipped for ${target.expression}: GPU staging unavailable`, undefined, true);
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
                const resolvedUMat = await resolveUMatMemory(accessExpression, children, context);
                memoryReference = resolvedUMat?.memoryReference;
                byteOffset = resolvedUMat?.byteOffset ?? 0;
            } else {
                // Never fall back to target.variable?.memoryReference: that points to
                // the cv::Mat header on the stack (&mat), not the pixel buffer.
                memoryReference = dataChild?.memoryReference ?? pointerResult(dataChild?.value);
                if (!memoryReference && (context.source !== 'scan' ||
                    ((isExplicitOpenCvMatType(target.type) || looksLikePrettyPrintedMat) && !dataChild))) {
                    const pointer = await context.dap.evaluate(`${accessExpression}.data`, context.frameId, 'watch');
                    memoryReference = pointer.memoryReference ?? pointerResult(pointer.result);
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
                    this.staging.resetCpuStagingForKey(nativeBuffer.stagingKey);
                }
            }
            if (!memoryReference || /^0x0+$/i.test(memoryReference)) {
                traceOpenCv(gpu, `extract skipped for ${target.expression}: memory reference unavailable`, undefined, logSkip);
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
            let fpResult: FingerprintResult | null = null;
            const maxDim = maxStagingDim(metadata.channels, metadata.elementBytes);
            if (gpu) {
                fpResult = await this.staging.fingerprintNativeThumbnail(
                    context.dap, staging!, metadata, dataSource, target.expression);
            } else if (metadata.descriptor.supportsCpuResize &&
                nativeBuffer && Math.max(metadata.width, metadata.height) > maxDim) {
                const cpuImage = {
                    name: target.expression,
                    width: metadata.width,
                    height: metadata.height,
                    channels: metadata.channels,
                    dtype: displayDtype,
                    dataSource
                } as Pick<ImageVisualization, 'name' | 'width' | 'height' | 'channels' | 'dtype' | 'dataSource'>;
                staging = await this.staging.ensureCpuStaging(cpuImage, nativeBuffer, context.dap);
                if (staging) {
                    fpResult = await this.staging.fingerprintNativeThumbnail(
                        context.dap, staging, metadata, dataSource, target.expression);
                }
            }
            if (!fpResult) {
                fpResult = await this.staging.fingerprintDirectNative(
                    context.dap, metadata, dataSource, channelOrder);
            }
            traceOpenCv(
                gpu,
                `fingerprint ${fpResult ? 'ok' : `failed for ${target.expression}`} (${Date.now() - started} ms)`,
                undefined,
                !fpResult && logSkip
            );
            if (!fpResult) { return null; }

            const baseLabel = formatOpenCvTypeLabel(target.type, metadata.descriptor, metadata.channels);
            const healthWarning = fpResult.healthWarning ?? '';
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
                contentFingerprint: fpResult.fingerprint,
                isFile: false,
                source: context.source,
                typeInfo,
                origin: {
                    providerId: 'cpp',
                    extractorId: gpu ? 'opencv-gpumat' : (isUMat ? 'opencv-umat' : this.id),
                    runtime: selectCppDialect(context.dap.session).id
                }
            };
        } catch (error) {
            traceOpenCv(gpu, `extract failed for ${target.expression} after ${Date.now() - started} ms`, error, true);
            console.warn('[Image Watch] OpenCV image extraction failed', target.expression, error);
            if (isGpuMatType(target.type)) {
                this.warnGpuUnavailable(context.dap.session, target.expression);
                if (context.source === 'watch') {
                    const detail = error instanceof Error ? error.message : String(error);
                    throw new Error(`GpuMat staging failed for ${target.expression}: ${detail}`);
                }
            }
            return null;
        }
    }

    public async disposeSession(sessionId: string): Promise<void> {
        this.warnedGpuSessions.delete(sessionId);
        await this.staging.disposeSession(sessionId);
    }

    public async retainNativeBuffers(keys: ReadonlySet<string>): Promise<void> {
        await this.staging.retainNativeBuffers(keys);
    }

    public async readImageRegion(
        image: ImageVisualization,
        session: import('vscode').DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null> {
        return await this.staging.readRegion(image, session, region);
    }
}
