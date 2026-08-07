const { getImageRendererHelpersScript } = require('../out/webview/imageRendererScript');

const helpers = new Function(`${getImageRendererHelpersScript()}; return { fillRgba, sampleValue, rawChannelValues, sampleToDisplayByte, prepareHiDpiCanvas };`)();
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

console.log(`\nRenderer tests: ${passed} passed, ${failed} failed`);
if (failed > 0) { process.exit(1); }
