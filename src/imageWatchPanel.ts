import * as path from 'path';
import * as vscode from 'vscode';
import { exactArrayBuffer } from './core/binary';
import { isImageVisualization } from './core/visualization';
import { VisualizationStore } from './core/visualizationStore';
import { ImageRegion } from './debug/imageRegion';
import { getDebugSessionStopSequence, isDebugSessionStopped } from './debug/sessionState';
import { FileLoaderRegistry } from './files/fileLoaderRegistry';
import { FileImageDataStore, FileImageRegion } from './files/fileImageDataStore';
import { NoActiveFrameError, UnsupportedDebugSessionError, VisualizationService } from './services/visualizationService';
import { getWebviewHtml } from './webviewTemplate';

interface WebviewMessage {
    type: string;
    expression?: unknown;
    id?: unknown;
    orderedIds?: unknown;
    requestId?: unknown;
    imageId?: unknown;
    x?: unknown;
    y?: unknown;
    width?: unknown;
    height?: unknown;
    stepX?: unknown;
    stepY?: unknown;
    mode?: unknown;
}

export class ImageWatchPanel {
    public static currentPanel: ImageWatchPanel | undefined;

    private readonly store = new VisualizationStore();
    private readonly visualizationService = new VisualizationService();
    private readonly fileLoaders = new FileLoaderRegistry();
    private readonly fileImageData = new FileImageDataStore();
    private fileIdCounter = 0;
    private debugOperationActive = false;
    private pendingWatchRefresh = false;
    private pendingDebugSync?: { session: vscode.DebugSession; sequence: number };
    private readonly syncedStopSequences = new Map<string, number>();
    private readonly watchTypeHints = new Map<string, string>();
    private disposed = false;
    private removalVersion = 0;

    private constructor(private readonly panel: vscode.WebviewPanel) {
        this.panel.webview.html = getWebviewHtml();
        this.panel.webview.onDidReceiveMessage(async (message: WebviewMessage) => {
            try {
                await this.handleMessage(message);
            } catch (error) {
                vscode.window.showErrorMessage(`Image Watch: ${String(error)}`);
            }
        });
        this.panel.onDidDispose(() => {
            this.disposed = true;
            this.removalVersion++;
            this.store.clearItems();
            this.fileImageData.clear();
            this.reconcileResources();
            ImageWatchPanel.currentPanel = undefined;
        });
    }

    public static createOrShow(): void {
        if (ImageWatchPanel.currentPanel) {
            ImageWatchPanel.currentPanel.panel.reveal(vscode.ViewColumn.Two);
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'image-watch',
            'Image Watch',
            vscode.ViewColumn.Two,
            { enableScripts: true, retainContextWhenHidden: true }
        );
        ImageWatchPanel.currentPanel = new ImageWatchPanel(panel);
    }

