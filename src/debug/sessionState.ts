export type DebugSessionExecutionState = 'running' | 'stopped';

interface SessionState {
    execution: DebugSessionExecutionState;
    stopSequence: number;
}

const executionStates = new Map<string, SessionState>();

export function startDebugSession(sessionId: string): void {
    const current = executionStates.get(sessionId);
    executionStates.set(sessionId, { execution: 'running', stopSequence: current?.stopSequence ?? 0 });
}

export function pauseDebugSession(sessionId: string): void {
    const current = executionStates.get(sessionId);
    executionStates.set(sessionId, { execution: 'stopped', stopSequence: current?.stopSequence ?? 0 });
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

export function updateDebugSessionState(sessionId: string, message: unknown): void {
    if (!message || typeof message !== 'object') { return; }
    const protocolMessage = message as { type?: unknown; event?: unknown };
    if (protocolMessage.type !== 'event' || typeof protocolMessage.event !== 'string') { return; }

    switch (protocolMessage.event) {
        case 'stopped': {
            const current = executionStates.get(sessionId);
            executionStates.set(sessionId, {
                execution: 'stopped',
                stopSequence: (current?.stopSequence ?? 0) + 1
            });
            break;
        }
        case 'continued':
        case 'exited':
        case 'terminated':
            startDebugSession(sessionId);
            break;
    }
}
