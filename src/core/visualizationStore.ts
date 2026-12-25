import {
    ImageVisualization,
    isImageVisualization,
    isPlotVisualization,
    isPointCloudVisualization,
    PlotVisualization,
    PointCloudVisualization,
    VisualizationItem,
    VisualizationSource,
    WatchStatus,
    WatchStatusVisualization
} from './visualization';

export class VisualizationStore {
    private readonly items = new Map<string, VisualizationItem>();
    private readonly watchExpressions = new Set<string>();
    private readonly watchIds = new Map<string, string>();
    private watchIdCounter = 0;

    public list(): VisualizationItem[] {
        return Array.from(this.items.values());
    }

    public getById(id: string): VisualizationItem | undefined {
        return this.list().find(item => item.id === id);
    }

    public addFile(item: ImageVisualization | PointCloudVisualization | PlotVisualization): void {
        this.items.set(`file:${item.id}`, { ...item, source: 'file' });
    }

    public contentFingerprints(source: VisualizationSource): ReadonlyMap<string, string> {
        const fingerprints = new Map<string, string>();
        for (const item of this.items.values()) {
            if (item.source === source &&
                (isImageVisualization(item) || isPointCloudVisualization(item) || isPlotVisualization(item)) &&
                item.contentFingerprint) {
                fingerprints.set(item.name, item.contentFingerprint);
            }
        }
        return fingerprints;
    }

    public reconcileSource(source: VisualizationSource, incoming: readonly VisualizationItem[]): boolean {
        const names = new Set(incoming.filter(item => item.source === source).map(item => item.name));
        let changed = false;
        for (const [key, item] of this.items) {
            if (item.source === source && !names.has(item.name)) {
                this.items.delete(key);
                changed = true;
            }
        }
        for (const item of incoming) {
            if (item.source !== source) { continue; }
            changed = this.reconcileItem(this.keyFor(source, item.name, item.id), item) || changed;
        }
        return changed;
    }

    public reconcileItem(stableKey: string, incoming: VisualizationItem): boolean {
        const normalized = this.normalizeIncoming(incoming);
        const existing = this.items.get(stableKey);
        if (!existing) {
            this.items.set(stableKey, normalized);
            return true;
        }

        const changed = !this.sameVisibleContent(existing, normalized);
        this.items.set(stableKey, this.retainStableDebugItem(existing, normalized));
        return changed;
    }

    public upsert(item: VisualizationItem, stableKey?: string): void {
        const key = stableKey ?? this.keyFor(item.source, item.name, item.id);
        this.items.set(key, this.normalizeIncoming(item));
    }

    public addWatchExpression(expression: string): void {
        const normalized = expression.trim();
        if (normalized) {
            this.watchExpressions.add(normalized);
            this.watchIdFor(normalized);
        }
    }

    public renameWatchExpression(oldExpression: string, newExpression: string): boolean {
        const oldNorm = oldExpression.trim();
        const newNorm = newExpression.trim();
        if (!oldNorm || !newNorm || oldNorm === newNorm || !this.watchExpressions.has(oldNorm)) {
            return false;
        }
        if (this.watchExpressions.has(newNorm)) {
            return false;
        }

        const nextWatches = new Set<string>();
        for (const expr of this.watchExpressions) {
            nextWatches.add(expr === oldNorm ? newNorm : expr);
        }
        this.watchExpressions.clear();
        for (const expr of nextWatches) {
            this.watchExpressions.add(expr);
        }

        const existingId = this.watchIds.get(oldNorm) ?? this.watchIdFor(oldNorm);
        this.watchIds.delete(oldNorm);
        this.watchIds.set(newNorm, existingId);

        const oldKey = `watch:${oldNorm}`;
        const newKey = `watch:${newNorm}`;
        const nextItems = new Map<string, VisualizationItem>();
        for (const [key, item] of this.items) {
            if (key === oldKey) {
                nextItems.set(newKey, { ...item, id: existingId, name: newNorm });
            } else {
                nextItems.set(key, item);
            }
        }
        this.items.clear();
        for (const [key, item] of nextItems) {
            this.items.set(key, item);
        }
        return true;
    }

    public setWatchStatus(expression: string, status: WatchStatus, error?: string): boolean {
        const normalized = expression.trim();
        if (!normalized || !this.watchExpressions.has(normalized)) { return false; }

        const key = `watch:${normalized}`;
        const current = this.items.get(key);
        if ((current?.kind === 'image' || current?.kind === 'pointCloud' || current?.kind === 'plot') &&
            (status === 'normal' || status === 'refreshing')) {
            const changed = current.watchStatus !== status || current.watchError !== error;
            this.items.set(key, {
                ...current,
                watchStatus: status,
                watchError: error
            });
            return changed;
        }

        const statusItem: WatchStatusVisualization = {
            id: current?.id ?? this.watchIdFor(normalized),
            kind: 'watchStatus',
            name: normalized,
            source: 'watch',
            watchStatus: status === 'normal' ? 'invalid' : status,
            watchError: error
        };
        const changed = !current || current.kind !== statusItem.kind ||
            current.watchStatus !== statusItem.watchStatus || current.watchError !== statusItem.watchError;
        this.items.set(key, statusItem);
        return changed;
    }

