import * as vscode from 'vscode';
import {
    isDebugSessionStopped,
    getDebugSessionStopSequence,
    pauseDebugSession,
    startDebugSession,
    stopDebugSession,
    updateDebugSessionState
} from './debug/sessionState';
import { parseDebugVariableSelection } from './debug/debugVariableContext';
import { DebugVariablesView } from './debug/debugVariablesView';
import { ImageWatchPanel } from './imageWatchPanel';
import { setImageWatchOutputChannel } from './debug/logger';
import { discardNativeCleanup, flushNativeCleanup } from './debug/nativeResourceCleanup';

export function activate(context: vscode.ExtensionContext) {
    const outputChannel = vscode.window.createOutputChannel('Image Watch');
    setImageWatchOutputChannel(outputChannel);
    context.subscriptions.push(outputChannel);
    const autoOpenedSessions = new Set<string>();
    const debugVariablesView = new DebugVariablesView();
    context.subscriptions.push(
        debugVariablesView,
        vscode.window.registerTreeDataProvider('image-watch-vscode.debugVariables', debugVariablesView)
    );
    const activeSession = vscode.debug.activeDebugSession;
    const activeStackItem = vscode.debug.activeStackItem;
    if (activeSession) {
        startDebugSession(activeSession.id);
        if (activeStackItem?.session.id === activeSession.id && 'frameId' in activeStackItem) {
            pauseDebugSession(activeSession.id);
        }
    }

    const openPanelCommand = vscode.commands.registerCommand('image-watch-vscode.openPanel', () => {
        ImageWatchPanel.createOrShow(context.workspaceState, context.extensionUri);
    });

    const clearImagesCommand = vscode.commands.registerCommand('image-watch-vscode.clearImages', () => {
        ImageWatchPanel.currentPanel?.clearImages();
    });

    const addToWatchCommand = vscode.commands.registerCommand('image-watch-vscode.addToWatch', async () => {
        ImageWatchPanel.createOrShow(context.workspaceState, context.extensionUri);
        await ImageWatchPanel.currentPanel?.addFromDebug();
    });

    const refreshCommand = vscode.commands.registerCommand('image-watch-vscode.refresh', async () => {
        await ImageWatchPanel.currentPanel?.refreshWatchList();
    });

    const refreshDebugVariablesCommand = vscode.commands.registerCommand(
        'image-watch-vscode.refreshDebugVariables',
        async () => {
            await debugVariablesView.refresh();
        }
    );

    const visualizeDebugVariableCommand = vscode.commands.registerCommand(
        'image-watch-vscode.visualizeDebugVariable',
        async (menuContext: unknown) => {
            const selection = parseDebugVariableSelection(menuContext);
            if (!selection) {
                vscode.window.showWarningMessage('Image Watch could not resolve this debug variable expression.');
                return;
            }
            const session = vscode.debug.activeDebugSession;
            if (!session || session.id !== selection.sessionId || !isDebugSessionStopped(session.id)) {
                vscode.window.showInformationMessage('Pause the matching debug session before visualizing this variable.');
                return;
            }

            ImageWatchPanel.createOrShow(context.workspaceState, context.extensionUri);
            await ImageWatchPanel.currentPanel?.addWatchExpression(selection.expression, selection.type);
        }
    );

    const visualizeSelectionCommand = vscode.commands.registerCommand(
        'image-watch-vscode.visualizeSelection',
        async () => {
            const editor = vscode.window.activeTextEditor;
            const expression = editor ? editor.document.getText(editor.selection).trim() : '';
            if (!expression) {
                vscode.window.showInformationMessage('Select an expression in the editor before visualizing.');
                return;
            }
            const session = vscode.debug.activeDebugSession;
            if (!session || !isDebugSessionStopped(session.id)) {
                vscode.window.showInformationMessage('Pause the debugger before visualizing the selected expression.');
                return;
            }

            ImageWatchPanel.createOrShow(context.workspaceState, context.extensionUri);
            await ImageWatchPanel.currentPanel?.addWatchExpression(expression);
        }
    );

    context.subscriptions.push(
        openPanelCommand,
        clearImagesCommand,
        addToWatchCommand,
        refreshCommand,
        refreshDebugVariablesCommand,
        visualizeDebugVariableCommand,
        visualizeSelectionCommand
    );

    context.subscriptions.push(
        vscode.debug.registerDebugAdapterTrackerFactory('*', new ImageWatchDebugAdapterTrackerFactory())
    );

    context.subscriptions.push(
        vscode.debug.onDidChangeActiveStackItem(async (stackItem) => {
            const session = vscode.debug.activeDebugSession;
            if (!session) { return; }

            const isActiveFrame = stackItem !== undefined &&
                stackItem.session.id === session.id &&
                'frameId' in stackItem;
            if (isActiveFrame) {
                pauseDebugSession(session.id);
            } else {
                startDebugSession(session.id);
            }
            const autoOpen = vscode.workspace
                .getConfiguration('imageWatch')
                .get<boolean>('autoOpenOnFirstBreak', false);

            if (isActiveFrame && isDebugSessionStopped(session.id) &&
                autoOpen && !autoOpenedSessions.has(session.id)) {
                autoOpenedSessions.add(session.id);
                ImageWatchPanel.createOrShow(context.workspaceState, context.extensionUri);
            }

            // Stack-item changes are also emitted while the debugger is running
            // or when the active item is cleared. Only refresh a concrete paused
            // frame; the panel coalesces repeated step events while a DAP read
            // is already in progress.
            if (isActiveFrame && isDebugSessionStopped(session.id)) {
                await flushNativeCleanup(session.id);
                await debugVariablesView.refresh(session);
                await ImageWatchPanel.currentPanel?.syncDebugSession(
                    session,
                    getDebugSessionStopSequence(session.id)
                );
            }
        })
    );

    context.subscriptions.push(
        vscode.debug.onDidTerminateDebugSession((session) => {
            autoOpenedSessions.delete(session.id);
            stopDebugSession(session.id);
            discardNativeCleanup(session.id);
            ImageWatchPanel.currentPanel?.onDebugStop(session.id);
            void debugVariablesView.refresh(vscode.debug.activeDebugSession);
        })
    );
}

class ImageWatchDebugAdapterTrackerFactory implements vscode.DebugAdapterTrackerFactory {
    createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
        startDebugSession(session.id);
        return {
            onDidSendMessage(message) {
                updateDebugSessionState(session.id, message);
                if (message?.type === 'event' && message.event === 'stopped' &&
                    (message as { body?: { reason?: unknown } }).body?.reason !== 'function call') {
                    void flushNativeCleanup(session.id);
                }
            },
            onWillStopSession() {
                stopDebugSession(session.id);
                discardNativeCleanup(session.id);
                ImageWatchPanel.currentPanel?.onDebugStop(session.id);
            }
        };
    }
}
