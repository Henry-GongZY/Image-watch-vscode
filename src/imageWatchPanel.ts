import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { exactArrayBuffer } from './core/binary';
import { encodeNpy, encodePlotCsv, encodePly, encodePng, imageVisualizationToRgba } from './core/exportEncoder';
import {
    ImageVisualization,
    isImageVisualization,
    isPlotVisualization,
    isPointCloudVisualization,
    PlotVisualization,
    PointCloudAttribute,
    PointCloudVisualization
} from './core/visualization';
import { VisualizationStore } from './core/visualizationStore';
import { ImageRegion } from './debug/imageRegion';
import { getDebugSessionStopSequence, isDebugSessionStopped } from './debug/sessionState';
import { FileLoaderRegistry } from './files/fileLoaderRegistry';
import { FileImageDataStore, FileImageRegion } from './files/fileImageDataStore';
import { NoActiveFrameError, UnsupportedDebugSessionError, VisualizationService } from './services/visualizationService';
import { DisplayMode, ExtensionToWebviewMessage, WebviewToExtensionMessage } from './shared/webviewProtocol';
import { getWebviewHtml } from './webviewTemplate';

const WATCH_STORAGE_KEY = 'imageWatch.watchExpressions';
const MAX_PIN_FULL_RES_PIXELS = 4_194_304;
const MAX_EXPORT_PIXELS = 16_777_216;
const MAX_DROPPED_FILE_BYTES = 256 * 1024 * 1024;

export class ImageWatchPanel {
    public static currentPanel: ImageWatchPanel | undefined;

