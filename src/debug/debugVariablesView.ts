import * as vscode from 'vscode';
import { DapClient } from './dapClient';
import { isDebugSessionStopped } from './sessionState';
import { DapScope, DapVariable } from './types';
import { isExplicitCppPlotType } from '../providers/cpp/cppPlotExtractor';
import { isExplicitEigenType } from '../providers/cpp/eigenMatrixExtractor';
import { isExplicitLibTorchTensorType } from '../providers/cpp/libTorchTensorExtractor';
import { isExplicitOpenCvMatType } from '../providers/cpp/openCvFormat';
import { isExplicitCppPointCloudType } from '../providers/cpp/pointCloudExtractor';
import { isExplicitQImageType } from '../providers/cpp/qImageExtractor';
import { isExplicitRosImageType } from '../providers/cpp/rosImageExtractor';
import { isExplicitRosPointCloudType } from '../providers/cpp/rosPointCloudExtractor';
import { isRustImageType } from '../providers/rust/rustImageExtractor';
import { isRustNdarrayType } from '../providers/rust/rustNdarrayExtractor';
import { isRustPointCloudType } from '../providers/rust/rustPointCloudExtractor';

const SUPPORTED_PYTHON_IMAGE_TYPE = /ndarray|numpy|tensor|torch|PIL|Image\.Image|UMat|open3d\..*PointCloud|trimesh\..*(?:PointCloud|Trimesh)/i;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_CHILDREN = 256;

interface DebugVariableNode {
    sessionId: string;
    variable: DapVariable;
    expression: string;
    container?: DapVariable | DapScope;
    scopeName?: string;
}

/**
 * A compact, persistent alternative to the native debug variable action bar.
 * VS Code hides the native action bar when a row is not hovered, while TreeItem
 * icons remain visible for every row.
 */
export class DebugVariablesView implements vscode.TreeDataProvider<DebugVariableNode> {
    private readonly changeEmitter = new vscode.EventEmitter<DebugVariableNode | undefined | null | void>();
    private readonly roots: DebugVariableNode[] = [];
    private currentSession?: vscode.DebugSession;
    private refreshGeneration = 0;

    public readonly onDidChangeTreeData = this.changeEmitter.event;

    public dispose(): void {
        this.changeEmitter.dispose();
    }

    public async refresh(session = vscode.debug.activeDebugSession): Promise<void> {
        const generation = ++this.refreshGeneration;
        this.currentSession = session;
        this.roots.length = 0;
        this.changeEmitter.fire(undefined);

        if (!session || !isDebugSessionStopped(session.id)) { return; }

        try {
            const dap = new DapClient(session);
            const frameId = await dap.getActiveFrameId();
            if (frameId === null || generation !== this.refreshGeneration ||
                !isDebugSessionStopped(session.id)) { return; }

            const scopes = await dap.getScopes(frameId);
            for (const scope of scopes) {
                if (!scope.variablesReference || scope.expensive ||
                    scope.presentationHint === 'registers' || /^registers$/i.test(scope.name ?? '')) {
                    continue;
                }
                let variables: DapVariable[];
                try {
                    variables = await dap.getVariables(scope.variablesReference, MAX_CHILDREN);
                } catch {
                    // An optimized-out Arguments scope in -O2/-O3 must not hide valid Locals.
                    continue;
                }
                for (const variable of variables) {
                    if (generation !== this.refreshGeneration) { return; }
                    if (this.isDisplayable(variable)) {
                        this.roots.push({
                            sessionId: session.id,
                            variable,
                            expression: this.expressionFor(variable),
                            container: scope,
                            scopeName: scope.name
                        });
                    }
                }
            }
            this.changeEmitter.fire(undefined);
        } catch {
            // The native Variables view remains authoritative when an adapter
            // does not support one of the optional DAP requests.
        }
    }

