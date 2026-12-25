const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getWebviewHtml } = require('../out/webviewTemplate');

const strictHtml = getWebviewHtml({
    scriptUri: 'https://example.vscode-cdn.net/media/webview.js',
    styleUri: 'https://example.vscode-cdn.net/media/webview.css',
    cspSource: 'https://example.vscode-cdn.net',
    nonce: 'test-nonce-1234'
});

console.log('\n[Webview] strict nonce CSP and modular bundle');
assert(strictHtml.includes("default-src 'none'"), 'CSP must restrict default-src to none');
assert(strictHtml.includes("script-src 'nonce-test-nonce-1234'"), 'CSP must use script nonce');
assert(!strictHtml.includes("'unsafe-inline'"), 'CSP must not permit unsafe-inline');
assert(strictHtml.includes('<script nonce="test-nonce-1234" src="https://example.vscode-cdn.net/media/webview.js"></script>'),
    'HTML shell must load external bundled script with nonce');
assert(!/\son(?:click|keydown|input|change)=/i.test(strictHtml), 'HTML shell must contain zero inline event handlers');
for (const removed of ['compareBar', 'compareCv', 'btnCompare', 'ctxCompare']) {
    assert(!strictHtml.includes(removed), `Deferred Compare Mode element '${removed}' must not exist in template`);
}
console.log('  PASS: thin HTML shell enforces strict nonce CSP with zero inline handlers or Compare Mode markup');

const bundlePath = path.join(__dirname, '..', 'media', 'webview.js');
const script = fs.readFileSync(bundlePath, 'utf8');
new Function(script);
console.log('  PASS: bundled media/webview.js parses successfully');

function createMockElement(tag, id = '') {
    const listeners = new Map();
    const classes = new Set();
    const attrs = new Map();
    const children = [];
    const mockCtx = {
        setTransform() {},
        clearRect() {},
        fillRect() {},
        strokeRect() {},
        beginPath() {},
        rect() {},
        clip() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        stroke() {},
        fill() {},
        arc() {},
        save() {},
        restore() {},
        translate() {},
        scale() {},
        setLineDash() {},
        fillText() {},
        measureText: text => ({ width: String(text).length * 7 }),
        drawImage() {},
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData() {}
    };
    const el = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        hidden: false,
        style: { display: '' },
        dataset: {},
        textContent: '',
        value: '',
        title: '',
        width: 0,
        height: 0,
        clientWidth: 800,
        clientHeight: 600,
        offsetWidth: 260,
        children,
        get innerHTML() { return ''; },
        set innerHTML(val) { if (val === '') { children.length = 0; } },
        classList: {
            add: (...names) => names.forEach(n => classes.add(n)),
            remove: (...names) => names.forEach(n => classes.delete(n)),
            toggle: (name, force) => {
                const on = force === undefined ? !classes.has(name) : !!force;
                if (on) { classes.add(name); } else { classes.delete(name); }
                return on;
            },
            contains: name => classes.has(name)
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.get(k),
        appendChild(child) { children.push(child); return child; },
        contains: () => false,
        focus() {},
        click() { return el.dispatch('click'); },
        querySelector: () => createMockElement('span'),
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
        getContext: () => mockCtx,
        toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
        addEventListener(type, fn) {
            if (!listeners.has(type)) { listeners.set(type, []); }
            listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
            const ev = {
                type,
                clientX: 100,
                clientY: 100,
                button: 0,
                target: el,
                defaultPrevented: false,
                propagationStopped: false,
                preventDefault() { this.defaultPrevented = true; },
                stopPropagation() { this.propagationStopped = true; },
                ...event
            };
            for (const fn of listeners.get(type) ?? []) { fn(ev); }
            return ev;
        }
    };
    return el;
}

function findById(root, targetId) {
    if (root.id === targetId) { return root; }
    for (const child of root.children ?? []) {
        const found = findById(child, targetId);
        if (found) { return found; }
    }
    return null;
}

