import * as vscode from 'vscode';
import { ImageVisualization, VisualizationItem, VisualizationSource } from '../core/visualization';
import { DapClient } from '../debug/dapClient';
import type { ImageRegion } from '../debug/imageRegion';
import { DapVariable } from '../debug/types';

export interface ExtractionTarget {
    expression: string;
    type?: string;
    variablesReference?: number;
    variable?: DapVariable;
}

export interface ExtractionContext {
    dap: DapClient;
    frameId: number;
    source: VisualizationSource;
    createId(prefix: string, name: string): string;
    previousContentFingerprint?(expression: string): string | undefined;
    sliceIndices?: readonly number[];
}

export interface ContainerExtractor {
    readonly id: string;
    canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean;
    extract(target: ExtractionTarget, context: ExtractionContext): Promise<VisualizationItem | null>;
    readImageRegion?(
        image: ImageVisualization,
        session: vscode.DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null>;
    /** Release any debugger-side resources retained by this extractor. */
    disposeSession?(sessionId: string): Promise<void>;
    retainNativeBuffers?(keys: ReadonlySet<string>): Promise<void>;
}

export interface DebugVisualizationProvider {
    readonly id: string;
    supports(session: vscode.DebugSession): boolean;
    scan(context: ExtractionContext): Promise<VisualizationItem[]>;
    extractExpression(
        expression: string,
        context: ExtractionContext,
        typeHint?: string
    ): Promise<VisualizationItem | null>;
    readImageRegion?(
        image: ImageVisualization,
        session: vscode.DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null>;
    disposeSession?(sessionId: string): Promise<void>;
    retainNativeBuffers?(keys: ReadonlySet<string>): Promise<void>;
}