    public getTreeItem(node: DebugVariableNode): vscode.TreeItem {
        const supported = this.isSupportedImage(node.variable);
        const item = new vscode.TreeItem(
            node.variable.name,
            node.variable.variablesReference && !supported
                ? vscode.TreeItemCollapsibleState.Collapsed
                : vscode.TreeItemCollapsibleState.None
        );
        item.description = node.variable.type ?? node.variable.value ?? '';
        item.tooltip = supported
            ? `Visualize ${node.expression} with Image Watch`
            : `${node.scopeName ? `${node.scopeName}: ` : ''}${node.expression}`;
        item.iconPath = new vscode.ThemeIcon(supported ? 'zoom-in' : 'symbol-namespace');
        if (supported) {
            item.command = {
                command: 'image-watch-vscode.visualizeDebugVariable',
                title: 'Visualize with Image Watch',
                arguments: [{
                    sessionId: node.sessionId,
                    variable: { ...node.variable, evaluateName: node.expression },
                    container: node.container
                }]
            };
        }
        return item;
    }

    public async getChildren(node?: DebugVariableNode): Promise<DebugVariableNode[]> {
        if (!node) { return this.roots; }
        if (!node.variable.variablesReference || this.isSupportedImage(node.variable)) { return []; }
        const session = this.currentSession;
        if (!session || session.id !== node.sessionId || !isDebugSessionStopped(session.id)) { return []; }

        try {
            const variables = await new DapClient(session).getVariables(node.variable.variablesReference, MAX_CHILDREN);
            return variables
                .filter(variable => this.isDisplayableChild(variable))
                .map(variable => ({
                    sessionId: node.sessionId,
                    variable,
                    expression: this.childExpression(node.expression, node.variable, variable),
                    container: node.variable,
                    scopeName: node.scopeName
                }));
        } catch {
            return [];
        }
    }

    private isDisplayable(variable: DapVariable): boolean {
        return this.isSupportedImage(variable) ||
            (variable.variablesReference > 0 && IDENTIFIER.test(variable.name));
    }

    private isDisplayableChild(variable: DapVariable): boolean {
        if (this.isSupportedImage(variable)) { return true; }
        if (variable.variablesReference <= 0) { return false; }
        const name = variable.name.trim();
        if (!name || /^(?:special|function|class|protected|private)\s+variables$|^\[(?:raw view|statics|members)\]$|^(?:len\(\)|__.*)$/i.test(name)) {
            return false;
        }
        return Boolean(variable.evaluateName?.trim()) ||
            IDENTIFIER.test(name) ||
            /^\[\d+\]$/.test(name) ||
            /^-?\d+$/.test(name) ||
            /^(['"]).*\1$/.test(name);
    }

    private isSupportedImage(variable: DapVariable): boolean {
        const type = variable.type ?? '';
        return isExplicitOpenCvMatType(type) ||
            isExplicitEigenType(type) ||
            isExplicitLibTorchTensorType(type) ||
            isExplicitQImageType(type) ||
            isExplicitRosImageType(type) ||
            isExplicitCppPointCloudType(type) ||
            isExplicitRosPointCloudType(type) ||
            isExplicitCppPlotType(type) ||
            isRustImageType(type) ||
            isRustNdarrayType(type) ||
            isRustPointCloudType(type) ||
            SUPPORTED_PYTHON_IMAGE_TYPE.test(type);
    }

    private expressionFor(variable: DapVariable): string {
        return variable.evaluateName?.trim() || variable.name;
    }

    private childExpression(parentExpression: string, parent: DapVariable, child: DapVariable): string {
        if (child.evaluateName?.trim()) { return child.evaluateName.trim(); }
        const name = child.name.trim();
        if (/^\[\d+\]$/.test(name)) { return `${parentExpression}${name}`; }
        if (/^-?\d+$/.test(name) || /^(['"]).*\1$/.test(name)) {
            return `${parentExpression}[${name}]`;
        }
        const accessor = /\*\s*(?:const|volatile)?\s*$/.test(parent.type ?? '') ? '->' : '.';
        return IDENTIFIER.test(name)
            ? `${parentExpression}${accessor}${name}`
            : `${parentExpression}[${JSON.stringify(name)}]`;
    }
}