    public removeById(id: string): VisualizationItem | undefined {
        for (const [key, item] of this.items) {
            if (item.id !== id) { continue; }
            this.items.delete(key);
            if (item.source === 'watch') {
                this.watchExpressions.delete(item.name);
                this.watchIds.delete(item.name);
            }
            return item;
        }
        return undefined;
    }

    public reorder(orderedIds: readonly string[]): void {
        const entries = Array.from(this.items.entries());
        const entriesById = new Map(entries.map(entry => [entry[1].id, entry] as const));
        const seen = new Set<string>();
        const orderedEntries: [string, VisualizationItem][] = [];

        for (const id of orderedIds) {
            if (seen.has(id)) { continue; }
            const entry = entriesById.get(id);
            if (!entry) { continue; }
            seen.add(id);
            orderedEntries.push(entry);
        }
        if (orderedEntries.length < 2) { return; }

        let nextOrderedIndex = 0;
        const reordered = entries.map(entry =>
            seen.has(entry[1].id) ? orderedEntries[nextOrderedIndex++] : entry
        );
        this.items.clear();
        for (const [key, item] of reordered) { this.items.set(key, item); }
    }

    public clearItems(): void {
        this.items.clear();
        this.watchExpressions.clear();
        this.watchIds.clear();
    }

    public clearDebugItems(): boolean {
        let changed = false;
        for (const [key, item] of this.items) {
            if (item.source !== 'file') {
                this.items.delete(key);
                changed = true;
            }
        }
        return changed;
    }

    public getWatchExpressions(): string[] {
        return Array.from(this.watchExpressions);
    }

    public hasWatchExpressions(): boolean {
        return this.watchExpressions.size > 0;
    }

    private normalizeIncoming(item: VisualizationItem): VisualizationItem {
        if (item.source === 'watch' && (item.kind === 'image' || item.kind === 'pointCloud' || item.kind === 'plot')) {
            return {
                ...item,
                watchStatus: 'normal',
                watchError: undefined
            };
        }
        return item;
    }

    private keyFor(source: VisualizationSource, name: string, id: string): string {
        return source === 'file' ? `file:${id}` : `${source}:${name}`;
    }

    private sameVisibleContent(current: VisualizationItem, incoming: VisualizationItem): boolean {
        if (current.kind !== incoming.kind || current.name !== incoming.name ||
            current.source !== incoming.source || current.typeInfo !== incoming.typeInfo ||
            current.watchStatus !== incoming.watchStatus || current.watchError !== incoming.watchError) {
            return false;
        }
        if (isPlotVisualization(current) && isPlotVisualization(incoming)) {
            return current.plotMode === incoming.plotMode &&
                current.pointCount === incoming.pointCount &&
                current.totalPointCount === incoming.totalPointCount &&
                Boolean(current.contentFingerprint && incoming.contentFingerprint &&
                    current.contentFingerprint === incoming.contentFingerprint);
        }
        if (isPointCloudVisualization(current) && isPointCloudVisualization(incoming)) {
            return current.pointCount === incoming.pointCount &&
                current.totalPointCount === incoming.totalPointCount &&
                Boolean(current.colors) === Boolean(incoming.colors) &&
                Boolean(current.intensity) === Boolean(incoming.intensity) &&
                Boolean(current.contentFingerprint && incoming.contentFingerprint &&
                    current.contentFingerprint === incoming.contentFingerprint);
        }
        if (!isImageVisualization(current) || !isImageVisualization(incoming)) {
            return JSON.stringify(current) === JSON.stringify(incoming);
        }
        return current.width === incoming.width && current.height === incoming.height &&
            current.channels === incoming.channels && current.dtype === incoming.dtype &&
            current.channelOrder === incoming.channelOrder &&
            Boolean(current.contentFingerprint && incoming.contentFingerprint &&
                current.contentFingerprint === incoming.contentFingerprint);
    }

    private retainStableDebugItem(current: VisualizationItem, incoming: VisualizationItem): VisualizationItem {
        if (!isImageVisualization(current) || !isImageVisualization(incoming)) {
            return { ...incoming, id: current.id };
        }
        if (this.sameVisibleContent(current, incoming) && (current.encoding === 'base64' || current.encoding === 'raw') &&
            incoming.encoding === 'dap' && !incoming.base64Data) {
            return {
                ...incoming,
                id: current.id,
                encoding: current.encoding,
                base64Data: current.base64Data,
                pixelData: current.pixelData,
                dataSource: incoming.dataSource
            };
        }
        return { ...incoming, id: current.id };
    }

    private watchIdFor(expression: string): string {
        const existing = this.watchIds.get(expression);
        if (existing) { return existing; }
        const id = `watch_${this.watchIdCounter++}`;
        this.watchIds.set(expression, id);
        return id;
    }
}
