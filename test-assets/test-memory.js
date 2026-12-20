const assert = require('node:assert/strict');
const vscode = require('./vscode-stub');
const { exactArrayBuffer } = require('../out/core/binary');
const { VisualizationStore } = require('../out/core/visualizationStore');
const { VisualizationService } = require('../out/services/visualizationService');
const { ProviderRegistry } = require('../out/providers/providerRegistry');
const { OpenCvMatExtractor } = require('../out/providers/cpp/openCvMatExtractor');
const { ImageWatchPanel } = require('../out/imageWatchPanel');
const { pauseDebugSession, startDebugSession, stopDebugSession, updateDebugSessionState } = require('../out/debug/sessionState');
const { flushNativeCleanup, discardNativeCleanup } = require('../out/debug/nativeResourceCleanup');
const { DapRequestTimeoutError } = require('../out/debug/dapClient');
const { createViewportRenderer } = require('../out/webview/viewportRenderer');
const { createThumbnailLoader } = require('../out/webview/thumbnailLoader');

const tests = [];
const test = (name, run) => tests.push({ name, run });
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function image(id = 'image') {
    return {
        id, name: id, kind: 'image', source: 'watch', encoding: 'dap', isFile: false,
        width: 2, height: 2, channels: 3, dtype: 'uint8', channelOrder: 'rgb',
        contentFingerprint: 'content',
        dataSource: { expression: id, frameId: 7, byteLength: 12,
            nativeBuffer: { kind: 'opencv-gpu', stagingKey: id } }
    };
}
const region = { x: 0, y: 0, width: 2, height: 2 };
function service(read, retain = async () => {}) {
    return new VisualizationService(new ProviderRegistry([{
        supports: () => true, readImageRegion: read, retainNativeBuffers: retain
    }]));
}
function nativeFixture(id) {
    pauseDebugSession(id);
    const frees = [];
    const extractor = new OpenCvMatExtractor();
    const staging = {
        pointer: '0x7000', ownsBuffer: true, lock: Promise.resolve(),
        thumbnailBytes: new Uint8Array(12), frameId: 7,
        dap: { session: { id }, getActiveFrameId: async () => 99,
            evaluate: async (expression, frameId) => { frees.push({ expression, frameId }); return { result: '' }; } }
    };
    extractor.gpuStaging.set('image', staging);
    return { extractor, staging, frees };
}
function panelFixture(svc, sessionId) {
    const messages = [];
    let close;
    const panel = new ImageWatchPanel({
        webview: { onDidReceiveMessage() {}, postMessage(message) { messages.push(message); return Promise.resolve(true); } },
        onDidDispose(callback) { close = callback; }
    });
    panel.visualizationService = svc;
    vscode.debug.activeDebugSession = { id: sessionId };
    pauseDebugSession(sessionId);
    return { panel, messages, close };
}

test('binary transport reuses full buffers and isolates subarray/pool bytes', () => {
    const owned = new Uint8Array([1, 2, 3, 4]);
    assert.equal(exactArrayBuffer(owned), owned.buffer);
    const sliced = exactArrayBuffer(owned.subarray(1, 3));
    assert.deepEqual([...new Uint8Array(sliced)], [2, 3]);
    assert.notEqual(sliced, owned.buffer);
    const pooled = Buffer.from([5, 6, 7]);
    assert.equal(exactArrayBuffer(pooled).byteLength, 3);
});

test('unchanged refresh preserves the binary payload without copying', () => {
    const store = new VisualizationStore();
    const original = { ...image(), encoding: 'raw', pixelData: new ArrayBuffer(12) };
    store.upsert(original, 'watch:image');
    store.reconcileItem('watch:image', { ...image('new-id'), name: 'image', watchStatus: 'normal' });
    assert.equal(store.list()[0].encoding, 'raw');
    assert.equal(store.list()[0].pixelData, original.pixelData);
});

test('concurrent identical regions share one read, later reads are fresh', async () => {
    const wait = deferred();
    let calls = 0;
    const svc = service(() => { calls++; return wait.promise; });
    const session = { id: 'dedup' };
    pauseDebugSession(session.id);
    const img = image();
    const first = svc.readImageRegion(img, session, region);
    const second = svc.readImageRegion(img, session, { ...region, stepX: 1, stepY: 1 });
    assert.equal(calls, 1);
    const pixels = new Uint8Array(12);
    wait.resolve(pixels);
    assert.equal(await first, pixels);
    assert.equal(await second, pixels);
    await svc.readImageRegion(img, session, region);
    assert.equal(calls, 2);
});

