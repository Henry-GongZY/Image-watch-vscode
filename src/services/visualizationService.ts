import * as vscode from 'vscode';
import { exactArrayBuffer } from '../core/binary';
import { applyWatchOperator, parseWatchOperator, stitchImageGrid } from '../core/watchOperators';
import { ImageVisualization, isImageVisualization, VisualizationItem, VisualizationSource } from '../core/visualization';
import { DapClient } from '../debug/dapClient';
import { ImageRegion, readDapImageRegion } from '../debug/imageRegion';
import { getDebugSessionStopSequence, isDebugSessionStopped } from '../debug/sessionState';
import { CppVisualizationProvider } from '../providers/cpp/cppProvider';
import { ProviderRegistry } from '../providers/providerRegistry';
import { PythonVisualizationProvider } from '../providers/python/pythonProvider';
import { RustVisualizationProvider } from '../providers/rust/rustProvider';
import { ExtractionContext } from '../providers/types';

export class UnsupportedDebugSessionError extends Error {}
export class NoActiveFrameError extends Error {}

const MAX_WATCH_OPERATOR_DEPTH = 8;
const MAX_OPERATOR_IMAGE_PIXELS = 4_194_304;
const DEFAULT_GRID_MAX_SLICES = 16;
const MAX_GRID_SLICES = 64;

export class VisualizationService {
    private idCounter = 0;
    private readonly regionReads = new Map<string, Promise<Uint8Array | null>>();
    private readonly imageGenerations = new WeakMap<ImageVisualization, number>();
    private nextImageGeneration = 0;

    public constructor(
        private readonly registry = new ProviderRegistry([
            new PythonVisualizationProvider(),
            new CppVisualizationProvider(),
            new RustVisualizationProvider()
        ])
    ) {}

    public async scan(
        session: vscode.DebugSession,
        previousContentFingerprints?: ReadonlyMap<string, string>
    ): Promise<VisualizationItem[]> {
        const prepared = await this.prepare(session, 'scan', previousContentFingerprints);
        const results: VisualizationItem[] = [];
        const seen = new Set<string>();
        for (const provider of prepared.providers) {
            const items = await provider.scan(prepared.context);
            for (const item of items) {
                if (seen.has(item.name)) { continue; }
                seen.add(item.name);
                results.push(item);
            }
        }
        return results;
    }

    public async extractExpression(
        expression: string,
        session: vscode.DebugSession,
        previousContentFingerprint?: string,
        typeHint?: string
    ): Promise<VisualizationItem | null> {
        return await this.extractExpressionAtDepth(expression, session, previousContentFingerprint, typeHint, 0);
    }

    private async extractSlice(
        innerExpr: string,
        sliceIndices: readonly number[],
        session: vscode.DebugSession,
        depth: number
    ): Promise<ImageVisualization | null> {
        const prepared = await this.prepare(session, 'watch', undefined);
        if (prepared.providers.some(provider => provider.id === 'python')) {
            const pyExpr = `(${innerExpr})[${sliceIndices.join(',')}]`;
            const pyItem = await this.extractExpressionAtDepth(pyExpr, session, undefined, undefined, depth + 1);
            if (pyItem && isImageVisualization(pyItem)) {
                return pyItem;
            }
        }

        const slicedContext: ExtractionContext = { ...prepared.context, sliceIndices };
        for (const provider of prepared.providers) {
            const item = await provider.extractExpression(innerExpr, slicedContext);
            if (item && isImageVisualization(item)) {
                return item;
            }
        }
        return null;
    }

