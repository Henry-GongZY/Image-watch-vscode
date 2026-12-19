// Unit tests run in Node, outside the extension host. Stub only the API boundary.
const Module = require('module');
const originalLoad = Module._load;
class EventEmitter {
    constructor() { this.event = () => ({ dispose() {} }); }
    fire() {}
    dispose() {}
}
class TreeItem {
    constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
    }
}
class ThemeIcon {
    constructor(id) { this.id = id; }
}
const vscode = {
    debug: {},
    window: {
        showInformationMessage() {},
        showWarningMessage() {},
        showErrorMessage() {}
    },
    workspace: {},
    EventEmitter,
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon
};
Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    return originalLoad.call(this, request, parent, isMain);
};
module.exports = vscode;
