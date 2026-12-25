import * as vscode from 'vscode';
import { parsePointCloudWatchExpression } from '../../core/pointCloud';
import { VisualizationItem } from '../../core/visualization';
import { DapVariable } from '../../debug/types';
import { isRawMemoryExpression } from '../../core/rawMemoryExpression';
import { RawMemoryExtractor } from '../cpp/rawMemoryExtractor';
import { ContainerExtractor, DebugVisualizationProvider, ExtractionContext, ExtractionTarget } from '../types';
import { isRustImageType, RustImageExtractor } from './rustImageExtractor';
import { isRustNdarrayType, RustNdarrayExtractor } from './rustNdarrayExtractor';
import { isRustPointCloudType, RustPointCloudExtractor } from './rustPointCloudExtractor';

const RUST_SESSION_TYPES = new Set([
    'rust', 'rust-gdb', 'rust-lldb', 'codelldb', 'lldb', 'lldb-dap', 'cppdbg', 'cppvsdbg', 'gdb'
]);
const RUST_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class RustVisualizationProvider implements DebugVisualizationProvider {
    public readonly id = 'rust';

    private readonly extractors: readonly ContainerExtractor[] = [
        new RawMemoryExtractor(),
        new RustPointCloudExtractor(),
        new RustImageExtractor(),
        new RustNdarrayExtractor()
    ];

    public supports(session: vscode.DebugSession): boolean {
        const type = (session?.type ?? '').toLowerCase();
        return RUST_SESSION_TYPES.has(type) || type.includes('rust') || type.includes('lldb') || type.includes('gdb');
    }

    public async scan(context: ExtractionContext): Promise<VisualizationItem[]> {
        const results: VisualizationItem[] = [];
        const seen = new Set<string>();

        for (const scope of await context.dap.getScopes(context.frameId)) {
            if (!scope.variablesReference || scope.expensive ||
                scope.presentationHint === 'registers' || /^registers$/i.test(scope.name ?? '')) {
                continue;
            }
            let variables: DapVariable[];
            try {
                variables = await context.dap.getVariables(scope.variablesReference);
            } catch {
                continue;
            }
            for (const variable of variables) {
                if (seen.has(variable.name) || !this.isCandidate(variable)) { continue; }
                seen.add(variable.name);
                try {
                    const item = await this.extractTarget({
                        expression: variable.name,
                        type: variable.type,
                        variablesReference: variable.variablesReference,
                        variable
                    }, context);
                    if (item) { results.push(item); }
                } catch {
                    // Ignore non-extractable Rust candidates during passive scan.
                }
            }
        }
        return results;
    }

    public async extractExpression(
        expression: string,
        context: ExtractionContext,
        typeHint?: string
    ): Promise<VisualizationItem | null> {
        if (isRawMemoryExpression(expression)) {
            return await this.extractTarget({ expression }, context);
        }
        const parsed = parsePointCloudWatchExpression(expression);
        const evalExpression = parsed.explicit ? parsed.innerExpression : expression;
        try {
            const evaluated = await context.dap.evaluate(evalExpression, context.frameId, 'watch');
            return await this.extractTarget({
                expression,
                type: evaluated.type || typeHint,
                variablesReference: evaluated.variablesReference
            }, context);
        } catch {
            return typeHint
                ? await this.extractTarget({ expression, type: typeHint }, context)
                : null;
        }
    }

    private async extractTarget(target: ExtractionTarget, context: ExtractionContext): Promise<VisualizationItem | null> {
        for (const extractor of this.extractors) {
            if (!extractor.canExtract(target, context)) { continue; }
            const item = await extractor.extract(target, context);
            if (item) { return item; }
        }
        return null;
    }

    private isCandidate(variable: DapVariable): boolean {
        if (!RUST_IDENTIFIER.test(variable.name)) { return false; }
        return isRustImageType(variable.type) ||
            isRustNdarrayType(variable.type) ||
            isRustPointCloudType(variable.type);
    }
}
