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
    assert(!isValidBase64ByteLength(data, 16));
    assert(!isValidBase64ByteLength(data, 18));
    assert(!isValidBase64ByteLength(data, 19));
    assert(!isValidBase64ByteLength('A', 1));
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

test('parses @mem raw memory expressions and rejects invalid syntax', () => {
    const { parseRawMemoryExpression, isRawMemoryExpression, splitTopLevelArgs } = require('../out/core/rawMemoryExpression');
    assert(isRawMemoryExpression('@mem(ptr, u8, rgb, 64, 48)'));
    assert(!isRawMemoryExpression('mat_a'));
    assertEqual(splitTopLevelArgs('a(1, 2), b[3, 4], "x,y"').length, 3);
    const parsed = parseRawMemoryExpression('@MEM(buf.data(), float32, rgb, w, h, w * 12)');
    assert(parsed);
    assertEqual(parsed.addrExpr, 'buf.data()');
    assertEqual(parsed.format.nativeFormat, 'float32');
    assertEqual(parsed.format.elementBytes, 4);
    assertEqual(parsed.channels, 3);
    assertEqual(parsed.channelOrder, 'rgb');
    assertEqual(parsed.widthExpr, 'w');
    assertEqual(parsed.heightExpr, 'h');
    assertEqual(parsed.strideExpr, 'w * 12');
    assertEqual(parseRawMemoryExpression('@mem(ptr, bogus, rgb, 4, 4)'), null);
    assertEqual(parseRawMemoryExpression('@mem(ptr, u8, rgb, 4)'), null);
    assertEqual(parseRawMemoryExpression('@mem(ptr, u8, 5, 4, 4)'), null);
});

test('parses and executes all watch operators including nested composition', () => {
    const { parseWatchOperator, applyWatchOperator } = require('../out/core/watchOperators');
    assertEqual(parseWatchOperator('@pc(cloud)'), null);
    assertEqual(parseWatchOperator('@mem(ptr, u8, 1, 4, 4)'), null);
    assert(parseWatchOperator('@diff(a, b)'));
    assert(parseWatchOperator('@norm(@band(rgb, r))'));

    const mkImg = (name, w, h, ch, order, vals, dtype = 'uint8') => {
        const bytes = dtype === 'uint16'
            ? new Uint8Array(new Uint16Array(vals).buffer.slice(0))
            : new Uint8Array(vals);
        return {
            id: name, kind: 'image', name, source: 'watch', width: w, height: h,
            channels: ch, dtype, channelOrder: order, encoding: 'raw',
            pixelData: bytes.buffer, isFile: false
        };
    };

    const a = mkImg('a', 2, 2, 1, 'gray', [10, 20, 30, 40]);
    const b = mkImg('b', 2, 2, 1, 'gray', [10, 30, 50, 20]);
    const diff = applyWatchOperator(parseWatchOperator('@diff(a, b)'), [a, b], { id: 'd', name: '@diff(a, b)' });
    assertEqual(Array.from(new Uint8Array(diff.pixelData)).join(','), '0,10,20,20');
    assert(diff.typeInfo.includes('max=20') && diff.typeInfo.includes('psnr='));

    const bgr = mkImg('bgr', 2, 1, 3, 'bgr', [1, 2, 200, 3, 4, 100]);
    const bandR = applyWatchOperator(parseWatchOperator('@band(bgr, r)'), [bgr], { id: 'br', name: '@band(bgr, r)' });
    assertEqual(bandR.channels, 1);
    assertEqual(Array.from(new Uint8Array(bandR.pixelData)).join(','), '200,100');

    const normed = applyWatchOperator(parseWatchOperator('@norm(a)'), [a], { id: 'n', name: '@norm(a)' });
    assertEqual(Array.from(new Uint8Array(normed.pixelData)).join(','), '0,85,170,255');

    const clamped = applyWatchOperator(parseWatchOperator('@clamp(a, 20, 30)'), [a], { id: 'cl', name: '@clamp(a, 20, 30)' });
    assertEqual(Array.from(new Uint8Array(clamped.pixelData)).join(','), '0,0,255,255');

    const threshed = applyWatchOperator(parseWatchOperator('@thresh(a, 25)'), [a], { id: 'th', name: '@thresh(a, 25)' });
    assertEqual(Array.from(new Uint8Array(threshed.pixelData)).join(','), '0,0,255,255');

    const flipH = applyWatchOperator(parseWatchOperator('@flip(a, h)'), [a], { id: 'fh', name: '@flip(a, h)' });
    assertEqual(Array.from(new Uint8Array(flipH.pixelData)).join(','), '20,10,40,30');

    const flipV = applyWatchOperator(parseWatchOperator('@flip(a, v)'), [a], { id: 'fv', name: '@flip(a, v)' });
    assertEqual(Array.from(new Uint8Array(flipV.pixelData)).join(','), '30,40,10,20');

    const rot90 = applyWatchOperator(parseWatchOperator('@rot90(a)'), [a], { id: 'r90', name: '@rot90(a)' });
    assertEqual(Array.from(new Uint8Array(rot90.pixelData)).join(','), '30,10,40,20');

    const rot180 = applyWatchOperator(parseWatchOperator('@rot180(a)'), [a], { id: 'r180', name: '@rot180(a)' });
    assertEqual(Array.from(new Uint8Array(rot180.pixelData)).join(','), '40,30,20,10');

    const rot270 = applyWatchOperator(parseWatchOperator('@rot270(a)'), [a], { id: 'r270', name: '@rot270(a)' });
    assertEqual(Array.from(new Uint8Array(rot270.pixelData)).join(','), '20,40,10,30');

    const rect = mkImg('rect', 3, 2, 1, 'gray', [1, 2, 3, 4, 5, 6]);
    const cropped = applyWatchOperator(parseWatchOperator('@crop(rect, 1, 0, 2, 2)'), [rect], { id: 'cr', name: '@crop(rect, 1, 0, 2, 2)' });
    assertEqual(cropped.width, 2);
    assertEqual(cropped.height, 2);
    assertEqual(Array.from(new Uint8Array(cropped.pixelData)).join(','), '2,3,5,6');

    const nestedNormDiff = applyWatchOperator(parseWatchOperator('@norm(@diff(a, b))'), [diff], { id: 'nd', name: '@norm(@diff(a, b))' });
    assertEqual(Array.from(new Uint8Array(nestedNormDiff.pixelData)).join(','), '0,128,255,255');
});

