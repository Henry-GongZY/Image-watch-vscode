import {
    isExplicitCppPointCloudType,
    isExplicitEigenType,
    isExplicitLibTorchTensorType,
    isRustImageType,
    isRustNdarrayType,
    isRustPointCloudType
} from '../providers/containerTypes';
import { isExplicitOpenCvMatType } from '../providers/cpp/openCvFormat';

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
    const expression = variableExpression(value.variable, isRecord(value.container) ? value.container : undefined);
    if (!sessionId || !expression || expression.length > MAX_DEBUG_EXPRESSION_LENGTH) { return null; }

    return {
        sessionId,
        expression,
        type: typeof value.variable.type === 'string' ? value.variable.type : undefined
    };
}

function variableExpression(
    variable: Record<string, unknown>,
    container: Record<string, unknown> | undefined
): string {
    if (typeof variable.evaluateName === 'string' && variable.evaluateName.trim()) {
        return variable.evaluateName.trim();
    }

    const name = typeof variable.name === 'string' ? variable.name.trim() : '';
    const parentExpression = typeof container?.evaluateName === 'string'
        ? container.evaluateName.trim()
        : '';
    if (parentExpression) {
        if (/^\[\d+\]$/.test(name)) { return `${parentExpression}${name}`; }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            const parentType = typeof container?.type === 'string' ? container.type.toLowerCase() : '';
            const accessor = /\*\s*(?:const|volatile)?\s*$/.test(parentType) ? '->' : '.';
            return `${parentExpression}${accessor}${name}`;
        }
        if (container?.type && parentTypeIsDictionary(container.type) &&
            (/^(['"]).*\1$/.test(name) || /^-?\d+$/.test(name))) {
            return `${parentExpression}[${name}]`;
        }
        return '';
    }

    // Some C++ adapters omit evaluateName for first-level locals. The menu
    // is type-filtered, so only fall back for types Image Watch can evaluate.
    const type = typeof variable.type === 'string' ? variable.type : '';
    return isSupportedImageType(type) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : '';
}

function isSupportedImageType(type: string): boolean {
    return isExplicitOpenCvMatType(type) ||
        isExplicitEigenType(type) ||
        isExplicitLibTorchTensorType(type) ||
        isExplicitCppPointCloudType(type) ||
        isRustImageType(type) ||
        isRustNdarrayType(type) ||
        isRustPointCloudType(type) ||
        /ndarray|numpy|tensor|torch|PIL|Image\.Image|open3d\..*PointCloud|trimesh\..*(?:PointCloud|Trimesh)/i.test(type);
}

function parentTypeIsDictionary(type: unknown): boolean {
    return typeof type === 'string' && type.toLowerCase().includes('dict');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}
