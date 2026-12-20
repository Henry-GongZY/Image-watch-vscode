const assert = require('node:assert/strict');
const { getWebviewHtml } = require('../out/webviewTemplate');

const html = getWebviewHtml();
const scriptStart = html.indexOf('<script>') + '<script>'.length;
const scriptEnd = html.lastIndexOf('</script>');

if (scriptStart < '<script>'.length || scriptEnd <= scriptStart) {
    throw new Error('Generated Webview HTML does not contain an inline script.');
}

const script = html.slice(scriptStart, scriptEnd);
new Function(script);
console.log('\n[Webview] generated script syntax');
console.log('  PASS: generated Webview script parses successfully');

if (!html.includes('viewportRenderer.setHeatmap') ||
    !html.includes('viewportRenderer.getHistogramBins') ||
    !html.includes('state.histogramBins = histogramFromPacked') ||
    !html.includes("m.type === 'switchTab' && m.tab === 'watch'")) {
    throw new Error('Viewport grayscale visualization hooks are missing.');
}
console.log('  PASS: grayscale heatmap and histogram are wired to the lazy viewport renderer');
if (!html.includes("switchTab('watch')")) {
    throw new Error('Watch tab switch hook is missing.');
}
console.log('  PASS: external watch additions switch the Image Watch panel to Watch');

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
        querySelector: () => createMockElement('span'),
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
        getContext: () => mockCtx,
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

function bootWebviewHarness() {
    const posted = [];
    const windowListeners = new Map();
    const elements = new Map();
    const ids = [
        'sidebar', 'imgList', 'previewPane', 'previewEmpty', 'canvasWrap',
        'previewCv', 'viewportCv', 'pcCv', 'pcControls', 'pcColorMode', 'pcPointSize', 'pcResetBtn',
        'pixelOverlayCv', 'zoomLbl', 'pixelBar',
        'statusTxt', 'tooltip', 'contextMenu', 'ctxLinkView', 'ctxHistogram',
        'ctxHeatmap', 'rawModeSwitch', 'modeSrgb', 'modeRaw', 'histPanel',
        'histCv', 'histTotal', 'histReadout', 'histLinear', 'histLog',
        'resizeHandle', 'watchInp', 'btnLoad', 'btnScan', 'btnRefresh',
        'btnClear', 'tabLocals', 'tabWatch', 'watchInputArea'
    ];
    for (const id of ids) { elements.set(id, createMockElement('div', id)); }
    elements.get('histPanel').style.display = 'none';
    elements.get('rawModeSwitch').style.display = 'none';
    elements.get('pcControls').style.display = 'none';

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
        getElementById: id => elements.get(id) ?? createMockElement('div', id),
        createElement: tag => createMockElement(tag)
    };
    const saved = {
        window: global.window,
        document: global.document,
        acquireVsCodeApi: global.acquireVsCodeApi,
        getComputedStyle: global.getComputedStyle,
        requestAnimationFrame: global.requestAnimationFrame,
        cancelAnimationFrame: global.cancelAnimationFrame,
        atob: global.atob
    };
    global.window = mockWindow;
    global.document = mockDocument;
    global.acquireVsCodeApi = () => ({ postMessage: msg => posted.push(msg) });
    global.getComputedStyle = () => ({ getPropertyValue: () => '' });
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    global.atob = b64 => Buffer.from(b64, 'base64').toString('binary');

    try {
        new Function(script)();
    } catch (error) {
        Object.assign(global, saved);
        throw error;
    }

    return {
        elements,
        posted,
        sendMessage: data => mockWindow.dispatch('message', { data }),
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

    // Enabling LinkView in RAW mode must save view state under RAW resolution (4000x3000),
    // not the sRGB dimensions (2x2), and apply it when selecting a same-size 4000x3000 peer.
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

    // Encoded file images (PNG/JPEG) must retain decoded dimensions and RGBA hover order
    // when subsequent updateImages messages re-send width=0, channelOrder='unknown'.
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
        const pngB = {
            ...pngA,
            id: 'file_png_b',
            name: 'photo_b.png'
        };
        harness.sendMessage({ type: 'updateImages', images: [pngA] });
        // Backend sends fresh copies with width=0, channelOrder='unknown' when pngB is added.
        harness.sendMessage({
            type: 'updateImages',
            images: [
                { ...pngA, width: 0, height: 0, channels: 0, channelOrder: 'unknown' },
                { ...pngB }
            ]
        });
        const items = harness.elements.get('imgList').children;
        const firstItem = items.find(el => el.dataset.id === 'file_png_a');
        assert(firstItem, 'first PNG list item should exist');
        const infoNode = firstItem.children[2];
        const dimsNode = infoNode.children.find(el => el.id === 'dims_file_png_a');
        assert(dimsNode, 'dims node should exist');
        assert.equal(dimsNode.textContent, '640 x 480',
            'existing encoded file must keep its decoded dimensions after another file is added');

        // Select pngA and hover pixel (0, 0): must format as RGB, never BGR.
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

        // Switching back to an image hides pcCv & pcControls.
        const imgListItem = harness.elements.get('imgList').children.find(el => el.dataset.id === 'file_png_a');
        assert(imgListItem, 'image list item should still exist');
        imgListItem.dispatch('click');
        assert.equal(harness.elements.get('pcCv').style.display, 'none', 'pcCv must be hidden when image is selected');
        assert.equal(harness.elements.get('pcControls').style.display, 'none', 'pcControls must be hidden when image is selected');
        console.log('  PASS: pointCloud selection toggles #pcCv/#pcControls cleanly against 2D image views');
    } finally {
        global.Image = previousImageCtor;
    }
} finally {
    harness.cleanup();
}