test('encodes valid PNG-32, NumPy .npy v1.0, and roundtrip ASCII .ply exports', async () => {
    const zlib = require('node:zlib');
    const { imageVisualizationToRgba, encodePng, encodeNpy, encodePly } = require('../out/core/exportEncoder');
    const { buildPointCloudVisualization } = require('../out/core/pointCloud');

    const bgr = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const rgba = imageVisualizationToRgba({ width: 2, height: 1, channels: 3, dtype: 'uint8', channelOrder: 'bgr' }, bgr);
    assertEqual(Array.from(rgba).join(','), '30,20,10,255,60,50,40,255');

    const png = encodePng(2, 1, rgba);
    assertEqual(Buffer.from(png.subarray(0, 8)).toString('hex'), '89504e470d0a1a0a');
    assertEqual(Buffer.from(png.subarray(12, 16)).toString('ascii'), 'IHDR');
    assertEqual(Buffer.from(png.subarray(37, 41)).toString('ascii'), 'IDAT');
    const idatLen = Buffer.from(png).readUInt32BE(33);
    const idat = png.subarray(41, 41 + idatLen);
    const scanlines = zlib.inflateSync(idat);
    assertEqual(scanlines[0], 0);
    assertEqual(Array.from(scanlines.subarray(1)).join(','), Array.from(rgba).join(','));
    assertEqual(Buffer.from(png.subarray(41 + idatLen + 8, 41 + idatLen + 12)).toString('ascii'), 'IEND');

    const npy = encodeNpy([1, 2, 3], 'uint8', bgr);
    assertEqual(Buffer.from(npy.subarray(0, 6)).toString('latin1'), '\x93NUMPY');
    const hdrLen = Buffer.from(npy).readUInt16LE(8);
    assertEqual((10 + hdrLen) % 64, 0, 'npy header must align to 64 bytes');
    const hdr = Buffer.from(npy.subarray(10, 10 + hdrLen)).toString('ascii');
    assert(hdr.includes("'descr': '|u1'") && hdr.includes("'shape': (1, 2, 3)"));
    assertEqual(Array.from(npy.subarray(10 + hdrLen)).join(','), Array.from(bgr).join(','));

    const pc = buildPointCloudVisualization({
        id: 'pc-exp',
        name: 'exp',
        source: 'scan',
        positions: new Float32Array([1, 2, 3, -4, 5, 6]),
        colors: new Uint8Array([255, 0, 128, 0, 255, 64]),
        intensity: new Float32Array([0.5, 1.5])
    });
    const plyBytes = encodePly(pc);
    const loadedResult = await new FileLoaderRegistry().load({ id: 'reloaded', name: 'exp.ply', extension: 'ply', bytes: plyBytes });
    const loaded = loadedResult.item;
    assertEqual(loaded.pointCount, 2);
    assertEqual(Array.from(new Float32Array(loaded.positions.rawData)).join(','), '1,2,3,-4,5,6');
    assertEqual(Array.from(new Uint8Array(loaded.colors.rawData)).join(','), '255,0,128,0,255,64');
    assertEqual(Array.from(new Float32Array(loaded.intensity.rawData)).join(','), '0.5,1.5');

    assertEqual(manifest.contributes.configuration.properties['imageWatch.persistWatchExpressions'].default, true);
});

