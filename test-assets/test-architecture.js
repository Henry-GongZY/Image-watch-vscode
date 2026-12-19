const { inferImageLayout, isValidBase64ByteLength, isValidImageSize } = require('../out/core/imageLayout');
const { VisualizationStore } = require('../out/core/visualizationStore');
const { FileLoaderRegistry, normalizeExtension } = require('../out/files/fileLoaderRegistry');
const { disposeDecoder, validateImageData, validateRawImageData } = require('../out/files/libRawLoader');
const { FileImageDataStore } = require('../out/files/fileImageDataStore');
const { parseDebugVariableSelection } = require('../out/debug/debugVariableContext');
const manifest = require('../package.json');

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
    if (!condition) { throw new Error(message || 'assertion failed'); }
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message || 'value'}: expected ${expected}, got ${actual}`);
    }
}

console.log('\n[Architecture] image layout inference');

test('infers HW grayscale layout', () => {
    const layout = inferImageLayout([480, 640]);
    assert(layout);
    assertEqual(layout.transform, 'hw');
    assertEqual(layout.channels, 1);
});

test('infers HWC and CHW layouts', () => {
    assertEqual(inferImageLayout([480, 640, 3]).transform, 'hwc');
    assertEqual(inferImageLayout([3, 480, 640]).transform, 'chw');
});

test('infers first image from NHWC and NCHW batches', () => {
    assertEqual(inferImageLayout([8, 224, 224, 3]).transform, 'nhwc-first');
    assertEqual(inferImageLayout([8, 3, 224, 224]).transform, 'nchw-first');
});

test('rejects non-image tensor shapes', () => {
    assertEqual(inferImageLayout([8, 16, 32]), null);
    assertEqual(inferImageLayout([100]), null);
});

test('validates exact base64 byte lengths', () => {
    const data = Buffer.alloc(17).toString('base64');
    assert(isValidBase64ByteLength(data, 17));
    assert(!isValidBase64ByteLength(data, 19));
});

test('accepts 16000x16000 and line-scan dimensions up to 131072 while enforcing pixel cap', () => {
    assert(isValidImageSize({ width: 16000, height: 16000, channels: 4 }));
    assert(isValidImageSize({ width: 65536, height: 2048, channels: 1 }));
    assert(!isValidImageSize({ width: 131073, height: 100, channels: 3 }));
    assert(!isValidImageSize({ width: 65536, height: 65536, channels: 1 }));
});

console.log('\n[Architecture] visualization store');

test('preserves nested evaluateName expressions selected from the debug variables tree', () => {
    const selected = parseDebugVariableSelection({
        sessionId: 'cpp-session',
        variable: {
            name: 'image',
            type: 'cv::Mat',
            evaluateName: 'pipeline.frames[0].image'
        }
    });
    assert(selected);
    assertEqual(selected.sessionId, 'cpp-session');
    assertEqual(selected.expression, 'pipeline.frames[0].image');
    assertEqual(selected.type, 'cv::Mat');
});

test('falls back to a top-level debug variable name when evaluateName is absent', () => {
    const selected = parseDebugVariableSelection({
        sessionId: 'cpp-session',
        container: { name: 'Locals', variablesReference: 1 },
        variable: { name: 'bgr_image', type: 'cv::Mat' }
    });
    assert(selected);
    assertEqual(selected.expression, 'bgr_image');
});

test('accepts a top-level cv::cuda::GpuMat variable', () => {
    const selected = parseDebugVariableSelection({
        sessionId: 'cpp-session',
        variable: { name: 'gpu_image', type: 'cv::cuda::GpuMat' }
    });
    assert(selected);
    assertEqual(selected.expression, 'gpu_image');
});

test('reconstructs a nested member when the parent has evaluateName', () => {
    const selected = parseDebugVariableSelection({
        sessionId: 'cpp-session',
        container: {
            name: 'pipeline',
            type: 'DebugPipeline',
            evaluateName: 'pipeline'
        },
        variable: { name: 'image', type: 'cv::Mat' }
    });
    assert(selected);
    assertEqual(selected.expression, 'pipeline.image');
});

test('rejects unsupported debug variables without a debugger-provided evaluateName', () => {
    assertEqual(parseDebugVariableSelection({
        sessionId: 'python-session',
        variable: { name: 'value', type: 'int' }
    }), null);
});

test('contributes an inline zoom action for supported debug variables', () => {
    const command = manifest.contributes.commands.find(
        item => item.command === 'image-watch-vscode.visualizeDebugVariable'
    );
    const menu = manifest.contributes.menus['debug/variables/context'].find(
        item => item.command === 'image-watch-vscode.visualizeDebugVariable'
    );
    assert(command);
    assertEqual(command.icon, '$(zoom-in)');
    assert(menu);
    assert(menu.group.startsWith('inline'));
    assert(menu.when.includes('debugState == stopped'));
    assert(!menu.when.includes('variableEvaluateNamePresent'));
    assert(menu.when.includes('cv::.*Mat'));
    assert(menu.when.includes('GpuMat'));
    assert(menu.when.includes('ndarray'));
});

test('contributes a persistent Image Watch debug variables view', () => {
    const view = manifest.contributes.views.debug.find(
        item => item.id === 'image-watch-vscode.debugVariables'
    );
    const refresh = manifest.contributes.commands.find(
        item => item.command === 'image-watch-vscode.refreshDebugVariables'
    );
    const viewMenu = manifest.contributes.menus['view/title'].find(
        item => item.command === 'image-watch-vscode.refreshDebugVariables'
    );
    assert(view);
    assertEqual(view.name, 'Image Watch Variables');
    assert(refresh);
    assert(viewMenu);
    assertEqual(viewMenu.when, 'view == image-watch-vscode.debugVariables');
});

function image(id, name, source) {
    return {
        id,
        kind: 'image',
        name,
        source,
        width: 2,
        height: 2,
        channels: 1,
        dtype: 'uint8',
        channelOrder: 'gray',
        encoding: 'base64',
        base64Data: 'AAAAAA==',
        contentFingerprint: 'fingerprint-a',
        isFile: source === 'file'
    };
}

test('upserts scanned variables by stable key', () => {
    const store = new VisualizationStore();
    store.upsert(image('first', 'img', 'scan'), 'scan:img');
    store.upsert(image('second', 'img', 'scan'), 'scan:img');
    assertEqual(store.list().length, 1);
    assertEqual(store.list()[0].id, 'second');
});

test('tracks and removes watch expressions independently', () => {
    const store = new VisualizationStore();
    store.addWatchExpression('tensor');
    store.upsert(image('watch-id', 'tensor', 'watch'), 'watch:tensor');
    assert(store.hasWatchExpressions());
    store.removeById('watch-id');
    assert(!store.hasWatchExpressions());
});

test('tracks watch refresh states and replaces stale images', () => {
    const store = new VisualizationStore();
    store.addWatchExpression('tensor');
    store.setWatchStatus('tensor', 'refreshing');
    assertEqual(store.list()[0].kind, 'watchStatus');
    assertEqual(store.list()[0].watchStatus, 'refreshing');

    store.upsert(image('watch-id', 'tensor', 'watch'), 'watch:tensor');
    assertEqual(store.list()[0].watchStatus, 'normal');
    const stableId = store.list()[0].id;

    store.setWatchStatus('tensor', 'invalid', 'Expression is no longer available.');
    assertEqual(store.list()[0].kind, 'watchStatus');
    assertEqual(store.list()[0].watchStatus, 'invalid');
    assertEqual(store.list()[0].watchError, 'Expression is no longer available.');
    assertEqual(store.list()[0].id, stableId);

    store.upsert(image('watch-id-2', 'tensor', 'watch'), 'watch:tensor');
    assertEqual(store.list()[0].kind, 'image');
    assertEqual(store.list()[0].watchStatus, 'normal');
    assertEqual(store.list()[0].id, 'watch-id-2');
});

test('debug cleanup preserves file visualizations', () => {
    const store = new VisualizationStore();
    store.addFile(image('file-id', 'photo.png', 'file'));
    store.upsert(image('scan-id', 'img', 'scan'));
    store.clearDebugItems();
    assertEqual(store.list().length, 1);
    assertEqual(store.list()[0].source, 'file');
});

test('reorders one visible group without moving other sources', () => {
    const store = new VisualizationStore();
    store.upsert(image('local-a', 'a', 'scan'), 'scan:a');
    store.upsert(image('watch-a', 'watch', 'watch'), 'watch:watch');
    store.upsert(image('local-b', 'b', 'scan'), 'scan:b');
    store.reorder(['local-b', 'local-a']);
    assertEqual(store.list().map(item => item.id).join(','), 'local-b,watch-a,local-a');
});

console.log('\n[Architecture] file loaders');

test('normalizes dotted and uppercase file extensions', () => {
    assertEqual(normalizeExtension('.DNG'), 'dng');
    assertEqual(normalizeExtension(' PNG '), 'png');
});

test('registers encoded and camera RAW image extensions', () => {
    const extensions = new FileLoaderRegistry().extensions();
    assert(extensions.includes('png'));
    assert(extensions.includes('dng'));
    assert(extensions.includes('cr3'));
    assert(extensions.includes('nef'));
});

test('validates LibRaw pixel dimensions and byte lengths', () => {
    validateImageData({
        width: 2,
        height: 1,
        colors: 3,
        bits: 8,
        dataSize: 6,
        data: new Uint8Array(6)
    });
});

test('rejects truncated LibRaw output', () => {
    let rejected = false;
    try {
        validateImageData({
            width: 2,
            height: 2,
            colors: 3,
            bits: 8,
            dataSize: 11,
            data: new Uint8Array(11)
        });
    } catch {
        rejected = true;
    }
    assert(rejected);
});

test('accepts validated 16-bit LibRaw output', () => {
    validateImageData({
        width: 2,
        height: 1,
        colors: 3,
        bits: 16,
        dataSize: 12,
        data: new Uint16Array(6)
    });
});

test('rejects LibRaw output the renderer cannot represent', () => {
    let rejected = false;
    try {
        validateImageData({
            width: 1,
            height: 1,
            colors: 3,
            bits: 32,
            dataSize: 12,
            data: new Uint32Array(3)
        });
    } catch {
        rejected = true;
    }
    assert(rejected);
});

test('reconciles unchanged images without replacing their stable identity or payload', () => {
    const store = new VisualizationStore();
    const initial = image('stable-id', 'img', 'scan');
    assert(store.reconcileSource('scan', [initial]));

    const next = {
        ...image('new-generated-id', 'img', 'scan'),
        encoding: 'dap',
        base64Data: undefined,
        dataSource: { kind: 'dap', expression: 'img', frameId: 9, byteLength: 4 }
    };
    assertEqual(store.reconcileSource('scan', [next]), false);
    assertEqual(store.list()[0].id, 'stable-id');
    assertEqual(store.list()[0].encoding, 'base64');
    assertEqual(store.list()[0].base64Data, 'AAAAAA==');
    assertEqual(store.list()[0].dataSource.frameId, 9);
});

test('updates changed images in place and removes missing scan results', () => {
    const store = new VisualizationStore();
    store.reconcileSource('scan', [image('stable-id', 'img', 'scan')]);
    store.addFile(image('file-id', 'photo.png', 'file'));

    const changed = { ...image('generated-id', 'img', 'scan'), contentFingerprint: 'fingerprint-b' };
    assert(store.reconcileSource('scan', [changed]));
    assertEqual(store.list().find(item => item.source === 'scan').id, 'stable-id');
    assertEqual(store.list().find(item => item.source === 'scan').contentFingerprint, 'fingerprint-b');

    assert(store.reconcileSource('scan', []));
    assertEqual(store.list().length, 1);
    assertEqual(store.list()[0].source, 'file');
});

test('cleans up LibRaw decoders across wrapper API variants', () => {
    let disposed = false;
    disposeDecoder({ dispose: () => { disposed = true; } });
    assert(disposed);

    let deleted = false;
    disposeDecoder({ delete: () => { deleted = true; } });
    assert(deleted);

    disposeDecoder({});
});

test('validates the raw sensor plane dimensions and byte length', () => {
    validateRawImageData({
        raw_width: 3,
        raw_height: 2,
        width: 2,
        height: 1,
        top_margin: 1,
        left_margin: 1,
        data: new Uint16Array(6)
    });
});

test('reads stepped multi-channel uint16 RAW regions', () => {
    const store = new FileImageDataStore();
    store.add('rgb-raw', {
        width: 2,
        height: 2,
        channels: 3,
        dtype: 'uint16',
        channelOrder: 'rgb',
        values: new Uint16Array([
            1, 2, 3, 4, 5, 6,
            7, 8, 9, 10, 11, 12
        ])
    });
    const bytes = store.readRegion('rgb-raw', { x: 0, y: 0, width: 2, height: 1 });
    assert(bytes);
    const values = Array.from(new Uint16Array(bytes.buffer));
    assertEqual(values.join(','), '1,2,3,4,5,6');
});

console.log(`\nArchitecture tests: ${passed} passed, ${failed} failed`);
if (failed > 0) { process.exit(1); }