    private async extractExpressionAtDepth(
        expression: string,
        session: vscode.DebugSession,
        previousContentFingerprint: string | undefined,
        typeHint: string | undefined,
        depth: number
    ): Promise<VisualizationItem | null> {
        if (depth > MAX_WATCH_OPERATOR_DEPTH) {
            throw new Error(`Watch operator nesting exceeded maximum depth (${MAX_WATCH_OPERATOR_DEPTH}).`);
        }

        const operator = parseWatchOperator(expression);
        if (operator) {
            const prepared = await this.prepare(session, 'watch', undefined);
            if (operator.name === 'slice') {
                const sliceIndices = operator.params.map(token => {
                    const trimmed = token.trim();
                    if (!/^\d+$/.test(trimmed)) {
                        throw new Error(`Invalid @slice index '${token}'. Expected a non-negative integer.`);
                    }
                    return Number.parseInt(trimmed, 10);
                });
                const innerExpr = operator.imageExpressions[0];
                const sliced = await this.extractSlice(innerExpr, sliceIndices, session, depth);
                if (sliced) {
                    return {
                        ...sliced,
                        id: prepared.context.createId('op', expression),
                        name: expression
                    };
                }
                if (sliceIndices.length === 1) {
                    const resolved = await this.extractExpressionAtDepth(innerExpr, session, undefined, undefined, depth + 1);
                    if (resolved && isImageVisualization(resolved)) {
                        const materialized = await this.materializeImage(resolved, session);
                        const bandOp = parseWatchOperator(`@band(${innerExpr}, ${sliceIndices[0]})`);
                        if (bandOp) {
                            return applyWatchOperator(bandOp, [materialized], {
                                id: prepared.context.createId('op', expression),
                                name: expression
                            });
                        }
                    }
                }
                throw new Error(`@slice could not extract slice [${sliceIndices.join(',')}] from '${innerExpr}'.`);
            }

            if (operator.name === 'grid') {
                const innerExpr = operator.imageExpressions[0];
                const cols = operator.params.length >= 1
                    ? Math.max(1, Number.parseInt(operator.params[0].trim(), 10) || 1)
                    : undefined;
                const requestedMax = operator.params.length >= 2
                    ? Number.parseInt(operator.params[1].trim(), 10)
                    : DEFAULT_GRID_MAX_SLICES;
                const maxSlices = Math.max(1, Math.min(MAX_GRID_SLICES, Number.isFinite(requestedMax) ? requestedMax : DEFAULT_GRID_MAX_SLICES));

                let prefix: number[] | null = null;
                let firstSlice = await this.extractSlice(innerExpr, [0], session, depth);
                if (firstSlice) {
                    prefix = [];
                } else {
                    firstSlice = await this.extractSlice(innerExpr, [0, 0], session, depth);
                    if (firstSlice) { prefix = [0]; }
                }

                if (firstSlice && prefix !== null) {
                    const slices: ImageVisualization[] = [await this.materializeImage(firstSlice, session)];
                    let totalPixels = firstSlice.width * firstSlice.height;
                    for (let idx = 1; idx < maxSlices; idx++) {
                        if (totalPixels + firstSlice.width * firstSlice.height > MAX_OPERATOR_IMAGE_PIXELS) {
                            break;
                        }
                        const next = await this.extractSlice(innerExpr, [...prefix, idx], session, depth);
                        if (!next) { break; }
                        slices.push(await this.materializeImage(next, session));
                        totalPixels += next.width * next.height;
                    }
                    return stitchImageGrid(slices, cols, {
                        id: prepared.context.createId('op', expression),
                        name: expression
                    });
                }

                const fallbackImg = await this.extractExpressionAtDepth(innerExpr, session, undefined, undefined, depth + 1);
                if (fallbackImg && isImageVisualization(fallbackImg) && fallbackImg.channels >= 2) {
                    const mat = await this.materializeImage(fallbackImg, session);
                    const slices: ImageVisualization[] = [];
                    const count = Math.min(mat.channels, maxSlices);
                    for (let ch = 0; ch < count; ch++) {
                        const bandOp = parseWatchOperator(`@band(${innerExpr}, ${ch})`);
                        if (bandOp) {
                            slices.push(applyWatchOperator(bandOp, [mat], {
                                id: `${prepared.context.createId('op', expression)}_${ch}`,
                                name: `${innerExpr}[${ch}]`
                            }));
                        }
                    }
                    if (slices.length > 0) {
                        return stitchImageGrid(slices, cols, {
                            id: prepared.context.createId('op', expression),
                            name: expression
                        });
                    }
                }
                throw new Error(`@grid could not extract slices from '${innerExpr}'.`);
            }

            const operands: ImageVisualization[] = [];
            for (const operandExpr of operator.imageExpressions) {
                const resolved = await this.extractExpressionAtDepth(operandExpr, session, undefined, undefined, depth + 1);
                if (!resolved || !isImageVisualization(resolved)) {
                    throw new Error(`Watch operator @${operator.name} operand '${operandExpr}' did not resolve to an image.`);
                }
                operands.push(await this.materializeImage(resolved, session));
            }
            return applyWatchOperator(operator, operands, {
                id: prepared.context.createId('op', expression),
                name: expression
            });
        }

        const previous = previousContentFingerprint
            ? new Map([[expression, previousContentFingerprint]])
            : undefined;
        const prepared = await this.prepare(session, 'watch', previous);
        for (const provider of prepared.providers) {
            const item = await provider.extractExpression(expression, prepared.context, typeHint);
            if (item) { return item; }
        }
        return null;
    }