test('inspects float buffers for NaN/Inf health diagnostics', () => {
    const { inspectNativeFloatBuffer, formatFloatHealthWarning } = require('../out/debug/nativeScalar');
    const mixed = new Float32Array([0.25, Number.NaN, Infinity, 0.75]);
    const health = inspectNativeFloatBuffer(new Uint8Array(mixed.buffer), 'float32');
    assert(health);
    assertEqual(health.finiteCount, 2);
    assertEqual(health.nanCount, 1);
    assertEqual(health.posInfCount, 1);
    assertEqual(health.negInfCount, 0);
    assertEqual(health.min, 0.25);
    assertEqual(health.max, 0.75);
    assertEqual(formatFloatHealthWarning(new Uint8Array(mixed.buffer), 'float32'), ' [NaN:1 Inf:1]');

    const clean = new Float32Array([0.0, 0.5, 1.0]);
    assertEqual(formatFloatHealthWarning(new Uint8Array(clean.buffer), 'float32'), '');
    assertEqual(inspectNativeFloatBuffer(new Uint8Array([1, 2, 3]), 'uint8'), null);
});

test('renames watch expressions in place while preserving order and id', () => {
    const store = new VisualizationStore();
    store.addWatchExpression('alpha');
    store.addWatchExpression('beta');
    store.setWatchStatus('alpha', 'refreshing');
    store.setWatchStatus('beta', 'refreshing');
    const alphaId = store.list()[0].id;

    assertEqual(store.renameWatchExpression('alpha', 'alpha_norm'), true);
    assertEqual(store.getWatchExpressions().join(','), 'alpha_norm,beta');
    assertEqual(store.list()[0].id, alphaId);
    assertEqual(store.list()[0].name, 'alpha_norm');
    assertEqual(store.renameWatchExpression('alpha_norm', 'beta'), false, 'must reject duplicate target');
    assertEqual(store.renameWatchExpression('missing', 'gamma'), false, 'must reject unknown source');
});

test('contributes editor visualizeSelection command and context menu', () => {
    const command = manifest.contributes.commands.find(
        item => item.command === 'image-watch-vscode.visualizeSelection'
    );
    const editorMenu = manifest.contributes.menus['editor/context'].find(
        item => item.command === 'image-watch-vscode.visualizeSelection'
    );
    const paletteMenu = manifest.contributes.menus.commandPalette.find(
        item => item.command === 'image-watch-vscode.visualizeSelection'
    );
    assert(command, 'visualizeSelection command must exist');
    assert(editorMenu, 'editor/context entry must exist');
    assert(editorMenu.when.includes('debugState == stopped') && editorMenu.when.includes('editorHasSelection'));
    assertEqual(editorMenu.group, 'debug@2');
    assert(paletteMenu && paletteMenu.when.includes('editorHasSelection'));
});

