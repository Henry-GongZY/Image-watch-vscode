import * as vscode from 'vscode';
import { isDebugSessionStopped } from './sessionState';
import { DapEvaluateResult, DapReadMemoryResult, DapScope, DapVariable } from './types';

export type EvaluationContext = 'watch' | 'hover' | 'repl' | 'clipboard';

export const DEFAULT_DAP_REQUEST_TIMEOUT_MS = 3000;
export const MAX_DAP_VARIABLES = 256;
const STOPPED_ONLY_COMMANDS = new Set(['stackTrace', 'scopes', 'variables', 'evaluate', 'readMemory']);

export class DapRequestTimeoutError extends Error {
    public constructor(public readonly command: string, public readonly timeoutMs: number) {
        super(`Debugger request '${command}' timed out after ${timeoutMs} ms.`);
        this.name = 'DapRequestTimeoutError';
    }
}

export class DapTargetRunningError extends Error {
    public constructor(public readonly command: string) {
        super(`Pause the debugger before sending '${command}'.`);
        this.name = 'DapTargetRunningError';
    }
}

export class DapClient {
    private requestTail: Promise<void> = Promise.resolve();

    public constructor(public readonly session: vscode.DebugSession) {}

    public async request<T>(
        command: string,
        args: Record<string, unknown>,
        label: string,
        timeoutMs = DEFAULT_DAP_REQUEST_TIMEOUT_MS
    ): Promise<T> {
        console.log(`[Image Watch] DAP ${label} -> ${command}`, JSON.stringify(args).slice(0, 500));

        // DAP adapters generally process one request at a time while stopped.
        // Keep the underlying request in the queue even if the UI-facing timeout
        // fires, so a slow adapter cannot be flooded by concurrent scans.
        const previous = this.requestTail;
        let release!: () => void;
        this.requestTail = new Promise<void>(resolve => { release = resolve; });

        return await previous.then(async () => {
            if (STOPPED_ONLY_COMMANDS.has(command) && !isDebugSessionStopped(this.session.id)) {
                release();
                throw new DapTargetRunningError(command);
            }
            // Defer invocation so synchronous adapter errors still enter the
            // Promise chain and reach the release handler below.
            const request = Promise.resolve()
                .then(() => this.session.customRequest(command, args)) as Promise<T>;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeout = new Promise<T>((_resolve, reject) => {
                timer = setTimeout(() => reject(new DapRequestTimeoutError(command, timeoutMs)), timeoutMs);
            });
            try {
                return await Promise.race([request, timeout]);
            } catch (error) {
                console.log(`[Image Watch] DAP ${label} failed`, error);
                throw error;
            } finally {
                if (timer) { clearTimeout(timer); }
                request.then(release, release);
            }
        });
    }

    public async getActiveFrameId(): Promise<number | null> {
        const activeItem = vscode.debug.activeStackItem;
        let threadId: number;

        if (activeItem?.session.id === this.session.id) {
            threadId = activeItem.threadId;
            if ('frameId' in activeItem) { return activeItem.frameId; }
        } else {
            threadId = await this.getFirstThreadId();
        }

        try {
            const response = await this.request<{ stackFrames?: { id: number }[] }>(
                'stackTrace',
                { threadId, startFrame: 0, levels: 1 },
                'activeFrame'
            );
            return response.stackFrames?.[0]?.id ?? null;
        } catch {
            return null;
        }
    }

    public async getScopes(frameId: number): Promise<DapScope[]> {
        const response = await this.request<{ scopes?: DapScope[] }>('scopes', { frameId }, 'scopes');
        return response.scopes ?? [];
    }

    public async getVariables(variablesReference: number, count?: number): Promise<DapVariable[]> {
        const args: Record<string, unknown> = {
            variablesReference,
            count: Math.min(count ?? MAX_DAP_VARIABLES, MAX_DAP_VARIABLES)
        };
        const response = await this.request<{ variables?: DapVariable[] }>('variables', args, 'variables');
        return response.variables ?? [];
    }

    public async evaluate(expression: string, frameId: number, context: EvaluationContext = 'watch'): Promise<DapEvaluateResult> {
        return await this.request<DapEvaluateResult>('evaluate', { expression, frameId, context }, 'evaluate');
    }

    public async readMemory(memoryReference: string, count: number, offset = 0): Promise<DapReadMemoryResult> {
        return await this.request<DapReadMemoryResult>('readMemory', { memoryReference, count, offset }, 'readMemory');
    }

    private async getFirstThreadId(): Promise<number> {
        try {
            const response = await this.request<{ threads?: { id: number }[] }>('threads', {}, 'threads');
            return response.threads?.[0]?.id ?? 1;
        } catch {
            return 1;
        }
    }
}