    public async syncDebugSession(
        session: vscode.DebugSession,
        sequence = 0,
        announce = false
    ): Promise<void> {
        if (this.disposed) { return; }
        const lastSynced = this.syncedStopSequences.get(session.id) ?? 0;
        if (sequence > 0 && sequence <= lastSynced) { return; }
        if (!this.isDebugSyncCurrent(session, sequence)) { return; }
        if (this.debugOperationActive) {
            if (!this.pendingDebugSync || this.pendingDebugSync.session.id !== session.id ||
                this.pendingDebugSync.sequence < sequence) {
                this.pendingDebugSync = { session, sequence };
            }
            this.pendingWatchRefresh = false;
            return;
        }

        // A complete stop sync includes every watch expression. Any refresh
        // queued before this operation is therefore already covered.
        this.pendingWatchRefresh = false;
        const removalVersion = this.removalVersion;
        await this.runDebugOperation(async () => {
            this.postStatus('Updating images...');
            try {
                const scanFingerprints = this.store.contentFingerprints('scan');
                const scanned = await this.visualizationService.scan(session, scanFingerprints);
                if (removalVersion !== this.removalVersion || !this.isDebugSyncCurrent(session, sequence)) { return; }
                let changed = this.store.reconcileSource('scan', scanned);
                const watchExpressions = this.store.getWatchExpressions();
                const watchFingerprints = this.store.contentFingerprints('watch');

                for (const expression of watchExpressions) {
                    try {
                        const item = await this.visualizationService.extractExpression(
                            expression,
                            session,
                            watchFingerprints.get(expression),
                            this.watchTypeHints.get(expression)
                        );
                        if (removalVersion !== this.removalVersion || !this.isDebugSyncCurrent(session, sequence)) { return; }
                        if (item) {
                            changed = this.store.reconcileItem(`watch:${expression}`, item) || changed;
                        } else {
                            changed = this.store.setWatchStatus(
                                expression,
                                'invalid',
                                'Expression did not resolve to a supported image or point cloud.'
                            ) || changed;
                        }
                    } catch (error) {
                        if (removalVersion !== this.removalVersion || !this.isDebugSyncCurrent(session, sequence)) { return; }
                        changed = this.store.setWatchStatus(
                            expression,
                            'error',
                            this.errorMessage(error)
                        ) || changed;
                    }
                }

                if (changed) { this.postItems(); }
                if (sequence > 0) { this.syncedStopSequences.set(session.id, sequence); }
                if (announce) {
                    const count = scanned.length;
                    vscode.window.showInformationMessage(
                        count === 0
                            ? 'No supported visualizations found. Try adding a watch expression.'
                            : `Found ${count} visualization(s).`
                    );
                }
            } catch (error) {
                if (this.isDebugSyncCurrent(session, sequence)) { this.showDebugError(error); }
            } finally {
                this.postStatus('');
            }
        });
    }

    public onDebugStop(sessionId: string): void {
        this.removalVersion++;
        this.syncedStopSequences.delete(sessionId);
        if (this.pendingDebugSync?.session.id === sessionId) { this.pendingDebugSync = undefined; }
        this.pendingWatchRefresh = false;
        this.watchTypeHints.clear();
        void this.visualizationService.disposeSession(sessionId);
        if (this.store.clearDebugItems()) { this.postItems(); }
    }

    public clearImages(): void {
        this.removalVersion++;
        this.pendingDebugSync = undefined;
        this.pendingWatchRefresh = false;
        this.watchTypeHints.clear();
        this.store.clearItems();
        this.fileImageData.clear();
        this.postItems();
    }

    public async addFromDebug(): Promise<void> {
        if (this.debugOperationActive) { return; }
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            vscode.window.showWarningMessage('No active debug session.');
            return;
        }
        if (!isDebugSessionStopped(session.id)) {
            vscode.window.showInformationMessage('Pause the debugger before scanning variables.');
            return;
        }