test('deduplication isolates regions, image generations, stops and sessions', async () => {
    const wait = deferred();
    let calls = 0;
    const svc = service(() => { calls++; return wait.promise; });
    const session = { id: 'generations' };
    const otherSession = { id: 'other-session' };
    pauseDebugSession(session.id);
    pauseDebugSession(otherSession.id);
    const img = image();
    const reads = [svc.readImageRegion(img, session, region),
        svc.readImageRegion(img, session, { ...region, width: 1 }),
        svc.readImageRegion({ ...img }, session, region),
        svc.readImageRegion(img, otherSession, region)];
    updateDebugSessionState(session.id, { type: 'event', event: 'stopped' });
    reads.push(svc.readImageRegion(img, session, region));
    assert.equal(calls, 5);
    wait.resolve(new Uint8Array(12));
    await Promise.all(reads);
});

test('failed shared reads are removed and can be retried', async () => {
    const wait = deferred();
    let calls = 0;
    const svc = service(() => ++calls === 1 ? wait.promise : Promise.resolve(new Uint8Array(12)));
    const session = { id: 'failure' };
    pauseDebugSession(session.id);
    const img = image();
    const results = Promise.allSettled([svc.readImageRegion(img, session, region), svc.readImageRegion(img, session, region)]);
    wait.reject(new Error('read failed'));
    assert((await results).every(result => result.status === 'rejected'));
    await svc.readImageRegion(img, session, region);
    assert.equal(calls, 2);
});

test('native buffers survive shared owners, then release once with a current frame', async () => {
    const { extractor, staging, frees } = nativeFixture('owners');
    const svc = service(async () => new Uint8Array(12), keys => extractor.retainNativeBuffers(keys));
    await svc.retainImages([image(), { ...image(), id: 'scan-image', source: 'scan' }]);
    await svc.retainImages([image()]);
    assert.equal(frees.length, 0);
    await svc.retainImages([]);
    await svc.retainImages([]);
    assert.equal(extractor.gpuStaging.size, 0);
    assert.equal(staging.thumbnailBytes, undefined);
    assert.equal(frees.length, 1);
    assert.equal(frees[0].frameId, 99);
});

test('running-target cleanup is deferred across panel lifetime and released next pause', async () => {
    const { extractor, staging, frees } = nativeFixture('deferred');
    startDebugSession('deferred');
    await extractor.retainNativeBuffers(new Set());
    assert.equal(staging.thumbnailBytes, undefined);
    assert.equal(frees.length, 0);
    pauseDebugSession('deferred');
    await Promise.all([flushNativeCleanup('deferred'), flushNativeCleanup('deferred')]);
    assert.equal(frees.length, 1);
});

test('ended sessions discard deferred pointers', async () => {
    const { extractor, frees } = nativeFixture('ended');
    startDebugSession('ended');
    await extractor.retainNativeBuffers(new Set());
    stopDebugSession('ended');
    discardNativeCleanup('ended');
    pauseDebugSession('ended');
    await flushNativeCleanup('ended');
    assert.equal(frees.length, 0);
});

test('an ambiguous free timeout is never retried or sent in a second context', async () => {
    const { extractor, staging } = nativeFixture('timeout');
    let calls = 0;
    staging.dap.evaluate = async () => { calls++; throw new DapRequestTimeoutError('evaluate', 3); };
    await extractor.retainNativeBuffers(new Set());
    await flushNativeCleanup('timeout');
    assert.equal(calls, 1);
});

test('panel transports bytes with independent response ids for shared reads', async () => {
    const wait = deferred();
    let calls = 0;
    const fixture = panelFixture(service(() => { calls++; return wait.promise; }), 'panel-binary');
    fixture.panel.store.upsert(image());
    const first = fixture.panel.readImageRegion({ ...region, imageId: 'image', requestId: 'first' });
    const second = fixture.panel.readImageRegion({ ...region, imageId: 'image', requestId: 'second' });
    assert.equal(calls, 1);
    const pixels = new Uint8Array(12);
    wait.resolve(pixels);
    await Promise.all([first, second]);
    assert.deepEqual(fixture.messages.map(message => message.requestId), ['first', 'second']);
    for (const message of fixture.messages) {
        assert.equal(message.pixelData, pixels.buffer);
        assert.equal(message.base64Data, undefined);
    }
});

test('deleting during a read waits to release and suppresses stale pixel responses', async () => {
    const { extractor, frees } = nativeFixture('during-read');
    const wait = deferred();
    const fixture = panelFixture(service(() => wait.promise, keys => extractor.retainNativeBuffers(keys)), 'during-read');
    fixture.panel.store.upsert(image());
    const read = fixture.panel.readImageRegion({ ...region, imageId: 'image', requestId: 'read' });
    await fixture.panel.handleMessage({ type: 'removeImage', id: 'image' });
    assert.equal(frees.length, 0);
    wait.resolve(new Uint8Array(12));
    await read;
    await tick();
    assert.equal(frees.length, 1);
    assert(!fixture.messages.some(message => message.type === 'imageRegion'));
});

