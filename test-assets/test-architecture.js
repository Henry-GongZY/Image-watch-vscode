const { inferImageLayout, isValidBase64ByteLength, isValidImageSize } = require('../out/core/imageLayout');
const { VisualizationStore } = require('../out/core/visualizationStore');
const { FileLoaderRegistry, normalizeExtension } = require('../out/files/fileLoaderRegistry');
const { disposeDecoder, validateImageData, validateRawImageData } = require('../out/files/libRawLoader');
const { FileImageDataStore } = require('../out/files/fileImageDataStore');
const { parseDebugVariableSelection } = require('../out/debug/debugVariableContext');
const manifest = require('../package.json');

let passed = 0;
let failed = 0;
const pendingTests = [];

function test(name, fn) {
    const run = async () => {
        try {
            await fn();
            console.log('  PASS:', name);
            passed++;
        } catch (error) {
            console.error('  FAIL:', name, error.message);
            failed++;
        }
    };
    pendingTests.push(run());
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

console.log('\n[Architecture] point clouds and reserved containers');

const { parsePointCloudWatchExpression, buildPointCloudVisualization } = require('../out/core/pointCloud');

test('parses @pc(), pc:, and pointcloud: explicit watch expressions', () => {
    assertEqual(parsePointCloudWatchExpression('@pc(my_pts)').explicit, true);
    assertEqual(parsePointCloudWatchExpression('@pc(my_pts)').innerExpression, 'my_pts');
    assertEqual(parsePointCloudWatchExpression('@pc(a.get(0))').innerExpression, 'a.get(0)');
    assertEqual(parsePointCloudWatchExpression('pointcloud:cloud_arr').explicit, true);
    assertEqual(parsePointCloudWatchExpression('pc: arr[:, :3]').innerExpression, 'arr[:, :3]');
    assertEqual(parsePointCloudWatchExpression('normal_img').explicit, false);
    assertEqual(parsePointCloudWatchExpression('@pc(a) + b').explicit, false);
});

test('loads ASCII, binary LE, and binary BE PLY point clouds with colors/intensity', async () => {
    const registry = new FileLoaderRegistry();
    assert(registry.extensions().includes('ply'));
    assert(registry.extensions().includes('pcd'));

    const asciiPly = Buffer.from([
        'ply',
        'format ascii 1.0',
        'element vertex 2',
        'property float x',
        'property float y',
        'property float z',
        'property uchar red',
        'property uchar green',
        'property uchar blue',
        'property float intensity',
        'end_header',
        '1.0 2.0 3.0 255 128 0 0.5',
        '-1.0 0.5 4.0 0 64 255 0.9'
    ].join('\n'));
    const loadedAscii = await registry.load({ id: 'p1', name: 'a.ply', extension: 'ply', bytes: asciiPly });
    assertEqual(loadedAscii.item.kind, 'pointCloud');
    assertEqual(loadedAscii.item.pointCount, 2);
    assertEqual(new Float32Array(loadedAscii.item.positions.rawData)[0], 1);
    assertEqual(new Uint8Array(loadedAscii.item.colors.rawData)[0], 255);
    assertEqual(new Float32Array(loadedAscii.item.intensity.rawData)[0], 0.5);

    const headerLe = Buffer.from([
        'ply',
        'format binary_little_endian 1.0',
        'element comment_meta 1',
        'property list uchar uchar payload',
        'element vertex 2',
        'property float x',
        'property float y',
        'property float z',
        'end_header\n'
    ].join('\n'));
    const metaBytes = Buffer.from([2, 0xaa, 0xbb]);
    const vertsLe = Buffer.alloc(24);
    [1, 2, 3, 4, 5, 6].forEach((v, i) => vertsLe.writeFloatLE(v, i * 4));
    const loadedLe = await registry.load({ id: 'p2', name: 'le.ply', extension: 'ply', bytes: Buffer.concat([headerLe, metaBytes, vertsLe]) });
    assertEqual(loadedLe.item.pointCount, 2);
    assertEqual(new Float32Array(loadedLe.item.positions.rawData)[5], 6);

    const headerBe = Buffer.from([
        'ply',
        'format binary_big_endian 1.0',
        'element vertex 1',
        'property float x',
        'property float y',
        'property float z',
        'property float red',
        'property float green',
        'property float blue',
        'end_header\n'
    ].join('\n'));
    const vertsBe = Buffer.alloc(24);
    [2.5, -1.5, 0.5, 1.0, 0.0, 0.5].forEach((v, i) => vertsBe.writeFloatBE(v, i * 4));
    const loadedBe = await registry.load({ id: 'p3', name: 'be.ply', extension: 'ply', bytes: Buffer.concat([headerBe, vertsBe]) });
    assertEqual(new Float32Array(loadedBe.item.positions.rawData)[0], 2.5);
    assertEqual(Array.from(new Uint8Array(loadedBe.item.colors.rawData)).join(','), '255,0,128');
});

function encodeLzfLiteralOnly(input) {
    const chunks = [];
    for (let i = 0; i < input.length; i += 32) {
        const slice = input.subarray(i, Math.min(i + 32, input.length));
        chunks.push(Buffer.from([slice.length - 1]), slice);
    }
    return Buffer.concat(chunks);
}

test('loads ASCII, binary, and binary_compressed LZF PCD point clouds with packed RGB', async () => {
    const registry = new FileLoaderRegistry();

    const rgbFloat = new Float32Array(new Uint32Array([0x00ff8040]).buffer)[0];
    const asciiPcd = Buffer.from([
        'VERSION 0.7',
        'FIELDS x y z rgb',
        'SIZE 4 4 4 4',
        'TYPE F F F F',
        'COUNT 1 1 1 1',
        'WIDTH 2',
        'HEIGHT 1',
        'POINTS 2',
        'DATA ascii',
        `1 2 3 ${rgbFloat}`,
        '4 5 6 0'
    ].join('\n'));
    const loadedAscii = await registry.load({ id: 'pcd1', name: 'a.pcd', extension: 'pcd', bytes: asciiPcd });
    assertEqual(loadedAscii.item.pointCount, 2);
    assertEqual(Array.from(new Uint8Array(loadedAscii.item.colors.rawData).subarray(0, 3)).join(','), '255,128,64');

    const binHeader = Buffer.from([
        'VERSION 0.7',
        'FIELDS x y z intensity',
        'SIZE 4 4 4 4',
        'TYPE F F F F',
        'WIDTH 2',
        'HEIGHT 1',
        'POINTS 2',
        'DATA binary\n'
    ].join('\n'));
    const binBody = Buffer.alloc(32);
    [1, 2, 3, 0.25, 4, 5, 6, 0.75].forEach((v, i) => binBody.writeFloatLE(v, i * 4));
    const loadedBin = await registry.load({ id: 'pcd2', name: 'b.pcd', extension: 'pcd', bytes: Buffer.concat([binHeader, binBody]) });
    assertEqual(loadedBin.item.pointCount, 2);
    assertEqual(new Float32Array(loadedBin.item.intensity.rawData)[1], 0.75);

    const compHeader = Buffer.from([
        'VERSION 0.7',
        'FIELDS x y z rgb',
        'SIZE 4 4 4 4',
        'TYPE F F F U',
        'WIDTH 2',
        'HEIGHT 1',
        'POINTS 2',
        'DATA binary_compressed\n'
    ].join('\n'));
    // Columnar layout: x0,x1, y0,y1, z0,z1, rgb0,rgb1
    const unpacked = Buffer.alloc(32);
    unpacked.writeFloatLE(1, 0); unpacked.writeFloatLE(4, 4);
    unpacked.writeFloatLE(2, 8); unpacked.writeFloatLE(5, 12);
    unpacked.writeFloatLE(3, 16); unpacked.writeFloatLE(6, 20);
    unpacked.writeUInt32LE(0x00112233, 24); unpacked.writeUInt32LE(0x00445566, 28);
    const compressed = encodeLzfLiteralOnly(unpacked);
    const sizesBuf = Buffer.alloc(8);
    sizesBuf.writeUInt32LE(compressed.length, 0);
    sizesBuf.writeUInt32LE(unpacked.length, 4);
    const loadedComp = await registry.load({ id: 'pcd3', name: 'c.pcd', extension: 'pcd', bytes: Buffer.concat([compHeader, sizesBuf, compressed]) });
    assertEqual(loadedComp.item.pointCount, 2);
    assertEqual(new Float32Array(loadedComp.item.positions.rawData)[3], 4);
    assertEqual(Array.from(new Uint8Array(loadedComp.item.colors.rawData).subarray(3, 6)).join(','), '68,85,102');
});

test('reconciles PointCloudVisualization by contentFingerprint instead of JSON.stringify on ArrayBuffers', () => {
    const store = new VisualizationStore();
    const pc1 = buildPointCloudVisualization({
        id: 'pc-1',
        name: 'cloud',
        source: 'scan',
        positions: new Float32Array([0, 0, 0, 1, 1, 1])
    });
    const pc1Same = buildPointCloudVisualization({
        id: 'pc-2',
        name: 'cloud',
        source: 'scan',
        positions: new Float32Array([0, 0, 0, 1, 1, 1])
    });
    const pc2Diff = buildPointCloudVisualization({
        id: 'pc-3',
        name: 'cloud',
        source: 'scan',
        positions: new Float32Array([0, 0, 0, 9, 9, 9])
    });
    assert(store.reconcileItem('scan:cloud', pc1));
    assertEqual(store.reconcileItem('scan:cloud', pc1Same), false, 'identical cloud must report unchanged');
    assertEqual(store.reconcileItem('scan:cloud', pc2Diff), true, 'modified cloud rawData must report changed');
    assertEqual(store.list()[0].id, 'pc-1');
});

test('recognizes Eigen, LibTorch, PCL/Open3D, Python point clouds, and Rust containers in context menu and selection parser', () => {
    const menu = manifest.contributes.menus['debug/variables/context'].find(
        item => item.command === 'image-watch-vscode.visualizeDebugVariable'
    );
    for (const token of ['rust', 'Eigen::', 'Tensor', 'pcl::PointCloud', 'open3d::geometry::PointCloud', 'ImageBuffer', 'ndarray::', 'open3d', 'trimesh']) {
        assert(menu.when.includes(token), `context menu when clause missing ${token}`);
    }
    for (const [name, type] of [
        ['mat', 'Eigen::MatrixXf'],
        ['t', 'at::Tensor'],
        ['pc', 'pcl::PointCloud<pcl::PointXYZRGB>'],
        ['o3d', 'open3d::geometry::PointCloud'],
        ['rimg', 'image::ImageBuffer<image::Rgb<u8>, Vec<u8>>'],
        ['rnd', 'ndarray::ArrayBase<ndarray::OwnedRepr<f32>, ndarray::Ix2>'],
        ['rpc', 'alloc::vec::Vec<[f32; 3]>'],
        ['pypc', 'open3d.geometry.PointCloud']
    ]) {
        const sel = parseDebugVariableSelection({ sessionId: 's', variable: { name, type } });
        assert(sel && sel.expression === name, `parseDebugVariableSelection failed for ${type}`);
    }
});

Promise.all(pendingTests).then(() => {
    console.log(`\nArchitecture tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) { process.exit(1); }
});
