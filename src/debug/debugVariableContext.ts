const MAX_DEBUG_EXPRESSION_LENGTH = 2048;

export interface DebugVariableSelection {
    sessionId: string;
    expression: string;
    type?: string;
}

export function parseDebugVariableSelection(value: unknown): DebugVariableSelection | null {
    if (!isRecord(value) || typeof value.sessionId !== 'string' || !isRecord(value.variable)) {
        return null;
    }
    const sessionId = value.sessionId.trim();
    const expression = typeof value.variable.evaluateName === 'string'
        ? value.variable.evaluateName.trim()
        : '';
    if (!sessionId || !expression || expression.length > MAX_DEBUG_EXPRESSION_LENGTH) { return null; }

    return {
        sessionId,
        expression,
        type: typeof value.variable.type === 'string' ? value.variable.type : undefined
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}
