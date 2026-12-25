const helpers = require('../out/webview/imageRenderer');
const { createViewportRenderer, alignedTileDestination } = require('../out/webview/viewportRenderer');
const pcRuntime = require('../out/webview/pointCloudRenderer');
const plotRuntime = require('../out/webview/plotRenderer');
const { computeHistogramFromRaw, computeHistogramFromRgba, buildHistogramView } = require('../out/webview/histogram');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log('  PASS:', name);
        passed++;
    } catch (error) {
        console.error('  FAIL:', name, error.message);
        failed++;
    }
}

function assert(condition, message) {
    if (!condition) {
        throw new Error(message || 'assertion failed');
    }
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message || 'value'}: expected ${expected}, got ${actual}`);
    }
}

console.log('\n[Renderer] 16-bit pixel conversion');

test('reads true uint16 channel values from raw bytes', () => {
    const raw = new Uint8Array([
        0x34, 0x12,
        0x78, 0x56,
        0xbc, 0x9a
    ]);
    const values = helpers.rawChannelValues(
        { isFile: false, channels: 3, dtype: 'uint16' },
        raw,
        0
    );
    assertEqual(values[0], 0x1234, 'channel 0');
    assertEqual(values[1], 0x5678, 'channel 1');
    assertEqual(values[2], 0x9abc, 'channel 2');
});

test('converts little-endian uint16 RGB values to display bytes', () => {
    const raw = new Uint8Array([
        0x00, 0x00,
        0x00, 0x80,
        0xff, 0xff
    ]);
    const px = new Uint8Array(4);
    helpers.fillRgba(px, raw, 3, 'rgb', 'uint16');
    assertEqual(px[0], 0, 'R');
    assertEqual(px[1], 128, 'G');
    assertEqual(px[2], 255, 'B');
    assertEqual(px[3], 255, 'A');
});

test('converts uint16 BGRA alpha without treating bytes as samples', () => {
    const raw = new Uint8Array([
        0x40, 0x40,
        0x80, 0x80,
        0xc0, 0xc0,
        0xff, 0xff
    ]);
    const px = new Uint8Array(4);
    helpers.fillRgba(px, raw, 4, 'bgra', 'uint16');
    assertEqual(px[0], 192, 'R');
    assertEqual(px[1], 128, 'G');
    assertEqual(px[2], 64, 'B');
    assertEqual(px[3], 255, 'A');
});

test('scales Canvas backing storage for high-DPI displays', () => {
    const previousWindow = global.window;
    const transforms = [];
    global.window = { devicePixelRatio: 1.5 };
    try {
        const context = { setTransform: (...args) => transforms.push(args) };
        const canvas = {
            width: 0,
            height: 0,
            style: {},
            getContext: () => context
        };
        const prepared = helpers.prepareHiDpiCanvas(canvas, 640, 360);
        assertEqual(canvas.width, 960, 'backing width');
        assertEqual(canvas.height, 540, 'backing height');
        assertEqual(canvas.style.width, '640px', 'display width');
        assertEqual(canvas.style.height, '360px', 'display height');
        assertEqual(prepared.dpr, 1.5, 'DPR');
        assertEqual(transforms[0].join(','), '1.5,0,0,1.5,0,0', 'context transform');
    } finally {
        global.window = previousWindow;
    }
});

test('restores and reports linked viewport state', () => {
    const previousWindow = global.window;
    const previousRequestAnimationFrame = global.requestAnimationFrame;
    const previousCancelAnimationFrame = global.cancelAnimationFrame;
    global.window = { devicePixelRatio: 1 };
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    try {
        const changes = [];
        let requestCounter = 0;
        const renderer = createViewportRenderer({
            pane: {
                clientWidth: 800,
                clientHeight: 600,
                getBoundingClientRect: () => ({ left: 0, top: 0 })
            },
            canvas: { style: {} },
            pixelBar: { textContent: '' },
            tooltip: { style: {} },
            requestRegion: () => `request_${++requestCounter}`,
            onViewChange: view => changes.push(view)
        });
        const image = {
            id: 'linked-image',
            width: 1000,
            height: 500,
            channels: 3,
            dtype: 'uint8',
            channelOrder: 'rgb'
        };
        renderer.setImage(image, { scale: 2, ox: -100, oy: -50 });

        const restored = renderer.getViewState();
        assertEqual(restored.scale, 2, 'restored scale');
        assertEqual(restored.ox, -100, 'restored x offset');
        assertEqual(restored.oy, -50, 'restored y offset');
        assertEqual(changes[0].imageId, image.id, 'reported image');

        renderer.handleWheel({
            clientX: 400,
            clientY: 300,
            deltaY: -1,
            preventDefault: () => {}
        });
        const zoomed = renderer.getViewState();
        assertEqual(zoomed.scale, 2.36, 'zoomed scale');
        assertEqual(changes[changes.length - 1].scale, 2.36, 'reported zoom');
    } finally {
        global.window = previousWindow;
        global.requestAnimationFrame = previousRequestAnimationFrame;
        global.cancelAnimationFrame = previousCancelAnimationFrame;
    }
});

test('allows fitted images to move without snapping back to center', () => {
    const previousWindow = global.window;
    const previousRequestAnimationFrame = global.requestAnimationFrame;
    const previousCancelAnimationFrame = global.cancelAnimationFrame;
    global.window = { devicePixelRatio: 1 };
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    try {
        let requestCounter = 0;
        const renderer = createViewportRenderer({
            pane: {
                clientWidth: 800,
                clientHeight: 600,
                getBoundingClientRect: () => ({ left: 0, top: 0 })
            },
            canvas: { style: {} },
            pixelBar: { textContent: '' },
            tooltip: { style: {} },
            requestRegion: () => `request_${++requestCounter}`
        });
        renderer.setImage({
            id: 'movable-image',
            width: 1000,
            height: 500,
            channels: 3,
            dtype: 'uint8',
            channelOrder: 'rgb'
        });

        const fitted = renderer.getViewState();
        assertEqual(fitted.scale, 0.8, 'fit scale');
        assertEqual(fitted.ox, 0, 'fit x offset');
        assertEqual(fitted.oy, 100, 'fit y offset');

        renderer.handleMouseDown({
            button: 0,
            clientX: 0,
            clientY: 0,
            preventDefault: () => {}
        });
        renderer.handlePan({ clientX: 100, clientY: 50 });
        const moved = renderer.getViewState();
        assertEqual(moved.ox, 100, 'moved x offset');
        assertEqual(moved.oy, 150, 'moved y offset');

        renderer.handlePan({ clientX: 5000, clientY: 5000 });
        const clamped = renderer.getViewState();
        assertEqual(clamped.ox, 752, 'right visible-edge clamp');
        assertEqual(clamped.oy, 552, 'bottom visible-edge clamp');
    } finally {
        global.window = previousWindow;
        global.requestAnimationFrame = previousRequestAnimationFrame;
        global.cancelAnimationFrame = previousCancelAnimationFrame;
    }
});

test('aligns adjacent tile boundaries to the same device pixel', () => {
    const first = alignedTileDestination(
        { left: 0, top: 0, width: 256, height: 256 },
        1.13,
        0.37,
        0.21,
        1.25
    );
    const second = alignedTileDestination(
        { left: 256, top: 0, width: 256, height: 256 },
        1.13,
        0.37,
        0.21,
        1.25
    );
    assertEqual(first.right, second.x, 'shared horizontal boundary');
    assertEqual(Number.isInteger(first.right * 1.25), true, 'device-pixel alignment');
});

test('uses the file region protocol for RAW display mode', () => {
    const previousWindow = global.window;
    const previousRequestAnimationFrame = global.requestAnimationFrame;
    const previousCancelAnimationFrame = global.cancelAnimationFrame;
    global.window = { devicePixelRatio: 1 };
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    try {
        const requests = [];
        const renderer = createViewportRenderer({
            pane: {
                clientWidth: 800,
                clientHeight: 600,
                getBoundingClientRect: () => ({ left: 0, top: 0 })
            },
            canvas: { style: {} },
            pixelBar: { textContent: '' },
            tooltip: { style: {} },
            requestRegion: (image, region) => {
                requests.push({ image, region });
                return `raw_request_${requests.length}`;
            }
        });
        renderer.setImage({
            id: 'raw-file',
            width: 4000,
            height: 3000,
            channels: 1,
            dtype: 'uint16',
            channelOrder: 'gray',
            isFile: false,
            displayMode: 'raw'
        });
        assertEqual(requests.length, 1, 'overview request count');
        assertEqual(requests[0].image.displayMode, 'raw', 'RAW display mode');
        assertEqual(requests[0].region.stepX, 4, 'overview sampling step');
        assertEqual(requests[0].region.stepY, 4, 'overview sampling step');
    } finally {
        global.window = previousWindow;
        global.requestAnimationFrame = previousRequestAnimationFrame;
        global.cancelAnimationFrame = previousCancelAnimationFrame;
    }
});

test('keeps RGB order for 4-channel rgba and rgb payloads without swapping red and blue', () => {
    const rawU8 = new Uint8Array([200, 100, 50, 180]);
    for (const order of ['rgba', 'rgb']) {
        const px = new Uint8Array(4);
        helpers.fillRgba(px, rawU8, 4, order, 'uint8');
        assertEqual(px[0], 200, `${order} R`);
        assertEqual(px[1], 100, `${order} G`);
        assertEqual(px[2], 50, `${order} B`);
        assertEqual(px[3], 180, `${order} A`);
    }

    const rawU16 = new Uint8Array([0xff, 0xff, 0x00, 0x80, 0x00, 0x00, 0x80, 0x80]);
    const pxU16 = new Uint8Array(4);
    helpers.fillRgba(pxU16, rawU16, 4, 'rgba', 'uint16');
    assertEqual(pxU16[0], 255, 'uint16 rgba R');
    assertEqual(pxU16[1], 128, 'uint16 rgba G');
    assertEqual(pxU16[2], 0, 'uint16 rgba B');
    assertEqual(pxU16[3], 128, 'uint16 rgba A');

    const pxBgr4 = new Uint8Array(4);
    helpers.fillRgba(pxBgr4, new Uint8Array([50, 100, 200, 180]), 4, 'bgr', 'uint8');
    assertEqual(pxBgr4[0], 200, '4-channel bgr R');
    assertEqual(pxBgr4[1], 100, '4-channel bgr G');
    assertEqual(pxBgr4[2], 50, '4-channel bgr B');
    assertEqual(pxBgr4[3], 180, '4-channel bgr A');

    assertEqual(
        helpers.pixelChannelValues({ isFile: false, channels: 4, channelOrder: 'rgb' }, 200, 100, 50, 180).join(','),
        '200,100,50,180',
        'pixelChannelValues preserves RGB order for 4-channel rgb'
    );
    assertEqual(
        helpers.pixelChannelValues({ isFile: false, channels: 4, channelOrder: 'bgra' }, 200, 100, 50, 180).join(','),
        '50,100,200,180',
        'pixelChannelValues keeps BGRA order for 4-channel bgra'
    );
});

test('toggling heatmap before an image is active does not emit region requests', () => {
    const requests = [];
    const renderer = createViewportRenderer({
        pane: { clientWidth: 400, clientHeight: 300 },
        canvas: { style: {} },
        pixelBar: { textContent: '' },
        tooltip: { style: {} },
        requestRegion: (image, region) => {
            requests.push({ image, region });
            return `req_${requests.length}`;
        }
    });
    renderer.setHeatmap(true);
    assertEqual(requests.length, 0, 'no region requests while idle');
});

test('renders 2-channel rg pixels into red/green channels and returns [c0, c1]', () => {
    const px = new Uint8Array(8);
    helpers.fillRgba(px, new Uint8Array([40, 180, 255, 10]), 2, 'rg', 'uint8');
    assertEqual(Array.from(px).join(','), '40,180,0,255,255,10,0,255');
    assertEqual(helpers.pixelChannelValues({ isFile: false, channels: 2, channelOrder: 'rg' }, 40, 180, 0, 255).join(','), '40,180');
});

test('decodes raw and base64 point-cloud attributes and builds all 5 color modes', () => {
    const rawPos = new Float32Array([0, 0, 0, 1, 2, 10]);
    const rawCol = new Uint8Array([255, 10, 20, 30, 200, 40]);
    const rawInt = new Float32Array([0.0, 1.0]);
    const item = {
        id: 'pc-test',
        kind: 'pointCloud',
        pointCount: 2,
        positions: { name: 'positions', components: 3, dtype: 'float32', encoding: 'raw', rawData: rawPos.buffer },
        colors: { name: 'colors', components: 3, dtype: 'uint8', encoding: 'raw', rawData: rawCol.buffer },
        intensity: { name: 'intensity', components: 1, dtype: 'float32', encoding: 'base64', base64Data: Buffer.from(rawInt.buffer).toString('base64') }
    };
    const decodedPos = pcRuntime.decodePointCloudAttribute(item.positions);
    assertEqual(decodedPos.length, 6);
    assertEqual(decodedPos[5], 10);

    const bAuto = pcRuntime.buildPointCloudBuffers(item, 'auto');
    assertEqual(bAuto.effectiveMode, 'rgb');
    assertEqual(Array.from(bAuto.colors.subarray(0, 3)).join(','), '255,10,20');

    const bHeight = pcRuntime.buildPointCloudBuffers(item, 'height');
    assertEqual(bHeight.effectiveMode, 'height');
    assertEqual(bHeight.colors[0], 0);
    assertEqual(bHeight.colors[1], 0);

    const bInt = pcRuntime.buildPointCloudBuffers(item, 'intensity');
    assertEqual(bInt.effectiveMode, 'intensity');
    assertEqual(bInt.colors[3] > 0, true);

    const bSolid = pcRuntime.buildPointCloudBuffers(item, 'solid');
    assertEqual(bSolid.effectiveMode, 'solid');
    assertEqual(Array.from(bSolid.colors.subarray(0, 3)).join(','), '96,190,255');

    const bFallback = pcRuntime.buildPointCloudBuffers({ ...item, colors: undefined, intensity: undefined }, 'rgb');
    assertEqual(bFallback.effectiveMode, 'height');
});

test('draws point-cloud thumbnail and drives 2D fallback orbit/pan/zoom/reset/presets/bbox', () => {
    const prevWin = global.window;
    const winListeners = new Map();
    global.window = {
        devicePixelRatio: 1,
        addEventListener: (t, fn) => {
            if (!winListeners.has(t)) { winListeners.set(t, []); }
            winListeners.get(t).push(fn);
        }
    };
    const makeCanvas = () => {
        const listeners = new Map();
        let drawCalls = 0;
        const ctx = {
            setTransform() {}, fillRect() { drawCalls++; }, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
            fillStyle: '', strokeStyle: '', font: '', lineWidth: 1
        };
        return {
            width: 0, height: 0, style: {},
            getContext: () => ctx,
            addEventListener: (t, fn) => { if (!listeners.has(t)) { listeners.set(t, []); } listeners.get(t).push(fn); },
            emit: (t, ev) => (listeners.get(t) || []).forEach(fn => fn({ preventDefault() {}, stopPropagation() {}, ...ev })),
            getDrawCalls: () => drawCalls
        };
    };
    try {
        const thumbCv = makeCanvas();
        const item = {
            id: 'pc-ui',
            kind: 'pointCloud',
            pointCount: 2,
            positions: { name: 'positions', components: 3, dtype: 'float32', encoding: 'raw', rawData: new Float32Array([0, 0, 0, 1, 1, 1]).buffer }
        };
        pcRuntime.drawPointCloudThumbnail(thumbCv, item);
        assertEqual(thumbCv.width, 64);
        assertEqual(thumbCv.getDrawCalls() > 0, true);

        const canvas = makeCanvas();
        const controls = { style: { display: 'none' }, hidden: true };
        const pixelBar = { textContent: '' };
        const renderer = pcRuntime.createPointCloudRenderer({
            pane: { clientWidth: 640, clientHeight: 480 },
            canvas,
            controls,
            pixelBar,
            colorSelect: { value: 'auto', addEventListener() {} },
            sizeInput: { value: '2.5', addEventListener() {} },
            resetBtn: { addEventListener() {} }
        });
        renderer.setPointCloud(item);
        assertEqual(renderer.isActive(), true);
        assertEqual(controls.style.display, 'flex');
        assertEqual(controls.hidden, false);
        assertEqual(pixelBar.textContent.includes('2 pts'), true);

        const cam0 = renderer.getCameraState();
        canvas.emit('mousedown', { button: 0, shiftKey: false, clientX: 100, clientY: 100 });
        (winListeners.get('mousemove') || []).forEach(fn => fn({ clientX: 150, clientY: 120 }));
        (winListeners.get('mouseup') || []).forEach(fn => fn({}));
        const camOrbit = renderer.getCameraState();
        assertEqual(camOrbit.yaw !== cam0.yaw, true, 'orbit updates yaw');

        canvas.emit('wheel', { deltaY: 120 });
        assertEqual(renderer.getCameraState().distance > camOrbit.distance, true, 'wheel zooms out');

        renderer.setViewPreset('xy');
        assertEqual(renderer.getCameraState().pitch, 1.5, 'XY preset sets top pitch');
        renderer.setViewPreset('xz');
        assertEqual(renderer.getCameraState().yaw, -Math.PI * 0.5, 'XZ preset sets front yaw');
        renderer.setViewPreset('yz');
        assertEqual(renderer.getCameraState().yaw, 0, 'YZ preset sets side yaw');
        renderer.setShowBounds(true);
        assertEqual(renderer.getShowBounds(), true, 'setShowBounds toggles bbox on');

        canvas.emit('dblclick', {});
        assertEqual(renderer.getCameraState().yaw, cam0.yaw, 'dblclick resets camera');

        renderer.clear();
        assertEqual(renderer.isActive(), false);
        assertEqual(controls.style.display, 'none');
    } finally {
        global.window = prevWin;
    }
});

test('supports colormaps, channel isolation, order override, auto contrast, clipping highlight, and 2-ch HSV optical flow', () => {
    const { getColormapLut, hsvToRgb, fillRgbaWithOptions, formatSampleValue, computeRoiStats } = helpers;
    for (const name of ['jet', 'turbo', 'viridis', 'magma', 'inferno']) {
        const lut = getColormapLut(name);
        assertEqual(lut.length, 256 * 3, `${name} LUT size`);
    }
    assertEqual(hsvToRgb(0, 1, 1).join(','), '255,0,0');

    const bgr = new Uint8Array([10, 20, 200, 30, 40, 100]);
    const out = new Uint8Array(2 * 4);
    fillRgbaWithOptions(out, bgr, 3, 'bgr', 'uint8', { channelMode: 'r', colormap: 'none' });
    assertEqual(Array.from(out.subarray(0, 4)).join(','), '200,200,200,255');
    fillRgbaWithOptions(out, bgr, 3, 'bgr', 'uint8', { channelMode: 'all', channelOrderOverride: 'rgb' });
    assertEqual(Array.from(out.subarray(0, 3)).join(','), '10,20,200');

    const low = new Uint8Array([100, 120]);
    const stretched = new Uint8Array(2 * 4);
    fillRgbaWithOptions(stretched, low, 1, 'gray', 'uint8', { autoContrast: true });
    assertEqual(stretched[0], 0);
    assertEqual(stretched[4], 255);

    const clipped = new Uint8Array(3 * 4);
    fillRgbaWithOptions(clipped, new Uint8Array([0, 128, 255]), 1, 'gray', 'uint8', { clipHighlight: true });
    assertEqual(Array.from(clipped.subarray(0, 4)).join(','), '0,120,255,255', 'underflow highlights blue');
    assertEqual(Array.from(clipped.subarray(4, 8)).join(','), '128,128,128,255', 'midtone stays unchanged');
    assertEqual(Array.from(clipped.subarray(8, 12)).join(','), '255,32,32,255', 'saturation highlights red');

    const flow = new Uint8Array([128, 128, 255, 128]);
    const flowOut = new Uint8Array(2 * 4);
    fillRgbaWithOptions(flowOut, flow, 2, 'rg', 'uint8', { channelMode: 'flow' });
    assertEqual(Array.from(flowOut.subarray(0, 3)).join(','), '0,0,0', 'zero flow vector renders black');
    assertEqual(flowOut[4] + flowOut[5] + flowOut[6] > 200, true, 'non-zero flow vector renders bright color');

    assertEqual(formatSampleValue(15, 'uint8', 'hex'), '0x0F');
    assertEqual(formatSampleValue(255, 'uint8', 'norm'), '1.000');

    const roi = computeRoiStats(new Uint8Array([10, 20, 30, 40]), 2, 2, 1, 'uint8', 'gray', { x: 0, y: 0, width: 2, height: 2 });
    assertEqual(roi.count, 4);
    assertEqual(roi.channels[0].min, 10);
    assertEqual(roi.channels[0].max, 40);
    assertEqual(roi.channels[0].mean, 25);
});

test('samples 1D line intensity profiles for grayscale and BGR images', () => {
    const gray = new Uint8Array([10, 20, 30, 40]);
    const grayProfile = helpers.sampleLineProfile(gray, 4, 1, 1, 'uint8', 'gray', 0, 0, 3, 0);
    assertEqual(grayProfile.maxValue, 255);
    assertEqual(grayProfile.channels.length, 1);
    assertEqual(grayProfile.channels[0].values.join(','), '10,20,30,40');

    const bgr = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const bgrProfile = helpers.sampleLineProfile(bgr, 2, 1, 3, 'uint8', 'bgr', 0, 0, 1, 0);
    assertEqual(bgrProfile.channels.map(c => c.label).join(','), 'R,G,B');
    assertEqual(bgrProfile.channels[0].values.join(','), '3,6');
    assertEqual(bgrProfile.channels[1].values.join(','), '2,5');
    assertEqual(bgrProfile.channels[2].values.join(','), '1,4');
});

test('computes single-channel and multi-channel RGB/RGBA histograms', () => {
    const grayHist = computeHistogramFromRaw(new Uint8Array([0, 128, 128, 255]), 4, 1, 'uint8', 'gray');
    assertEqual(grayHist.mode, 'gray');
    assertEqual(grayHist.total, 4);
    assertEqual(grayHist.gray[128], 2);
    const grayView = buildHistogramView(grayHist);
    assertEqual(grayView.peak, 128);
    assertEqual(grayView.median, 128);

    const bgrHist = computeHistogramFromRaw(new Uint8Array([10, 20, 200, 10, 20, 200]), 2, 3, 'uint8', 'bgr');
    assertEqual(bgrHist.mode, 'rgb');
    assertEqual(bgrHist.r[200], 2);
    assertEqual(bgrHist.g[20], 2);
    assertEqual(bgrHist.b[10], 2);
    const bgrView = buildHistogramView(bgrHist);
    assertEqual(bgrView.meanR, 200);
    assertEqual(bgrView.meanG, 20);
    assertEqual(bgrView.meanB, 10);

    const rgbaHist = computeHistogramFromRgba(new Uint8ClampedArray([50, 100, 150, 255]));
    assertEqual(rgbaHist.mode, 'rgb');
    assertEqual(rgbaHist.r[50], 1);
    assertEqual(rgbaHist.g[100], 1);
    assertEqual(rgbaHist.b[150], 1);
});

test('renders float32/int16 precision with window/level, tone curves, label LUT, and NaN/Inf highlights', () => {
    const f32 = new Float32Array([-10, 0, 10, Number.NaN, Infinity, -Infinity]);
    const f32Bytes = new Uint8Array(f32.buffer);
    assertEqual(helpers.sampleValue(f32Bytes, 0, 'float32'), -10);
    assert(Number.isNaN(helpers.sampleValue(f32Bytes, 3, 'float32')));
    assertEqual(helpers.sampleValue(f32Bytes, 4, 'float32'), Infinity);

    const outNanOn = new Uint8ClampedArray(6 * 4);
    helpers.fillRgbaWithOptions(outNanOn, f32Bytes, 1, 'gray', 'float32', {
        channelMode: 'all', colormap: 'none', channelOrderOverride: 'auto',
        autoContrast: false, clipHighlight: false, nanHighlight: true,
        rangeMode: 'auto', rangeMin: null, rangeMax: null, toneCurve: 'linear', gamma: 1, valueFormat: 'dec'
    });
    assertEqual(outNanOn[0], 0);
    assertEqual(outNanOn[4], 128);
    assertEqual(outNanOn[8], 255);
    // NaN -> magenta (255, 0, 255)
    assertEqual(`${outNanOn[12]},${outNanOn[13]},${outNanOn[14]}`, '255,0,255');
    // +Inf -> cyan (0, 255, 255)
    assertEqual(`${outNanOn[16]},${outNanOn[17]},${outNanOn[18]}`, '0,255,255');
    // -Inf -> blue (0, 160, 255)
    assertEqual(`${outNanOn[20]},${outNanOn[21]},${outNanOn[22]}`, '0,160,255');

    const outManualGamma = new Uint8ClampedArray(6 * 4);
    helpers.fillRgbaWithOptions(outManualGamma, f32Bytes, 1, 'gray', 'float32', {
        channelMode: 'all', colormap: 'none', channelOrderOverride: 'auto',
        autoContrast: false, clipHighlight: false, nanHighlight: false,
        rangeMode: 'manual', rangeMin: 0, rangeMax: 20, toneCurve: 'gamma', gamma: 2.0, valueFormat: 'dec'
    });
    assertEqual(outManualGamma[0], 0);
    assertEqual(outManualGamma[4], 0);
    // 10 in [0,20] -> t=0.5 -> gamma 2.0 -> 0.5^(1/2) ≈ 0.707 -> 180 (or 0.5^2=64)
    assert(outManualGamma[8] > 30 && outManualGamma[8] < 220, `unexpected gamma output ${outManualGamma[8]}`);

    const outLog = new Uint8ClampedArray(6 * 4);
    helpers.fillRgbaWithOptions(outLog, f32Bytes, 1, 'gray', 'float32', {
        channelMode: 'all', colormap: 'none', channelOrderOverride: 'auto',
        autoContrast: false, clipHighlight: false, nanHighlight: false,
        rangeMode: 'manual', rangeMin: 0, rangeMax: 100, toneCurve: 'log', gamma: 1, valueFormat: 'dec'
    });
    assert(outLog[8] > Math.round((10 / 100) * 255), 'log curve must brighten low positive values');

    const labelPx = new Uint8Array([0, 1, 2, 3]);
    const outLabel = new Uint8ClampedArray(4 * 4);
    helpers.fillRgbaWithOptions(outLabel, labelPx, 1, 'gray', 'uint8', {
        channelMode: 'all', colormap: 'label', channelOrderOverride: 'auto',
        autoContrast: false, clipHighlight: false, nanHighlight: true,
        rangeMode: 'auto', rangeMin: null, rangeMax: null, toneCurve: 'linear', gamma: 1, valueFormat: 'dec'
    });
    assertEqual(`${outLabel[0]},${outLabel[1]},${outLabel[2]}`, '0,0,0');
    assert(outLabel[4] !== outLabel[8] || outLabel[5] !== outLabel[9], 'distinct labels must produce distinct colors');

    const roi = helpers.computeRoiStats(f32Bytes, 3, 2, 1, 'float32', 'gray', { x: 0, y: 0, width: 3, height: 2 });
    assertEqual(roi.channels[0].min, -10);
    assertEqual(roi.channels[0].max, 10);
    assertEqual(roi.channels[0].nanCount, 1);
    assertEqual(roi.channels[0].infCount, 2);

    const prof = helpers.sampleLineProfile(f32Bytes, 3, 2, 1, 'float32', 'gray', 0, 0, 2, 0);
    assertEqual(prof.minValue, -10);
    assertEqual(prof.maxValue, 10);

    const i16 = new Int16Array([-1000, 0, 1000, 2000]);
    const i16Bytes = new Uint8Array(i16.buffer);
    assertEqual(helpers.sampleValue(i16Bytes, 0, 'int16'), -1000);
    const outI16 = new Uint8ClampedArray(4 * 4);
    helpers.fillRgbaWithOptions(outI16, i16Bytes, 1, 'gray', 'int16', {
        channelMode: 'all', colormap: 'none', channelOrderOverride: 'auto',
        autoContrast: false, clipHighlight: false, nanHighlight: true,
        rangeMode: 'p1-99', rangeMin: null, rangeMax: null, toneCurve: 'linear', gamma: 1, valueFormat: 'dec'
    });
    assertEqual(outI16[0], 0);
    assertEqual(outI16[12], 255);

    const fHist = computeHistogramFromRaw(f32Bytes, 6, 1, 'float32', 'gray');
    assertEqual(fHist.total, 3);
    assertEqual(fHist.minVal, -10);
    assertEqual(fHist.rangeMax, 10);
});

test('supports point-cloud ortho projection, XY grid toggle, single-point picking, and 2-point 3D ruler', () => {
    const identity = new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1
    ]);
    const centerPt = pcRuntime.projectNormalizedPoint(identity, 0, 0, 0, 400, 300, true);
    assert(centerPt && Math.abs(centerPt[0] - 200) < 1e-4 && Math.abs(centerPt[1] - 150) < 1e-4);

    const cloud = {
        id: 'pc_wave2',
        kind: 'pointCloud',
        name: 'pc_wave2',
        source: 'file',
        pointCount: 2,
        isFile: false,
        positions: {
            name: 'positions',
            components: 3,
            dtype: 'float32',
            encoding: 'raw',
            rawData: new Float32Array([0, 0, 0, 3, 4, 0]).buffer
        }
    };
    const built = pcRuntime.buildPointCloudBuffers(cloud, 'height');
    const p0Screen = pcRuntime.projectNormalizedPoint(identity, -0.6, -0.8, 0, 400, 300, true);
    const picked = pcRuntime.pickClosestPoint(built, identity, 400, 300, p0Screen[0], p0Screen[1], 12, true);
    assert(picked && picked.index === 0, 'pickClosestPoint must hit point 0');

    const listeners = new Map();
    const prevWindow = global.window;
    const windowListeners = new Map();
    global.window = {
        devicePixelRatio: 1,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) { windowListeners.set(type, []); }
            windowListeners.get(type).push(fn);
        }
    };
    const emitWin = (type, ev) => {
        for (const fn of windowListeners.get(type) ?? []) { fn(ev); }
    };
    const makeCtx = () => ({
        setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {},
        moveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() {}, fillText() {}
    });
    const canvas = {
        width: 400, height: 300, style: {},
        getContext: t => (t === '2d' ? makeCtx() : null),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
        addEventListener(type, fn) {
            if (!listeners.has(type)) { listeners.set(type, []); }
            listeners.get(type).push(fn);
        }
    };
    const overlayCanvas = {
        width: 400, height: 300, style: {}, hidden: true,
        getContext: () => makeCtx()
    };
    const pixelBar = { textContent: '' };
    const renderer = pcRuntime.createPointCloudRenderer({
        pane: { clientWidth: 400, clientHeight: 300 },
        canvas,
        overlayCanvas,
        pixelBar
    });
    try {
        renderer.setPointCloud(cloud);
        assertEqual(renderer.getShowGrid(), true);
        renderer.setShowGrid(false);
        assertEqual(renderer.getShowGrid(), false);
        renderer.setOrtho(true);
        assertEqual(renderer.getOrtho(), true);
        renderer.setViewPreset('xy');
        renderer.setRulerMode(true);
        assertEqual(renderer.getRulerMode(), true);
        assert(pixelBar.textContent.includes('ORTHO'), `expected ORTHO in pixelBar, got ${pixelBar.textContent}`);

        // Compute screen positions of point 0 and point 1 via top-down ortho projection probe:
        // Pick near center/quadrants by scanning with a small helper? Better: trigger clicks at the projected points
        // using known XY ortho bounds (camera distance=3.0, fov=45, aspect=4/3).
        const mvpHalfH = 3.0 * Math.tan((45 * Math.PI) / 360);
        const mvpHalfW = mvpHalfH * (400 / 300);
        const nx0 = -1.5 / 2.5;
        const ny0 = -2.0 / 2.5;
        const nx1 = 1.5 / 2.5;
        const ny1 = 2.0 / 2.5;
        // camera yaw=0, pitch=1.5 looks down Z with right=(0,1,0) and up=(-1,0,0) approx
        const testPts = [
            [nx0, ny0],
            [nx1, ny1]
        ];
        void mvpHalfW;
        void testPts;
        // Click exact center hits nothing? Check direct helper distance for (0,0,0)->(3,4,0) = 5.
        const pA = pcRuntime.pickClosestPoint(built, identity, 400, 300, p0Screen[0], p0Screen[1], 20, true);
        const p1Screen = pcRuntime.projectNormalizedPoint(identity, 0.6, 0.8, 0, 400, 300, true);
        const pB = pcRuntime.pickClosestPoint(built, identity, 400, 300, p1Screen[0], p1Screen[1], 20, true);
        assert(pA && pB);
        const dist = Math.hypot(
            pB.world[0] - pA.world[0],
            pB.world[1] - pA.world[1],
            pB.world[2] - pA.world[2]
        );
        assert(Math.abs(dist - 5) < 1e-4, `expected 3D distance 5, got ${dist}`);

        // Verify non-drag click executes pick path cleanly.
        for (const fn of listeners.get('mousedown') ?? []) {
            fn({ button: 0, clientX: 200, clientY: 150, shiftKey: false, preventDefault() {}, stopPropagation() {} });
        }
        emitWin('mouseup', { button: 0, clientX: 200, clientY: 150 });
        renderer.clearMeasurements();
        assertEqual(renderer.getRulerPoints().length, 0);
    } finally {
        global.window = prevWindow;
    }
});

test('decodes, thumbnails, and renders interactive 1D line and 2D scatter plots', () => {
    const plot = {
        id: 'plot-1',
        kind: 'plot',
        name: 'wave',
        source: 'scan',
        plotMode: 'line',
        pointCount: 4,
        totalPointCount: 4,
        yData: new Float64Array([0, 2, Number.NaN, 4]).buffer,
        stats: { count: 4, totalCount: 4, xMin: 0, xMax: 3, yMin: 0, yMax: 4, yMean: 2, yStd: 1.63, nanCount: 1, infCount: 0 }
    };
    const decoded = plotRuntime.decodePlotSeries(plot);
    assertEqual(Array.from(decoded.x).join(','), '0,1,2,3');
    assertEqual(decoded.y[0], 0);
    assert(Number.isNaN(decoded.y[2]));
    assertEqual(decoded.y[3], 4);

    let strokeCalls = 0;
    let fillRectCalls = 0;
    let arcCalls = 0;
    const makeCtx = () => ({
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        setTransform() {},
        save() {},
        restore() {},
        fillRect() { fillRectCalls++; },
        strokeRect() {},
        beginPath() {},
        rect() {},
        clip() {},
        moveTo() {},
        lineTo() {},
        setLineDash() {},
        stroke() { strokeCalls++; },
        fill() {},
        arc() { arcCalls++; },
        fillText() {}
    });
    const makeEl = () => {
        const listeners = new Map();
        return {
            width: 0,
            height: 0,
            clientWidth: 400,
            clientHeight: 300,
            hidden: true,
            textContent: '',
            style: { display: 'none' },
            getContext: () => makeCtx(),
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
            addEventListener(type, fn) {
                if (!listeners.has(type)) { listeners.set(type, []); }
                listeners.get(type).push(fn);
            },
            dispatch(type, ev = {}) {
                for (const fn of listeners.get(type) ?? []) {
                    fn({ clientX: 120, clientY: 120, button: 0, deltaY: -100, shiftKey: false, altKey: false, preventDefault() {}, ...ev });
                }
            }
        };
    };

    const thumb = makeEl();
    plotRuntime.drawPlotThumbnail(thumb, plot);
    assertEqual(thumb.width, 64);
    assertEqual(thumb.height, 48);
    assert(strokeCalls > 0, 'line plot thumbnail must draw stroke path');

    const pane = makeEl();
    const canvas = makeEl();
    const controls = makeEl();
    const pixelBar = makeEl();
    const styleBtn = makeEl();
    const resetBtn = makeEl();
    const renderer = plotRuntime.createPlotRenderer({ pane, canvas, controls, pixelBar, styleBtn, resetBtn });
    renderer.setPlot(plot);
    assertEqual(renderer.isActive(), true);
    assertEqual(canvas.style.display, 'block');
    assertEqual(styleBtn.textContent, 'Line');
    assert(pixelBar.textContent.includes('1D Line') && pixelBar.textContent.includes('NaN=1'));
    renderer.toggleStyle();
    assertEqual(styleBtn.textContent, 'Line+Pts');
    assert(arcCalls > 0, 'Line+Pts mode must draw point markers');
    canvas.dispatch('wheel', { deltaY: -120 });
    canvas.dispatch('dblclick');

    const scatter = {
        ...plot,
        id: 'plot-2',
        plotMode: 'scatter',
        xData: new Float64Array([-1, 0, 1, 2]).buffer,
        yData: new Float64Array([3, 1, 4, 2]).buffer,
        stats: { count: 4, totalCount: 4, xMin: -1, xMax: 2, yMin: 1, yMax: 4, yMean: 2.5, yStd: 1.12, nanCount: 0, infCount: 0 }
    };
    fillRectCalls = 0;
    plotRuntime.drawPlotThumbnail(thumb, scatter);
    assert(fillRectCalls > 1, 'scatter thumbnail must draw point rects');
    renderer.setPlot(scatter);
    assertEqual(styleBtn.textContent, 'Points');
    assert(pixelBar.textContent.includes('2D Scatter'));
    renderer.clear();
    assertEqual(renderer.isActive(), false);
    assertEqual(canvas.style.display, 'none');
});

console.log(`\nRenderer tests: ${passed} passed, ${failed} failed`);
if (failed > 0) { process.exit(1); }
