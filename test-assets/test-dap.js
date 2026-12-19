require('./vscode-stub');
const { NumpyExtractor } = require('../out/providers/python/numpyExtractor');
const { PillowExtractor } = require('../out/providers/python/pillowExtractor');
const { TorchTensorExtractor } = require('../out/providers/python/torchTensorExtractor');
const { OpenCvMatExtractor } = require('../out/providers/cpp/openCvMatExtractor');
const { CppVisualizationProvider } = require('../out/providers/cpp/cppProvider');
const { DapClient, DapRequestTimeoutError, DapTargetRunningError } = require('../out/debug/dapClient');
const { DebugVariablesView } = require('../out/debug/debugVariablesView');
const { readMemoryBytes } = require('../out/debug/memory');
const { readDapImageRegion } = require('../out/debug/imageRegion');
const {
    isDebugSessionStopped,
    getDebugSessionStopSequence,
    pauseDebugSession,
    startDebugSession,
    stopDebugSession,
    updateDebugSessionState
} = require('../out/debug/sessionState');

let passed = 0;
let failed = 0;
let reported = false;

function test(name, fn) {
    Promise.resolve()
        .then(fn)
        .then(() => {
            console.log('  PASS:', name);
            passed++;
        })
        .catch(error => {
            console.error('  FAIL:', name, error.message);
            failed++;
        })
        .finally(() => {
            if (!reported && passed + failed === tests.length) {
                reported = true;
                console.log(`\nDAP tests: ${passed} passed, ${failed} failed`);
                if (failed > 0) { process.exitCode = 1; }
            }
        });
}

const tests = [];
function addTest(name, fn) {
    tests.push(name);
    test(name, fn);
}

