export type DebugSessionExecutionState = 'running' | 'stopped';

const executionStates = new Map<string, DebugSessionExecutionState>();

export function startDebugSession(sessionId: string): void {
    executionStates.set(sessionId, 'running');
}

export function pauseDebugSession(sessionId: string): void {
    executionStates.set(sessionId, 'stopped');
}

export function stopDebugSession(sessionId: string): void {
    executionStates.delete(sessionId);
}

export function isDebugSessionStopped(sessionId: string): boolean {
    return executionStates.get(sessionId) === 'stopped';
}

export function updateDebugSessionState(sessionId: string, message: unknown): void {
    if (!message || typeof message !== 'object') { return; }
    const protocolMessage = message as { type?: unknown; event?: unknown };
    if (protocolMessage.type !== 'event' || typeof protocolMessage.event !== 'string') { return; }

    switch (protocolMessage.event) {
        case 'stopped':
            pauseDebugSession(sessionId);
            break;
        case 'continued':
        case 'exited':
        case 'terminated':
            executionStates.set(sessionId, 'running');
            break;
    }
}