test('preserves native float/signed precision in displayDtypeForNativeFormat and encodeNativePixelsForDisplay', () => {
    const { displayDtypeForNativeFormat, encodeNativePixelsForDisplay } = require('../out/debug/nativeScalar');
    assertEqual(displayDtypeForNativeFormat('uint8'), 'uint8');
    assertEqual(displayDtypeForNativeFormat('bool'), 'uint8');
    assertEqual(displayDtypeForNativeFormat('uint16'), 'uint16');
    assertEqual(displayDtypeForNativeFormat('int8'), 'int16');
    assertEqual(displayDtypeForNativeFormat('int16'), 'int16');
    assertEqual(displayDtypeForNativeFormat('int32'), 'int32');
    assertEqual(displayDtypeForNativeFormat('float16'), 'float32');
    assertEqual(displayDtypeForNativeFormat('bfloat16'), 'float32');
    assertEqual(displayDtypeForNativeFormat('float32'), 'float32');
    assertEqual(displayDtypeForNativeFormat('float64'), 'float64');

    const srcF32 = new Float32Array([-2.5, 0, 1.25, 42.0]);
    const encF32 = encodeNativePixelsForDisplay(new Uint8Array(srcF32.buffer), 'float32', 'float32');
    assertEqual(Array.from(new Float32Array(encF32.buffer, encF32.byteOffset, 4)).join(','), '-2.5,0,1.25,42');

    const srcI16 = new Int16Array([-1024, 0, 512, 32000]);
    const encI16 = encodeNativePixelsForDisplay(new Uint8Array(srcI16.buffer), 'int16', 'int16');
    assertEqual(Array.from(new Int16Array(encI16.buffer, encI16.byteOffset, 4)).join(','), '-1024,0,512,32000');

    // float16 1.0 = 0x3C00, -2.0 = 0xC000
    const f16 = new Uint16Array([0x3c00, 0xc000]);
    const encF16 = encodeNativePixelsForDisplay(new Uint8Array(f16.buffer), 'float16', 'float32');
    assertEqual(Array.from(new Float32Array(encF16.buffer, encF16.byteOffset, 2)).join(','), '1,-2');
});

test('exports float32 and int16 images cleanly with encodeNpy and finite-range imageVisualizationToRgba', () => {
    const { encodeNpy, imageVisualizationToRgba } = require('../out/core/exportEncoder');
    const f32 = new Float32Array([-1.0, 0.0, 1.0, Number.NaN]);
    const npyF32 = encodeNpy([2, 2], 'float32', new Uint8Array(f32.buffer));
    const headerLenF = npyF32[8] | (npyF32[9] << 8);
    const headerF = Buffer.from(npyF32.subarray(10, 10 + headerLenF)).toString('latin1');
    assert(headerF.includes("'<f4'"), `expected '<f4' in NPY header, got ${headerF}`);
    const payloadF = npyF32.subarray(10 + headerLenF);
    const roundF = new Float32Array(payloadF.buffer.slice(payloadF.byteOffset, payloadF.byteOffset + payloadF.byteLength));
    assertEqual(roundF[0], -1.0);
    assert(Number.isNaN(roundF[3]));

    const rgbaF = imageVisualizationToRgba({ width: 2, height: 2, channels: 1, dtype: 'float32', channelOrder: 'gray' }, new Uint8Array(f32.buffer));
    assertEqual(rgbaF[0], 0);
    assertEqual(rgbaF[4], 128);
    assertEqual(rgbaF[8], 255);

    const i16 = new Int16Array([-100, 0, 100, 300]);
    const npyI16 = encodeNpy([2, 2], 'int16', new Uint8Array(i16.buffer));
    const headerLenI = npyI16[8] | (npyI16[9] << 8);
    const headerI = Buffer.from(npyI16.subarray(10, 10 + headerLenI)).toString('latin1');
    assert(headerI.includes("'<i2'"), `expected '<i2' in NPY header, got ${headerI}`);
    const rgbaI = imageVisualizationToRgba({ width: 2, height: 2, channels: 1, dtype: 'int16', channelOrder: 'gray' }, new Uint8Array(i16.buffer));
    assertEqual(rgbaI[0], 0);
    assertEqual(rgbaI[12], 255);
});

