import * as path from 'path';
import * as vscode from 'vscode';
import { isImageVisualization } from './core/visualization';
import { VisualizationStore } from './core/visualizationStore';
import { ImageRegion } from './debug/imageRegion';
import { FileLoaderRegistry } from './files/fileLoaderRegistry';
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
}

export class ImageWatchPanel {
    public static currentPanel: ImageWatchPanel | undefined;

    private readonly store = new VisualizationStore();
    private readonly visualizationService = new VisualizationService();
    private readonly fileLoaders = new FileLoaderRegistry();
    private fileIdCounter = 0;

    private constructor(private readonly panel: vscode.WebviewPanel) {
        this.panel.webview.html = getWebviewHtml();
        this.panel.webview.onDidReceiveMessage(async (message: WebviewMessage) => {
            try {
                await this.handleMessage(message);
            } catch (error) {
                vscode.window.showErrorMessage(`Image Watch: ${String(error)}`);
            }
        });
        this.panel.onDidDispose(() => { ImageWatchPanel.currentPanel = undefined; });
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

    public hasWatchItems(): boolean {
        return this.store.hasWatchExpressions();
    }

    public onDebugStop(): void {
        this.store.clearDebugItems();
        this.postItems();
    }

    public clearImages(): void {
        this.store.clearItems();
        this.postItems();
    }

    public async addFromDebug(): Promise<void> {
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            vscode.window.showWarningMessage('No active debug session.');
            return;
        }

        this.postStatus('Scanning variables...');
        try {
            const items = await this.visualizationService.scan(session);
            for (const item of items) { this.store.upsert(item, `scan:${item.name}`); }
            this.postItems();
            vscode.window.showInformationMessage(
                items.length === 0
                    ? 'No supported visualizations found. Try adding a watch expression.'
                    : `Found ${items.length} visualization(s).`
            );
        } catch (error) {
            this.showDebugError(error);
        } finally {
            this.postStatus('');
        }
    }

    public async refreshWatchList(): Promise<void> {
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

        this.postStatus('Refreshing...');
        try {
            for (const expression of expressions) {
                this.store.setWatchStatus(expression, 'refreshing');
            }
            this.postItems();

            for (const expression of expressions) {
                try {
                    const item = await this.visualizationService.extractExpression(expression, session);
                    if (!item) {
                        this.store.setWatchStatus(
                            expression,
                            'invalid',
                            'Expression did not resolve to a supported image.'
                        );
                    } else {
                        this.store.upsert(item, `watch:${expression}`);
                    }
                } catch (error) {
                    this.store.setWatchStatus(expression, 'error', this.errorMessage(error));
                }
                this.postItems();
            }
        } finally {
            this.postStatus('');
        }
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
                    this.store.removeById(message.id);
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
        const session = vscode.debug.activeDebugSession;
        if (!requestId || !image || !isImageVisualization(image) || image.encoding !== 'dap' || !session || !region) {
            this.postImageRegionError(requestId, imageId, 'Image data is no longer available.');
            return;
        }
        const stepX = region.stepX ?? 1;
        const stepY = region.stepY ?? 1;
        const lastX = region.x + (region.width - 1) * stepX;
        const lastY = region.y + (region.height - 1) * stepY;
        if (region.width * region.height > 1_048_576 || !Number.isSafeInteger(lastX) || !Number.isSafeInteger(lastY) ||
            lastX >= image.width || lastY >= image.height) {
            this.postImageRegionError(requestId, imageId, 'Requested image region is outside the valid preview area.');
            return;
        }

        try {
            const bytes = await this.visualizationService.readImageRegion(image, session, region);
            if (!bytes) {
                this.postImageRegionError(requestId, imageId, 'Failed to read the visible image region.');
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
                base64Data: Buffer.from(bytes).toString('base64')
            });
        } catch (error) {
            this.postImageRegionError(requestId, imageId, this.errorMessage(error));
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
        if (!requestId) { return; }
        this.panel.webview.postMessage({ type: 'imageRegionError', requestId, imageId, message });
    }

    private async addToWatchList(expression: string): Promise<void> {
        const normalized = expression.trim();
        if (!normalized) { return; }
        this.store.addWatchExpression(normalized);

        const session = vscode.debug.activeDebugSession;
        if (!session) {
            this.store.setWatchStatus(normalized, 'error', 'No active debug session.');
            this.postItems();
            return;
        }
        this.store.setWatchStatus(normalized, 'refreshing');
        this.postItems();
        this.postStatus(`Fetching ${normalized}...`);
        try {
            const item = await this.visualizationService.extractExpression(normalized, session);
            if (item) {
                this.store.upsert(item, `watch:${normalized}`);
            } else {
                this.store.setWatchStatus(
                    normalized,
                    'invalid',
                    'Expression did not resolve to a supported image.'
                );
            }
            this.postItems();
        } catch (error) {
            this.store.setWatchStatus(normalized, 'error', this.errorMessage(error));
            this.postItems();
            this.showDebugError(error);
        } finally {
            this.postStatus('');
        }
    }

    private async loadImageFromFile(): Promise<void> {
        const uris = await vscode.window.showOpenDialog({
            canSelectMany: true,
            filters: { 'Images and camera RAW files': this.fileLoaders.extensions() }
        });
        if (!uris?.length) { return; }

        for (const uri of uris) {
            try {
                const buffer = await vscode.workspace.fs.readFile(uri);
                const extension = path.extname(uri.fsPath).toLowerCase().slice(1);
                const name = path.basename(uri.fsPath);
                const item = await this.fileLoaders.load({
                    id: `file_${this.fileIdCounter++}`,
                    name,
                    extension,
                    bytes: buffer
                });
                this.store.addFile(item);
            } catch (error) {
                vscode.window.showErrorMessage(`Failed to load ${uri.fsPath}: ${String(error)}`);
            }
        }
        this.postItems();
    }

    private postItems(): void {
        this.panel.webview.postMessage({ type: 'updateImages', images: this.store.list() });
    }

    private postStatus(message: string): void {
        this.panel.webview.postMessage({ type: 'status', message });
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }

    private showDebugError(error: unknown): void {
        if (error instanceof NoActiveFrameError) {
            vscode.window.showWarningMessage(error.message);
        } else if (error instanceof UnsupportedDebugSessionError) {
            vscode.window.showInformationMessage(error.message);
        } else {
            vscode.window.showErrorMessage(`Image Watch: ${String(error)}`);
        }
    }
}
