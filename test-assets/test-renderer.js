const { getImageRendererHelpersScript } = require('../out/webview/imageRendererScript');
const { getViewportRendererScript } = require('../out/webview/viewportRendererScript');

const helpers = new Function(`${getImageRendererHelpersScript()}; return { fillRgba, sampleValue, rawChannelValues, sampleToDisplayByte, prepareHiDpiCanvas, pixelChannelValues };`)();
const viewportRuntime = new Function(
    `${getImageRendererHelpersScript()}\n${getViewportRendererScript()}; ` +
    'return { createViewportRenderer, alignedTileDestination };'
)();
const createViewportRenderer = viewportRuntime.createViewportRenderer;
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
    const first = viewportRuntime.alignedTileDestination(
        { left: 0, top: 0, width: 256, height: 256 },
        1.13,
        0.37,
        0.21,
        1.25
    );
    const second = viewportRuntime.alignedTileDestination(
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

console.log(`\nRenderer tests: ${passed} passed, ${failed} failed`);
if (failed > 0) { process.exit(1); }