test('supports @overlay, @slice, @grid parsing and float/overlay/stitch execution', () => {
    const {
        applyOverlay,
        applyWatchOperator,
        parseWatchOperator,
        stitchImageGrid
    } = require('../out/core/watchOperators');

    const sliceAst = parseWatchOperator('@slice(tensor, 2, 1)');
    assert(sliceAst && sliceAst.name === 'slice');
    assertEqual(sliceAst.params.join(','), '2,1');

    const gridAst = parseWatchOperator('@grid(tensor, 3, 9)');
    assert(gridAst && gridAst.name === 'grid');
    assertEqual(gridAst.params.join(','), '3,9');

    const overlayAst = parseWatchOperator('@overlay(img, mask, 0.5)');
    assert(overlayAst && overlayAst.name === 'overlay');
    assertEqual(overlayAst.imageExpressions.length, 2);
    assertEqual(overlayAst.params[0], '0.5');

    const img = {
        id: 'base', kind: 'image', name: 'base', source: 'watch',
        width: 2, height: 1, channels: 1, dtype: 'uint8', channelOrder: 'gray',
        encoding: 'raw', isFile: false,
        pixelData: new Uint8Array([0, 100]).buffer
    };
    const mask = {
        id: 'mask', kind: 'image', name: 'mask', source: 'watch',
        width: 2, height: 1, channels: 1, dtype: 'uint8', channelOrder: 'gray',
        encoding: 'raw', isFile: false,
        pixelData: new Uint8Array([0, 2]).buffer
    };
    const overlaid = applyOverlay(img, mask, 0.5, { id: 'ov', name: '@overlay(base, mask, 0.5)' });
    const oBytes = new Uint8Array(overlaid.pixelData);
    assertEqual(overlaid.channels, 3);
    assertEqual(oBytes[0], 0);
    assert(oBytes[3] !== 100 || oBytes[4] !== 100 || oBytes[5] !== 100, 'non-zero mask pixel must be tinted');

    const s0 = { ...img, id: 's0', pixelData: new Uint8Array([10, 20]).buffer };
    const s1 = { ...img, id: 's1', pixelData: new Uint8Array([30, 40]).buffer };
    const s2 = { ...img, id: 's2', pixelData: new Uint8Array([50, 60]).buffer };
    const grid = stitchImageGrid([s0, s1, s2], 2, { id: 'gr', name: '@grid(t, 2, 3)' });
    // gap = 1 -> outW = 2*2 + 1 = 5, outH = 2*1 + 1 = 3
    assertEqual(grid.width, 5);
    assertEqual(grid.height, 3);
    const gBytes = new Uint8Array(grid.pixelData);
    assertEqual(gBytes[0], 10);
    assertEqual(gBytes[1], 20);
    assertEqual(gBytes[3], 30);
    assertEqual(gBytes[4], 40);
    assertEqual(gBytes[10], 50);

    // Float32 @diff preserves float32 precision with signed values.
    const fA = { ...img, dtype: 'float32', pixelData: new Float32Array([1.5, -2.0]).buffer };
    const fB = { ...img, dtype: 'float32', pixelData: new Float32Array([0.5, 1.0]).buffer };
    const fDiff = applyWatchOperator(parseWatchOperator('@diff(a,b)'), [fA, fB], { id: 'df', name: '@diff(a,b)' });
    assertEqual(fDiff.dtype, 'float32');
    assertEqual(Array.from(new Float32Array(fDiff.pixelData)).join(','), '1,3');
});