    private readonly store = new VisualizationStore();
    private readonly visualizationService = new VisualizationService();
    private readonly fileLoaders = new FileLoaderRegistry();
    private readonly fileImageData = new FileImageDataStore();
    private fileIdCounter = 0;
    private snapIdCounter = 0;
    private debugOperationActive = false;
    private pendingWatchRefresh = false;
    private pendingDebugSync?: { session: vscode.DebugSession; sequence: number };
    private readonly syncedStopSequences = new Map<string, number>();
    private readonly watchTypeHints = new Map<string, string>();
    private disposed = false;
    private removalVersion = 0;

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private readonly workspaceState?: vscode.Memento,
        extensionUri?: vscode.Uri
    ) {
        this.panel.webview.html = this.buildHtml(extensionUri);
        this.panel.webview.onDidReceiveMessage(async (message: WebviewToExtensionMessage) => {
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
        this.restoreWatchExpressions();
    }

    public static createOrShow(workspaceState?: vscode.Memento, extensionUri?: vscode.Uri): void {
        if (ImageWatchPanel.currentPanel) {
            ImageWatchPanel.currentPanel.panel.reveal(vscode.ViewColumn.Two);
            return;
        }

        const options: vscode.WebviewPanelOptions & vscode.WebviewOptions = {
            enableScripts: true,
            retainContextWhenHidden: true,
            ...(extensionUri && vscode.Uri?.joinPath
                ? { localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] }
                : {})
        };

        const panel = vscode.window.createWebviewPanel(
            'image-watch',
            'Image Watch',
            vscode.ViewColumn.Two,
            options
        );
        ImageWatchPanel.currentPanel = new ImageWatchPanel(panel, workspaceState, extensionUri);
    }

    private buildHtml(extensionUri?: vscode.Uri): string {
        if (!extensionUri || !vscode.Uri?.joinPath || !this.panel.webview.asWebviewUri) {
            return getWebviewHtml();
        }
        const mediaRoot = vscode.Uri.joinPath(extensionUri, 'media');
        const scriptUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.js')).toString();
        const styleUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.css')).toString();
        const nonce = crypto.randomBytes(16).toString('base64');
        return getWebviewHtml({
            scriptUri,
            styleUri,
            cspSource: this.panel.webview.cspSource,
            nonce
        });
    }

    private postMessage(message: ExtensionToWebviewMessage): void {
        if (this.disposed) { return; }
        this.panel.webview.postMessage(message);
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
        this.persistWatchExpressions();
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
        this.postMessage({ type: 'switchTab', tab: 'watch' });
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

    private async handleMessage(message: WebviewToExtensionMessage): Promise<void> {
        switch (message.type) {
            case 'loadImage':
                await this.loadImageFromFile();
                break;
            case 'loadDroppedFile':
                if (typeof message.name === 'string' && message.data) {
                    await this.loadDroppedFile(message.name, message.data);
                }
                break;
            case 'addFromDebug':
                await this.addFromDebug();
                break;
            case 'addWatchExpression':
                if (typeof message.expression === 'string') {
                    await this.addToWatchList(message.expression);
                }
                break;
            case 'renameWatchExpression':
                if (typeof message.oldExpression === 'string' && typeof message.newExpression === 'string') {
                    await this.renameWatchExpression(message.oldExpression, message.newExpression);
                }
                break;
            case 'removeImage':
                if (typeof message.id === 'string') {
                    this.removalVersion++;
                    const removed = this.store.removeById(message.id);
                    if (removed?.source === 'watch') {
                        this.watchTypeHints.delete(removed.name);
                        this.persistWatchExpressions();
                    }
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
            case 'pinItem':
                if (typeof message.id === 'string') {
                    await this.pinItem(message.id, message.mode === 'raw' ? 'raw' : 'srgb');
                }
                break;
            case 'exportItem':
                if (typeof message.id === 'string') {
                    await this.exportItem(message.id, message.mode === 'raw' ? 'raw' : 'srgb');
                }
                break;
            case 'exportRenderedPng':
                if (typeof message.id === 'string' && typeof message.pngBase64 === 'string') {
                    await this.exportRenderedPng(message.id, message.pngBase64);
                }
                break;
            case 'copyText':
                if (typeof message.text === 'string' && vscode.env?.clipboard?.writeText) {
                    await vscode.env.clipboard.writeText(message.text);
                }
                break;
        }
    }

    private async renameWatchExpression(oldExpression: string, newExpression: string): Promise<void> {
        const oldNorm = oldExpression.trim();
        const newNorm = newExpression.trim();
        if (!oldNorm || !newNorm || oldNorm === newNorm) { return; }
        const oldHint = this.watchTypeHints.get(oldNorm);
        const renamed = this.store.renameWatchExpression(oldNorm, newNorm);
        if (!renamed) { return; }
        if (oldHint !== undefined) {
            this.watchTypeHints.delete(oldNorm);
            this.watchTypeHints.set(newNorm, oldHint);
        } else {
            this.watchTypeHints.delete(oldNorm);
        }
        this.persistWatchExpressions();
        await this.evaluateSingleWatch(newNorm);
    }

    private async evaluateSingleWatch(expression: string): Promise<void> {
        const removalVersion = this.removalVersion;
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            this.store.setWatchStatus(expression, 'error', 'No active debug session.');
            this.postItems();
            return;
        }
        if (!isDebugSessionStopped(session.id)) {
            this.store.setWatchStatus(expression, 'invalid', 'Pause the debugger and refresh to evaluate.');
            this.postItems();
            return;
        }
        if (this.debugOperationActive) {
            this.pendingWatchRefresh = true;
            this.store.setWatchStatus(expression, 'refreshing');
            this.postItems();
            return;
        }
        this.store.setWatchStatus(expression, 'refreshing');
        this.postItems();
        this.postStatus(`Fetching ${expression}...`);
        await this.runDebugOperation(async () => {
            try {
                const item = await this.visualizationService.extractExpression(
                    expression,
                    session,
                    undefined,
                    this.watchTypeHints.get(expression)
                );
                if (removalVersion !== this.removalVersion) { return; }
                if (item) {
                    this.store.reconcileItem(`watch:${expression}`, item);
                } else {
                    this.store.setWatchStatus(
                        expression,
                        'invalid',
                        'Expression did not resolve to a supported image, plot, or point cloud.'
                    );
                }
                this.postItems();
            } catch (error) {
                if (removalVersion !== this.removalVersion) { return; }
                this.store.setWatchStatus(expression, 'error', this.errorMessage(error));
                this.postItems();
                this.showDebugError(error);
            } finally {
                this.postStatus('');
            }
        });
    }

    private async loadDroppedFile(name: string, data: ArrayBuffer | Uint8Array): Promise<void> {
        const bytes = data instanceof Uint8Array
            ? data
            : (data instanceof ArrayBuffer ? new Uint8Array(data) : null);
        if (!bytes) { return; }
        if (bytes.byteLength > MAX_DROPPED_FILE_BYTES) {
            throw new Error(`Dropped file '${name}' exceeds maximum size (${MAX_DROPPED_FILE_BYTES} bytes).`);
        }
        const extension = path.extname(name).toLowerCase().slice(1);
        const supported = new Set(this.fileLoaders.extensions().map(ext => ext.toLowerCase()));
        if (!extension || !supported.has(extension)) {
            vscode.window.showWarningMessage(`Unsupported file extension '.${extension || '(none)'}' for '${name}'.`);
            return;
        }
        const loaded = await this.fileLoaders.load({
            id: `file_${this.fileIdCounter++}`,
            name: path.basename(name),
            extension,
            bytes
        });
        const loadedItem = loaded.item ?? loaded.image;
        if (!loadedItem) { return; }
        if (loadedItem.kind === 'image' || loadedItem.kind === 'pointCloud') {
            this.store.addFile(loadedItem);
        }
        if (loaded.rawData) {
            this.fileImageData.add(loadedItem.id, loaded.rawData);
        }
        this.postItems();
    }

    private async readImageRegion(
        message: Extract<WebviewToExtensionMessage, { type: 'readImageRegion' }>
    ): Promise<void> {
        const requestId = typeof message.requestId === 'string' ? message.requestId : '';
        const imageId = typeof message.imageId === 'string' ? message.imageId : '';
        const region = this.parseImageRegion(message);
        const image = imageId ? this.store.getById(imageId) : undefined;
        const mode: DisplayMode = message.mode === 'raw' ? 'raw' : 'srgb';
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
            this.postMessage({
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

    private parseImageRegion(
        message: Extract<WebviewToExtensionMessage, { type: 'readImageRegion' }>
    ): ImageRegion | null {
        const values = [message.x, message.y, message.width, message.height];
        if (!values.every(value => typeof value === 'number' && Number.isInteger(value))) { return null; }
        const region = {
            x: message.x,
            y: message.y,
            width: message.width,
            height: message.height,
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
        this.postMessage({ type: 'imageRegionError', requestId, imageId, message });
    }

    private async addToWatchList(expression: string, typeHint?: string): Promise<void> {
        const normalized = expression.trim();
        if (!normalized) { return; }
        if (typeHint?.trim()) { this.watchTypeHints.set(normalized, typeHint.trim()); }
        this.store.addWatchExpression(normalized);
        this.persistWatchExpressions();
        await this.evaluateSingleWatch(normalized);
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
                'Images, Scientific, RAW, and Point Clouds': this.fileLoaders.extensions(),
                'Scientific Images (.npy, .pfm, .pgm, .ppm, .tif, .tiff)': ['npy', 'pfm', 'pgm', 'ppm', 'tif', 'tiff'],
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
        this.postMessage({ type: 'updateImages', images: this.store.list() });
    }

    private reconcileResources(): void {
        if (this.debugOperationActive) { return; }
        void this.visualizationService.retainImages(this.store.list()).catch(error => {
            console.warn('[Image Watch] Failed to release unused native buffers', error);
        });
    }

    private postStatus(message: string): void {
        this.postMessage({ type: 'status', message });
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

    private isWatchPersistenceEnabled(): boolean {
        return vscode.workspace?.getConfiguration?.('imageWatch')?.get?.<boolean>('persistWatchExpressions', true) !== false;
    }

    private restoreWatchExpressions(): void {
        if (!this.workspaceState || !this.isWatchPersistenceEnabled()) { return; }
        const saved = this.workspaceState.get<unknown>(WATCH_STORAGE_KEY);
        if (!Array.isArray(saved) || saved.length === 0) { return; }
        let added = false;
        for (const entry of saved) {
            if (typeof entry !== 'string') { continue; }
            const trimmed = entry.trim();
            if (!trimmed) { continue; }
            this.store.addWatchExpression(trimmed);
            this.store.setWatchStatus(trimmed, 'invalid', 'Pause the debugger and refresh to evaluate.');
            added = true;
        }
        if (added) { this.postItems(); }
    }

    private persistWatchExpressions(): void {
        if (!this.workspaceState || !this.isWatchPersistenceEnabled()) { return; }
        void this.workspaceState.update(WATCH_STORAGE_KEY, this.store.getWatchExpressions());
    }

    private clonePointCloudAttribute(attr: PointCloudAttribute): PointCloudAttribute {
        if (attr.rawData instanceof ArrayBuffer) {
            return { ...attr, rawData: attr.rawData.slice(0) };
        }
        return { ...attr };
    }

    private async materializeImageBytes(
        image: ImageVisualization,
        mode: DisplayMode,
        maxPixels: number
    ): Promise<{ width: number; height: number; channels: number; dtype: ImageVisualization['dtype']; channelOrder: ImageVisualization['channelOrder']; bytes: Uint8Array; downsampled: boolean } | null> {
        const isFileRaw = Boolean(image.rawSource && mode === 'raw');
        const sourceW = isFileRaw ? image.rawSource!.width : image.width;
        const sourceH = isFileRaw ? image.rawSource!.height : image.height;
        const channels = isFileRaw ? image.rawSource!.channels : image.channels;
        const dtype = isFileRaw ? image.rawSource!.dtype : image.dtype;
        const channelOrder = isFileRaw ? image.rawSource!.channelOrder : image.channelOrder;

        if (!isFileRaw && image.pixelData instanceof ArrayBuffer) {
            return {
                width: sourceW,
                height: sourceH,
                channels,
                dtype,
                channelOrder,
                bytes: new Uint8Array(image.pixelData.slice(0)),
                downsampled: false
            };
        }
        if (!isFileRaw && image.base64Data && !image.isFile) {
            return {
                width: sourceW,
                height: sourceH,
                channels,
                dtype,
                channelOrder,
                bytes: new Uint8Array(Buffer.from(image.base64Data, 'base64')),
                downsampled: false
            };
        }

        const totalPixels = sourceW * sourceH;
        const downsampled = totalPixels > maxPixels;
        const step = downsampled ? Math.ceil(Math.max(sourceW, sourceH) / 2048) : 1;
        const width = Math.ceil(sourceW / step);
        const height = Math.ceil(sourceH / step);
        const region: ImageRegion = { x: 0, y: 0, width, height, stepX: step, stepY: step };

        let bytes: Uint8Array | null = null;
        if (isFileRaw) {
            bytes = this.fileImageData.readRegion(image.id, region as FileImageRegion);
        } else if (image.encoding === 'dap') {
            const session = vscode.debug.activeDebugSession;
            if (!session || !isDebugSessionStopped(session.id)) {
                throw new Error('Pause the debugger before snapshotting or exporting a lazy debug image.');
            }
            bytes = await this.visualizationService.readImageRegion(image, session, region);
        }
        if (!bytes) { return null; }
        return {
            width,
            height,
            channels,
            dtype,
            channelOrder,
            bytes,
            downsampled
        };
    }

    private async pinItem(id: string, mode: DisplayMode): Promise<void> {
        const item = this.store.getById(id);
        if (!item || (item.kind !== 'image' && item.kind !== 'pointCloud' && item.kind !== 'plot')) { return; }

        const snapNum = ++this.snapIdCounter;
        const snapId = `snap_${snapNum}`;
        const snapName = `${item.name} [snap #${snapNum}]`;

        if (isPlotVisualization(item)) {
            const snapshot: PlotVisualization = {
                ...item,
                id: snapId,
                name: snapName,
                source: 'file',
                isFile: true,
                watchStatus: undefined,
                watchError: undefined,
                xData: item.xData ? item.xData.slice(0) : undefined,
                yData: item.yData.slice(0)
            };
            this.store.addFile(snapshot);
            this.postItems();
            return;
        }

        if (isPointCloudVisualization(item)) {
            const snapshot: PointCloudVisualization = {
                ...item,
                id: snapId,
                name: snapName,
                source: 'file',
                isFile: true,
                watchStatus: undefined,
                watchError: undefined,
                positions: this.clonePointCloudAttribute(item.positions),
                colors: item.colors ? this.clonePointCloudAttribute(item.colors) : undefined,
                intensity: item.intensity ? this.clonePointCloudAttribute(item.intensity) : undefined
            };
            this.store.addFile(snapshot);
            this.postItems();
            return;
        }

        if (isImageVisualization(item)) {
            if (item.isFile && item.encoding === 'base64' && item.base64Data && !(item.rawSource && mode === 'raw')) {
                const snapshot: ImageVisualization = {
                    ...item,
                    id: snapId,
                    name: snapName,
                    source: 'file',
                    isFile: true,
                    rawSource: undefined,
                    dataSource: undefined,
                    watchStatus: undefined,
                    watchError: undefined
                };
                this.store.addFile(snapshot);
                this.postItems();
                return;
            }
            const materialized = await this.materializeImageBytes(item, mode, MAX_PIN_FULL_RES_PIXELS);
            if (!materialized) {
                vscode.window.showWarningMessage(`Failed to snapshot '${item.name}'.`);
                return;
            }
            const suffix = materialized.downsampled ? ' (downsampled)' : '';
            const snapshot: ImageVisualization = {
                id: snapId,
                kind: 'image',
                name: snapName,
                source: 'file',
                width: materialized.width,
                height: materialized.height,
                channels: materialized.channels,
                dtype: materialized.dtype,
                channelOrder: materialized.channelOrder,
                encoding: 'raw',
                pixelData: exactArrayBuffer(materialized.bytes),
                contentFingerprint: item.contentFingerprint ? `${item.contentFingerprint}:snap:${snapNum}` : undefined,
                isFile: false,
                typeInfo: `${item.typeInfo ? item.typeInfo : 'snapshot'}${suffix}`,
                origin: item.origin
            };
            this.store.addFile(snapshot);
            this.postItems();
        }
    }

    private async exportItem(id: string, mode: DisplayMode): Promise<void> {
        const item = this.store.getById(id);
        if (!item || (item.kind !== 'image' && item.kind !== 'pointCloud' && item.kind !== 'plot')) { return; }

        const safeBase = item.name.replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '') || 'export';
        if (isPlotVisualization(item)) {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri?.file ? vscode.Uri.file(`${safeBase}.csv`) : undefined,
                filters: { 'CSV Data': ['csv'] }
            });
            if (!uri) { return; }
            const bytes = encodePlotCsv(item);
            await vscode.workspace.fs.writeFile(uri, bytes);
            vscode.window.showInformationMessage(`Exported plot CSV to ${uri.fsPath}.`);
            return;
        }
        if (isPointCloudVisualization(item)) {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri?.file ? vscode.Uri.file(`${safeBase}.ply`) : undefined,
                filters: { 'PLY Point Cloud': ['ply'] }
            });
            if (!uri) { return; }
            const bytes = encodePly(item);
            await vscode.workspace.fs.writeFile(uri, bytes);
            vscode.window.showInformationMessage(`Exported point cloud to ${uri.fsPath}.`);
            return;
        }

        if (isImageVisualization(item)) {
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri?.file ? vscode.Uri.file(`${safeBase}.png`) : undefined,
                filters: { 'PNG Image': ['png'], 'NumPy Array': ['npy'] }
            });
            if (!uri) { return; }
            const ext = path.extname(uri.fsPath).toLowerCase();

            if (ext === '.png' && item.isFile && item.mimeType === 'image/png' && item.base64Data && !(item.rawSource && mode === 'raw')) {
                await vscode.workspace.fs.writeFile(uri, new Uint8Array(Buffer.from(item.base64Data, 'base64')));
                vscode.window.showInformationMessage(`Exported PNG to ${uri.fsPath}.`);
                return;
            }

            if (item.isFile && !item.rawSource && item.encoding === 'base64') {
                throw new Error('Exporting encoded non-PNG files requires PNG input or RAW source.');
            }

            const pixelCount = (item.rawSource && mode === 'raw' ? item.rawSource.width * item.rawSource.height : item.width * item.height);
            if (pixelCount > MAX_EXPORT_PIXELS) {
                throw new Error(`Image is too large to export directly (${pixelCount.toLocaleString()} pixels; limit is ${MAX_EXPORT_PIXELS.toLocaleString()}).`);
            }
            const materialized = await this.materializeImageBytes(item, mode, MAX_EXPORT_PIXELS);
            if (!materialized) {
                throw new Error(`Failed to read pixel data for exporting '${item.name}'.`);
            }

            let encoded: Uint8Array;
            if (ext === '.npy') {
                const shape = materialized.channels === 1
                    ? [materialized.height, materialized.width]
                    : [materialized.height, materialized.width, materialized.channels];
                encoded = encodeNpy(shape, materialized.dtype, materialized.bytes);
            } else {
                const rgba = imageVisualizationToRgba(materialized, materialized.bytes);
                encoded = encodePng(materialized.width, materialized.height, rgba);
            }
            await vscode.workspace.fs.writeFile(uri, encoded);
            vscode.window.showInformationMessage(`Exported ${ext === '.npy' ? 'NPY' : 'PNG'} to ${uri.fsPath}.`);
        }
    }

    private async exportRenderedPng(id: string, pngBase64: string): Promise<void> {
        const item = this.store.getById(id);
        const rawName = item ? item.name : id;
        const safeBase = rawName.replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '') || 'rendered';
        const trimmed = pngBase64.replace(/^data:image\/png;base64,/i, '').trim();
        if (!trimmed) {
            throw new Error('Rendered PNG payload is empty.');
        }
        const bytes = new Uint8Array(Buffer.from(trimmed, 'base64'));
        if (bytes.byteLength === 0) {
            throw new Error('Rendered PNG payload could not be decoded.');
        }
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri?.file ? vscode.Uri.file(`${safeBase}_rendered.png`) : undefined,
            filters: { 'PNG Image': ['png'] }
        });
        if (!uri) { return; }
        await vscode.workspace.fs.writeFile(uri, bytes);
        vscode.window.showInformationMessage(`Exported rendered PNG to ${uri.fsPath}.`);
    }
}
