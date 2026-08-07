import { ImageVisualization, VisualizationItem, VisualizationSource, WatchStatus, WatchStatusVisualization } from './visualization';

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

    public addFile(item: ImageVisualization): void {
        this.items.set(`file:${item.id}`, { ...item, source: 'file' });
    }

    public upsert(item: VisualizationItem, stableKey?: string): void {
        const key = stableKey ?? this.keyFor(item.source, item.name, item.id);
        if (item.source === 'watch' && item.kind === 'image') {
            this.items.set(key, {
                ...item,
                watchStatus: 'normal',
                watchError: undefined
            });
            return;
        }
        this.items.set(key, item);
    }

    public addWatchExpression(expression: string): void {
        const normalized = expression.trim();
        if (normalized) {
            this.watchExpressions.add(normalized);
            this.watchIdFor(normalized);
        }
    }

    public setWatchStatus(expression: string, status: WatchStatus, error?: string): void {
        const normalized = expression.trim();
        if (!normalized || !this.watchExpressions.has(normalized)) { return; }

        const key = `watch:${normalized}`;
        const current = this.items.get(key);
        if (current?.kind === 'image' && (status === 'normal' || status === 'refreshing')) {
            this.items.set(key, {
                ...current,
                watchStatus: status,
                watchError: error
            });
            return;
        }

        const statusItem: WatchStatusVisualization = {
            id: current?.id ?? this.watchIdFor(normalized),
            kind: 'watchStatus',
            name: normalized,
            source: 'watch',
            watchStatus: status === 'normal' ? 'invalid' : status,
            watchError: error
        };
        this.items.set(key, statusItem);
    }

    public removeById(id: string): void {
        for (const [key, item] of this.items) {
            if (item.id !== id) { continue; }
            this.items.delete(key);
            if (item.source === 'watch') {
                this.watchExpressions.delete(item.name);
                this.watchIds.delete(item.name);
            }
            return;
        }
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
    }

    public clearDebugItems(): void {
        for (const [key, item] of this.items) {
            if (item.source !== 'file') { this.items.delete(key); }
        }
    }

    public getWatchExpressions(): string[] {
        return Array.from(this.watchExpressions);
    }

    public hasWatchExpressions(): boolean {
        return this.watchExpressions.size > 0;
    }

    private keyFor(source: VisualizationSource, name: string, id: string): string {
        return source === 'file' ? `file:${id}` : `${source}:${name}`;
    }

    private watchIdFor(expression: string): string {
        const existing = this.watchIds.get(expression);
        if (existing) { return existing; }
        const id = `watch_${this.watchIdCounter++}`;
        this.watchIds.set(expression, id);
        return id;
    }
}
