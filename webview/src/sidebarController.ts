import type { ImageVisualization, VisualizationItem } from '../../src/core/visualization';
import type { DisplayMode, WebviewToExtensionMessage } from '../../src/shared/webviewProtocol';

export const WATCH_OPERATOR_SUGGESTIONS: readonly string[] = [
    '@mem(ptr, float32, 1, width, height)',
    '@diff(a, b)',
    '@absdiff(a, b)',
    '@band(img, 0)',
    '@norm(img)',
    '@clamp(img, 0, 255)',
    '@thresh(img, 128)',
    '@flip(img, h)',
    '@rot90(img)',
    '@rot180(img)',
    '@rot270(img)',
    '@crop(img, x, y, w, h)',
    '@overlay(img, mask, 0.5)',
    '@slice(tensor, 0)',
    '@grid(tensor, 4, 16)',
    '@pc(points)'
];

export interface SidebarControllerDeps {
    sidebarFilter: HTMLInputElement;
    imgList: HTMLDivElement;
    watchInp: HTMLInputElement;
    watchSuggestions: HTMLDataListElement;
    watchAddBtn: HTMLButtonElement;
    getItems: () => VisualizationItem[];
    getSelectedId: () => string | null;
    getCurrentTab: () => 'locals' | 'watch';
    getEffectiveMeta: (item: ImageVisualization) => { width: number; height: number };
    getDisplayMode: (item: ImageVisualization) => DisplayMode;
    createThumbElement: (
        item: VisualizationItem,
        registerThumb: (id: string, canvas: HTMLCanvasElement) => void
    ) => HTMLDivElement;
    onSelectItem: (id: string) => void;
    onPostMessage: (message: WebviewToExtensionMessage) => void;
}