function assert(condition, message) {
    if (!condition) { throw new Error(message || 'assertion failed'); }
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message || 'value'}: expected ${expected}, got ${actual}`);
    }
}

function makeContext(dap) {
    pauseDebugSession(dap.session.id);
    dap.getActiveFrameId ??= async () => 7;
    return {
        dap,
        frameId: 7,
        source: 'watch',
        createId: (prefix, name) => `${prefix}:${name}`
    };
}

function makeDebugSession(dap) {
    return {
        id: dap.session.id,
        type: dap.session.type,
        async customRequest(command, args) {
            if (command === 'threads') return { threads: [{ id: 1 }] };
            if (command === 'stackTrace') return { stackFrames: [{ id: 7 }] };
            if (command === 'readMemory') {
                return await dap.readMemory(args.memoryReference, args.count, args.offset);
            }
            if (command === 'evaluate') {
                return await dap.evaluate(args.expression, args.frameId, args.context);
            }
            throw new Error(`unexpected debug session request: ${command}`);
        }
    };
}

function makeDap(raw, useMemoryReference) {
    const evaluateCalls = [];
    const readCalls = [];
    return {
        session: { type: 'debugpy' },
        evaluateCalls,
        readCalls,
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [2, 2, 3], dtype: 'uint8' }) };
            }
            if (useMemoryReference && expression.includes("view('uint8')")) {
                return { result: '<memory>', memoryReference: 'python-buffer' };
            }
            return { result: `'${raw.toString('base64')}'` };
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: raw.subarray(offset, offset + count).toString('base64') };
        }
    };
}

console.log('\n[DAP] Python memory transfer');

addTest('tracks stopped and running debugger events', async () => {
    const sessionId = 'session-state-test';
    startDebugSession(sessionId);
    assert(!isDebugSessionStopped(sessionId), 'new sessions start in the running state');
    pauseDebugSession(sessionId);
    assert(isDebugSessionStopped(sessionId), 'an active stack frame should recover a late-activated session');
    startDebugSession(sessionId);
    updateDebugSessionState(sessionId, { type: 'event', event: 'stopped' });
    assert(isDebugSessionStopped(sessionId), 'stopped event should allow DAP inspection');
    assertEqual(getDebugSessionStopSequence(sessionId), 1, 'first stopped sequence');
    updateDebugSessionState(sessionId, { type: 'event', event: 'continued' });
    assert(!isDebugSessionStopped(sessionId), 'continued event should block DAP inspection');
    updateDebugSessionState(sessionId, { type: 'event', event: 'stopped' });
    assertEqual(getDebugSessionStopSequence(sessionId), 2, 'each execution cycle should get a new stop sequence');
    stopDebugSession(sessionId);
    assert(!isDebugSessionStopped(sessionId), 'terminated sessions must not retain a stopped state');
});

addTest('filters synthetic C++ return values from automatic scans', async () => {
    const provider = new CppVisualizationProvider();
    assert(!provider.isCandidate({
        name: 'createBgrGradient returned',
        type: 'cv::Mat &',
        variablesReference: 1
    }));
    assert(!provider.isCandidate({
        name: '$ReturnValue',
        type: 'cv::Mat',
        variablesReference: 2
    }));
    assert(provider.isCandidate({
        name: 'bgr_image',
        type: 'cv::Mat',
        variablesReference: 3
    }));
});

addTest('reads normalized pixels through chunked memory references', async () => {
    const raw = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const dap = makeDap(raw, true);
    const item = await new NumpyExtractor().extract(
        { expression: 'frame', type: 'numpy.ndarray' },
        makeContext(dap)
    );

    assert(item);
    assertEqual(item.encoding, 'raw');
    assertEqual(item.base64Data, undefined);
    assertEqual(Buffer.from(item.pixelData).compare(raw), 0);
    assertEqual(dap.readCalls.length, 2, 'fingerprint and changed payload reads');
    assertEqual(dap.readCalls[0].memoryReference, 'python-buffer');
    assert(!dap.evaluateCalls.some(expression => expression.includes("__import__('base64')")),
        'memory path should not evaluate a Base64 payload');
});

addTest('skips complete Python payload reads when the sampled fingerprint is unchanged', async () => {
    const raw = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const firstDap = makeDap(raw, true);
    const first = await new NumpyExtractor().extract(
        { expression: 'frame', type: 'numpy.ndarray' },
        makeContext(firstDap)
    );
    assert(first && first.contentFingerprint);

    const secondDap = makeDap(raw, true);
    const context = makeContext(secondDap);
    context.previousContentFingerprint = () => first.contentFingerprint;
    const second = await new NumpyExtractor().extract(
        { expression: 'frame', type: 'numpy.ndarray' },
        context
    );

    assert(second);
    assertEqual(second.encoding, 'dap');
    assertEqual(second.base64Data, undefined);
    assertEqual(secondDap.readCalls.length, 1, 'only the sampled fingerprint should be read');
});

addTest('falls back to Base64 when the adapter has no memory reference', async () => {
    const raw = Buffer.from([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
    const dap = makeDap(raw, false);
    const item = await new NumpyExtractor().extract(
        { expression: 'frame', type: 'numpy.ndarray' },
        makeContext(dap)
    );

    assert(item);
    assertEqual(item.encoding, 'raw');
    assertEqual(item.base64Data, undefined);
    assertEqual(Buffer.from(item.pixelData).compare(raw), 0);
    assertEqual(dap.readCalls.length, 0);
    assert(dap.evaluateCalls.some(expression => expression.includes("__import__('base64')")),
        'fallback should evaluate a Base64 payload');
});

addTest('reads multiple DAP memory chunks at explicit offsets', async () => {
    const raw = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const calls = [];
    const reader = {
        async readMemory(reference, count, offset = 0) {
            calls.push({ reference, count, offset });
            return { data: raw.subarray(offset, offset + count).toString('base64') };
        }
    };
    const bytes = await readMemoryBytes(reader, 'buffer', raw.length, 4);

    assert(bytes);
    assertEqual(Buffer.from(bytes).compare(raw), 0);
    assertEqual(calls.map(call => call.offset).join(','), '0,4,8');
    assertEqual(calls.map(call => call.count).join(','), '4,4,1');
});

addTest('rejects truncated memory responses', async () => {
    const bytes = await readMemoryBytes({
        async readMemory() { return { data: Buffer.from([1, 2]).toString('base64') }; }
    }, 'buffer', 4, 4);
    assertEqual(bytes, null);
});

addTest('keeps 16000x16000 NumPy arrays lazy', async () => {
    const evaluateCalls = [];
    const readCalls = [];
    const dap = {
        session: { type: 'debugpy' },
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [16000, 16000, 3], dtype: 'uint16' }) };
            }
            return { result: '<memory>', memoryReference: 'probe-pixel' };
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count).toString('base64') };
        }
    };

    const item = await new NumpyExtractor().extract(
        { expression: 'huge_frame', type: 'numpy.ndarray' },
        makeContext(dap)
    );

    assert(item);
    assertEqual(item.encoding, 'dap');
    assertEqual(item.dtype, 'uint16');
    assertEqual(item.base64Data, undefined);
    assert(item.dataSource && item.dataSource.expression.includes('huge_frame'));
    assertEqual(item.dataSource.byteLength, 16000 * 16000 * 3 * 2);
    assertEqual(readCalls.length, 1);
    assertEqual(readCalls[0].count, 16 * 8 * 3 * 2, 'fingerprint should remain bounded');
    assert(evaluateCalls.some(expression => expression.includes('[0:16000:2000,0:16000:1000,:]')),
        'fingerprint extraction must sample the image with bounded strides');
});

addTest('reads only the requested strided image region', async () => {
    const evaluateCalls = [];
    const readCalls = [];
    const raw = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]);
    const dap = {
        async evaluate(expression) {
            evaluateCalls.push(expression);
            return { result: '<memory>', memoryReference: 'tile-memory' };
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: raw.subarray(offset, offset + count).toString('base64') };
        }
    };
    const bytes = await readDapImageRegion(
        dap,
        { kind: 'dap', expression: 'frame_hwc', frameId: 11, byteLength: 100000 },
        { x: 5, y: 3, width: 2, height: 1, stepX: 4, stepY: 2 },
        3,
        'uint16'
    );

    assert(bytes);
    assertEqual(Buffer.from(bytes).compare(raw), 0);
    assert(evaluateCalls[0].includes('[3:5:2,5:13:4,:]'), 'region slice should preserve offsets and steps');
    assertEqual(readCalls.length, 1);
    assertEqual(readCalls[0].count, 12);
});

addTest('keeps C++ Mat scans lazy and never expands the data pointer', async () => {
    const variableCalls = [];
    const readCalls = [];
    const dap = {
        session: { type: 'cppvsdbg' },
        async getVariables(reference, count) {
            variableCalls.push({ reference, count });
            return [
                { name: 'rows', value: '2048', variablesReference: 0 },
                { name: 'cols', value: '2048', variablesReference: 0 },
                { name: 'channels', value: '3', variablesReference: 0 },
                { name: 'step', value: String(2048 * 3), variablesReference: 0 },
                // A pointer may expose a variablesReference in cppvsdbg. It
                // must be read through memoryReference, never enumerated as
                // millions of child variables.
                { name: 'data', value: '0x1000', variablesReference: 123, memoryReference: 'mat-data' }
            ];
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count, 7).toString('base64') };
        },
        async evaluate() {
            throw new Error('scan should not evaluate C++ methods');
        }
    };

    const scanContext = makeContext(dap);
    scanContext.source = 'scan';
    const item = await new OpenCvMatExtractor().extract(
        { expression: 'large_bgr_image', type: 'cv::Mat', variablesReference: 42 },
        scanContext
    );

    assert(item);
    assertEqual(item.encoding, 'dap');
    assertEqual(item.dataSource.memoryReference, 'mat-data');
    assertEqual(variableCalls.length, 1, 'data pointer must not trigger a variables request');
    assertEqual(readCalls.length, 8, 'scan should read only sampled rows');
    assertEqual(readCalls[0].count, 5763, 'sampled row span should remain bounded');
});

addTest('accepts 20000x20000 CPU cv::Mat values without a full-image read', async () => {
    const readCalls = [];
    const width = 20000;
    const height = 20000;
    const channels = 3;
    const rowStride = width * channels;
    const dap = {
        session: { type: 'cppdbg' },
        async getVariables(reference) {
            assertEqual(reference, 42);
            return [
                { name: 'rows', value: String(height), variablesReference: 0 },
                { name: 'cols', value: String(width), variablesReference: 0 },
                { name: 'channels', value: String(channels), variablesReference: 0 },
                { name: 'step', value: String(rowStride), variablesReference: 0 },
                { name: 'data', value: '0x1000', variablesReference: 0, memoryReference: 'large-mat-data' }
            ];
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count, 7).toString('base64') };
        },
        async evaluate() {
            throw new Error('large scan should not evaluate C++ methods');
        }
    };

    const context = makeContext(dap);
    context.source = 'scan';
    const item = await new OpenCvMatExtractor().extract(
        { expression: 'large_cpu_image', type: 'cv::Mat', variablesReference: 42 },
        context
    );

    assert(item);
    assertEqual(item.encoding, 'dap');
    assertEqual(item.width, width);
    assertEqual(item.height, height);
    assertEqual(item.dataSource.byteLength, width * height * channels);
    assertEqual(readCalls.length, 8, 'fingerprint should read only sampled rows');
    assert(readCalls.every(call => call.count < 256 * 1024), 'fingerprint reads must remain bounded');
});

addTest('creates and reuses a native CPU thumbnail for 20000x20000 cv::Mat values', async () => {
    const evaluateCalls = [];
    const readCalls = [];
    const width = 20000;
    const height = 20000;
    const channels = 3;
    const dap = {
        session: { id: 'cpu-thumbnail-session', type: 'cppdbg' },
        async getVariables(reference) {
            assertEqual(reference, 42);
            return [
                { name: 'rows', value: String(height), variablesReference: 0 },
                { name: 'cols', value: String(width), variablesReference: 0 },
                { name: 'channels', value: String(channels), variablesReference: 0 },
                { name: 'step', value: String(width * channels), variablesReference: 0 },
                { name: 'data', value: '0x1000', variablesReference: 0, memoryReference: 'large-mat-data' }
            ];
        },
        async getLoadedModules() {
            return ['libopencv_core.dylib', 'libopencv_imgproc.dylib'];
        },
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes('cv::fastMalloc')) { return { result: '0x7200' }; }
            if (expression.includes('cv::resize')) { return { result: 'true' }; }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count, 5).toString('base64') };
        }
    };

    const extractor = new OpenCvMatExtractor();
    const context = makeContext(dap);
    context.source = 'scan';
    const item = await extractor.extract(
        { expression: 'large_cpu_image', type: 'cv::Mat', variablesReference: 42 },
        context
    );
    assert(item);
    assertEqual(item.dataSource.nativeBuffer.kind, 'opencv-cpu');
    assert(readCalls.length > 0 && readCalls.length <= 4,
        'large CPU fingerprint should reuse the bounded native thumbnail');
    const beforeOverview = readCalls.length;
    pauseDebugSession(dap.session.id);
    const session = makeDebugSession(dap);
    const overview = await extractor.readImageRegion(item, session,
        { x: 0, y: 0, width: 1000, height: 1000, stepX: 20, stepY: 20 });
    assert(overview);
    assertEqual(overview.length, 1000 * 1000 * channels);
    assert(evaluateCalls.some(expression => expression.includes('cv::resize')),
        'CPU overview should be generated in the debuggee');
    assert(!evaluateCalls.some(expression => expression.includes('cv::Mat(20000, 20000')),
        'CPU overview must never allocate a full-size staging Mat');
    const afterOverview = readCalls.length;
    assertEqual(afterOverview, beforeOverview, 'overview should reuse the cached native buffer');

    const overviewAgain = await extractor.readImageRegion(item, session,
        { x: 0, y: 0, width: 1000, height: 1000, stepX: 20, stepY: 20 });
    assert(overviewAgain);
    assertEqual(readCalls.length, afterOverview, 'cached native thumbnail should avoid a second DAP transfer');

    const sidebar = await extractor.readImageRegion(item, session,
        { x: 0, y: 0, width: 64, height: 48, stepX: 313, stepY: 313 });
    assert(sidebar);
    assertEqual(readCalls.length, afterOverview, 'sidebar thumbnail should reuse the overview cache');
    await extractor.disposeSession(dap.session.id);
});

addTest('stages cv::cuda::GpuMat through a bounded native thumbnail buffer', async () => {
    const evaluateCalls = [];
    const readCalls = [];
    const dap = {
        session: { id: 'gpu-session', type: 'cppvsdbg' },
        async getLoadedModules() {
            return ['opencv_world4140d.dll', 'cudart64_12.dll'];
        },
        async getVariables(reference) {
            assertEqual(reference, 91);
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'flags', value: '16', variablesReference: 0 },
                { name: 'channels', value: '3', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '0xDEADBEEF', variablesReference: 0, memoryReference: 'gpu-device' }
            ];
        },
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes('cv::fastMalloc')) { return { result: '0x7000' }; }
            if (expression.includes('cv::cuda::resize')) { return { result: 'true' }; }
            if (expression.includes('.download(')) { return { result: 'true' }; }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count, 7).toString('base64') };
        }
    };
    const extractor = new OpenCvMatExtractor();
    const context = makeContext(dap);
    context.source = 'scan';
    const target = { expression: 'gpu_image', type: 'cv::cuda::GpuMat', variablesReference: 91 };
    const first = await extractor.extract(target, context);
    assert(first);
    assertEqual(first.dataSource.nativeBuffer.kind, 'opencv-gpu');
    assertEqual(first.dataSource.nativeBuffer.capacityBytes, 1024 * 1024 * 4);
    assertEqual(first.dataSource.nativeBuffer.thumbnailWidth, 2);
    assertEqual(first.dataSource.nativeBuffer.thumbnailHeight, 2);
    assertEqual(first.dataSource.nativeBuffer.thumbnailStepX, 1);
    assert(!evaluateCalls.some(expression => expression.includes('cudaMemcpy2D')),
        'GPU staging should use portable OpenCV native operations');
    assertEqual(evaluateCalls.filter(expression => expression.includes('cv::fastMalloc')).length, 1);
    assertEqual(evaluateCalls.filter(expression => expression.includes('.download(')).length, 1);

    const second = await extractor.extract(target, context);
    assert(second);
    assertEqual(evaluateCalls.filter(expression => expression.includes('cv::fastMalloc')).length, 1,
        'host staging should be reused');
    assertEqual(evaluateCalls.filter(expression => expression.includes('.download(')).length, 2,
        'each extraction should refresh host contents');
    await extractor.disposeSession('gpu-session');
    assert(evaluateCalls.some(expression => expression.includes('cv::fastFree')),
        'session disposal should release the host buffer');
});

addTest('refreshes only the requested GPU tile through the shared buffer', async () => {
    const evaluateCalls = [];
    const readCalls = [];
    const dap = {
        session: { id: 'gpu-tile-session', type: 'cppvsdbg' },
        async getLoadedModules() {
            return ['opencv_world4140d.dll'];
        },
        async getVariables(reference) {
            assertEqual(reference, 91);
            return [
                { name: 'rows', value: '2048', variablesReference: 0 },
                { name: 'cols', value: '2048', variablesReference: 0 },
                { name: 'flags', value: '16', variablesReference: 0 },
                { name: 'step', value: String(2048 * 3), variablesReference: 0 },
                { name: 'data', value: '0xDEADBEEF', variablesReference: 0, memoryReference: 'gpu-device' }
            ];
        },
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes('cv::fastMalloc')) { return { result: '0x7000' }; }
            if (expression.includes('.download(')) { return { result: 'true' }; }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count, 7).toString('base64') };
        }
    };
    const extractor = new OpenCvMatExtractor();
    const context = makeContext(dap);
    context.source = 'scan';
    const item = await extractor.extract(
        { expression: 'gpu_image', type: 'cv::cuda::GpuMat', variablesReference: 91 },
        context
    );
    assert(item);
    assertEqual(item.dataSource.memoryReference, '0x7000');
    const beforeTileReads = readCalls.length;
    pauseDebugSession(dap.session.id);
    const tile = await extractor.readImageRegion(item, makeDebugSession(dap),
        { x: 512, y: 768, width: 256, height: 256 });
    assert(tile);
    assertEqual(tile.length, 256 * 256 * 3);
    assert(evaluateCalls.some(expression => expression.includes('rowRange(768, 1024)') &&
        expression.includes('colRange(512, 768)')), 'tile download should use the requested ROI');
    assert(readCalls.length > beforeTileReads, 'tile data should be read back from the shared buffer');
    assert(!evaluateCalls.some(expression => expression.startsWith('new cv::Mat(')),
        'legacy heap cv::Mat staging must not be used');
});

addTest('creates a native thumbnail for a 20000x20000 GPU image without full staging', async () => {
    const evaluateCalls = [];
    const readCalls = [];
    const width = 20000;
    const height = 20000;
    const dap = {
        session: { id: 'large-gpu-session', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.dylib', 'libopencv_cudawarping.dylib']; },
        async getVariables(reference) {
            assertEqual(reference, 91);
            return [
                { name: 'rows', value: String(height), variablesReference: 0 },
                { name: 'cols', value: String(width), variablesReference: 0 },
                { name: 'flags', value: '16', variablesReference: 0 },
                { name: 'channels', value: '3', variablesReference: 0 },
                { name: 'step', value: String(width * 3), variablesReference: 0 },
                { name: 'data', value: '0xDEADBEEF', variablesReference: 0, memoryReference: 'gpu-device' }
            ];
        },
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes('cv::fastMalloc')) { return { result: '0x7100' }; }
            if (expression.includes('cv::cuda::resize')) { return { result: 'true' }; }
            if (expression.includes('.download(')) { return { result: 'true' }; }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(memoryReference, count, offset = 0) {
            readCalls.push({ memoryReference, count, offset });
            return { data: Buffer.alloc(count, 9).toString('base64') };
        }
    };

    const extractor = new OpenCvMatExtractor();
    const context = makeContext(dap);
    context.source = 'scan';
    const item = await extractor.extract(
        { expression: 'large_gpu_image', type: 'cv::cuda::GpuMat', variablesReference: 91 },
        context
    );
    assert(item);
    assertEqual(item.width, width);
    assertEqual(item.height, height);
    assertEqual(item.dataSource.byteLength, width * height * 3);
    assertEqual(item.dataSource.nativeBuffer.capacityBytes, 1024 * 1024 * 4);
    assertEqual(item.dataSource.nativeBuffer.thumbnailWidth, 1000);
    assertEqual(item.dataSource.nativeBuffer.thumbnailHeight, 1000);
    assertEqual(item.dataSource.nativeBuffer.thumbnailStepX, 20);
    assert(evaluateCalls.some(expression => expression.includes('cv::cuda::resize')));
    assert(!evaluateCalls.some(expression => expression.includes('cv::Mat(20000, 20000')),
        'large GPU images must never be downloaded in full');
    pauseDebugSession(dap.session.id);
    const thumbnail = await extractor.readImageRegion(item, makeDebugSession(dap),
        { x: 0, y: 0, width: 1000, height: 1000, stepX: 20, stepY: 20 });
    assert(thumbnail);
    assertEqual(thumbnail.length, 1000 * 1000 * 3);
    assert(readCalls.every(call => call.memoryReference === '0x7100'),
        'GPU reads must use the native shared host buffer');
    await extractor.disposeSession('large-gpu-session');
});

addTest('reads cv::Mat row stride from MatStep.buf instead of its pointer summary', async () => {
    const variableReferences = [];
    const dap = {
        session: { type: 'cppvsdbg' },
        async getVariables(reference) {
            variableReferences.push(reference);
            if (reference === 42) {
                return [
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'flags', value: '1124024336', variablesReference: 0 },
                    { name: 'step', value: '{p=0x12345678 buf={...}}', variablesReference: 77 },
                    { name: 'data', value: '0x1000', variablesReference: 999, memoryReference: 'mat-data' }
                ];
            }
            if (reference === 77) {
                return [{ name: 'buf', value: '{...}', variablesReference: 78 }];
            }
            if (reference === 78) {
                return [{ name: '[0]', value: '8', variablesReference: 0 }];
            }
            throw new Error(`unexpected variables reference ${reference}`);
        },
        async readMemory(_memoryReference, count) {
            return { data: Buffer.alloc(count, 1).toString('base64') };
        },
        async evaluate() {
            throw new Error('scan should not evaluate C++ methods');
        }
    };
    const scanContext = makeContext(dap);
    scanContext.source = 'scan';
    const item = await new OpenCvMatExtractor().extract(
        { expression: 'roi_image', type: 'cv::Mat', variablesReference: 42 },
        scanContext
    );

    assert(item);
    assertEqual(item.channels, 3, 'OpenCV 4 flags should decode three channels');
    assertEqual(item.dataSource.rowStride, 8);
    assertEqual(variableReferences.join(','), '42,77,78');
    assert(!variableReferences.includes(999), 'data pointer children must never be expanded');
});

addTest('decodes OpenCV 5 cv::Mat flags with the expanded depth layout', async () => {
    const dap = {
        session: { type: 'cppdbg' },
        async getVariables(reference) {
            assertEqual(reference, 42);
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                // OpenCV 5 CV_8UC3: 0x42ff4040, with CV_CN_SHIFT == 5.
                { name: 'flags', value: '1124024384', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '0x1000', variablesReference: 0, memoryReference: 'mat-data' }
            ];
        },
        async readMemory(_memoryReference, count) {
            return { data: Buffer.alloc(count, 1).toString('base64') };
        }
    };
    const context = makeContext(dap);
    context.source = 'scan';
    const item = await new OpenCvMatExtractor().extract(
        { expression: 'bgr_image', type: 'cv::Mat', variablesReference: 42 },
        context
    );

    assert(item);
    assertEqual(item.channels, 3);
    assertEqual(item.width, 2);
    assertEqual(item.height, 2);
    assertEqual(item.dataSource.rowStride, 6);
});

addTest('reads native C++ Mat regions using row stride and byte offset', async () => {
    const calls = [];
    const dap = {
        async readMemory(memoryReference, count, offset = 0) {
            calls.push({ memoryReference, count, offset });
            // The fixture represents a 3-channel uint8 image with 12 bytes per row.
            const row = Buffer.from([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
            const bytes = Buffer.concat([row, Buffer.from([30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41])]);
            return { data: bytes.subarray(offset, offset + count).toString('base64') };
        }
    };
    const bytes = await readDapImageRegion(
        dap,
        {
            kind: 'dap', expression: 'mat', frameId: 3, byteLength: 24,
            memoryReference: 'mat-data', rowStride: 12
        },
        { x: 1, y: 1, width: 2, height: 1 },
        3,
        'uint8'
    );

    assert(bytes);
    assertEqual(Buffer.from(bytes).compare(Buffer.from([33, 34, 35, 36, 37, 38])), 0);
    assertEqual(calls.length, 1);
    assertEqual(calls[0].memoryReference, 'mat-data');
    assertEqual(calls[0].offset, 15);
    assertEqual(calls[0].count, 6);
});

addTest('emits rgba for 4-channel Pillow/Torch images and bgra for 4-channel NumPy images', async () => {
    const raw = Buffer.alloc(2 * 2 * 4, 128);
    const cases = [
        { extractor: new PillowExtractor(), type: 'PIL.Image.Image', shape: [2, 2, 4], expected: 'rgba' },
        { extractor: new TorchTensorExtractor(), type: 'torch.Tensor', shape: [4, 2, 2], expected: 'rgba' },
        { extractor: new NumpyExtractor(), type: 'numpy.ndarray', shape: [2, 2, 4], expected: 'bgra' }
    ];
    for (const testCase of cases) {
        const dap = {
            session: { id: `py-ch4-${testCase.extractor.id}`, type: 'debugpy' },
            async evaluate(expression) {
                if (expression.includes("'shape'")) {
                    return { result: JSON.stringify({ shape: testCase.shape, dtype: 'uint8' }) };
                }
                return { result: '<memory>', memoryReference: 'py-ch4' };
            },
            async readMemory(_ref, count, offset = 0) {
                return { data: raw.subarray(offset, offset + count).toString('base64') };
            }
        };
        const item = await testCase.extractor.extract(
            { expression: 'rgba_img', type: testCase.type },
            makeContext(dap)
        );
        assert(item, `${testCase.extractor.id} should extract 4-channel image`);
        assertEqual(item.channels, 4, `${testCase.extractor.id} channels`);
        assertEqual(item.channelOrder, testCase.expected, `${testCase.extractor.id} channelOrder`);
    }
});

addTest('evaluates channels and elemSize1 when OpenCV watch target omits flags child', async () => {
    const evaluated = [];
    const dap = {
        session: { id: 'cpp-no-flags-watch', type: 'cppvsdbg' },
        async getVariables() { return []; },
        async evaluate(expression) {
            evaluated.push(expression);
            if (expression.includes('.rows')) { return { result: '2' }; }
            if (expression.includes('.cols')) { return { result: '2' }; }
            if (expression.includes('.channels()')) { return { result: '3' }; }
            if (expression.includes('.elemSize1()')) { return { result: '1' }; }
            if (expression.includes('.step[0]')) { return { result: '6' }; }
            if (expression.includes('.data')) { return { result: '0x2000', memoryReference: '0x2000' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 42).toString('base64') };
        }
    };

    const item = await new OpenCvMatExtractor().extract(
        { expression: 'bgr_watch', type: 'cv::Mat', variablesReference: 0 },
        makeContext(dap)
    );
    assert(item, 'watch expression without flags should still extract');
    assertEqual(item.channels, 3, 'channels should come from .channels() instead of flags=0 default');
    assertEqual(item.channelOrder, 'bgr');
    assert(evaluated.some(expr => expr.includes('.channels()')), 'must evaluate .channels()');
    assert(evaluated.some(expr => expr.includes('.elemSize1()')), 'must evaluate .elemSize1()');
});

addTest('rejects 16-bit OpenCV watch and scan targets instead of defaulting missing flags to uint8', async () => {
    const watchDap = {
        session: { id: 'cpp-no-flags-u16-watch', type: 'cppdbg' },
        async getVariables() { return []; },
        async evaluate(expression) {
            if (expression.includes('.rows')) { return { result: '2' }; }
            if (expression.includes('.cols')) { return { result: '2' }; }
            if (expression.includes('.channels()')) { return { result: '3' }; }
            if (expression.includes('.elemSize1()')) { return { result: '2' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        }
    };
    const watchItem = await new OpenCvMatExtractor().extract(
        { expression: 'u16_mat', type: 'cv::Mat', variablesReference: 0 },
        makeContext(watchDap)
    );
    assertEqual(watchItem, null, '16-bit watch Mat without flags must be rejected');

    const scanDap = {
        session: { id: 'cpp-no-flags-u16-scan', type: 'cppdbg' },
        async getVariables() {
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'channels', value: '3', variablesReference: 0 },
                { name: 'step', value: '12', variablesReference: 0 },
                { name: 'data', value: '0x2000', variablesReference: 0, memoryReference: '0x2000' }
            ];
        },
        async evaluate() { throw new Error('scan must not evaluate'); }
    };
    const scanContext = makeContext(scanDap);
    scanContext.source = 'scan';
    const scanItem = await new OpenCvMatExtractor().extract(
        { expression: 'u16_scan_mat', type: 'cv::Mat', variablesReference: 10 },
        scanContext
    );
    assertEqual(scanItem, null, '16-bit scan Mat without flags must not be misread as uint8');

    const explicitZeroFlagsDap = {
        session: { id: 'cpp-explicit-zero-flags', type: 'cppdbg' },
        async getVariables() {
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'flags', value: '0', variablesReference: 0 },
                { name: 'step', value: '2', variablesReference: 0 },
                { name: 'data', value: '0x2000', variablesReference: 0, memoryReference: '0x2000' }
            ];
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 9).toString('base64') };
        }
    };
    const zeroFlagsContext = makeContext(explicitZeroFlagsDap);
    zeroFlagsContext.source = 'scan';
    const grayItem = await new OpenCvMatExtractor().extract(
        { expression: 'gray_mat', type: 'cv::Mat', variablesReference: 11 },
        zeroFlagsContext
    );
    assert(grayItem, 'explicit flags=0 should still decode CV_8UC1');
    assertEqual(grayItem.channels, 1);
});

addTest('serializes DapClient requests across separate instances for the same debug session', async () => {
    const sessionId = 'dap-shared-queue-session';
    pauseDebugSession(sessionId);
    const events = [];
    let releaseFirst;
    let firstInFlight = false;
    const session = {
        id: sessionId,
        type: 'debugpy',
        customRequest(command, args) {
            events.push(`start:${args.expression}`);
            if (args.expression === 'first') {
                firstInFlight = true;
                return new Promise(resolve => {
                    releaseFirst = () => {
                        firstInFlight = false;
                        events.push('end:first');
                        resolve({ result: '1' });
                    };
                });
            }
            assert(!firstInFlight, 'second request started before first settled');
            events.push(`end:${args.expression}`);
            return Promise.resolve({ result: '2' });
        }
    };

    const clientA = new DapClient(session);
    const clientB = new DapClient(session);
    const first = clientA.evaluate('first', 1);
    const second = clientB.evaluate('second', 1);
    await new Promise(resolve => setImmediate(resolve));
    assertEqual(events.join(','), 'start:first', 'second client must wait behind first client');
    releaseFirst();
    await Promise.all([first, second]);
    assertEqual(events.join(','), 'start:first,end:first,start:second,end:second');

    // Separate debug sessions must remain independent and not block each other.
    const otherSessionId = 'dap-independent-session';
    pauseDebugSession(otherSessionId);
    let releaseA;
    let otherCompleted = false;
    const sessionA = {
        id: sessionId,
        type: 'debugpy',
        customRequest: () => new Promise(resolve => { releaseA = () => resolve({ result: 'a' }); })
    };
    const sessionB = {
        id: otherSessionId,
        type: 'debugpy',
        customRequest: async () => { otherCompleted = true; return { result: 'b' }; }
    };
    const pendingA = new DapClient(sessionA).evaluate('slow', 1);
    await new DapClient(sessionB).evaluate('fast', 1);
    assert(otherCompleted, 'different session should not be blocked');
    releaseA();
    await pendingA;

    // A timed-out request must hold the session queue until its underlying call finishes.
    let releaseHung;
    let nextStarted = false;
    const timeoutSession = {
        id: 'dap-timeout-queue-session',
        type: 'debugpy',
        customRequest(_cmd, args) {
            if (args.expression === 'hung') {
                return new Promise(resolve => { releaseHung = () => resolve({ result: 'late' }); });
            }
            nextStarted = true;
            return Promise.resolve({ result: 'after-timeout' });
        }
    };
    pauseDebugSession(timeoutSession.id);
    let timedOut = false;
    const hungPromise = new DapClient(timeoutSession)
        .request('evaluate', { expression: 'hung', frameId: 1 }, 'hung', 10)
        .catch(error => { timedOut = error instanceof DapRequestTimeoutError; });
    const afterPromise = new DapClient(timeoutSession).evaluate('next', 1);
    await hungPromise;
    assert(timedOut, 'first request should time out');
    await new Promise(resolve => setImmediate(resolve));
    assert(!nextStarted, 'queued request must wait until hung adapter request settles');
    releaseHung();
    await afterPromise;
    assert(nextStarted, 'queued request should run once hung request settles');
});

addTest('falls back to 256 KiB chunks when readMemory rejects oversized requests', async () => {
    const totalBytes = 512 * 1024;
    const raw = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i++) { raw[i] = i & 0xff; }

    const calls = [];
    const reader = {
        async readMemory(_ref, count, offset = 0) {
            calls.push({ count, offset });
            if (count > 256 * 1024) {
                throw new Error('readMemory count exceeds adapter limit');
            }
            return { data: raw.subarray(offset, offset + count).toString('base64') };
        }
    };

    const bytes = await readMemoryBytes(reader, 'large-buf', totalBytes);
    assert(bytes, 'fallback read should succeed');
    assertEqual(Buffer.from(bytes).compare(raw), 0, 'fallback bytes must match exact payload');
    assertEqual(calls.map(c => `${c.offset}:${c.count}`).join(','),
        `0:${512 * 1024},0:${256 * 1024},${256 * 1024}:${256 * 1024}`);

    // Target-running and timeout errors must propagate immediately without retrying.
    let runningCalls = 0;
    let runningThrew = false;
    try {
        await readMemoryBytes({
            async readMemory() { runningCalls++; throw new DapTargetRunningError('readMemory'); }
        }, 'large-buf', totalBytes);
    } catch (error) {
        runningThrew = error instanceof DapTargetRunningError;
    }
    assert(runningThrew && runningCalls === 1, 'DapTargetRunningError must not trigger chunk fallback');

    // Small reads (<= 256 KiB) must not retry identically on truncation.
    let smallCalls = 0;
    const smallResult = await readMemoryBytes({
        async readMemory() { smallCalls++; return { data: Buffer.from([1]).toString('base64') }; }
    }, 'small-buf', 16);
    assertEqual(smallResult, null);
    assertEqual(smallCalls, 1, 'small truncated read must not retry with identical count');
});

addTest('expands nested list, dict, and vector containers in DebugVariablesView while skipping synthetic groups', async () => {
    const sessionId = 'debug-vars-nested-session';
    pauseDebugSession(sessionId);
    const session = {
        id: sessionId,
        type: 'debugpy',
        async customRequest(command, args) {
            if (command === 'threads') { return { threads: [{ id: 1 }] }; }
            if (command === 'stackTrace') { return { stackFrames: [{ id: 10 }] }; }
            if (command === 'scopes') { return { scopes: [{ name: 'Locals', variablesReference: 1, expensive: false }] }; }
            if (command === 'variables') {
                if (args.variablesReference === 1) {
                    return {
                        variables: [
                            { name: 'debug_image_registry', type: 'dict', variablesReference: 2 },
                            { name: 'history', type: 'list', variablesReference: 3 },
                            { name: 'special variables', type: '', variablesReference: 99 }
                        ]
                    };
                }
                if (args.variablesReference === 2) {
                    return {
                        variables: [
                            { name: "'primary'", type: 'DebugFrame', variablesReference: 20 },
                            { name: "'batch'", type: 'dict', variablesReference: 21, evaluateName: "debug_image_registry['batch']" },
                            { name: 'special variables', type: '', variablesReference: 98 },
                            { name: 'len()', type: 'int', variablesReference: 0 }
                        ]
                    };
                }
                if (args.variablesReference === 3) {
                    return {
                        variables: [
                            { name: '0', type: 'DebugFrame', variablesReference: 30 },
                            { name: '[1]', type: 'DebugFrame', variablesReference: 31 },
                            { name: 'function variables', type: '', variablesReference: 97 },
                            { name: '__class__', type: 'type', variablesReference: 96 }
                        ]
                    };
                }
                if (args.variablesReference === 20) {
                    return {
                        variables: [
                            { name: 'image', type: 'numpy.ndarray', variablesReference: 200 }
                        ]
                    };
                }
            }
            throw new Error(`unexpected request: ${command} ${JSON.stringify(args)}`);
        }
    };

    const view = new DebugVariablesView();
    await view.refresh(session);
    const roots = await view.getChildren();
    assertEqual(roots.map(n => n.variable.name).join(','), 'debug_image_registry,history',
        'root view should include container variables and skip synthetic groups');

    const dictChildren = await view.getChildren(roots[0]);
    assertEqual(dictChildren.map(n => n.variable.name).join(','), "'primary','batch'",
        'dict children should keep quoted keys and filter synthetic entries');
    assertEqual(dictChildren[0].expression, "debug_image_registry['primary']");
    assertEqual(dictChildren[1].expression, "debug_image_registry['batch']");

    const frameChildren = await view.getChildren(dictChildren[0]);
    assertEqual(frameChildren.length, 1);
    assertEqual(frameChildren[0].expression, "debug_image_registry['primary'].image");

    const listChildren = await view.getChildren(roots[1]);
    assertEqual(listChildren.map(n => n.variable.name).join(','), '0,[1]',
        'list/vector children should expose numeric and bracketed indices');
    assertEqual(listChildren[0].expression, 'history[0]');
    assertEqual(listChildren[1].expression, 'history[1]');
});

addTest('resolves lazy Python float image scaling once per image instead of per tile', async () => {
    const unitCalls = [];
    const unitDap = {
        session: { id: 'py-float-unit', type: 'debugpy' },
        async evaluate(expression) {
            unitCalls.push(expression);
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [4000, 4000, 3], dtype: 'float32' }) };
            }
            if (expression.includes("float(a.min()) >= 0 and float(a.max()) <= 1")) {
                return { result: "'1'" };
            }
            return { result: '<memory>', memoryReference: 'float-unit-buf' };
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 10).toString('base64') };
        }
    };
    const unitItem = await new NumpyExtractor().extract(
        { expression: 'unit_float_img', type: 'numpy.ndarray' },
        makeContext(unitDap)
    );
    assert(unitItem);
    assertEqual(unitItem.encoding, 'dap');
    assertEqual(unitItem.dataSource.conversion, 'scale-255-uint8');

    const tileCalls = [];
    const tileDap = {
        async evaluate(expression) {
            tileCalls.push(expression);
            return { result: '<memory>', memoryReference: 'tile-mem' };
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 20).toString('base64') };
        }
    };
    await readDapImageRegion(tileDap, unitItem.dataSource, { x: 0, y: 0, width: 4, height: 4 }, 3, 'uint8');
    assert(tileCalls[0].includes('* 255') && !tileCalls[0].includes('a.min()'),
        'unit float tile read must apply fixed * 255 scaling without per-tile min/max');

    // A [0, 255] float32 image must resolve to clamp-uint8 so dark tiles never get multiplied by 255.
    const hdrDap = {
        session: { id: 'py-float-255', type: 'debugpy' },
        async evaluate(expression) {
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [4000, 4000, 3], dtype: 'float32' }) };
            }
            if (expression.includes("float(a.min()) >= 0 and float(a.max()) <= 1")) {
                return { result: "'0'" };
            }
            return { result: '<memory>', memoryReference: 'float-255-buf' };
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 10).toString('base64') };
        }
    };
    const hdrItem = await new NumpyExtractor().extract(
        { expression: 'byte_range_float_img', type: 'numpy.ndarray' },
        makeContext(hdrDap)
    );
    assert(hdrItem);
    assertEqual(hdrItem.dataSource.conversion, 'clamp-uint8');
    tileCalls.length = 0;
    await readDapImageRegion(tileDap, hdrItem.dataSource, { x: 0, y: 0, width: 4, height: 4 }, 3, 'uint8');
    assert(!tileCalls[0].includes('* 255') && !tileCalls[0].includes('a.min()'),
        'non-unit float tile read must clamp directly without per-tile * 255 scaling');

    // Non-float int32 images should use clamp-uint8 directly without issuing a float range probe.
    const intCalls = [];
    const intDap = {
        session: { id: 'py-int32', type: 'debugpy' },
        async evaluate(expression) {
            intCalls.push(expression);
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [6000, 6000, 1], dtype: 'int32' }) };
            }
            return { result: '<memory>', memoryReference: 'int32-buf' };
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 5).toString('base64') };
        }
    };
    const intItem = await new NumpyExtractor().extract(
        { expression: 'int_img', type: 'numpy.ndarray' },
        makeContext(intDap)
    );
    assert(intItem);
    assertEqual(intItem.dataSource.conversion, 'clamp-uint8');
    assert(!intCalls.some(expr => expr.includes('a.min()')), 'int32 should not run float range probe');
});

addTest('uses OpenCV 5 typeCode for GpuMat operations and never returns thumbnail cache for same-size ROI', async () => {
    const evaluateCalls = [];
    let currentHostByte = 0x11;
    const width = 20000;
    const height = 20000;
    const dap = {
        session: { id: 'opencv5-gpu-roi-session', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so', 'libopencv_cudawarping.so']; },
        async getVariables() {
            return [
                { name: 'rows', value: String(height), variablesReference: 0 },
                { name: 'cols', value: String(width), variablesReference: 0 },
                // OpenCV 5 CV_8UC3: 0x42ff4040 -> typeCode = (3 - 1) << 5 = 64.
                { name: 'flags', value: '1124024384', variablesReference: 0 },
                { name: 'step', value: String(width * 3), variablesReference: 0 },
                { name: 'data', value: '0xDEADBEEF', variablesReference: 0, memoryReference: 'gpu-dev' }
            ];
        },
        async evaluate(expression) {
            evaluateCalls.push(expression);
            if (expression.includes('cv::fastMalloc')) { return { result: '0x8000' }; }
            if (expression.includes('cv::cuda::resize')) {
                currentHostByte = 0x11;
                return { result: 'true' };
            }
            if (expression.includes('.download(')) {
                currentHostByte = 0x77;
                return { result: 'true' };
            }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, currentHostByte).toString('base64') };
        }
    };

    const extractor = new OpenCvMatExtractor();
    const context = makeContext(dap);
    context.source = 'scan';
    const item = await extractor.extract(
        { expression: 'cv5_gpu', type: 'cv::cuda::GpuMat', variablesReference: 91 },
        context
    );
    assert(item);
    assertEqual(item.dataSource.nativeBuffer.matTypeCode, 64, 'OpenCV 5 CV_8UC3 typeCode must be 64');
    assert(evaluateCalls.some(expr => expr.includes('cv::Mat(1000, 1000, 64,')),
        'OpenCV 5 thumbnail resize must pass typeCode 64');

    // Request an exact 1000x1000 ROI (matching thumbnailWidth x thumbnailHeight) at non-zero offset.
    pauseDebugSession(dap.session.id);
    const session = makeDebugSession(dap);
    const roi = await extractor.readImageRegion(item, session,
        { x: 500, y: 500, width: 1000, height: 1000, stepX: 1, stepY: 1 });
    assert(roi);
    assertEqual(roi[0], 0x77, 'same-size GPU ROI must read freshly downloaded ROI bytes, not cached thumbnail');
    assert(evaluateCalls.some(expr => expr.includes('rowRange(500, 1500)') && expr.includes('cv::Mat(1000, 1000, 64,')),
        'OpenCV 5 ROI download must pass typeCode 64');

    // Subsequent thumbnail request must still return the cached 0x11 thumbnail intact.
    const thumb = await extractor.readImageRegion(item, session,
        { x: 0, y: 0, width: 1000, height: 1000, stepX: 20, stepY: 20 });
    assert(thumb);
    assertEqual(thumb[0], 0x11, 'cached thumbnail must remain intact after ROI download');
    await extractor.disposeSession(dap.session.id);
});
