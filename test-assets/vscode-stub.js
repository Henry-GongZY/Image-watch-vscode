// Unit tests run in Node, outside the extension host. Stub only the API boundary.
const Module = require('module');
const originalLoad = Module._load;
const vscode = { debug: {}, window: {}, workspace: {} };
Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    return originalLoad.call(this, request, parent, isMain);
};
module.exports = vscode;