test('loads scientific .npy, .pfm, .pgm/.ppm, and uncompressed/compressed .tiff files', async () => {
    const registry = new FileLoaderRegistry();
    const { encodeNpy } = require('../out/core/exportEncoder');

    // Helper to build a custom NPY v1.0 buffer.
    const makeNpy = (descr, fortranOrder, shape, payload) => {
        const shapeStr = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(', ')})`;
        let header = `{'descr': '${descr}', 'fortran_order': ${fortranOrder ? 'True' : 'False'}, 'shape': ${shapeStr}, }`;
        const pad = (16 - ((10 + header.length + 1) % 16)) % 16;
        header += ' '.repeat(pad) + '\n';
        const headerBytes = Buffer.from(header, 'latin1');
        const out = Buffer.alloc(10 + headerBytes.length + payload.byteLength);
        out[0] = 0x93;
        out.write('NUMPY', 1, 'ascii');
        out[6] = 1;
        out[7] = 0;
        out.writeUInt16LE(headerBytes.length, 8);
        headerBytes.copy(out, 10);
        Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 10 + headerBytes.length);
        return new Uint8Array(out);
    };

    // 1. .npy float32 image (via encodeNpy)
    const f32 = new Float32Array([-1.5, 0, 2.5, 4.0]);
    const npyF32Res = await registry.load({ id: 'n1', name: 'f.npy', extension: 'npy', bytes: encodeNpy([2, 2], 'float32', new Uint8Array(f32.buffer)) });
    assertEqual(npyF32Res.item.dtype, 'float32');
    assertEqual(npyF32Res.item.width, 2);
    assertEqual(npyF32Res.item.height, 2);
    assertEqual(Array.from(new Float32Array(npyF32Res.item.pixelData)).join(','), '-1.5,0,2.5,4');

    // 2. .npy int16 Fortran-order 2x3 -> row-major [1,2,3,4,5,6]
    const i16ColMajor = new Int16Array([1, 4, 2, 5, 3, 6]);
    const npyFRes = await registry.load({ id: 'n2', name: 'col.npy', extension: 'npy', bytes: makeNpy('<i2', true, [2, 3], new Uint8Array(i16ColMajor.buffer)) });
    assertEqual(npyFRes.item.dtype, 'int16');
    assertEqual(npyFRes.item.width, 3);
    assertEqual(npyFRes.item.height, 2);
    assertEqual(Array.from(new Int16Array(npyFRes.item.pixelData)).join(','), '1,2,3,4,5,6');

    // 3. .npy 4D NCHW -> slice 0 interleaved RGB
    const nchw = new Uint8Array([1, 2, 10, 20, 100, 200]);
    const npy4d = await registry.load({ id: 'n3', name: 'blob.npy', extension: 'npy', bytes: makeNpy('|u1', false, [1, 3, 1, 2], nchw) });
    assertEqual(npy4d.item.channels, 3);
    assertEqual(Array.from(new Uint8Array(npy4d.item.pixelData)).join(','), '1,10,100,2,20,200');

    // 4. .npy [32, 3] float32 -> pointCloud
    const pcVals = new Float32Array(32 * 3);
    pcVals[0] = 1; pcVals[1] = 2; pcVals[2] = 3;
    const npyPc = await registry.load({ id: 'n4', name: 'pts.npy', extension: 'npy', bytes: makeNpy('<f4', false, [32, 3], new Uint8Array(pcVals.buffer)) });
    assertEqual(npyPc.item.kind, 'pointCloud');
    assertEqual(npyPc.item.pointCount, 32);

    // 5. .pfm Pf BE with bottom-up row flip
    const pfmHeader = Buffer.from('Pf\n2 2\n1.0\n', 'ascii');
    const pfmData = Buffer.alloc(16);
    // bottom row (row 1): [10, 20], top row (row 0): [30, 40]
    pfmData.writeFloatBE(10, 0); pfmData.writeFloatBE(20, 4);
    pfmData.writeFloatBE(30, 8); pfmData.writeFloatBE(40, 12);
    const pfmRes = await registry.load({ id: 'p1', name: 'd.pfm', extension: 'pfm', bytes: new Uint8Array(Buffer.concat([pfmHeader, pfmData])) });
    assertEqual(pfmRes.item.dtype, 'float32');
    assertEqual(Array.from(new Float32Array(pfmRes.item.pixelData)).join(','), '30,40,10,20');

    // 6. .pfm PF LE
    const pfLeHeader = Buffer.from('PF\n1 1\n-1.0\n', 'ascii');
    const pfLeData = Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer);
    const pfLeRes = await registry.load({ id: 'p2', name: 'c.pfm', extension: 'pfm', bytes: new Uint8Array(Buffer.concat([pfLeHeader, pfLeData])) });
    assertEqual(pfLeRes.item.channels, 3);
    assert(Math.abs(new Float32Array(pfLeRes.item.pixelData)[2] - 0.3) < 1e-6);

    for (const scale of [2, -0.5]) {
        const sample = Buffer.alloc(4);
        if (scale > 0) { sample.writeFloatBE(6); } else { sample.writeFloatLE(6); }
        const bytes = Buffer.concat([Buffer.from(`Pf\n1 1\n${scale}\n`), sample]);
        const scaled = await registry.load({ id: 'scaled', name: 'scaled.pfm', extension: 'pfm', bytes });
        assertEqual(new Float32Array(scaled.item.pixelData)[0], 6 * Math.abs(scale));
    }

    // 7. .pgm P2 ASCII 8-bit & P5 16-bit BE->LE & .ppm P6
    const p2Bytes = Buffer.from('P2\n# comment\n2 1\n255\n12 240\n', 'ascii');
    const p2Res = await registry.load({ id: 'g1', name: 'a.pgm', extension: 'pgm', bytes: new Uint8Array(p2Bytes) });
    assertEqual(p2Res.item.dtype, 'uint8');
    assertEqual(Array.from(new Uint8Array(p2Res.item.pixelData)).join(','), '12,240');

    const p5Hdr = Buffer.from('P5\n2 1\n65535\n', 'ascii');
    const p5Data = Buffer.alloc(4);
    p5Data.writeUInt16BE(1000, 0);
    p5Data.writeUInt16BE(50000, 2);
    const p5Res = await registry.load({ id: 'g2', name: 'b.pgm', extension: 'pgm', bytes: new Uint8Array(Buffer.concat([p5Hdr, p5Data])) });
    assertEqual(p5Res.item.dtype, 'uint16');
    assertEqual(Array.from(new Uint16Array(p5Res.item.pixelData)).join(','), '1000,50000');

    const p6Res = await registry.load({
        id: 'g3', name: 'c.ppm', extension: 'ppm',
        bytes: new Uint8Array(Buffer.concat([Buffer.from('P6\n1 1\n255\n', 'ascii'), Buffer.from([1, 2, 3])]))
    });
    assertEqual(p6Res.item.channels, 3);
    assertEqual(Array.from(new Uint8Array(p6Res.item.pixelData)).join(','), '1,2,3');

    // 8. Classic baseline uncompressed TIFF (16-bit uint, 32-bit float) and compressed fallback
    const makeTiff = (bits, sampleFormat, compression, payload) => {
        const entryCount = 8;
        const ifdOffset = 8;
        const dataOffset = ifdOffset + 2 + entryCount * 12 + 4;
        const buf = Buffer.alloc(dataOffset + payload.byteLength);
        buf.write('II', 0, 'ascii');
        buf.writeUInt16LE(42, 2);
        buf.writeUInt32LE(ifdOffset, 4);
        buf.writeUInt16LE(entryCount, ifdOffset);
        const writeEntry = (idx, tag, type, count, val) => {
            const off = ifdOffset + 2 + idx * 12;
            buf.writeUInt16LE(tag, off);
            buf.writeUInt16LE(type, off + 2);
            buf.writeUInt32LE(count, off + 4);
            if (type === 3 && count === 1) { buf.writeUInt16LE(val, off + 8); }
            else { buf.writeUInt32LE(val, off + 8); }
        };
        writeEntry(0, 256, 4, 1, 2); // width
        writeEntry(1, 257, 4, 1, 1); // height
        writeEntry(2, 258, 3, 1, bits); // bitsPerSample
        writeEntry(3, 259, 3, 1, compression); // compression
        writeEntry(4, 273, 4, 1, dataOffset); // stripOffsets
        writeEntry(5, 277, 3, 1, 1); // samplesPerPixel
        writeEntry(6, 279, 4, 1, payload.byteLength); // stripByteCounts
        writeEntry(7, 339, 3, 1, sampleFormat); // sampleFormat
        buf.writeUInt32LE(0, ifdOffset + 2 + entryCount * 12);
        Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(buf, dataOffset);
        return new Uint8Array(buf);
    };

    const tiff16 = await registry.load({ id: 't1', name: 'u16.tif', extension: 'tif', bytes: makeTiff(16, 1, 1, new Uint8Array(new Uint16Array([300, 60000]).buffer)) });
    assertEqual(tiff16.item.dtype, 'uint16');
    assertEqual(tiff16.item.encoding, 'raw');
    assertEqual(Array.from(new Uint16Array(tiff16.item.pixelData)).join(','), '300,60000');

    const tiffF32 = await registry.load({ id: 't2', name: 'f32.tiff', extension: 'tiff', bytes: makeTiff(32, 3, 1, new Uint8Array(new Float32Array([-2.5, 9.25]).buffer)) });
    assertEqual(tiffF32.item.dtype, 'float32');
    assertEqual(Array.from(new Float32Array(tiffF32.item.pixelData)).join(','), '-2.5,9.25');

    const tiffCompressed = await registry.load({ id: 't3', name: 'lzw.tiff', extension: 'tiff', bytes: makeTiff(8, 1, 5, new Uint8Array([1, 2])) });
    assertEqual(tiffCompressed.item.encoding, 'base64');
    assertEqual(tiffCompressed.item.isFile, true);
});

test('removes always-true when clause from openPanel keybinding', () => {
    const openPanelBinding = manifest.contributes.keybindings.find(
        binding => binding.command === 'image-watch-vscode.openPanel'
    );
    assert(openPanelBinding, 'openPanel keybinding must exist');
    assert(!String(openPanelBinding.when ?? '').includes('!isMac || true'), 'openPanel keybinding must not contain always-true when clause');
    assertEqual(openPanelBinding.when, undefined);
});

test('builds plots with downsampling, stats, store reconciliation, and CSV export', () => {
    const { buildPlotVisualization, MAX_PLOT_POINTS } = require('../out/core/plot');
    const { encodePlotCsv } = require('../out/core/exportEncoder');
    const store = new VisualizationStore();

    const line = buildPlotVisualization({
        id: 'p1',
        name: 'sig',
        source: 'scan',
        plotMode: 'line',
        y: [1, 2, Number.NaN, 4, Infinity]
    });
    assert(line && line.kind === 'plot');
    assertEqual(line.pointCount, 5);
    assertEqual(line.stats.nanCount, 1);
    assertEqual(line.stats.infCount, 1);
    assertEqual(line.stats.yMin, 1);
    assertEqual(line.stats.yMax, 4);
    assert(line.typeInfo.includes('NaN:1') && line.typeInfo.includes('Inf:1'));

    const lineSame = buildPlotVisualization({
        id: 'p2',
        name: 'sig',
        source: 'scan',
        plotMode: 'line',
        y: [1, 2, Number.NaN, 4, Infinity]
    });
    const lineDiff = buildPlotVisualization({
        id: 'p3',
        name: 'sig',
        source: 'scan',
        plotMode: 'line',
        y: [1, 2, 3, 4, 5]
    });
    assert(store.reconcileItem('scan:sig', line));
    assertEqual(store.reconcileItem('scan:sig', lineSame), false, 'identical plot must report unchanged');
    assertEqual(store.reconcileItem('scan:sig', lineDiff), true, 'modified plot must report changed');
    assertEqual(store.list()[0].id, 'p1');

    const csvLine = Buffer.from(encodePlotCsv(lineDiff)).toString('utf8');
    assertEqual(csvLine, 'index,y\n0,1\n1,2\n2,3\n3,4\n4,5\n');

    const scatter = buildPlotVisualization({
        id: 's1',
        name: 'xy',
        source: 'watch',
        plotMode: 'scatter',
        x: [10, 20],
        y: [30, 40]
    });
    const csvScatter = Buffer.from(encodePlotCsv(scatter)).toString('utf8');
    assertEqual(csvScatter, 'x,y\n10,30\n20,40\n');

    const huge = new Float64Array(MAX_PLOT_POINTS + 500);
    for (let i = 0; i < huge.length; i++) { huge[i] = i * 0.5; }
    const downsampled = buildPlotVisualization({
        id: 'h1',
        name: 'huge',
        source: 'scan',
        plotMode: 'line',
        y: huge
    });
    assert(downsampled && downsampled.pointCount < huge.length);
    assert(downsampled.xData instanceof ArrayBuffer, 'downsampled line plot must retain original X indices');
    assertEqual(downsampled.totalPointCount, huge.length);
});

Promise.all(pendingTests).then(() => {
    console.log(`\nArchitecture tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) { process.exit(1); }
});