    private async materializeImage(item: ImageVisualization, session: vscode.DebugSession): Promise<ImageVisualization> {
        if (item.encoding === 'raw' && item.pixelData instanceof ArrayBuffer) {
            return item;
        }
        if (item.encoding === 'base64' && item.base64Data && !item.isFile) {
            return item;
        }
        if (item.encoding !== 'dap' || !item.dataSource) {
            throw new Error(`Image '${item.name}' cannot be read for watch operator processing.`);
        }
        if (item.width * item.height > MAX_OPERATOR_IMAGE_PIXELS) {
            throw new Error(
                `Image too large for watch operator (${item.width}x${item.height}; limit is ${MAX_OPERATOR_IMAGE_PIXELS.toLocaleString()} pixels).`
            );
        }
        const bytes = await this.readImageRegion(item, session, {
            x: 0,
            y: 0,
            width: item.width,
            height: item.height
        });
        if (!bytes) {
            throw new Error(`Failed to materialize pixels for '${item.name}'.`);
        }
        return {
            ...item,
            encoding: 'raw',
            pixelData: exactArrayBuffer(bytes)
        };
    }

    public async readImageRegion(
        image: ImageVisualization,
        session: vscode.DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null> {
        if (image.encoding !== 'dap' || !image.dataSource) { return null; }
        if (!isDebugSessionStopped(session.id)) {
            throw new NoActiveFrameError('Pause the debugger before reading image data.');
        }
        let generation = this.imageGenerations.get(image);
        if (generation === undefined) {
            generation = this.nextImageGeneration++;
            this.imageGenerations.set(image, generation);
        }
        const key = JSON.stringify([session.id, getDebugSessionStopSequence(session.id), generation,
            region.x, region.y, region.width, region.height, region.stepX ?? 1, region.stepY ?? 1]);
        const existing = this.regionReads.get(key);
        if (existing) { return existing; }
        const read = this.readImageRegionUncached(image, session, region);
        this.regionReads.set(key, read);
        try { return await read; }
        finally { this.regionReads.delete(key); }
    }

    /** Only in-flight reads are shared: later requests must see fresh target data. */
    private async readImageRegionUncached(
        image: ImageVisualization,
        session: vscode.DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null> {
        if (!image.dataSource) { return null; }
        if (image.dataSource.nativeBuffer) {
            const provider = (image.origin?.providerId
                ? this.registry.list().find(candidate => candidate.id === image.origin?.providerId)
                : undefined) ?? this.registry.find(session);
            const nativeBytes = await provider?.readImageRegion?.(image, session, region);
            if (nativeBytes) { return nativeBytes; }
            // CPU cv::Mat native thumbnailing is an opportunistic fast path.
            // If an adapter does not permit side-effecting cv::resize, retain
            // the original lazy DAP memory path instead of failing the view.
            if (image.dataSource.nativeBuffer.kind !== 'opencv-cpu') { return null; }
        }
        const dap = new DapClient(session);
        return await readDapImageRegion(
            dap,
            image.dataSource,
            region,
            image.channels,
            image.dtype
        );
    }

    public async disposeSession(sessionId: string): Promise<void> {
        for (const provider of this.registry.list()) {
            await provider.disposeSession?.(sessionId);
        }
    }

    public async retainImages(items: readonly VisualizationItem[]): Promise<void> {
        // The panel retries after reads finish. Do not free a native buffer in use.
        if (this.regionReads.size) { return; }
        const keys = new Set(items.flatMap(item =>
            item.kind === 'image' && item.dataSource?.nativeBuffer
                ? [item.dataSource.nativeBuffer.stagingKey] : []));
        await Promise.all(this.registry.list().map(provider => provider.retainNativeBuffers?.(keys)));
    }

    private async prepare(
        session: vscode.DebugSession,
        source: VisualizationSource,
        previousContentFingerprints?: ReadonlyMap<string, string>
    ) {
        if (!isDebugSessionStopped(session.id)) {
            throw new NoActiveFrameError('Pause the debugger before scanning image data.');
        }
        const providers = this.registry.findAll(session);
        if (providers.length === 0) {
            throw new UnsupportedDebugSessionError(`Unsupported debugger: ${session.type}`);
        }

        const dap = new DapClient(session);
        const frameId = await dap.getActiveFrameId();
        if (frameId === null) {
            throw new NoActiveFrameError('Pause the debugger on a stack frame before scanning.');
        }

        const context: ExtractionContext = {
            dap,
            frameId,
            source,
            createId: (prefix, name) => {
                const safeName = name.replace(/[^a-z0-9_-]+/gi, '_').slice(0, 48) || 'value';
                return `${prefix}_${safeName}_${this.idCounter++}`;
            },
            previousContentFingerprint: expression => previousContentFingerprints?.get(expression)
        };
        return { providers, context };
    }
}
