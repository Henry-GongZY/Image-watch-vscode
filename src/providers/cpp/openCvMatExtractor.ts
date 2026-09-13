import { DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { isValidImageSize } from '../../core/imageLayout';
import { fingerprintDapImage } from '../../debug/imageFingerprint';
import { DapClient } from '../../debug/dapClient';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import { imageWatchLog, imageWatchWarn } from '../../debug/logger';

const MAX_DEBUG_IMAGE_BYTES = 64 * 1024 * 1024;
const CUDA_EVALUATE_ERRORS = /(Operator|Cannot evaluate|No type information|no symbol|undefined|error C|no instance|argument list|cannot be invoked|invalid|ambiguous|not found)/i;

interface MatMetadata {
    width: number;
    height: number;
    channels: number;
    elementBytes: number;
    rowStride: number;
    depth: number;
}

interface MatFlagsMetadata {
    channels: number;
    depth: number;
    elementBytes: number;
}

interface GpuMatStaging {
    pointer: string;
    memoryReference: string;
    deviceMemoryReference?: string;
    ownsBuffer: boolean;
    allocationModule?: string;
    dap: DapClient;
    frameId: number;
    width: number;
    height: number;
    channels: number;
    rowStride: number;
}

export class OpenCvMatExtractor implements ContainerExtractor {
    public readonly id = 'opencv-mat';
    private readonly gpuStaging = new Map<string, GpuMatStaging>();
    private readonly gpuModuleCache = new Map<string, { allocModule?: string; cudaCopyModule?: string }>();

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
            if (!Number.isSafeInteger(byteCount) || byteCount <= 0 || byteCount > MAX_DEBUG_IMAGE_BYTES) {
                this.trace(gpu, `extract skipped: byteCount outside limit (${byteCount})`);
                return null;
            }

            const isGpu = this.isGpuMat(target.type);
            const dataChild = this.findDataChild(children);
            let memoryReference: string | undefined;
            let rowStride = metadata.rowStride;
            if (isGpu) {
                const staging = await this.ensureGpuStaging(target.expression, metadata, context);
                if (!staging) {
                    this.trace(true, 'extract skipped: GPU staging unavailable');
                    return null;
                }
                memoryReference = staging.memoryReference;
                rowStride = staging.rowStride;
            } else {
                memoryReference = dataChild?.memoryReference ?? target.variable?.memoryReference;
                if (!memoryReference) { memoryReference = this.pointerResult(dataChild?.value); }
                if (!memoryReference && context.source !== 'scan') {
                    const pointer = await context.dap.evaluate(`${target.expression}.data`, context.frameId, 'watch');
                    memoryReference = pointer.memoryReference ?? this.pointerResult(pointer.result);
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
                elementBytes: metadata.elementBytes
            };
            const contentFingerprint = await fingerprintDapImage(context.dap, {
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                dtype: 'uint8',
                channelOrder: metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr'),
                dataSource
            });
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
        const entries = Array.from(this.gpuStaging.entries())
            .filter(([key]) => key.startsWith(`${sessionId}:`));
        for (const [key, staging] of entries) {
            this.gpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
        }
        this.gpuModuleCache.delete(sessionId);
    }

    private async ensureGpuStaging(
        expression: string,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<GpuMatStaging | null> {
        const started = Date.now();
        const key = `${context.dap.session.id}:${expression}`;
        const rowStride = metadata.width * metadata.channels;
        let staging = this.gpuStaging.get(key);
        const shapeChanged = staging && (staging.width !== metadata.width ||
            staging.height !== metadata.height || staging.channels !== metadata.channels);
        if (shapeChanged && staging) {
            this.trace(true, `staging shape changed; releasing old buffer key=${key}`);
            await this.releaseGpuStaging(staging);
            this.gpuStaging.delete(key);
            staging = undefined;
        }

        if (!staging) {
            const totalBytes = metadata.width * metadata.height * metadata.channels * metadata.elementBytes;
            this.trace(true, `staging allocate start bytes=${totalBytes}`);
            const allocation = await this.allocateGpuHostBuffer(totalBytes, context);
            if (!allocation) {
                this.trace(true, `staging allocate failed (${Date.now() - started} ms)`);
                return null;
            }
            this.trace(true, `staging allocate ok pointer=${allocation.pointer} module=${allocation.module ?? '<unqualified>'}`);
            staging = {
                pointer: allocation.pointer,
                memoryReference: allocation.pointer,
                ownsBuffer: true,
                allocationModule: allocation.module,
                dap: context.dap,
                frameId: context.frameId,
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                rowStride
            };
            this.gpuStaging.set(key, staging);
        }

        staging.dap = context.dap;
        staging.frameId = context.frameId;
        try {
            this.trace(true, `device metadata resolve start expression=${expression}`);
            const device = await this.resolveGpuDeviceBuffer(expression, context);
            if (!device) { throw new Error('GpuMat device pointer is unavailable.'); }
            this.trace(true, `device metadata resolve ok pointer=${device.pointer} step=${device.step}`);
            staging.deviceMemoryReference = device.pointer;

            this.trace(true, 'cuda host copy start');
            if (await this.copyGpuToHost(staging.pointer, device.pointer, device.step, metadata, context)) {
                this.trace(true, `cuda host copy ok (${Date.now() - started} ms)`);
                staging.memoryReference = staging.pointer;
                staging.ownsBuffer = true;
                return staging;
            }
            this.trace(true, 'cuda host copy unavailable; download fallback start');
            if (await this.downloadGpuToHost(expression, staging.pointer, metadata, context)) {
                this.trace(true, `GpuMat::download ok (${Date.now() - started} ms)`);
                staging.memoryReference = staging.pointer;
                staging.ownsBuffer = true;
                return staging;
            }

            // Only CUDA-aware debuggers can normally read a device pointer.
            if (await this.canReadDeviceMemory(device.pointer, context)) {
                this.trace(true, `device readMemory fallback available (${Date.now() - started} ms)`);
                await this.releaseGpuStaging(staging);
                this.gpuStaging.delete(key);
                staging.memoryReference = device.pointer;
                staging.ownsBuffer = false;
                return staging;
            }
            throw new Error('cudaMemcpy2D/cudaMemcpy and GpuMat::download() were unavailable.');
        } catch (error) {
            this.trace(true, `staging failed (${Date.now() - started} ms)`, error);
            this.gpuStaging.delete(key);
            await this.releaseGpuStaging(staging);
            throw error;
        }
    }

    private async releaseGpuStaging(staging: GpuMatStaging): Promise<void> {
        if (!staging.ownsBuffer) { return; }
        const context = { dap: staging.dap, frameId: staging.frameId } as ExtractionContext;
        const module = staging.allocationModule ? `{,,${staging.allocationModule}}` : '';
        try {
            this.trace(true, `staging release start pointer=${staging.pointer}`);
            await this.evaluateSideEffect(`(void)${module}cv::fastFree((void*)${staging.pointer})`, context);
            this.trace(true, `staging release ok pointer=${staging.pointer}`);
        } catch {
            this.trace(true, `staging release failed pointer=${staging.pointer}`);
            // Best effort when the target has already resumed or terminated.
        }
    }

    private async allocateGpuHostBuffer(
        totalBytes: number,
        context: ExtractionContext
    ): Promise<{ pointer: string; module?: string } | null> {
        const sessionId = context.dap.session.id;
        const cached = this.gpuModuleCache.get(sessionId) ?? {};
        const modulesStarted = Date.now();
        this.trace(true, 'getLoadedModules start');
        const modules = await context.dap.getLoadedModules().catch(error => {
            this.trace(true, 'getLoadedModules failed', error);
            return [];
        });
        this.trace(true, `getLoadedModules ok count=${modules.length} (${Date.now() - modulesStarted} ms)`, modules);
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
                    this.gpuModuleCache.set(sessionId, { ...cached, allocModule: module });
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

    private async resolveGpuDeviceBuffer(
        expression: string,
        context: ExtractionContext
    ): Promise<{ pointer: string; step: number } | null> {
        const started = Date.now();
        try {
            const [data, step] = await Promise.all([
                context.dap.evaluate(`(long long)${expression}.data`, context.frameId, 'repl'),
                context.dap.evaluate(`(long long)${expression}.step`, context.frameId, 'repl')
            ]);
            const pointer = this.pointerFromEvaluate(data);
            const stride = this.parseInteger(step.result);
            const resolved = pointer && stride && stride > 0 ? { pointer, step: stride } : null;
            this.trace(true, `device pointer parse ${resolved ? 'ok' : 'failed'} (${Date.now() - started} ms)`, {
                dataResult: data.result,
                dataMemoryReference: data.memoryReference,
                stepResult: step.result,
                pointer,
                stride
            });
            return resolved;
        } catch (error) {
            this.trace(true, `device pointer evaluate failed (${Date.now() - started} ms)`, error);
            return null;
        }
    }

    private async copyGpuToHost(
        hostPointer: string,
        devicePointer: string,
        deviceStep: number,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<boolean> {
        const sessionId = context.dap.session.id;
        const cached = this.gpuModuleCache.get(sessionId) ?? {};
        const modules = await context.dap.getLoadedModules().catch(error => {
            this.trace(true, 'CUDA getLoadedModules failed', error);
            return [];
        });
        const cudaModules = modules.filter(module => {
            const lower = module.toLowerCase();
            return /cudart|cublas|cusolver|cufft|nvrtc|nvcuda|cudnn/.test(lower) ||
                /\.exe$/i.test(lower) || /^opencv_/i.test(module);
        });
        const candidates = [cached.cudaCopyModule, ...cudaModules, '']
            .filter((module, index, all) => module !== undefined && all.indexOf(module) === index);
        const widthBytes = metadata.width * metadata.channels * metadata.elementBytes;
        const totalBytes = widthBytes * metadata.height;
        const fptr2d = '(int(__cdecl*)(void*,unsigned __int64,const void*,unsigned __int64,unsigned __int64,unsigned __int64,int))';
        const fptr1d = '(int(__cdecl*)(void*,const void*,unsigned __int64,int))';

        for (const module of candidates) {
            const contextOperator = module ? `{,,${module}}` : '';
            const expressions = [
                `(${fptr2d}(${contextOperator}cudaMemcpy2D))((void*)${hostPointer}, (unsigned __int64)${widthBytes}, (const void*)${devicePointer}, (unsigned __int64)${deviceStep}, (unsigned __int64)${widthBytes}, (unsigned __int64)${metadata.height}, 2)`
            ];
            if (deviceStep === widthBytes) {
                expressions.push(`(${fptr1d}(${contextOperator}cudaMemcpy))((void*)${hostPointer}, (const void*)${devicePointer}, (unsigned __int64)${totalBytes}, 2)`);
            }
            for (const expression of expressions) {
                const attemptStarted = Date.now();
                this.trace(true, `CUDA copy attempt module=${module || '<unqualified>'} kind=${expression.includes('cudaMemcpy2D') ? 'cudaMemcpy2D' : 'cudaMemcpy'}`);
                try {
                    const result = await this.evaluateSideEffect(expression, context);
                    const text = String(result.result ?? '').trim();
                    if (!CUDA_EVALUATE_ERRORS.test(text) && (/^0\b/.test(text) || /cudaSuccess/i.test(text))) {
                        this.trace(true, `CUDA copy success module=${module || '<unqualified>'} result=${text} (${Date.now() - attemptStarted} ms)`);
                        this.gpuModuleCache.set(sessionId, { ...cached, cudaCopyModule: module });
                        return true;
                    }
                    this.trace(true, `CUDA copy rejected module=${module || '<unqualified>'} result=${text} (${Date.now() - attemptStarted} ms)`, result);
                } catch (error) {
                    this.trace(true, `CUDA copy failed module=${module || '<unqualified>'} (${Date.now() - attemptStarted} ms)`, error);
                    // Probe the next CUDA symbol/module combination.
                }
            }
        }
        this.trace(true, 'CUDA copy exhausted all candidates');
        return false;
    }

    private async downloadGpuToHost(
        expression: string,
        hostPointer: string,
        metadata: MatMetadata,
        context: ExtractionContext
    ): Promise<boolean> {
        const typeCode = ((metadata.channels - 1) << 3) | metadata.depth;
        const rowBytes = metadata.width * metadata.channels * metadata.elementBytes;
        const matExpression = `cv::Mat(${metadata.height}, ${metadata.width}, ${typeCode}, (void*)${hostPointer}, (unsigned __int64)${rowBytes})`;
        const started = Date.now();
        this.trace(true, `GpuMat::download attempt expression=${expression} rows=${metadata.height} cols=${metadata.width} rowBytes=${rowBytes}`);
        try {
            const result = await this.evaluateSideEffect(`(${expression}).download(${matExpression})`, context);
            const text = String(result.result ?? '').trim();
            const success = !CUDA_EVALUATE_ERRORS.test(text) && text !== '';
            this.trace(true, `GpuMat::download ${success ? 'accepted' : 'rejected'} result=${text} (${Date.now() - started} ms)`, result);
            return success;
        } catch (error) {
            this.trace(true, `GpuMat::download failed (${Date.now() - started} ms)`, error);
            return false;
        }
    }

    private async canReadDeviceMemory(pointer: string, context: ExtractionContext): Promise<boolean> {
        const started = Date.now();
        this.trace(true, `device readMemory fallback start pointer=${pointer}`);
        try {
            const result = await context.dap.readMemory(pointer, 1);
            const success = Boolean(result.data);
            this.trace(true, `device readMemory fallback ${success ? 'accepted' : 'rejected'} (${Date.now() - started} ms)`, result);
            return success;
        } catch (error) {
            this.trace(true, `device readMemory fallback failed (${Date.now() - started} ms)`, error);
            return false;
        }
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
        const flags = this.childInteger(children, ['flags']);
        let channels = this.childInteger(children, ['channels', 'channels()']);
        let elementBytes = this.childInteger(children, ['elemsize1()', 'elemsize1']);
        let depth = 0;
        const flagsMetadata = this.decodeMatFlags(flags);
        if (flagsMetadata) {
            depth = flagsMetadata.depth;
            if (!channels) { channels = flagsMetadata.channels; }
            if (!elementBytes) { elementBytes = flagsMetadata.elementBytes; }
        }
        if (context.source !== 'scan') {
            height ||= await this.evaluateInteger(`${expression}.rows`, context);
            width ||= await this.evaluateInteger(`${expression}.cols`, context);
            channels ||= await this.evaluateInteger(`${expression}.channels()`, context);
            elementBytes ||= await this.evaluateInteger(`${expression}.elemSize1()`, context);
        }
        if (!width || !height || !channels || !elementBytes) { return null; }

        const rowBytes = width * channels * elementBytes;
        if (!Number.isSafeInteger(rowBytes) || rowBytes <= 0) { return null; }
        let rowStride = await this.readRowStride(children, context);
        if (context.source !== 'scan' && !rowStride) {
            rowStride = await this.evaluateFirstInteger([
                `${expression}.step[0]`, `${expression}.step.p[0]`, `${expression}.step`
            ], context);
        }
        rowStride ||= rowBytes;
        if (rowStride < rowBytes) { return null; }
        return { width, height, channels, elementBytes, rowStride, depth };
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
                return { channels, depth, elementBytes };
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

    private childInteger(children: readonly DapVariable[], names: readonly string[]): number {
        for (const child of children) {
            if (names.includes(child.name.toLowerCase())) {
                const value = this.parseInteger(child.value);
                if (value !== null) { return value; }
            }
        }
        return 0;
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
}
