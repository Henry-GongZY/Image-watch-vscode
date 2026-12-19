export interface DapVariable {
    name: string;
    value?: string;
    type?: string;
    evaluateName?: string;
    variablesReference: number;
    memoryReference?: string;
    namedVariables?: number;
}

export interface DapScope {
    name?: string;
    variablesReference: number;
    expensive?: boolean;
    presentationHint?: string;
    namedVariables?: number;
}

export interface DapEvaluateResult {
    result?: string;
    type?: string;
    variablesReference: number;
    memoryReference?: string;
}

export interface DapReadMemoryResult {
    address?: string;
    data?: string;
    unreadableBytes?: number;
}
