export type DebugSessionExecutionState = 'running' | 'stopped';

interface SessionState {
    execution: DebugSessionExecutionState;
    stopSequence: number;
    stoppedThreadId?: number;
}

const executionStates = new Map<string, SessionState>();

export function startDebugSession(sessionId: string): void {
    const current = executionStates.get(sessionId);
    executionStates.set(sessionId, { execution: 'running', stopSequence: current?.stopSequence ?? 0 });
}

export function pauseDebugSession(sessionId: string): void {
    const current = executionStates.get(sessionId);
    executionStates.set(sessionId, {
        execution: 'stopped',
        stopSequence: current?.stopSequence ?? 0,
        stoppedThreadId: current?.stoppedThreadId
    });
}

export function stopDebugSession(sessionId: string): void {
    executionStates.delete(sessionId);
}

export function isDebugSessionStopped(sessionId: string): boolean {
    return executionStates.get(sessionId)?.execution === 'stopped';
}

export function hasDebugSession(sessionId: string): boolean {
    return executionStates.has(sessionId);
}

export function getDebugSessionStopSequence(sessionId: string): number {
    return executionStates.get(sessionId)?.stopSequence ?? 0;
}

export function getStoppedThreadId(sessionId: string): number | undefined {
    return executionStates.get(sessionId)?.stoppedThreadId;
}

export function updateDebugSessionState(sessionId: string, message: unknown): void {
    if (!message || typeof message !== 'object') { return; }
    const protocolMessage = message as {
        type?: unknown;
        event?: unknown;
        body?: { threadId?: unknown; allThreadsContinued?: unknown; reason?: unknown };
    };
    if (protocolMessage.type !== 'event' || typeof protocolMessage.event !== 'string') { return; }

    switch (protocolMessage.event) {
        case 'stopped': {
            const current = executionStates.get(sessionId);
            const isFunctionCall = protocolMessage.body?.reason === 'function call';
            const rawThreadId = typeof protocolMessage.body?.threadId === 'number' &&
                Number.isInteger(protocolMessage.body.threadId)
                ? protocolMessage.body.threadId
                : undefined;
            const threadId = isFunctionCall
                ? (current?.stoppedThreadId ?? rawThreadId)
                : (rawThreadId ?? current?.stoppedThreadId);
            executionStates.set(sessionId, {
                execution: 'stopped',
                stopSequence: isFunctionCall ? (current?.stopSequence ?? 0) : (current?.stopSequence ?? 0) + 1,
                stoppedThreadId: threadId
            });
            break;
        }
        case 'continued': {
            const current = executionStates.get(sessionId);
            const body = protocolMessage.body;
            if (body?.allThreadsContinued === false &&
                current?.execution === 'stopped' &&
                current.stoppedThreadId !== undefined &&
                typeof body.threadId === 'number' &&
                body.threadId !== current.stoppedThreadId) {
                break;
            }
            startDebugSession(sessionId);
            break;
        }
        case 'exited':
        case 'terminated':
            startDebugSession(sessionId);
            break;
    }
}