export function createSidebarController(deps: SidebarControllerDeps) {
    const {
        sidebarFilter,
        imgList,
        watchInp,
        watchSuggestions,
        watchAddBtn
    } = deps;

    let filterText = '';
    const watchHistory: string[] = [];
    let watchHistoryIdx = -1;
    let watchDraft = '';
    let editingWatchId: string | null = null;
    let draggedItemId: string | null = null;
    const thumbCanvases = new Map<string, HTMLCanvasElement>();

    function refreshWatchSuggestions(): void {
        const seen = new Set<string>();
        const options: string[] = [];
        for (const tpl of WATCH_OPERATOR_SUGGESTIONS) {
            seen.add(tpl);
            options.push(tpl);
        }
        for (const item of deps.getItems()) {
            if (item.source === 'scan' && item.name && !seen.has(item.name)) {
                seen.add(item.name);
                options.push(item.name);
            }
        }
        watchSuggestions.innerHTML = '';
        for (const value of options) {
            const opt = document.createElement('option');
            opt.value = value;
            watchSuggestions.appendChild(opt);
        }
    }

    function visibleItems(): VisualizationItem[] {
        const currentTab = deps.getCurrentTab();
        const query = filterText.trim().toLowerCase();
        return deps.getItems().filter(item => {
            if (currentTab === 'watch') {
                if (item.source !== 'watch') { return false; }
            } else {
                if (item.source === 'watch') { return false; }
            }
            if (!query) { return true; }
            return item.name.toLowerCase().includes(query) ||
                (item.typeInfo ?? '').toLowerCase().includes(query);
        });
    }

    function buildListItem(item: VisualizationItem): HTMLDivElement {
        const row = document.createElement('div');
        row.className = 'list-item';
        row.dataset.id = item.id;
        row.setAttribute('draggable', 'true');
        if (item.id === deps.getSelectedId()) { row.classList.add('selected'); }
        if (item.watchStatus === 'refreshing') { row.classList.add('watch-refreshing'); }
        else if (item.watchStatus === 'invalid') { row.classList.add('watch-invalid'); }
        else if (item.watchStatus === 'error') { row.classList.add('watch-error'); }

        // children[0]: drag handle
        const handle = document.createElement('div');
        handle.className = 'drag-handle';
        row.appendChild(handle);

        // children[1]: thumbnail wrap
        const tw = deps.createThumbElement(item, (id, canvas) => {
            thumbCanvases.set(id, canvas);
        });
        row.appendChild(tw);

        // children[2]: info (contract: test-webview.js checks firstItem.children[2] for #dims_<id>)
        const info = document.createElement('div');
        info.className = 'item-info';

        if (item.source === 'watch' && editingWatchId === item.id) {
            const editInp = document.createElement('input');
            editInp.className = 'watch-edit-inp';
            editInp.type = 'text';
            editInp.value = item.name;
            let finished = false;
            const finish = (commit: boolean) => {
                if (finished) { return; }
                finished = true;
                const nextExpr = editInp.value.trim();
                editingWatchId = null;
                if (commit && nextExpr && nextExpr !== item.name) {
                    deps.onPostMessage({
                        type: 'renameWatchExpression',
                        oldExpression: item.name,
                        newExpression: nextExpr
                    });
                }
                renderList();
            };
            editInp.addEventListener('click', e => e.stopPropagation());
            editInp.addEventListener('keydown', e => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                    e.preventDefault();
                    finish(true);
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    finish(false);
                }
            });
            editInp.addEventListener('blur', () => finish(false));
            info.appendChild(editInp);
            if (typeof editInp.focus === 'function') {
                requestAnimationFrame(() => editInp.focus());
            }
        } else {
            const nameEl = document.createElement('div');
            nameEl.className = 'item-name';
            nameEl.textContent = item.name;
            nameEl.title = item.name;
            info.appendChild(nameEl);
        }

        const dimsEl = document.createElement('div');
        dimsEl.className = 'item-meta';
        dimsEl.id = `dims_${item.id}`;
        if (item.kind === 'pointCloud') {
            const total = item.totalPointCount && item.totalPointCount > item.pointCount
                ? `${item.pointCount.toLocaleString()}/${item.totalPointCount.toLocaleString()}`
                : item.pointCount.toLocaleString();
            dimsEl.textContent = `${total} pts`;
        } else if (item.kind === 'plot') {
            const total = item.totalPointCount && item.totalPointCount > item.pointCount
                ? `${item.pointCount.toLocaleString()}/${item.totalPointCount.toLocaleString()}`
                : item.pointCount.toLocaleString();
            dimsEl.textContent = `${total} pts (${item.plotMode === 'scatter' ? '2D' : '1D'})`;
        } else if (item.kind === 'image') {
            const meta = deps.getEffectiveMeta(item);
            dimsEl.textContent = meta.width > 0 && meta.height > 0 ? `${meta.width} x ${meta.height}` : 'loading...';
        } else {
            dimsEl.textContent = item.watchStatus;
        }
        info.appendChild(dimsEl);

        const extraText = item.watchError || item.typeInfo;
        if (extraText) {
            const metaEl = document.createElement('div');
            metaEl.className = 'item-meta';
            metaEl.textContent = extraText;
            metaEl.title = extraText;
            info.appendChild(metaEl);
        }
        row.appendChild(info);

        // children[3]: item actions (E edit on watch, P pin on image/pointCloud/plot, × remove)
        const actions = document.createElement('div');
        actions.className = 'item-actions';

        if (item.source === 'watch') {
            const editBtn = document.createElement('button');
            editBtn.className = 'item-act';
            editBtn.type = 'button';
            editBtn.textContent = 'E';
            editBtn.title = 'Edit watch expression';
            editBtn.addEventListener('click', e => {
                e.stopPropagation();
                editingWatchId = item.id;
                renderList();
            });
            actions.appendChild(editBtn);
        }

        if (item.kind === 'image' || item.kind === 'pointCloud' || item.kind === 'plot') {
            const pinBtn = document.createElement('button');
            pinBtn.className = 'item-act';
            pinBtn.type = 'button';
            pinBtn.textContent = 'P';
            pinBtn.title = 'Pin frozen snapshot';
            pinBtn.addEventListener('click', e => {
                e.stopPropagation();
                const mode = item.kind === 'image' ? deps.getDisplayMode(item) : undefined;
                deps.onPostMessage({ type: 'pinItem', id: item.id, mode });
            });
            actions.appendChild(pinBtn);
        }

        const delBtn = document.createElement('button');
        delBtn.className = 'item-del';
        delBtn.type = 'button';
        delBtn.textContent = '×';
        delBtn.title = 'Remove item';
        delBtn.addEventListener('click', e => {
            e.stopPropagation();
            deps.onPostMessage({ type: 'removeImage', id: item.id });
        });
        actions.appendChild(delBtn);
        row.appendChild(actions);

        row.addEventListener('click', () => {
            if (editingWatchId === item.id) { return; }
            deps.onSelectItem(item.id);
        });

        row.addEventListener('dragstart', e => {
            draggedItemId = item.id;
            row.classList.add('dragging');
            e.dataTransfer?.setData('text/plain', item.id);
        });
        row.addEventListener('dragover', e => {
            if (!draggedItemId || draggedItemId === item.id) { return; }
            e.preventDefault();
            const rect = row.getBoundingClientRect();
            const before = e.clientY < rect.top + rect.height / 2;
            row.classList.toggle('drop-before', before);
            row.classList.toggle('drop-after', !before);
        });
        row.addEventListener('dragleave', () => {
            row.classList.remove('drop-before', 'drop-after');
        });
        row.addEventListener('drop', e => {
            row.classList.remove('drop-before', 'drop-after');
            if (!draggedItemId || draggedItemId === item.id) { return; }
            e.preventDefault();
            e.stopPropagation();
            const rect = row.getBoundingClientRect();
            const before = e.clientY < rect.top + rect.height / 2;
            const orderedIds = deps.getItems().map(entry => entry.id).filter(id => id !== draggedItemId);
            const targetIndex = orderedIds.indexOf(item.id);
            if (targetIndex >= 0) {
                orderedIds.splice(before ? targetIndex : targetIndex + 1, 0, draggedItemId);
                deps.onPostMessage({ type: 'reorderVisualizations', orderedIds });
            }
            draggedItemId = null;
        });
        row.addEventListener('dragend', () => {
            draggedItemId = null;
            row.classList.remove('dragging', 'drop-before', 'drop-after');
        });

        return row;
    }

    function renderList(): void {
        imgList.innerHTML = '';
        thumbCanvases.clear();
        const list = visibleItems();
        if (list.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'list-empty';
            empty.textContent = deps.getCurrentTab() === 'watch'
                ? 'No watch expressions yet. Add one above.'
                : 'No images yet. Load a file, drop one, or click Scan.';
            imgList.appendChild(empty);
            return;
        }
        for (const item of list) {
            imgList.appendChild(buildListItem(item));
        }
    }

    function addWatchFromInput(): void {
        const expr = watchInp.value.trim();
        if (!expr) { return; }
        if (watchHistory[watchHistory.length - 1] !== expr) {
            watchHistory.push(expr);
        }
        watchHistoryIdx = -1;
        watchDraft = '';
        watchInp.value = '';
        deps.onPostMessage({ type: 'addWatchExpression', expression: expr });
    }

    function cancelEditing(): boolean {
        if (editingWatchId === null) { return false; }
        editingWatchId = null;
        renderList();
        return true;
    }

    watchAddBtn.addEventListener('click', () => addWatchFromInput());
    watchInp.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            addWatchFromInput();
        } else if (event.key === 'ArrowUp') {
            if (watchHistory.length === 0) { return; }
            event.preventDefault();
            if (watchHistoryIdx === -1) {
                watchDraft = watchInp.value;
                watchHistoryIdx = watchHistory.length - 1;
            } else if (watchHistoryIdx > 0) {
                watchHistoryIdx--;
            }
            watchInp.value = watchHistory[watchHistoryIdx];
        } else if (event.key === 'ArrowDown') {
            if (watchHistoryIdx === -1) { return; }
            event.preventDefault();
            if (watchHistoryIdx < watchHistory.length - 1) {
                watchHistoryIdx++;
                watchInp.value = watchHistory[watchHistoryIdx];
            } else {
                watchHistoryIdx = -1;
                watchInp.value = watchDraft;
            }
        }
    });

    sidebarFilter.addEventListener('input', () => {
        filterText = sidebarFilter.value;
        renderList();
    });

    return {
        refreshWatchSuggestions,
        visibleItems,
        renderList,
        addWatchFromInput,
        cancelEditing,
        getThumbCanvas: (id: string) => thumbCanvases.get(id),
        getDraggedItemId: () => draggedItemId
    };
}
