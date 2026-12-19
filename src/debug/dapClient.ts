import * as vscode from 'vscode';
import { getStoppedThreadId, isDebugSessionStopped } from './sessionState';
import { DapEvaluateResult, DapReadMemoryResult, DapScope, DapVariable } from './types';
import { imageWatchLog, imageWatchWarn } from './logger';

export type EvaluationContext = 'watch' | 'hover' | 'repl' | 'clipboard';

export const DEFAULT_DAP_REQUEST_TIMEOUT_MS = 10000;
const MIN_DAP_REQUEST_TIMEOUT_MS = 1000;
const MAX_DAP_REQUEST_TIMEOUT_MS = 120000;
export const MAX_DAP_VARIABLES = 256;
const STOPPED_ONLY_COMMANDS = new Set(['stackTrace', 'scopes', 'variables', 'evaluate', 'readMemory']);

function getDefaultDapTimeoutMs(): number {
    const configured = vscode.workspace
        ?.getConfiguration?.('imageWatch')
        ?.get<number>('dapRequestTimeoutMs');
    if (typeof configured === 'number' && Number.isFinite(configured)) {
        return Math.min(MAX_DAP_REQUEST_TIMEOUT_MS, Math.max(MIN_DAP_REQUEST_TIMEOUT_MS, Math.round(configured)));
    }
    return DEFAULT_DAP_REQUEST_TIMEOUT_MS;
}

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

const sessionRequestTails = new Map<string, Promise<void>>();

export class DapClient {
    private requestTail: Promise<void> = Promise.resolve();

    public constructor(public readonly session: vscode.DebugSession) {}

    public async request<T>(
        command: string,
        args: Record<string, unknown>,
        label: string,
        timeoutMs = getDefaultDapTimeoutMs()
    ): Promise<T> {
        const requestStarted = Date.now();
        imageWatchLog(`[Image Watch][DAP] ${label} -> ${command}`, args);

        // DAP adapters generally process one request at a time while stopped.
        // Share the queue per debug session so separate DapClient instances
        // cannot flood a slow adapter concurrently, and keep timed-out requests
        // in the queue until the underlying adapter call settles.
        const sessionKey = typeof this.session.id === 'string' && this.session.id.length > 0
            ? this.session.id
            : null;
        const previous = sessionKey
            ? (sessionRequestTails.get(sessionKey) ?? Promise.resolve())
            : this.requestTail;
        let release!: () => void;
        const nextTail = new Promise<void>(resolve => { release = resolve; });
        if (sessionKey) {
            sessionRequestTails.set(sessionKey, nextTail);
            void nextTail.then(() => {
                if (sessionRequestTails.get(sessionKey) === nextTail) {
                    sessionRequestTails.delete(sessionKey);
                }
            });
        } else {
            this.requestTail = nextTail;
        }

        return await previous.then(async () => {
            if (STOPPED_ONLY_COMMANDS.has(command) && !isDebugSessionStopped(this.session.id)) {
                release();
                imageWatchWarn(`[Image Watch][DAP] ${label} blocked: target is running`, {
                    command,
                    elapsedMs: Date.now() - requestStarted
                });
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
                const response = await Promise.race([request, timeout]);
                imageWatchLog(
                    `[Image Watch][DAP] ${label} <- ${command} (${Date.now() - requestStarted} ms)`,
                    DapClient.summarizeDapResponse(command, response)
                );
                return response;
            } catch (error) {
                imageWatchWarn(`[Image Watch][DAP] ${label} failed (${Date.now() - requestStarted} ms)`, error);
                throw error;
            } finally {
                if (timer) { clearTimeout(timer); }
                request.then(release, release);
            }
        });
    }

    private static summarizeDapResponse(command: string, response: unknown): unknown {
        if (command !== 'readMemory' || !response || typeof response !== 'object') { return response; }
        const value = response as { data?: unknown };
        if (typeof value.data !== 'string') { return response; }
        return {
            ...value,
            data: `<base64 ${value.data.length} chars>`
        };
    }

    public async getActiveFrameId(): Promise<number | null> {
        const activeItem = vscode.debug.activeStackItem;
        let threadId: number;

        if (activeItem?.session.id === this.session.id) {
            threadId = activeItem.threadId;
            if ('frameId' in activeItem) { return activeItem.frameId; }
        } else {
            threadId = getStoppedThreadId(this.session.id) ?? await this.getFirstThreadId();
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

    public async getLoadedModules(): Promise<string[]> {
        const response = await this.request<{
            modules?: Array<{ name?: string; path?: string }>;
        }>('modules', { startModule: 0, moduleCount: 1000 }, 'modules');
        return (response.modules ?? []).map(module => {
            if (module.name?.trim()) { return module.name.trim(); }
            const path = module.path ?? '';
            const separator = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
            return separator >= 0 ? path.slice(separator + 1) : path;
        }).filter(Boolean);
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
