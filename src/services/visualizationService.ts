import * as vscode from 'vscode';
import { ImageVisualization, VisualizationItem, VisualizationSource } from '../core/visualization';
import { DapClient } from '../debug/dapClient';
import { ImageRegion, readDapImageRegion } from '../debug/imageRegion';
import { isDebugSessionStopped } from '../debug/sessionState';
import { CppVisualizationProvider } from '../providers/cpp/cppProvider';
import { ProviderRegistry } from '../providers/providerRegistry';
import { PythonVisualizationProvider } from '../providers/python/pythonProvider';
import { ExtractionContext } from '../providers/types';

export class UnsupportedDebugSessionError extends Error {}
export class NoActiveFrameError extends Error {}

export class VisualizationService {
    private idCounter = 0;

    public constructor(
        private readonly registry = new ProviderRegistry([
            new PythonVisualizationProvider(),
            new CppVisualizationProvider()
        ])
    ) {}

    public async scan(
        session: vscode.DebugSession,
        previousContentFingerprints?: ReadonlyMap<string, string>
    ): Promise<VisualizationItem[]> {
        const prepared = await this.prepare(session, 'scan', previousContentFingerprints);
        return await prepared.provider.scan(prepared.context);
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
        return await prepared.provider.extractExpression(expression, prepared.context, typeHint);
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
        if (image.dataSource.nativeBuffer) {
            const provider = this.registry.find(session);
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

    private async prepare(
        session: vscode.DebugSession,
        source: VisualizationSource,
        previousContentFingerprints?: ReadonlyMap<string, string>
    ) {
        if (!isDebugSessionStopped(session.id)) {
            throw new NoActiveFrameError('Pause the debugger before scanning image data.');
        }
        const provider = this.registry.find(session);
        if (!provider) {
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
        return { provider, context };
    }
}