        await this.syncDebugSession(session, 0, true);
    }

    public async addWatchExpression(expression: string, typeHint?: string): Promise<void> {
        // A debug-variable visualizer adds a watch item from outside the
        // Webview. Switch tabs immediately so the newly-added item is visible
        // while its value is being evaluated.
        this.panel.webview.postMessage({ type: 'switchTab', tab: 'watch' });
        await this.addToWatchList(expression, typeHint);
    }

    public async refreshWatchList(): Promise<void> {
        const removalVersion = this.removalVersion;
        if (this.debugOperationActive) {
            this.pendingWatchRefresh = true;
            return;
        }
        const expressions = this.store.getWatchExpressions();
        if (expressions.length === 0) { return; }
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            for (const expression of expressions) {
                this.store.setWatchStatus(expression, 'error', 'No active debug session.');
            }
            this.postItems();
            return;
        }
        if (!isDebugSessionStopped(session.id)) {
            vscode.window.showInformationMessage('Pause the debugger before refreshing watch expressions.');
            return;
        }

        await this.runDebugOperation(async () => {
            this.postStatus('Refreshing...');
            try {
                for (const expression of expressions) {
                    this.store.setWatchStatus(expression, 'refreshing');
                }
                this.postItems();

                for (const expression of expressions) {
                    if (removalVersion !== this.removalVersion) { return; }
                    if (!isDebugSessionStopped(session.id)) {
                        for (const remaining of expressions) {
                            const existing = this.store.list().find(item => item.source === 'watch' && item.name === remaining);
                            if ((existing?.kind === 'image' || existing?.kind === 'pointCloud') &&
                                existing.watchStatus === 'refreshing') {
                                this.store.setWatchStatus(remaining, 'normal');
                            }
                        }
                        this.postItems();
                        return;
                    }
                    try {
                        const item = await this.visualizationService.extractExpression(
                            expression,
                            session,
                            undefined,
                            this.watchTypeHints.get(expression)
                        );
                        if (removalVersion !== this.removalVersion || !isDebugSessionStopped(session.id)) { return; }
                        if (!item) {
                            this.store.setWatchStatus(
                                expression,
                                'invalid',
                                'Expression did not resolve to a supported image or point cloud.'
                            );
                        } else {
                            this.store.reconcileItem(`watch:${expression}`, item);
                        }
                    } catch (error) {
                        if (removalVersion !== this.removalVersion || !isDebugSessionStopped(session.id)) { return; }
                        this.store.setWatchStatus(expression, 'error', this.errorMessage(error));
                    }
                    this.postItems();
                }
            } finally {
                this.postStatus('');
            }
        });
    }

    private async handleMessage(message: WebviewMessage): Promise<void> {
        switch (message.type) {
            case 'loadImage':
                await this.loadImageFromFile();
                break;
            case 'addFromDebug':
                await this.addFromDebug();
                break;
            case 'addWatchExpression':
                if (typeof message.expression === 'string') {
                    await this.addToWatchList(message.expression);
                }
                break;
            case 'removeImage':
                if (typeof message.id === 'string') {
                    this.removalVersion++;
                    const removed = this.store.removeById(message.id);
                    if (removed?.source === 'watch') { this.watchTypeHints.delete(removed.name); }
                    this.fileImageData.remove(message.id);
                    this.postItems();
                }
                break;
            case 'reorderVisualizations':
                if (Array.isArray(message.orderedIds) && message.orderedIds.every(id => typeof id === 'string')) {
                    this.store.reorder(message.orderedIds);
                    this.postItems();
                }
                break;
            case 'clear':
                this.clearImages();
                break;
            case 'refresh':
                await this.refreshWatchList();
                break;
            case 'readImageRegion':
                await this.readImageRegion(message);
                break;
        }
    }

    private async readImageRegion(message: WebviewMessage): Promise<void> {
        const requestId = typeof message.requestId === 'string' ? message.requestId : '';
        const imageId = typeof message.imageId === 'string' ? message.imageId : '';
        const region = this.parseImageRegion(message);
        const image = imageId ? this.store.getById(imageId) : undefined;
        const mode = message.mode === 'raw' ? 'raw' : 'srgb';
        const rawSource = image && isImageVisualization(image) ? image.rawSource : undefined;
        const session = vscode.debug.activeDebugSession;
        const isFileRaw = !!rawSource && mode === 'raw';
        const stopSequence = session ? getDebugSessionStopSequence(session.id) : 0;
        if (!requestId || !image || !isImageVisualization(image) || !region ||
            (!isFileRaw && (image.encoding !== 'dap' || !session || !isDebugSessionStopped(session.id)))) {
            this.postImageRegionError(requestId, imageId, 'Image data is no longer available.');
            return;
        }
        const sourceWidth = isFileRaw ? rawSource.width : image.width;
        const sourceHeight = isFileRaw ? rawSource.height : image.height;
        const stepX = region.stepX ?? 1;
        const stepY = region.stepY ?? 1;
        const lastX = region.x + (region.width - 1) * stepX;
        const lastY = region.y + (region.height - 1) * stepY;
        if (region.width * region.height > 1_048_576 || !Number.isSafeInteger(lastX) || !Number.isSafeInteger(lastY) ||
            lastX >= sourceWidth || lastY >= sourceHeight) {
            this.postImageRegionError(requestId, imageId, 'Requested image region is outside the valid preview area.');
            return;
        }

        try {
            const bytes = isFileRaw
                ? this.fileImageData.readRegion(imageId, region as FileImageRegion)
                : await this.visualizationService.readImageRegion(image, session!, region);
            if (!bytes) {
                this.postImageRegionError(requestId, imageId, 'Failed to read the visible image region.');
                return;
            }
            const current = this.store.getById(imageId);
            if (this.disposed || current !== image || (!isFileRaw &&
                (!isDebugSessionStopped(session!.id) || getDebugSessionStopSequence(session!.id) !== stopSequence))) {
                this.postImageRegionError(requestId, imageId, 'Image data changed while reading.');
                return;
            }
            this.panel.webview.postMessage({
                type: 'imageRegion',
                requestId,
                imageId,
                x: region.x,
                y: region.y,
                width: region.width,
                height: region.height,
                stepX: region.stepX ?? 1,
                stepY: region.stepY ?? 1,
                mode,
                pixelData: exactArrayBuffer(bytes)
            });
        } catch (error) {
            this.postImageRegionError(requestId, imageId, this.errorMessage(error));
        } finally {
            this.reconcileResources();
        }
    }

    private parseImageRegion(message: WebviewMessage): ImageRegion | null {
        const values = [message.x, message.y, message.width, message.height];
        if (!values.every(value => typeof value === 'number' && Number.isInteger(value))) { return null; }
        const region = {
            x: message.x as number,
            y: message.y as number,
            width: message.width as number,
            height: message.height as number,
            stepX: typeof message.stepX === 'number' ? message.stepX : undefined,
            stepY: typeof message.stepY === 'number' ? message.stepY : undefined
        };
        if (region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0 ||
            (region.stepX !== undefined && (!Number.isInteger(region.stepX) || region.stepX <= 0)) ||
            (region.stepY !== undefined && (!Number.isInteger(region.stepY) || region.stepY <= 0))) {
            return null;
        }
        return region;
    }

    private postImageRegionError(requestId: string, imageId: string, message: string): void {
        if (!requestId || this.disposed) { return; }
        this.panel.webview.postMessage({ type: 'imageRegionError', requestId, imageId, message });
    }

    private async addToWatchList(expression: string, typeHint?: string): Promise<void> {
        const removalVersion = this.removalVersion;
        const normalized = expression.trim();
        if (!normalized) { return; }
        if (typeHint?.trim()) { this.watchTypeHints.set(normalized, typeHint.trim()); }
        this.store.addWatchExpression(normalized);

        const session = vscode.debug.activeDebugSession;
        if (!session) {
            this.store.setWatchStatus(normalized, 'error', 'No active debug session.');
            this.postItems();
            return;
        }
        if (!isDebugSessionStopped(session.id)) {
            this.store.setWatchStatus(normalized, 'error', 'Pause the debugger before evaluating this expression.');
            this.postItems();
            return;
        }
        if (this.debugOperationActive) {
            this.pendingWatchRefresh = true;
            this.store.setWatchStatus(normalized, 'refreshing');
            this.postItems();
            return;
        }
        this.store.setWatchStatus(normalized, 'refreshing');
        this.postItems();
        this.postStatus(`Fetching ${normalized}...`);
        await this.runDebugOperation(async () => {
            try {
                const item = await this.visualizationService.extractExpression(
                    normalized,
                    session,
                    undefined,
                    this.watchTypeHints.get(normalized)
                );
                if (removalVersion !== this.removalVersion) { return; }
                if (item) {
                    this.store.reconcileItem(`watch:${normalized}`, item);
                } else {
                    this.store.setWatchStatus(
                        normalized,
                        'invalid',
                        'Expression did not resolve to a supported image or point cloud.'
                    );
                }
                this.postItems();
            } catch (error) {
                if (removalVersion !== this.removalVersion) { return; }
                this.store.setWatchStatus(normalized, 'error', this.errorMessage(error));
                this.postItems();
                this.showDebugError(error);
            } finally {
                this.postStatus('');
            }
        });
    }

    private async runDebugOperation(operation: () => Promise<void>): Promise<void> {
        if (this.debugOperationActive) { return; }
        this.debugOperationActive = true;
        try {
            await operation();
        } finally {
            this.debugOperationActive = false;
            if (this.disposed) { this.store.clearItems(); }
            this.reconcileResources();
            if (!this.disposed && this.pendingDebugSync) {
                const pending = this.pendingDebugSync;
                this.pendingDebugSync = undefined;
                void this.syncDebugSession(pending.session, pending.sequence);
            } else if (!this.disposed && this.pendingWatchRefresh) {
                this.pendingWatchRefresh = false;
                void this.refreshWatchList();
            }
        }
    }

    private isDebugSyncCurrent(session: vscode.DebugSession, sequence: number): boolean {
        return isDebugSessionStopped(session.id) &&
            (sequence === 0 || getDebugSessionStopSequence(session.id) === sequence);
    }

    private async loadImageFromFile(): Promise<void> {
        const uris = await vscode.window.showOpenDialog({
            canSelectMany: true,
            filters: {
                'Images, RAW, and Point Clouds': this.fileLoaders.extensions(),
                'Point Clouds (.ply, .pcd)': ['ply', 'pcd']
            }
        });
        if (!uris?.length) { return; }

        for (const uri of uris) {
            try {
                const buffer = await vscode.workspace.fs.readFile(uri);
                const extension = path.extname(uri.fsPath).toLowerCase().slice(1);
                const name = path.basename(uri.fsPath);
                const loaded = await this.fileLoaders.load({
                    id: `file_${this.fileIdCounter++}`,
                    name,
                    extension,
                    bytes: buffer
                });
                const loadedItem = loaded.item ?? loaded.image;
                if (!loadedItem) { continue; }
                if (loadedItem.kind === 'image' || loadedItem.kind === 'pointCloud') {
                    this.store.addFile(loadedItem);
                }
                if (loaded.rawData) {
                    this.fileImageData.add(loadedItem.id, loaded.rawData);
                }
            } catch (error) {
                vscode.window.showErrorMessage(`Failed to load ${uri.fsPath}: ${String(error)}`);
            }
        }
        this.postItems();
    }

    private postItems(): void {
        if (this.disposed) { return; }
        this.reconcileResources();
        this.panel.webview.postMessage({ type: 'updateImages', images: this.store.list() });
    }

    private reconcileResources(): void {
        if (this.debugOperationActive) { return; }
        void this.visualizationService.retainImages(this.store.list()).catch(error => {
            console.warn('[Image Watch] Failed to release unused native buffers', error);
        });
    }

    private postStatus(message: string): void {
        if (this.disposed) { return; }
        this.panel.webview.postMessage({ type: 'status', message });
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }

    private showDebugError(error: unknown): void {
        const message = this.errorMessage(error);
        if (error instanceof NoActiveFrameError ||
            /target process is running|while the target process is running|pause the debugger/i.test(message)) {
            vscode.window.showWarningMessage(
                error instanceof NoActiveFrameError ? error.message : 'Pause the debugger before scanning variables.'
            );
        } else if (error instanceof UnsupportedDebugSessionError) {
            vscode.window.showInformationMessage(error.message);
        } else {
            vscode.window.showErrorMessage(`Image Watch: ${String(error)}`);
        }
    }
}