function bootWebviewHarness(initialState = undefined) {
    const posted = [];
    let persistedState = initialState;
    const windowListeners = new Map();
    const elements = new Map();
    const ids = [
        'sidebar', 'sidebarFilter', 'imgList', 'previewPane', 'previewEmpty',
        'imgToolsBar', 'imgChannelMode', 'imgColormap',
        'imgRangeMode', 'imgRangeMin', 'imgRangeMax', 'imgToneCurve', 'imgGamma',
        'btnAutoContrast', 'btnClipHighlight', 'btnNanHighlight', 'btnHistogram',
        'imgOrderOverride', 'imgValueFmt', 'imgMeasureTool',
        'btnResetDisplay', 'btnActualSize', 'btnFit', 'btnPin', 'btnCopyImage', 'btnExport',
        'measureOverlayCv', 'roiStatsBox', 'roiStatsTitle', 'roiStatsBody', 'roiCopyBtn', 'profileCv',
        'canvasWrap', 'previewCv', 'viewportCv',
        'pcCv', 'pcOverlayCv', 'pcControls', 'pcColorMode', 'pcPointSize', 'pcViewXY', 'pcViewXZ', 'pcViewYZ', 'pcGridBtn', 'pcOrthoBtn', 'pcBboxBtn', 'pcRulerBtn', 'pcResetBtn', 'pcPinBtn', 'pcExportBtn',
        'plotCv', 'plotControls', 'plotStyleBtn', 'plotResetBtn', 'plotPinBtn', 'plotExportBtn',
        'pixelOverlayCv', 'zoomLbl', 'pixelBar',
        'statusTxt', 'tooltip', 'contextMenu', 'ctxLinkView', 'ctxHistogram',
        'ctxHeatmap', 'ctxPin', 'ctxCopyImage', 'ctxExportRendered', 'ctxExport',
        'rawModeSwitch', 'modeSrgb', 'modeRaw', 'histPanel',
        'histCv', 'histTotal', 'histReadout', 'histLinear', 'histLog',
        'resizeHandle', 'watchInp', 'watchSuggestions', 'watchAddBtn', 'btnLoad', 'btnScan', 'btnRefresh',
        'btnClear', 'tabLocals', 'tabWatch', 'watchInputArea'
    ];
    for (const id of ids) { elements.set(id, createMockElement('div', id)); }
    for (const hiddenId of ['imgRangeMin', 'imgRangeMax', 'imgGamma', 'histPanel', 'rawModeSwitch', 'pcOverlayCv', 'pcControls', 'plotCv', 'plotControls', 'imgToolsBar', 'measureOverlayCv', 'roiStatsBox', 'profileCv', 'watchInputArea', 'ctxHistogram', 'ctxHeatmap']) {
        elements.get(hiddenId).style.display = 'none';
        elements.get(hiddenId).hidden = true;
    }

    const mockWindow = {
        devicePixelRatio: 1,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) { windowListeners.set(type, []); }
            windowListeners.get(type).push(fn);
        },
        dispatch(type, event) {
            for (const fn of windowListeners.get(type) ?? []) { fn(event); }
        }
    };
    const mockDocument = {
        documentElement: {},
        getElementById: id => elements.get(id) ?? findById(elements.get('imgList'), id),
        createElement: tag => createMockElement(tag)
    };
    class MockFileReader {
        readAsArrayBuffer(file) {
            this.result = file.bytes;
            if (typeof this.onload === 'function') { this.onload(); }
        }
    }
    const saved = {
        window: global.window,
        document: global.document,
        acquireVsCodeApi: global.acquireVsCodeApi,
        getComputedStyle: global.getComputedStyle,
        requestAnimationFrame: global.requestAnimationFrame,
        cancelAnimationFrame: global.cancelAnimationFrame,
        atob: global.atob,
        FileReader: global.FileReader
    };
    global.window = mockWindow;
    global.document = mockDocument;
    global.acquireVsCodeApi = () => ({
        postMessage: msg => posted.push(msg),
        getState: () => persistedState,
        setState: state => { persistedState = state; }
    });
    global.getComputedStyle = () => ({ getPropertyValue: () => '' });
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    global.atob = b64 => Buffer.from(b64, 'base64').toString('binary');
    global.FileReader = MockFileReader;

    try {
        new Function(script)();
    } catch (error) {
        Object.assign(global, saved);
        throw error;
    }

    return {
        elements,
        posted,
        getPersistedState: () => persistedState,
        sendMessage: data => mockWindow.dispatch('message', { data }),
        dispatchWindow: (type, event = {}) => mockWindow.dispatch(type, event),
        cleanup: () => Object.assign(global, saved)
    };
}

