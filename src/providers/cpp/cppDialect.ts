import * as vscode from 'vscode';

export interface CppDebuggerDialect {
    readonly id: string;
    readonly supportsModuleContextOperator: boolean;
    readonly sideEffectEvalContext: 'repl' | 'watch';
    integer(expression: string): string;
}

class StandardCppDialect implements CppDebuggerDialect {
    public constructor(
        public readonly id: string,
        public readonly supportsModuleContextOperator = false,
        public readonly sideEffectEvalContext: 'repl' | 'watch' = 'watch'
    ) {}

    public integer(expression: string): string {
        return `(int)(${expression})`;
    }
}

const DIALECTS: Record<string, CppDebuggerDialect> = {
    cppdbg: new StandardCppDialect('gdb-mi', false, 'watch'),
    cppvsdbg: new StandardCppDialect('visual-cpp', true, 'repl'),
    lldb: new StandardCppDialect('lldb', false, 'watch'),
    codelldb: new StandardCppDialect('lldb', false, 'watch'),
    gdb: new StandardCppDialect('gdb', false, 'watch')
};

const FALLBACK_DIALECT = new StandardCppDialect('generic-cpp', false, 'watch');

export function isCppDebugSession(session: vscode.DebugSession): boolean {
    const type = (session?.type ?? '').toLowerCase();
    return Boolean(DIALECTS[type]) || type.includes('cpp') || type.includes('gdb') || type.includes('lldb');
}

export function selectCppDialect(session: vscode.DebugSession): CppDebuggerDialect {
    return DIALECTS[(session?.type ?? '').toLowerCase()] ?? FALLBACK_DIALECT;
}