test('clear and close release buffers, including closing while running', async () => {
    for (const action of ['clear', 'close']) {
        const id = 'panel-' + action;
        const { extractor, frees } = nativeFixture(id);
        const fixture = panelFixture(service(async () => null, keys => extractor.retainNativeBuffers(keys)), id);
        fixture.panel.store.upsert(image());
        if (action === 'close') { startDebugSession(id); fixture.close(); }
        else fixture.panel.clearImages();
        await tick();
        assert.equal(fixture.panel.store.list().length, 0);
        if (action === 'close') {
            assert.equal(frees.length, 0);
            pauseDebugSession(id);
            await flushNativeCleanup(id);
        }
        assert.equal(frees.length, 1);
    }
});

test('clearing during extraction cannot resurrect its result', async () => {
    const wait = deferred();
    const svc = service(async () => null);
    svc.extractExpression = () => wait.promise;
    const { panel } = panelFixture(svc, 'extract-clear');
    const extraction = panel.addToWatchList('image');
    panel.clearImages();
    wait.resolve(image());
    await extraction;
    assert.equal(panel.store.list().length, 0);
});

test('viewport and sidebar consume binary uint16 data without Base64 decoding', () => {
    const saved = { window: global.window, document: global.document,
        requestAnimationFrame: global.requestAnimationFrame, cancelAnimationFrame: global.cancelAnimationFrame };
    const draws = [];
    global.window = { devicePixelRatio: 1 };
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    global.document = { createElement: () => ({ getContext: () => ({
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: pixels => draws.push([...pixels.data])
    }) }) };
    try {
        const renderer = createViewportRenderer({ pane: { clientWidth: 100, clientHeight: 100 }, canvas: { style: {} },
            tooltip: { style: {} }, pixelBar: {}, requestRegion: () => 'overview' });
        renderer.setImage({ ...image(), channels: 1, dtype: 'uint16', width: 1, height: 1 });
        renderer.handleRegionMessage({ type: 'imageRegion', requestId: 'overview', imageId: 'image',
            width: 1, height: 1, pixelData: new Uint8Array([255, 255]).buffer });
        assert.deepEqual(draws[0], [255, 255, 255, 255]);
        assert.equal(renderer.getHistogramBins()[255], 1);

        const img = { ...image(), width: 1, height: 1, channels: 1, dtype: 'uint16', dataSource: image().dataSource };
        let requested;
        let ready;
        const loader = createThumbnailLoader({
            thumbWidth: 64,
            thumbHeight: 48,
            getImages: () => [img],
            requestRegion: req => { requested = req; },
            onThumbnailReady: (_image, packed) => { ready = packed; }
        });
        loader.requestRawThumbnail(img);
        assert(requested && requested.requestId === 'thumbnail_1', 'thumbnail request should be issued');
        const pixelData = new Uint8Array([0, 128]).buffer;
        assert(loader.handleThumbnailMessage({ type: 'imageRegion', requestId: requested.requestId, width: 1, height: 1, pixelData }));
        assert.equal(ready.bytes.buffer, pixelData);
        assert.equal(loader.getCache().get('image').bytes.buffer, pixelData);
    } finally { Object.assign(global, saved); }
});

test('clearImages clears watch expressions and type hints so cleared watches do not resurrect', async () => {
    const extracted = [];
    const svc = service(async () => null);
    svc.extractExpression = async (expr) => { extracted.push(expr); return image(expr); };
    const { panel } = panelFixture(svc, 'clear-watches');
    await panel.addToWatchList('gpu_img', 'cv::cuda::GpuMat');
    assert.equal(panel.store.getWatchExpressions().length, 1);
    assert.equal(panel.watchTypeHints.get('gpu_img'), 'cv::cuda::GpuMat');

    panel.clearImages();
    assert.equal(panel.store.getWatchExpressions().length, 0);
    assert.equal(panel.watchTypeHints.size, 0);

    extracted.length = 0;
    await panel.refreshWatchList();
    assert.equal(extracted.length, 0, 'cleared watch expressions must not be refreshed');
});