const harness = bootWebviewHarness();
try {
    const dngImage = {
        id: 'file_0',
        kind: 'image',
        name: 'sample.dng',
        width: 2,
        height: 2,
        channels: 3,
        dtype: 'uint16',
        channelOrder: 'rgb',
        encoding: 'base64',
        base64Data: Buffer.alloc(2 * 2 * 3 * 2, 128).toString('base64'),
        isFile: false,
        source: 'file',
        rawSource: {
            kind: 'file',
            width: 4000,
            height: 3000,
            channels: 1,
            dtype: 'uint16',
            channelOrder: 'gray'
        }
    };
    const dngPeerRaw = {
        id: 'file_1',
        kind: 'image',
        name: 'peer_raw.npy',
        width: 4000,
        height: 3000,
        channels: 1,
        dtype: 'uint16',
        channelOrder: 'gray',
        encoding: 'dap',
        isFile: false,
        source: 'scan'
    };

    harness.sendMessage({ type: 'updateImages', images: [dngImage, dngPeerRaw] });

    // In sRGB mode (3 channels), single-channel Histogram & Heatmap menu items stay hidden.
    harness.elements.get('previewPane').dispatch('contextmenu');
    assert.equal(harness.elements.get('ctxHistogram').style.display, 'none');
    assert.equal(harness.elements.get('ctxHeatmap').style.display, 'none');

    // Switch to RAW mode (1 channel, 4000x3000).
    harness.elements.get('modeRaw').dispatch('click');
    const rawRequest = harness.posted.find(msg => msg.type === 'readImageRegion' && msg.mode === 'raw');
    assert(rawRequest, 'switching to RAW mode should request RAW overview region');

    // Context menu in RAW mode must expose Histogram & Heatmap for single-channel RAW sensor data.
    harness.elements.get('previewPane').dispatch('contextmenu');
    assert.equal(harness.elements.get('ctxHistogram').style.display, 'flex');
    assert.equal(harness.elements.get('ctxHeatmap').style.display, 'flex');

    // Enabling Histogram and delivering the RAW overview must render and show histPanel.
    harness.elements.get('ctxHistogram').dispatch('click');
    const rawOverviewBytes = new Uint8Array(rawRequest.width * rawRequest.height * 2);
    rawOverviewBytes.fill(0x80);
    harness.sendMessage({
        type: 'imageRegion',
        requestId: rawRequest.requestId,
        imageId: dngImage.id,
        width: rawRequest.width,
        height: rawRequest.height,
        pixelData: rawOverviewBytes.buffer
    });
    assert.equal(harness.elements.get('histPanel').style.display, 'block');
    assert.equal(harness.elements.get('histPanel').hidden, false);

    // Enabling LinkView in RAW mode must save view state under RAW resolution (4000x3000).
    harness.elements.get('previewPane').dispatch('wheel', { deltaY: -100, clientX: 400, clientY: 300 });
    const rawZoomedLabel = harness.elements.get('zoomLbl').textContent;
    assert.notEqual(rawZoomedLabel, '0.20x', 'wheel should zoom away from 0.20x fit scale');
    harness.elements.get('ctxLinkView').dispatch('click');
    const peerItem = harness.elements.get('imgList').children.find(el => el.dataset.id === dngPeerRaw.id);
    assert(peerItem, 'peer list item should exist');
    peerItem.dispatch('click');
    assert.equal(harness.elements.get('zoomLbl').textContent, rawZoomedLabel,
        'LinkView should restore RAW 4000x3000 zoom onto peer image');

    // Return to DNG image and verify Heatmap toggle in RAW mode refreshes RAW viewport.
    const dngItem = harness.elements.get('imgList').children.find(el => el.dataset.id === dngImage.id);
    dngItem.dispatch('click');
    const beforeHeatmapRawCount = harness.posted.filter(msg => msg.type === 'readImageRegion' && msg.mode === 'raw').length;
    harness.elements.get('ctxHeatmap').dispatch('click');
    const afterHeatmapRawCount = harness.posted.filter(msg => msg.type === 'readImageRegion' && msg.mode === 'raw').length;
    assert(afterHeatmapRawCount > beforeHeatmapRawCount, 'heatmap toggle in RAW mode should refresh RAW viewport');

    // Right-clicking the viewport must not leave the cursor stuck in grabbing state.
    harness.elements.get('previewPane').style.cursor = 'crosshair';
    harness.elements.get('previewPane').dispatch('mousedown', { button: 2 });
    assert.equal(harness.elements.get('previewPane').style.cursor, 'crosshair');

    // Pointer and wheel events on rawModeSwitch must not bubble into previewPane.
    for (const eventName of ['mousedown', 'dblclick', 'mousemove', 'wheel', 'contextmenu']) {
        const ev = harness.elements.get('rawModeSwitch').dispatch(eventName);
        assert.equal(ev.propagationStopped, true, `rawModeSwitch should stop ${eventName} propagation`);
    }

    // Switching back to sRGB mode (3 channels) must hide Histogram and single-channel menu options.
    harness.elements.get('modeSrgb').dispatch('click');
    assert.equal(harness.elements.get('histPanel').style.display, 'none');
    harness.elements.get('previewPane').dispatch('contextmenu');
    assert.equal(harness.elements.get('ctxHistogram').style.display, 'none');
    assert.equal(harness.elements.get('ctxHeatmap').style.display, 'none');

    console.log('  PASS: DNG RAW mode exposes Histogram/Heatmap, links RAW resolution, isolates switch events, and resets on sRGB');

    // Multi-channel RGB histogram button (#btnHistogram) works on 3-channel sRGB images.
    harness.elements.get('btnHistogram').dispatch('click');
    assert.equal(harness.elements.get('histPanel').style.display, 'block', '#btnHistogram must show histogram on 3-channel image');
    harness.elements.get('btnHistogram').dispatch('click');
    assert.equal(harness.elements.get('histPanel').style.display, 'none', '#btnHistogram toggle off must hide histogram');

    // Encoded file images preserve decoded dimensions and RGB hover order across updates.
    const previousImageCtor = global.Image;
    global.Image = class MockImage {
        set src(_value) {
            this.naturalWidth = 640;
            this.naturalHeight = 480;
            if (this.onload) { this.onload(); }
        }
    };
    try {
        const pngA = {
            id: 'file_png_a',
            kind: 'image',
            name: 'photo_a.png',
            width: 0,
            height: 0,
            channels: 0,
            dtype: 'uint8',
            channelOrder: 'unknown',
            encoding: 'base64',
            base64Data: 'AAAA',
            isFile: true,
            mimeType: 'image/png',
            source: 'file'
        };
        const pngB = { ...pngA, id: 'file_png_b', name: 'photo_b.png' };
        harness.sendMessage({ type: 'updateImages', images: [pngA] });
        harness.sendMessage({
            type: 'updateImages',
            images: [
                { ...pngA, width: 0, height: 0, channels: 0, channelOrder: 'unknown' },
                { ...pngB }
            ]
        });
        const firstItem = harness.elements.get('imgList').children.find(el => el.dataset.id === 'file_png_a');
        assert(firstItem, 'first PNG list item should exist');
        const infoNode = firstItem.children[2];
        const dimsNode = infoNode.children.find(el => el.id === 'dims_file_png_a');
        assert(dimsNode, 'dims node should exist');
        assert.equal(dimsNode.textContent, '640 x 480',
            'existing encoded file must keep its decoded dimensions after another file is added');

        firstItem.dispatch('click');
        harness.elements.get('previewPane').dispatch('mousemove', { clientX: 400, clientY: 300 });
        const pixelText = harness.elements.get('pixelBar').textContent;
        assert(pixelText.includes('R:') && pixelText.indexOf('R:') < pixelText.indexOf('B:'),
            `encoded file hover must display RGB order, got: ${pixelText}`);
        console.log('  PASS: encoded file images preserve decoded dimensions and RGB hover order across updates');

        // Point cloud selection shows pcCv & pcControls and hides 2D image overlays.
        const cloudItem = {
            id: 'pc_sample_1',
            kind: 'pointCloud',
            name: 'lidar_scan',
            source: 'scan',
            pointCount: 3,
            isFile: false,
            positions: {
                name: 'positions',
                components: 3,
                dtype: 'float32',
                encoding: 'raw',
                rawData: new Float32Array([0, 0, 0, 1, 2, 3, -1, 0, 2]).buffer
            },
            typeInfo: 'pcl::PointCloud<PointXYZ>'
        };
        harness.sendMessage({ type: 'updateImages', images: [cloudItem, pngA] });
        const pcListItem = harness.elements.get('imgList').children.find(el => el.dataset.id === 'pc_sample_1');
        assert(pcListItem, 'point cloud list item should exist');
        pcListItem.dispatch('click');
        assert.equal(harness.elements.get('pcCv').style.display, 'block', 'pcCv must be visible for pointCloud');
        assert.equal(harness.elements.get('pcControls').style.display, 'flex', 'pcControls must be visible for pointCloud');
        assert.equal(harness.elements.get('viewportCv').style.display, 'none', 'viewportCv must be hidden for pointCloud');
        assert.equal(harness.elements.get('canvasWrap').style.display, 'none', 'canvasWrap must be hidden for pointCloud');
        assert.equal(harness.elements.get('histPanel').style.display, 'none', 'histPanel must be hidden for pointCloud');
        assert(harness.elements.get('pixelBar').textContent.includes('3 pts'), 'pixelBar must report point count');

        const imgListItem = harness.elements.get('imgList').children.find(el => el.dataset.id === 'file_png_a');
        imgListItem.dispatch('click');
        assert.equal(harness.elements.get('pcCv').style.display, 'none', 'pcCv must be hidden when image is selected');
        assert.equal(harness.elements.get('pcControls').style.display, 'none', 'pcControls must be hidden when image is selected');
        assert.equal(harness.elements.get('imgToolsBar').style.display, 'flex', 'imgToolsBar must be visible for 2D image');
        console.log('  PASS: pointCloud selection toggles #pcCv/#pcControls cleanly against 2D image views');

        // Sidebar filter narrows visible list items by name/typeInfo.
        harness.elements.get('sidebarFilter').value = 'lidar';
        harness.elements.get('sidebarFilter').dispatch('input');
        assert.equal(harness.elements.get('imgList').children.length, 1, 'filter should keep only matching lidar item');
        harness.elements.get('sidebarFilter').value = '';
        harness.elements.get('sidebarFilter').dispatch('input');
        assert.equal(harness.elements.get('imgList').children.length, 2, 'clearing filter should restore all items');

        // Raw 2D image controls: colormap sync, clip highlight, pin/export, and Ruler 1D line profile.
        const rawA = {
            id: 'img_a', kind: 'image', name: 'frame_a', source: 'scan',
            width: 4, height: 4, channels: 1, dtype: 'uint8', channelOrder: 'gray',
            encoding: 'raw', pixelData: new Uint8Array([0, 64, 128, 255, 0, 64, 128, 255, 0, 64, 128, 255, 0, 64, 128, 255]).buffer,
            isFile: false, contentFingerprint: 'img-a'
        };
        harness.sendMessage({ type: 'updateImages', images: [rawA, cloudItem] });
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'img_a').dispatch('click');

        harness.elements.get('imgColormap').value = 'jet';
        harness.elements.get('imgColormap').dispatch('change');
        assert.equal(harness.elements.get('ctxHeatmap').classList.contains('checked'), true, 'imgColormap=jet must check ctxHeatmap');
        harness.elements.get('imgColormap').value = 'viridis';
        harness.elements.get('imgColormap').dispatch('change');
        assert.equal(harness.elements.get('ctxHeatmap').classList.contains('checked'), false, 'non-jet colormap must uncheck ctxHeatmap');

        harness.elements.get('btnClipHighlight').dispatch('click');
        assert.equal(harness.elements.get('btnClipHighlight').classList.contains('active'), true, 'btnClipHighlight toggles active');

        harness.elements.get('btnPin').dispatch('click');
        harness.elements.get('btnExport').dispatch('click');
        assert(harness.posted.some(m => m.type === 'pinItem' && m.id === 'img_a'), 'btnPin must post pinItem');
        assert(harness.posted.some(m => m.type === 'exportItem' && m.id === 'img_a'), 'btnExport must post exportItem');

        // Ruler tool renders 1D line intensity profile canvas.
        harness.elements.get('imgMeasureTool').value = 'ruler';
        harness.elements.get('imgMeasureTool').dispatch('change');
        harness.elements.get('previewPane').dispatch('mousedown', { button: 0, clientX: 100, clientY: 100 });
        harness.elements.get('previewPane').dispatch('mousemove', { clientX: 500, clientY: 100 });
        assert.equal(harness.elements.get('measureOverlayCv').style.display, 'block', 'measureOverlayCv must show for ruler');
        assert.equal(harness.elements.get('profileCv').style.display, 'block', 'profileCv must show for ruler on raw image');
        assert.equal(harness.elements.get('profileCv').hidden, false, 'profileCv hidden must be false');

        // Watch tab: history (ArrowUp) and inline rename (E button -> Enter).
        harness.sendMessage({ type: 'switchTab', tab: 'watch' });
        assert.equal(harness.elements.get('watchInputArea').style.display, 'block');
        harness.elements.get('watchInp').value = '@norm(img_a)';
        harness.elements.get('watchAddBtn').dispatch('click');
        assert(harness.posted.some(m => m.type === 'addWatchExpression' && m.expression === '@norm(img_a)'));
        harness.elements.get('watchInp').dispatch('keydown', { key: 'ArrowUp' });
        assert.equal(harness.elements.get('watchInp').value, '@norm(img_a)', 'ArrowUp must recall last watch expression');

        const watchItem = { ...rawA, id: 'watch_1', name: '@norm(img_a)', source: 'watch' };
        harness.sendMessage({ type: 'updateImages', images: [rawA, watchItem, cloudItem] });
        const watchRow = harness.elements.get('imgList').children.find(el => el.dataset.id === 'watch_1');
        assert(watchRow, 'watch list item should render');
        const editBtn = watchRow.children[3].children[0];
        editBtn.dispatch('click');
        const editRow = harness.elements.get('imgList').children.find(el => el.dataset.id === 'watch_1');
        const editInput = editRow.children[2].children[0];
        assert.equal(editInput.className, 'watch-edit-inp', 'clicking E should open inline watch input');
        editInput.value = '@flip(img_a, h)';
        editInput.dispatch('keydown', { key: 'Enter' });
        assert(harness.posted.some(m =>
            m.type === 'renameWatchExpression' &&
            m.oldExpression === '@norm(img_a)' &&
            m.newExpression === '@flip(img_a, h)'
        ), 'Enter on inline edit input must post renameWatchExpression');

        // Drag-and-drop file loading onto previewPane posts loadDroppedFile.
        const droppedBytes = new Uint8Array([1, 2, 3, 4]).buffer;
        harness.elements.get('previewPane').dispatch('drop', {
            dataTransfer: { files: [{ name: 'drop.png', bytes: droppedBytes }] }
        });
        assert(harness.posted.some(m => m.type === 'loadDroppedFile' && m.name === 'drop.png' && m.data === droppedBytes),
            'dropping a file on previewPane must post loadDroppedFile');

        // Point cloud preset view & bbox toggle buttons work cleanly.
        harness.sendMessage({ type: 'switchTab', tab: 'locals' });
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'pc_sample_1').dispatch('click');
        harness.elements.get('pcViewXY').dispatch('click');
        harness.elements.get('pcViewXZ').dispatch('click');
        harness.elements.get('pcViewYZ').dispatch('click');
        harness.elements.get('pcBboxBtn').dispatch('click');
        assert.equal(harness.elements.get('pcBboxBtn').classList.contains('active'), true, 'pcBboxBtn should toggle active');
        assert.equal(harness.elements.get('pcOverlayCv').style.display, 'block', 'pcOverlayCv should show for pointCloud');
        harness.elements.get('pcGridBtn').dispatch('click');
        assert.equal(harness.elements.get('pcGridBtn').classList.contains('active'), false, 'pcGridBtn should toggle off');
        harness.elements.get('pcOrthoBtn').dispatch('click');
        assert.equal(harness.elements.get('pcOrthoBtn').classList.contains('active'), true, 'pcOrthoBtn should toggle on');
        harness.elements.get('pcRulerBtn').dispatch('click');
        assert.equal(harness.elements.get('pcRulerBtn').classList.contains('active'), true, 'pcRulerBtn should toggle on');
        harness.elements.get('pcExportBtn').dispatch('click');
        assert(harness.posted.some(m => m.type === 'exportItem' && m.id === 'pc_sample_1'), 'pcExportBtn must post exportItem');
        console.log('  PASS: RGB histogram, clip highlight, Ruler profile, Watch history/rename, drag-drop, filter, colormap sync, pin/export, and point-cloud presets all pass');

        // Window/Level manual range & gamma conditional input visibility.
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'img_a').dispatch('click');
        assert.equal(harness.elements.get('imgRangeMin').hidden, true);
        assert.equal(harness.elements.get('imgRangeMax').hidden, true);
        harness.elements.get('imgRangeMode').value = 'manual';
        harness.elements.get('imgRangeMode').dispatch('change');
        assert.equal(harness.elements.get('imgRangeMin').hidden, false);
        assert.equal(harness.elements.get('imgRangeMax').hidden, false);
        harness.elements.get('imgRangeMode').value = 'auto';
        harness.elements.get('imgRangeMode').dispatch('change');
        assert.equal(harness.elements.get('imgRangeMin').hidden, true);

        assert.equal(harness.elements.get('imgGamma').hidden, true);
        harness.elements.get('imgToneCurve').value = 'gamma';
        harness.elements.get('imgToneCurve').dispatch('change');
        assert.equal(harness.elements.get('imgGamma').hidden, false);
        harness.elements.get('imgToneCurve').value = 'linear';
        harness.elements.get('imgToneCurve').dispatch('change');
        assert.equal(harness.elements.get('imgGamma').hidden, true);

        harness.elements.get('btnNanHighlight').dispatch('click');
        assert.equal(harness.elements.get('btnNanHighlight').classList.contains('active'), false);
        harness.elements.get('btnNanHighlight').dispatch('click');
        assert.equal(harness.elements.get('btnNanHighlight').classList.contains('active'), true);

        // Lazy DAP ROI and Ruler mouseup fetch via measure_ requestId.
        const lazyDap = {
            id: 'lazy_dap_f32', kind: 'image', name: 'big_f32', source: 'scan',
            width: 100, height: 100, channels: 1, dtype: 'float32', channelOrder: 'gray',
            encoding: 'dap', isFile: false, contentFingerprint: 'lazy-f32'
        };
        harness.sendMessage({ type: 'updateImages', images: [lazyDap] });
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'lazy_dap_f32').dispatch('click');

        harness.elements.get('imgMeasureTool').value = 'roi';
        harness.elements.get('imgMeasureTool').dispatch('change');
        harness.elements.get('previewPane').dispatch('mousedown', { button: 0, clientX: 200, clientY: 200 });
        harness.elements.get('previewPane').dispatch('mousemove', { clientX: 260, clientY: 260 });
        harness.dispatchWindow('mouseup', {});
        const roiReq = harness.posted.find(m => m.type === 'readImageRegion' && m.requestId.startsWith('measure_') && m.imageId === 'lazy_dap_f32');
        assert(roiReq, 'lazy ROI mouseup must post readImageRegion with measure_ requestId');
        const roiF32 = new Float32Array(roiReq.width * roiReq.height);
        roiF32.fill(2.5);
        roiF32[0] = -1.0;
        roiF32[1] = Number.NaN;
        harness.sendMessage({
            type: 'imageRegion',
            requestId: roiReq.requestId,
            imageId: 'lazy_dap_f32',
            width: roiReq.width,
            height: roiReq.height,
            pixelData: roiF32.buffer
        });
        assert.equal(harness.elements.get('roiStatsBox').style.display, 'block', 'roiStatsBox must appear after lazy ROI response');
        assert(harness.elements.get('roiStatsBody').textContent.includes('NaN:1'),
            `ROI stats body must report NaN count, got: ${harness.elements.get('roiStatsBody').textContent}`);

        harness.elements.get('imgMeasureTool').value = 'ruler';
        harness.elements.get('imgMeasureTool').dispatch('change');
        harness.elements.get('previewPane').dispatch('mousedown', { button: 0, clientX: 200, clientY: 200 });
        harness.elements.get('previewPane').dispatch('mousemove', { clientX: 280, clientY: 200 });
        harness.dispatchWindow('mouseup', {});
        const rulerReq = harness.posted.find(m => m.type === 'readImageRegion' && m.requestId.startsWith('measure_') && m.requestId !== roiReq.requestId);
        assert(rulerReq, 'lazy ruler mouseup must post a new measure_ readImageRegion');
        const rulerF32 = new Float32Array(rulerReq.width * rulerReq.height);
        rulerF32[0] = -5.0;
        rulerF32[rulerF32.length - 1] = 10.0;
        harness.sendMessage({
            type: 'imageRegion',
            requestId: rulerReq.requestId,
            imageId: 'lazy_dap_f32',
            width: rulerReq.width,
            height: rulerReq.height,
            pixelData: rulerF32.buffer
        });
        assert.equal(harness.elements.get('profileCv').style.display, 'block', 'profileCv must appear after lazy ruler response');
        console.log('  PASS: Window/Level controls and lazy DAP ROI/ruler mouseup flow pass');

        // Watch suggestions datalist includes operators + scanned variable names.
        const suggestionValues = harness.elements.get('watchSuggestions').children.map(el => el.value);
        assert(suggestionValues.some(v => v.startsWith('@slice(')), 'watchSuggestions must include @slice operator');
        assert(suggestionValues.some(v => v.startsWith('@grid(')), 'watchSuggestions must include @grid operator');
        assert(suggestionValues.includes('big_f32'), 'watchSuggestions must include scanned image variable name');

        // Per-image display options + Reset button + rendered PNG export + graceful copy fallback.
        const imgOne = { ...rawA, id: 'img_p1', name: 'p1' };
        const imgTwo = { ...rawA, id: 'img_p2', name: 'p2' };
        harness.sendMessage({ type: 'updateImages', images: [imgOne, imgTwo] });
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'img_p1').dispatch('click');
        harness.elements.get('imgColormap').value = 'magma';
        harness.elements.get('imgColormap').dispatch('change');
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'img_p2').dispatch('click');
        assert.equal(harness.elements.get('imgColormap').value, 'none', 'switching to unconfigured image must use default colormap');
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'img_p1').dispatch('click');
        assert.equal(harness.elements.get('imgColormap').value, 'magma', 'switching back must restore per-image colormap');
        harness.elements.get('btnResetDisplay').dispatch('click');
        assert.equal(harness.elements.get('imgColormap').value, 'none', 'Reset must restore default colormap');

        harness.elements.get('ctxExportRendered').dispatch('click');
        const renderedExport = harness.posted.find(m => m.type === 'exportRenderedPng' && m.id === 'img_p1');
        assert(renderedExport && renderedExport.pngBase64 === 'iVBORw0KGgo=', 'ctxExportRendered must post exportRenderedPng');

        harness.elements.get('btnCopyImage').dispatch('click');
        assert(harness.elements.get('statusTxt').textContent.length > 0, 'btnCopyImage must report status when clipboard API is absent');

        const savedState = harness.getPersistedState();
        assert(savedState && savedState.displayOptions, 'vscode.setState must persist displayOptions');
        const restored = bootWebviewHarness({
            sidebarWidth: 320,
            currentTab: 'watch',
            histScale: 'log',
            linkView: true,
            pointCloudOptions: { showBounds: true, showGrid: false, ortho: true }
        });
        try {
            assert.equal(restored.elements.get('sidebar').style.width, '320px');
            assert.equal(restored.elements.get('tabWatch').classList.contains('active'), true);
            assert.equal(restored.elements.get('histLog').classList.contains('active'), true);
            assert.equal(restored.elements.get('pcBboxBtn').classList.contains('active'), true);
            assert.equal(restored.elements.get('pcGridBtn').classList.contains('active'), false);
            assert.equal(restored.elements.get('pcOrthoBtn').classList.contains('active'), true);
        } finally {
            restored.cleanup();
        }
        console.log('  PASS: state persistence, per-image options/reset, watch autocomplete, and rendered PNG export/copy pass');

        // Plot modality rendering, #dims label, defaultAutoContrast, and plot pin/export actions.
        const eigAuto = { ...rawA, id: 'img_eig_auto', name: 'eig_auto', defaultAutoContrast: true };
        const plotLine = {
            id: 'plot_line_1',
            kind: 'plot',
            name: 'signal_1d',
            source: 'scan',
            plotMode: 'line',
            pointCount: 4,
            totalPointCount: 4,
            yData: new Float64Array([1, 3, 2, 5]).buffer,
            stats: { count: 4, totalCount: 4, xMin: 0, xMax: 3, yMin: 1, yMax: 5, yMean: 2.75, yStd: 1.48, nanCount: 0, infCount: 0 },
            contentFingerprint: 'fp-plot-1',
            typeInfo: 'std::vector<float>'
        };
        harness.sendMessage({ type: 'updateImages', images: [eigAuto, plotLine] });
        harness.elements.get('imgList').children.find(el => el.dataset.id === 'img_eig_auto').dispatch('click');
        assert.equal(harness.elements.get('btnAutoContrast').classList.contains('active'), true, 'defaultAutoContrast must enable Auto on unconfigured Eigen image');
        harness.elements.get('btnAutoContrast').dispatch('click');
        assert.equal(harness.elements.get('btnAutoContrast').classList.contains('active'), false);
        harness.elements.get('btnResetDisplay').dispatch('click');
        assert.equal(harness.elements.get('btnAutoContrast').classList.contains('active'), true, 'Reset must restore defaultAutoContrast');

        const plotRow = harness.elements.get('imgList').children.find(el => el.dataset.id === 'plot_line_1');
        assert(plotRow, 'plot item must render in sidebar list');
        const plotDims = findById(plotRow.children[2], 'dims_plot_line_1');
        assert(plotDims && plotDims.textContent === '4 pts (1D)', `expected '4 pts (1D)', got ${plotDims?.textContent}`);
        plotRow.dispatch('click');
        assert.equal(harness.elements.get('plotCv').style.display, 'block', 'plotCv must be shown for plot item');
        assert.equal(harness.elements.get('plotControls').style.display, 'flex', 'plotControls must be shown for plot item');
        assert.equal(harness.elements.get('imgToolsBar').style.display, 'none', 'imgToolsBar must be hidden for plot item');
        assert.equal(harness.elements.get('pcCv').style.display, 'none', 'pcCv must be hidden for plot item');
        harness.elements.get('plotPinBtn').dispatch('click');
        harness.elements.get('plotExportBtn').dispatch('click');
        assert(harness.posted.some(m => m.type === 'pinItem' && m.id === 'plot_line_1'), 'plotPinBtn must post pinItem');
        assert(harness.posted.some(m => m.type === 'exportItem' && m.id === 'plot_line_1'), 'plotExportBtn must post exportItem');
        console.log('  PASS: plot modality view, #dims label, pin/export, and defaultAutoContrast pass');
    } finally {
        global.Image = previousImageCtor;
    }
} finally {
    harness.cleanup();
}
