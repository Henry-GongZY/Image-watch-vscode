import * as vscode from 'vscode';
import { ImageVisualization, VisualizationItem, VisualizationSource } from '../core/visualization';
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