test('addToWatchList and refreshWatchList preserve stable IDs and normal status across syncs', async () => {
    let counter = 0;
    const rawBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const svc = service(async () => null);
    svc.scan = async () => [];
    svc.extractExpression = async (expr, _session, previousFingerprint) => {
        if (previousFingerprint === 'fp-1') {
            return { ...image(`gen_${++counter}`), name: expr, contentFingerprint: 'fp-1', watchStatus: undefined };
        }
        return {
            ...image(`gen_${++counter}`),
            name: expr,
            encoding: 'raw',
            pixelData: rawBytes.buffer,
            contentFingerprint: 'fp-1',
            watchStatus: undefined
        };
    };
    const { panel } = panelFixture(svc, 'stable-watch-id');
    await panel.addToWatchList('img_a');
    const initialId = panel.store.list()[0].id;
    assert(initialId.startsWith('watch_'), 'initial watch item should retain watch_ id');
    assert.equal(panel.store.list()[0].watchStatus, 'normal');

    await panel.refreshWatchList();
    assert.equal(panel.store.list()[0].id, initialId, 'manual refresh must preserve watch item id');
    assert.equal(panel.store.list()[0].watchStatus, 'normal');

    // Subsequent stop sync with unchanged fingerprint must keep raw payload and report no change.
    const changed = panel.store.reconcileItem('watch:img_a', {
        ...image('gen_sync'),
        name: 'img_a',
        contentFingerprint: 'fp-1',
        watchStatus: undefined
    });
    assert.equal(changed, false, 'unchanged watch item should not trigger redundant update');
    assert.equal(panel.store.list()[0].id, initialId);
    assert.equal(panel.store.list()[0].encoding, 'raw');
    assert.equal(panel.store.list()[0].pixelData, rawBytes.buffer);
});

test('refreshWatchList while target is running preserves existing valid watch images', async () => {
    const svc = service(async () => null);
    svc.extractExpression = async (expr) => image(expr);
    const { panel } = panelFixture(svc, 'running-refresh');
    await panel.addToWatchList('live_img');
    assert.equal(panel.store.list()[0].kind, 'image');

    startDebugSession('running-refresh');
    await panel.refreshWatchList();
    assert.equal(panel.store.list().length, 1);
    assert.equal(panel.store.list()[0].kind, 'image', 'running-session refresh must not replace valid image with error');
    assert.equal(panel.store.list()[0].watchStatus, 'normal');
});

test('reconcileItem treats missing contentFingerprint as changed rather than identical', () => {
    const store = new VisualizationStore();
    const first = { ...image('id-1'), contentFingerprint: undefined };
    const second = { ...image('id-2'), contentFingerprint: undefined };
    assert.equal(store.reconcileItem('watch:image', first), true);
    assert.equal(store.reconcileItem('watch:image', second), true,
        'two images without fingerprints must not be considered identical');
});

test('pinItem freezes a lazy dap image into an independent snapshot without retaining native staging ownership', async () => {
    const rawPixels = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const svc = service(async () => rawPixels);
    const { panel } = panelFixture(svc, 'pin-lazy-session');
    const lazy = { ...image('live_gpu'), source: 'watch' };
    panel.store.upsert(lazy, 'watch:live_gpu');

    await panel.pinItem('live_gpu', 'srgb');
    const snap = panel.store.list().find(item => item.source === 'file');
    assert.ok(snap, 'pinItem should create a file-source snapshot');
    assert.equal(snap.encoding, 'raw');
    assert.equal(snap.dataSource, undefined, 'snapshot must not hold native dataSource/stagingKey');
    assert.equal(snap.name, 'live_gpu [snap #1]');
    assert.deepEqual([...new Uint8Array(snap.pixelData)], [...rawPixels]);
});

test('workspaceState persists and restores watch expressions across panel instances', async () => {
    const backing = new Map();
    const memento = {
        get: (key) => backing.get(key),
        update: (key, value) => { backing.set(key, value); return Promise.resolve(); }
    };
    const svc = service(async () => null);
    svc.extractExpression = async (expr) => image(expr);
    let close;
    const panelA = new ImageWatchPanel({
        webview: { onDidReceiveMessage() {}, postMessage() { return Promise.resolve(true); } },
        onDidDispose(cb) { close = cb; }
    }, memento);
    panelA.visualizationService = svc;
    vscode.debug.activeDebugSession = { id: 'persist-session' };
    pauseDebugSession('persist-session');
    await panelA.addToWatchList('@norm(frame)');
    assert.deepEqual(backing.get('imageWatch.watchExpressions'), ['@norm(frame)']);
    close();

    const posted = [];
    const panelB = new ImageWatchPanel({
        webview: { onDidReceiveMessage() {}, postMessage(m) { posted.push(m); return Promise.resolve(true); } },
        onDidDispose() {}
    }, memento);
    assert.deepEqual(panelB.store.getWatchExpressions(), ['@norm(frame)']);
    assert.equal(panelB.store.list()[0].kind, 'watchStatus');
    assert.ok(posted.some(m => m.type === 'updateImages'));
});

(async () => {
    for (const { name, run } of tests) {
        await run();
        console.log('  PASS:', name);
    }
    console.log(`\nMemory lifecycle tests: ${tests.length} passed, 0 failed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
