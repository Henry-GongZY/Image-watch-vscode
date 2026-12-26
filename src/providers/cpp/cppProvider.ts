import * as vscode from 'vscode';
import { parsePointCloudWatchExpression } from '../../core/pointCloud';
import { ImageVisualization, VisualizationItem } from '../../core/visualization';
import type { ImageRegion } from '../../debug/imageRegion';
import { DapVariable } from '../../debug/types';
import { imageWatchWarn } from '../../debug/logger';
import { ContainerExtractor, DebugVisualizationProvider, ExtractionContext, ExtractionTarget } from '../types';
import { isCppDebugSession } from './cppDialect';
import { isBareQtVectorType } from './cppMemoryHelpers';
import { CppPlotExtractor, isExplicitCppPlotType } from './cppPlotExtractor';
import { EigenMatrixExtractor, isExplicitEigenType } from './eigenMatrixExtractor';
import { isExplicitLibTorchTensorType, LibTorchTensorExtractor } from './libTorchTensorExtractor';
import {
    isExcludedOpenCvHelperType,
    isExplicitOpenCvMatType,
    isPrimitiveCppType,
    isStlContainerType
} from './openCvFormat';
import { isRawMemoryExpression } from '../../core/rawMemoryExpression';
import { OpenCvMatExtractor } from './openCvMatExtractor';
import { CppPointCloudExtractor, isExplicitCppPointCloudType } from './pointCloudExtractor';
import { isExplicitQImageType, QImageExtractor } from './qImageExtractor';
import { RawMemoryExtractor } from './rawMemoryExtractor';
import { isExplicitRosImageType, RosImageExtractor } from './rosImageExtractor';
import { isExplicitRosPointCloudType, RosPointCloudExtractor } from './rosPointCloudExtractor';

const DEBUGGER_RETURN_VALUE_NAME = /(?:\s+returned$|^<?\s*return(?:[_ ]value| value)?\s*>?\s*$)/i;
const CPP_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class CppVisualizationProvider implements DebugVisualizationProvider {
    public readonly id = 'cpp';

    private readonly extractors: readonly ContainerExtractor[] = [
        new RawMemoryExtractor(),
        new RosPointCloudExtractor(),
        new RosImageExtractor(),
        new CppPointCloudExtractor(),
        new QImageExtractor(),
        new EigenMatrixExtractor(),
        new LibTorchTensorExtractor(),
        new CppPlotExtractor(),
        new OpenCvMatExtractor()
    ];

    public supports(session: vscode.DebugSession): boolean {
        return isCppDebugSession(session);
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
            } catch (error) {
                imageWatchWarn(`[Image Watch][cv::Mat] skipped scope '${scope.name ?? '<unnamed>'}'`, error);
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
                } catch (error) {
                    imageWatchWarn(`[Image Watch][cv::Mat] skipped variable '${variable.name}'`, error);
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
                // cppvsdbg can omit `type` for an object evaluation. Preserve
                // the type supplied by the VARIABLES action so a GpuMat is not
                // mistaken for a host cv::Mat.
                type: evaluated.type || typeHint,
                variablesReference: evaluated.variablesReference
            }, context);
        } catch {
            return typeHint
                ? await this.extractTarget({ expression, type: typeHint }, context)
                : null;
        }
    }

    public async disposeSession(sessionId: string): Promise<void> {
        for (const extractor of this.extractors) {
            await extractor.disposeSession?.(sessionId);
        }
    }

    public async retainNativeBuffers(keys: ReadonlySet<string>): Promise<void> {
        await Promise.all(this.extractors.map(extractor => extractor.retainNativeBuffers?.(keys)));
    }

    public async readImageRegion(
        image: ImageVisualization,
        session: vscode.DebugSession,
        region: ImageRegion
    ): Promise<Uint8Array | null> {
        for (const extractor of this.extractors) {
            const bytes = await extractor.readImageRegion?.(image, session, region);
            if (bytes) { return bytes; }
        }
        return null;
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
        // Automatic scans should contain source-level locals only. Debuggers
        // expose function return values as synthetic entries in the same scope.
        if (!this.isSourceLevelVariableName(variable.name)) { return false; }
        const name = variable.name.toLowerCase();
        const type = (variable.type ?? '').toLowerCase();
        if (isExplicitOpenCvMatType(variable.type) ||
            isExplicitEigenType(variable.type) ||
            isExplicitLibTorchTensorType(variable.type) ||
            isExplicitQImageType(variable.type) ||
            isExplicitRosImageType(variable.type) ||
            isExplicitCppPointCloudType(variable.type) ||
            isExplicitRosPointCloudType(variable.type) ||
            isExplicitCppPlotType(variable.type) ||
            isBareQtVectorType(variable.type)) {
            return true;
        }
        if (isExcludedOpenCvHelperType(variable.type) ||
            isPrimitiveCppType(variable.type) ||
            isStlContainerType(variable.type)) {
            return false;
        }
        return type.includes('opencv') ||
            /^(img|image|mat|frame|mask|gray|rgb|bgr|depth)$/.test(name) ||
            /_(img|image|mat|frame)$/.test(name) ||
            (variable.variablesReference > 0 && (variable.namedVariables === undefined || variable.namedVariables <= 24));
    }

    private isSourceLevelVariableName(name: string): boolean {
        return !DEBUGGER_RETURN_VALUE_NAME.test(name) && CPP_IDENTIFIER.test(name);
    }
}
