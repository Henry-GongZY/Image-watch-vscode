require('./vscode-stub');
const { NumpyExtractor } = require('../out/providers/python/numpyExtractor');
const { PillowExtractor } = require('../out/providers/python/pillowExtractor');
const { TorchTensorExtractor } = require('../out/providers/python/torchTensorExtractor');
const { OpenCvMatExtractor } = require('../out/providers/cpp/openCvMatExtractor');
const { CppVisualizationProvider } = require('../out/providers/cpp/cppProvider');
const {
    decodeOpenCvFlags,
    detectOpenCvMajorVersionFromModules,
    isExplicitOpenCvMatType,
    isOpenCvMatType
} = require('../out/providers/cpp/openCvFormat');
const {
    convertNativePixels,
    decodeBFloat16,
    decodeFloat16,
    decodeFloat8E4M3FN,
    decodeFloat8E4M3FNUZ,
    shouldScaleFloatTo255
} = require('../out/debug/nativeScalar');
const { DapClient, DapRequestTimeoutError, DapTargetRunningError } = require('../out/debug/dapClient');
const { DebugVariablesView } = require('../out/debug/debugVariablesView');
const { readMemoryBytes } = require('../out/debug/memory');
const { readDapImageRegion } = require('../out/debug/imageRegion');
const {
    isDebugSessionStopped,
    getDebugSessionStopSequence,
    getStoppedThreadId,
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

addTest('preserves lazy Python float32/int32 precision and probes float NaN/Inf health', async () => {
    const unitDap = {
        session: { id: 'py-float-unit', type: 'debugpy' },
        async evaluate(expression) {
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [4000, 4000, 3], dtype: 'float32' }) };
            }
            if (expression.includes('isnan(a).sum()')) {
                return { result: "'2,1'" };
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
    assertEqual(unitItem.dtype, 'float32');
    assertEqual(unitItem.dataSource.conversion, undefined);
    assert(unitItem.typeInfo && unitItem.typeInfo.includes('[NaN:2 Inf:1]'),
        `expected NaN/Inf health warning in Python typeInfo, got ${unitItem.typeInfo}`);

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
    await readDapImageRegion(tileDap, unitItem.dataSource, { x: 0, y: 0, width: 4, height: 4 }, 3, 'float32');
    assert(!tileCalls[0].includes('* 255') && !tileCalls[0].includes("astype('uint8')"),
        'float32 tile read must preserve raw float32 bytes without uint8 truncation');

    // Finite float32 array produces clean typeInfo without NaN/Inf tags.
    const cleanDap = {
        session: { id: 'py-float-clean', type: 'debugpy' },
        async evaluate(expression) {
            if (expression.includes("'shape'")) {
                return { result: JSON.stringify({ shape: [4000, 4000, 3], dtype: 'float32' }) };
            }
            if (expression.includes('isnan(a).sum()')) {
                return { result: "'0,0'" };
            }
            return { result: '<memory>', memoryReference: 'float-clean-buf' };
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 10).toString('base64') };
        }
    };
    const cleanItem = await new NumpyExtractor().extract(
        { expression: 'clean_float_img', type: 'numpy.ndarray' },
        makeContext(cleanDap)
    );
    assert(cleanItem);
    assertEqual(cleanItem.dtype, 'float32');
    assert(!cleanItem.typeInfo.includes('NaN:') && !cleanItem.typeInfo.includes('Inf:'));

    // Non-float int32 images should preserve int32 without issuing a float health/range probe.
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
    assertEqual(intItem.dtype, 'int32');
    assertEqual(intItem.dataSource.conversion, undefined);
    assert(!intCalls.some(expr => expr.includes('a.min()') || expr.includes('isnan')), 'int32 should not run float probes');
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

addTest('detects OpenCV 4 and 5 major versions across Windows, Linux, and macOS module names', async () => {
    assertEqual(detectOpenCvMajorVersionFromModules(['opencv_world4140d.dll']), 4);
    assertEqual(detectOpenCvMajorVersionFromModules(['C:\\opencv\\bin\\opencv_core490.dll']), 4);
    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_world4100.dll']), 4);
    assertEqual(detectOpenCvMajorVersionFromModules(['/usr/lib/x86_64-linux-gnu/libopencv_core.so.4.10.0']), 4);
    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_core.so.409']), 4);
    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_core.409.dylib']), 4);

    assertEqual(detectOpenCvMajorVersionFromModules(['opencv_world500d.dll']), 5);
    assertEqual(detectOpenCvMajorVersionFromModules(['C:\\opencv5\\bin\\opencv_core500.dll']), 5);
    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_core.so.5.0']), 5);
    assertEqual(detectOpenCvMajorVersionFromModules(['/usr/local/lib/libopencv_core.so.500']), 5);
    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_core.5.0.dylib']), 5);
    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_core.500.dylib']), 5);

    assertEqual(detectOpenCvMajorVersionFromModules(['libopencv_core.so', 'kernel32.dll']), undefined);
});

addTest('classifies OpenCV Mat types, typedefs, pointers, and excludes helper structs', async () => {
    for (const valid of [
        'cv::Mat', 'const cv::Mat &', 'cv::Mat *', 'const cv::Mat *const',
        'cv::Mat_<float>', 'cv::Mat_<cv::Vec<unsigned char, 3>>',
        'cv::Mat1b', 'cv::Mat3b', 'cv::Mat4b', 'cv::Mat1w', 'cv::Mat3f', 'cv::Mat1d',
        'cv::cuda::GpuMat', 'const cv::cuda::GpuMat *'
    ]) {
        assert(isExplicitOpenCvMatType(valid), `expected ${valid} to be recognized`);
        assert(isOpenCvMatType(valid), `expected ${valid} to pass isOpenCvMatType`);
    }
    for (const invalid of [
        'cv::UMat', 'cv::SparseMat', 'cv::MatExpr', 'cv::MatSize', 'cv::MatStep',
        'cv::MatAllocator', 'cv::MatConstIterator', 'cv::MatIterator', 'cv::Matx33f', 'std::string'
    ]) {
        assert(!isExplicitOpenCvMatType(invalid), `expected ${invalid} to be rejected`);
        assert(!isOpenCvMatType(invalid), `expected ${invalid} to fail isOpenCvMatType`);
    }
    assert(isOpenCvMatType(undefined), 'missing type should still allow candidate probing');
    assert(!isExplicitOpenCvMatType(undefined), 'missing type is not an explicit OpenCV Mat type');
});

addTest('decodes all OpenCV 4 and OpenCV 5 flags cleanly and guards the 8..14 collision range', async () => {
    // OpenCV 4: depths 0..7 with cn=1,3,4 (shift 3)
    const cv4Expected = [
        [0, 'CV_8U', 1], [1, 'CV_8S', 1], [2, 'CV_16U', 2], [3, 'CV_16S', 2],
        [4, 'CV_32S', 4], [5, 'CV_32F', 4], [6, 'CV_64F', 8], [7, 'CV_16F', 2]
    ];
    for (const [depth, name, bytes] of cv4Expected) {
        for (const ch of [1, 3, 4]) {
            const typeCode = ((ch - 1) << 3) | depth;
            const decoded = decodeOpenCvFlags(0x42ff4000 | typeCode, { majorVersion: 4 });
            assert(decoded, `CV4 ${name}C${ch} must decode`);
            assertEqual(decoded.channels, ch);
            assertEqual(decoded.depth, depth);
            assertEqual(decoded.elementBytes, bytes);
            assertEqual(decoded.descriptor.name, name);
            assertEqual(decoded.typeCode, typeCode);
        }
    }

    // OpenCV 5: all 15 depths 0..14 with cn=1,3,4 (shift 5)
    const cv5Expected = [
        ...cv4Expected,
        [8, 'CV_16BF', 2], [9, 'CV_Bool', 1], [10, 'CV_64U', 8], [11, 'CV_64S', 8],
        [12, 'CV_32U', 4], [13, 'CV_8F_E4M3FN', 1], [14, 'CV_8F_E4M3FNUZ', 1]
    ];
    for (const [depth, name, bytes] of cv5Expected) {
        for (const ch of [1, 3, 4]) {
            const typeCode = ((ch - 1) << 5) | depth;
            const decoded = decodeOpenCvFlags(0x42ff4000 | typeCode, { hasDummyField: true });
            assert(decoded, `CV5 ${name}C${ch} must decode`);
            assertEqual(decoded.channels, ch);
            assertEqual(decoded.depth, depth);
            assertEqual(decoded.elementBytes, bytes);
            assertEqual(decoded.descriptor.name, name);
            assertEqual(decoded.typeCode, typeCode);
        }
    }

    // Without OpenCV 4/5 or channel evidence, typeBits 8..14 must NOT decode blindly.
    for (let typeBits = 8; typeBits <= 14; typeBits++) {
        assertEqual(decodeOpenCvFlags(0x42ff4000 | typeBits), null, `ambiguous typeBits=${typeBits} must not decode blindly`);
        const cv4TwoCh = decodeOpenCvFlags(0x42ff4000 | typeBits, { majorVersion: 4 });
        assert(cv4TwoCh && cv4TwoCh.channels === 2 && cv4TwoCh.channelShift === 3, `CV4 2-ch typeBits=${typeBits} must decode as 2-ch`);
        const cv5OneCh = decodeOpenCvFlags(0x42ff4000 | typeBits, { majorVersion: 5 });
        assert(cv5OneCh && cv5OneCh.channels === 1 && cv5OneCh.channelShift === 5, `CV5 1-ch typeBits=${typeBits} must decode as 1-ch`);
        assert(decodeOpenCvFlags(0x42ff4000 | typeBits, { knownChannels: 1 }), `CV5 1-ch typeBits=${typeBits} must decode with knownChannels=1`);
        assert(decodeOpenCvFlags(0x42ff4000 | typeBits, { knownChannels: 2 }), `CV4 2-ch typeBits=${typeBits} must decode with knownChannels=2`);
    }

    // OpenCV 5 CV_8UC2 (typeBits=32) decodes as 2-ch in CV5 and is rejected as 5-ch in CV4.
    const cv5TwoCh = decodeOpenCvFlags(0x42ff4000 | ((2 - 1) << 5), { majorVersion: 5 });
    assert(cv5TwoCh && cv5TwoCh.channels === 2 && cv5TwoCh.depth === 0, 'CV5 CV_8UC2 decodes as 2-ch');
    assertEqual(decodeOpenCvFlags(0x42ff4000 | ((2 - 1) << 5), { majorVersion: 4 }), null, 'CV4 CV_8UC5 (32) rejected');
    assertEqual(decodeOpenCvFlags(0x42ff4000 | ((5 - 1) << 3), { majorVersion: 4 }), null, 'CV4 CV_8UC5 rejected');
    assertEqual(decodeOpenCvFlags(0x42ff4000 | ((5 - 1) << 5), { majorVersion: 5 }), null, 'CV5 CV_8UC5 rejected');
});

addTest('converts all 15 OpenCV 4 and 5 native scalar formats accurately', async () => {
    // IEEE 754 float16 / bfloat16 / FP8 spot checks
    assertEqual(decodeFloat16(0x3c00), 1);
    assertEqual(decodeFloat16(0x3800), 0.5);
    assertEqual(decodeFloat16(0x0000), 0);
    assert(Number.isNaN(decodeFloat16(0x7e00)));

    assertEqual(decodeBFloat16(0x3f80), 1);
    assertEqual(decodeBFloat16(0x3f00), 0.5);
    assert(Number.isNaN(decodeBFloat16(0x7fc0)));

    assertEqual(decodeFloat8E4M3FN(0x38), 1); // exp=7 (bias 7), mantissa=0 => 1.0
    assertEqual(decodeFloat8E4M3FN(0x30), 0.5); // exp=6 => 0.5
    assert(Number.isNaN(decodeFloat8E4M3FN(0x7f)));

    assertEqual(decodeFloat8E4M3FNUZ(0x40), 1); // exp=8 (bias 8), mantissa=0 => 1.0
    assertEqual(decodeFloat8E4M3FNUZ(0x38), 0.5); // exp=7 => 0.5
    assert(Number.isNaN(decodeFloat8E4M3FNUZ(0x80)));

    // Zero-copy passthrough for uint8 and uint16
    const u8 = new Uint8Array([10, 200]);
    assertEqual(convertNativePixels(u8, 'uint8'), u8);
    const u16 = new Uint8Array([0x00, 0x10, 0xff, 0xff]);
    assertEqual(convertNativePixels(u16, 'uint16'), u16);

    // Bool: 0 -> 0, any non-zero -> 255
    const boolOut = convertNativePixels(new Uint8Array([0, 1, 42, 0]), 'bool');
    assertEqual(Array.from(boolOut).join(','), '0,255,255,0');

    // Signed & wide integers clamp to [0, 255]
    const i8Out = convertNativePixels(new Uint8Array([0xf6, 0x00, 0x7f]), 'int8'); // -10, 0, 127
    assertEqual(Array.from(i8Out).join(','), '0,0,127');

    const i16Buf = Buffer.alloc(6);
    i16Buf.writeInt16LE(-50, 0);
    i16Buf.writeInt16LE(120, 2);
    i16Buf.writeInt16LE(500, 4);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(i16Buf), 'int16')).join(','), '0,120,255');

    const u32Buf = Buffer.alloc(12);
    u32Buf.writeUInt32LE(0, 0);
    u32Buf.writeUInt32LE(180, 4);
    u32Buf.writeUInt32LE(99999, 8);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(u32Buf), 'uint32')).join(','), '0,180,255');

    const i64Buf = Buffer.alloc(24);
    i64Buf.writeBigInt64LE(-100n, 0);
    i64Buf.writeBigInt64LE(64n, 8);
    i64Buf.writeBigInt64LE(1000n, 16);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(i64Buf), 'int64')).join(','), '0,64,255');

    const u64Buf = Buffer.alloc(16);
    u64Buf.writeBigUInt64LE(77n, 0);
    u64Buf.writeBigUInt64LE(5000n, 8);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(u64Buf), 'uint64')).join(','), '77,255');

    // Float32 [0, 1] auto-scales *255; [0, 255] clamps; NaN -> 0
    const unitF32 = Buffer.alloc(16);
    unitF32.writeFloatLE(0.0, 0);
    unitF32.writeFloatLE(0.5, 4);
    unitF32.writeFloatLE(1.0, 8);
    unitF32.writeFloatLE(Number.NaN, 12);
    assertEqual(shouldScaleFloatTo255(new Uint8Array(unitF32), 'float32'), true);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(unitF32), 'float32', 'scale-255-uint8')).join(','), '0,128,255,0');

    const hdrF32 = Buffer.alloc(12);
    hdrF32.writeFloatLE(-5.0, 0);
    hdrF32.writeFloatLE(42.4, 4);
    hdrF32.writeFloatLE(300.0, 8);
    assertEqual(shouldScaleFloatTo255(new Uint8Array(hdrF32), 'float32'), false);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(hdrF32), 'float32', 'clamp-uint8')).join(','), '0,42,255');

    // Float64, Float16, BFloat16, FP8
    const f64Buf = Buffer.alloc(16);
    f64Buf.writeDoubleLE(0.25, 0);
    f64Buf.writeDoubleLE(1.0, 8);
    assertEqual(Array.from(convertNativePixels(new Uint8Array(f64Buf), 'float64', 'scale-255-uint8')).join(','), '64,255');

    const bf16Buf = Buffer.alloc(4);
    bf16Buf.writeUInt16LE(0x3f00, 0); // 0.5
    bf16Buf.writeUInt16LE(0x3f80, 2); // 1.0
    assertEqual(Array.from(convertNativePixels(new Uint8Array(bf16Buf), 'bfloat16', 'scale-255-uint8')).join(','), '128,255');

    const fp8Out = convertNativePixels(new Uint8Array([0x00, 0x30, 0x38, 0x7f]), 'float8_e4m3fn', 'scale-255-uint8');
    assertEqual(Array.from(fp8Out).join(','), '0,128,255,0');
});

addTest('extracts OpenCV 4 and OpenCV 5 CV_16U and CV_32F CPU Mats with accurate native pixel reads', async () => {
    // OpenCV 4 CV_16UC3: typeCode = ((3-1) << 3) | 2 = 18 -> flags = 0x42ff4012
    const raw16 = Buffer.alloc(2 * 2 * 3 * 2);
    raw16.writeUInt16LE(1000, 0);
    raw16.writeUInt16LE(30000, 2);
    raw16.writeUInt16LE(65535, 4);
    const dap16 = {
        session: { id: 'cv4-16u-session', type: 'cppdbg' },
        async getVariables() {
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'flags', value: String(0x42ff4012), variablesReference: 0 },
                { name: 'step', value: '12', variablesReference: 0 },
                { name: 'data', value: '0x1000', variablesReference: 0, memoryReference: '0x1000' }
            ];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: raw16.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx16 = makeContext(dap16);
    ctx16.source = 'scan';
    const item16 = await new OpenCvMatExtractor().extract(
        { expression: 'depth16', type: 'cv::Mat', variablesReference: 10 },
        ctx16
    );
    assert(item16, 'OpenCV 4 CV_16UC3 must be extracted');
    assertEqual(item16.dtype, 'uint16');
    assertEqual(item16.channels, 3);
    assertEqual(item16.dataSource.nativeFormat, 'uint16');
    assertEqual(item16.dataSource.elementBytes, 2);
    assert(item16.typeInfo.includes('CV_16UC3'), `typeInfo should include CV_16UC3, got ${item16.typeInfo}`);
    const read16 = await readDapImageRegion(dap16, item16.dataSource, { x: 0, y: 0, width: 2, height: 2 }, 3, 'uint16');
    assert(read16);
    assertEqual(Buffer.from(read16.buffer, read16.byteOffset, read16.byteLength).readUInt16LE(0), 1000);
    assertEqual(Buffer.from(read16.buffer, read16.byteOffset, read16.byteLength).readUInt16LE(2), 30000);
    assertEqual(Buffer.from(read16.buffer, read16.byteOffset, read16.byteLength).readUInt16LE(4), 65535);

    // OpenCV 5 CV_32FC1 in [0, 1] range: typeCode = 5 -> flags = 0x42ff4005, with dummy=153
    const rawF32 = Buffer.alloc(2 * 2 * 4);
    rawF32.writeFloatLE(0.0, 0);
    rawF32.writeFloatLE(0.5, 4);
    rawF32.writeFloatLE(1.0, 8);
    rawF32.writeFloatLE(0.25, 12);
    const dapF32 = {
        session: { id: 'cv5-f32-session', type: 'cppdbg' },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff4005), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'dummy', value: '153', variablesReference: 0 },
                { name: 'step', value: '8', variablesReference: 0 },
                { name: 'data', value: '0x2000', variablesReference: 0, memoryReference: '0x2000' }
            ];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawF32.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctxF32 = makeContext(dapF32);
    ctxF32.source = 'scan';
    const itemF32 = await new OpenCvMatExtractor().extract(
        { expression: 'prob_map', type: 'cv::Mat', variablesReference: 11 },
        ctxF32
    );
    assert(itemF32, 'OpenCV 5 CV_32FC1 must be extracted');
    assertEqual(itemF32.dtype, 'float32');
    assertEqual(itemF32.dataSource.nativeFormat, 'float32');
    assertEqual(itemF32.dataSource.conversion, undefined);
    const readF32 = await readDapImageRegion(dapF32, itemF32.dataSource, { x: 0, y: 0, width: 2, height: 2 }, 1, 'float32');
    assertEqual(Array.from(new Float32Array(readF32.buffer, readF32.byteOffset, 4)).join(','), '0,0.5,1,0.25');
});

addTest('supports OpenCV 5 new depths via dummy field and rejects OpenCV 4 2-channel Mats cleanly', async () => {
    // OpenCV 5 CV_BoolC1 (depth=9, typeCode=9) with dummy=153 in passive scan (zero evaluate calls)
    let evalCount = 0;
    const rawBool = Buffer.from([0, 1, 1, 0]);
    const cv5BoolDap = {
        session: { id: 'cv5-bool-scan', type: 'cppdbg' },
        async evaluate() { evalCount++; throw new Error('scan must stay passive'); },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff4009), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'dummy', value: '153', variablesReference: 0 },
                { name: 'step', value: '2', variablesReference: 0 },
                { name: 'data', value: '0x3000', variablesReference: 0, memoryReference: '0x3000' }
            ];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawBool.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctxBool = makeContext(cv5BoolDap);
    ctxBool.source = 'scan';
    const boolItem = await new OpenCvMatExtractor().extract(
        { expression: 'mask_bool', type: 'cv::Mat', variablesReference: 20 },
        ctxBool
    );
    assert(boolItem, 'OpenCV 5 CV_BoolC1 must extract in passive scan');
    assertEqual(evalCount, 0, 'passive scan must not evaluate C++ expressions');
    assertEqual(boolItem.dataSource.nativeFormat, 'bool');
    assert(boolItem.typeInfo.includes('CV_BoolC1'));
    const maskPixels = await readDapImageRegion(cv5BoolDap, boolItem.dataSource, { x: 0, y: 0, width: 2, height: 2 }, 1, 'uint8');
    assertEqual(Array.from(maskPixels).join(','), '0,255,255,0');

    // OpenCV 4 CV_32FC2 (optical flow: ((2-1)<<3)|5 = 13 -> flags=0x42ff400d) must decode as 2-channel
    // float32 with rg channel order via loaded libopencv_core.so.409, never as OpenCV 5 CV_8F_E4M3FN!
    const cv4FlowDap = {
        session: { id: 'cv4-flow-scan', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so.409']; },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff400d), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'step', value: '16', variablesReference: 0 },
                { name: 'data', value: '0x3100', variablesReference: 0, memoryReference: '0x3100' }
            ];
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 0x38).toString('base64') };
        }
    };
    const ctxFlow = makeContext(cv4FlowDap);
    ctxFlow.source = 'scan';
    const flowItem = await new OpenCvMatExtractor().extract(
        { expression: 'optical_flow', type: 'cv::Mat', variablesReference: 21 },
        ctxFlow
    );
    assert(flowItem, 'OpenCV 4 CV_32FC2 must extract when libopencv_core.so.409 identifies OpenCV 4');
    assertEqual(flowItem.channels, 2, 'optical flow must have 2 channels');
    assertEqual(flowItem.channelOrder, 'rg', '2-channel optical flow must use rg channel order');
    assertEqual(flowItem.dataSource.nativeFormat, 'float32', 'must decode as float32, never CV_8F_E4M3FN');
    assert(!flowItem.typeInfo.includes('CV_8F_E4M3FN'), 'typeInfo must not mislabel CV_32FC2 as CV_8F_E4M3FN');

    // OpenCV 5 CV_BoolC1 without dummy field in watch mode disambiguates via loaded modules or .channels() === 1
    const cv5WatchDap = {
        session: { id: 'cv5-bool-watch', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so.500']; },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff4009), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'step', value: '2', variablesReference: 0 },
                { name: 'data', value: '0x3200', variablesReference: 0, memoryReference: '0x3200' }
            ];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawBool.subarray(offset, offset + count).toString('base64') };
        }
    };
    const cv5BoolFromModule = await new OpenCvMatExtractor().extract(
        { expression: 'mask_cv5', type: 'cv::Mat', variablesReference: 22 },
        makeContext(cv5WatchDap)
    );
    assert(cv5BoolFromModule, 'OpenCV 5 CV_BoolC1 must resolve via loaded OpenCV 5 module');
    assertEqual(cv5BoolFromModule.dataSource.nativeFormat, 'bool');
});

addTest('unwraps cv::Mat_<T> base class, dereferences cv::Mat* pointers, and supports OpenCV 5 watch .type() fallback', async () => {
    const expandedRefs = [];
    const evalExprs = [];
    const rawRgb = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
    const matPtrDap = {
        session: { id: 'cv-mat-subclass-ptr', type: 'cppdbg' },
        async getVariables(ref) {
            expandedRefs.push(ref);
            if (ref === 100) {
                return [{ name: '*ptr', type: 'cv::Mat_<cv::Vec<unsigned char, 3>>', value: '{...}', variablesReference: 101 }];
            }
            if (ref === 101) {
                return [{ name: 'cv::Mat', type: 'cv::Mat', value: '{...}', variablesReference: 102 }];
            }
            if (ref === 102) {
                return [
                    { name: 'flags', value: String(0x42ff4040), variablesReference: 0 }, // OpenCV 5 CV_8UC3 (64)
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'dummy', value: '153', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x4000', variablesReference: 999, memoryReference: '0x4000' }
                ];
            }
            throw new Error(`unexpected variablesReference expansion: ${ref}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctxPtr = makeContext(matPtrDap);
    ctxPtr.source = 'scan';
    const ptrItem = await new OpenCvMatExtractor().extract(
        { expression: 'matPtr', type: 'const cv::Mat_<cv::Vec<unsigned char, 3>> *', variablesReference: 100 },
        ctxPtr
    );
    assert(ptrItem, 'pointer to cv::Mat_<T> must unwrap and extract');
    assert(!expandedRefs.includes(999), 'must never expand raw data pointer');
    assertEqual(ptrItem.name, 'matPtr', 'item name must stay original expression');
    assertEqual(ptrItem.dataSource.expression, '(*(matPtr))', 'C++ access expression must dereference pointer');
    assertEqual(ptrItem.channels, 3);
    assertEqual(ptrItem.dataSource.nativeBuffer.matTypeCode, 64);

    // Watch expression without flags child uses .type() fallback to decode OpenCV 5 CV_16UC3 (66)
    const raw16Rgb = Buffer.alloc(2 * 2 * 3 * 2, 0x22);
    const watchTypeDap = {
        session: { id: 'cv5-watch-type-fallback', type: 'cppdbg' },
        async evaluate(expression) {
            evalExprs.push(expression);
            if (expression.includes('(*(imgPtr)).rows')) { return { result: '2' }; }
            if (expression.includes('(*(imgPtr)).cols')) { return { result: '2' }; }
            if (expression.includes('(*(imgPtr)).type()')) { return { result: '66' }; } // CV5 CV_16UC3
            if (expression.includes('(*(imgPtr)).step[0]')) { return { result: '12' }; }
            if (expression.includes('(*(imgPtr)).data')) { return { result: '0x5000', memoryReference: '0x5000' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: raw16Rgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const watchItem = await new OpenCvMatExtractor().extract(
        { expression: 'imgPtr', type: 'cv::Mat *' },
        makeContext(watchTypeDap)
    );
    assert(watchItem, 'pointer watch without flags must decode OpenCV 5 CV_16UC3 via .type()');
    assertEqual(watchItem.dtype, 'uint16');
    assertEqual(watchItem.channels, 3);
    assertEqual(watchItem.dataSource.nativeBuffer.matTypeCode, 66);
    assert(evalExprs.some(expr => expr.includes('(*(imgPtr)).type()')), 'pointer watch must dereference before .type()');
});

addTest('sizes OpenCV 5 16-bit GpuMat staging buffer within 4 MiB and gates {,,module} by dialect', async () => {
    const width = 4000;
    const height = 4000;
    // CV_16UC3: 6 bytes/pixel -> maxStagingDim = floor(sqrt(4194304 / 6)) = 836, rowStride = 836 * 6 = 5016
    // step = ceil(4000 / 836) = 5 -> thumbnail = 800x800
    const msvcCalls = [];
    const msvcDap = {
        session: { id: 'cv5-16u-gpumat-msvc', type: 'cppvsdbg' },
        async getLoadedModules() { return ['C:\\opencv5\\bin\\opencv_world500d.dll']; },
        async getVariables() {
            return [
                { name: 'rows', value: String(height), variablesReference: 0 },
                { name: 'cols', value: String(width), variablesReference: 0 },
                // OpenCV 5 CV_16UC3: typeCode = ((3-1)<<5) | 2 = 66 -> 0x42ff4042
                { name: 'flags', value: String(0x42ff4042), variablesReference: 0 },
                { name: 'step', value: String(width * 6), variablesReference: 0 },
                { name: 'data', value: '0xCAFE', variablesReference: 0, memoryReference: 'gpu-16u' }
            ];
        },
        async evaluate(expression) {
            msvcCalls.push(expression);
            if (expression.includes('{,,opencv_world500d.dll}cv::fastMalloc')) { return { result: '0x9000' }; }
            if (expression.includes('cv::fastMalloc')) { return { result: '0x0' }; }
            if (expression.includes('cv::cuda::resize')) { return { result: 'true' }; }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 0x44).toString('base64') };
        }
    };

    const extractor = new OpenCvMatExtractor();
    const msvcCtx = makeContext(msvcDap);
    msvcCtx.source = 'scan';
    const item = await extractor.extract(
        { expression: 'gpu16', type: 'cv::cuda::GpuMat', variablesReference: 300 },
        msvcCtx
    );
    assert(item, 'OpenCV 5 16-bit GpuMat must extract');
    assertEqual(item.dtype, 'uint16');
    assertEqual(item.dataSource.nativeBuffer.matTypeCode, 66);
    assertEqual(item.dataSource.nativeBuffer.thumbnailWidth, 800);
    assertEqual(item.dataSource.nativeBuffer.thumbnailHeight, 800);
    assertEqual(item.dataSource.nativeBuffer.rowStride, 5016);
    assert(item.dataSource.nativeBuffer.thumbnailHeight * item.dataSource.nativeBuffer.rowStride <= 4 * 1024 * 1024,
        '16-bit GPU staging buffer must stay within 4 MiB');
    assert(msvcCalls.some(expr => expr.includes('{,,opencv_world500d.dll}cv::fastMalloc(4194304)')),
        'MSVC must try {,,opencv_world500d.dll} for fastMalloc');
    assert(msvcCalls.some(expr => expr.includes('cv::Mat(800, 800, 66, (void*)0x9000, (size_t)5016)')),
        '16-bit OpenCV 5 GPU resize must pass typeCode 66 and 5016-byte rowStride');

    pauseDebugSession(msvcDap.session.id);
    await extractor.disposeSession(msvcDap.session.id);
    assert(msvcCalls.some(expr => expr.includes('{,,opencv_world500d.dll}cv::fastFree((void*)0x9000)')),
        'MSVC cleanup must free via matched OpenCV 5 module');

    // GDB (cppdbg) must still detect OpenCV 5 from libopencv_core.so.500 but NEVER emit {,,...} syntax.
    const gdbCalls = [];
    const gdbDap = {
        session: { id: 'cv5-16u-gpumat-gdb', type: 'cppdbg' },
        async getLoadedModules() { return ['/usr/lib/libopencv_core.so.500']; },
        async getVariables() {
            return [
                { name: 'rows', value: String(height), variablesReference: 0 },
                { name: 'cols', value: String(width), variablesReference: 0 },
                { name: 'flags', value: String(0x42ff4042), variablesReference: 0 },
                { name: 'step', value: String(width * 6), variablesReference: 0 },
                { name: 'data', value: '0xCAFE', variablesReference: 0, memoryReference: 'gpu-16u-gdb' }
            ];
        },
        async evaluate(expression) {
            gdbCalls.push(expression);
            if (expression.includes('{,,')) { throw new Error(`GDB must not receive MSVC module operator: ${expression}`); }
            if (expression.includes('cv::fastMalloc')) { return { result: '0x9100' }; }
            if (expression.includes('cv::cuda::resize')) { return { result: 'true' }; }
            if (expression.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected evaluate: ${expression}`);
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 0x44).toString('base64') };
        }
    };
    const gdbCtx = makeContext(gdbDap);
    gdbCtx.source = 'scan';
    const gdbItem = await extractor.extract(
        { expression: 'gpu16_gdb', type: 'cv::cuda::GpuMat', variablesReference: 301 },
        gdbCtx
    );
    assert(gdbItem, 'GDB OpenCV 5 16-bit GpuMat must extract without {,,module}');
    assertEqual(gdbItem.dataSource.nativeBuffer.matTypeCode, 66);
    assert(!gdbCalls.some(expr => expr.includes('{,,')), 'GDB must never emit {,,module} operator');
    pauseDebugSession(gdbDap.session.id);
    await extractor.disposeSession(gdbDap.session.id);
});

addTest('excludes STL containers from OpenCV Mat type match while matching smart pointers of cv::Mat', async () => {
    for (const container of [
        'std::vector<cv::Mat>',
        'const std::vector<cv::Mat> &',
        'std::optional<cv::Mat>',
        'std::map<std::string, cv::Mat>',
        'std::unordered_map<int, cv::cuda::GpuMat>'
    ]) {
        assert(!isExplicitOpenCvMatType(container), `container ${container} must NOT match as a Mat`);
        assert(!isOpenCvMatType(container), `container ${container} must fail isOpenCvMatType`);
    }
    for (const smartPtr of [
        'std::shared_ptr<cv::Mat>',
        'std::unique_ptr<cv::Mat>',
        'std::weak_ptr<cv::Mat>',
        'cv::Ptr<cv::Mat>',
        'std::shared_ptr<cv::cuda::GpuMat>'
    ]) {
        assert(isExplicitOpenCvMatType(smartPtr), `smart pointer ${smartPtr} must match as a Mat`);
    }

    const view = new DebugVariablesView();
    const vecNode = {
        sessionId: 'cpp-vec-view',
        variable: { name: 'frames', type: 'std::vector<cv::Mat>', value: 'size=1', variablesReference: 50 },
        expression: 'frames'
    };
    const treeItem = view.getTreeItem(vecNode);
    assertEqual(treeItem.collapsibleState, 1, 'std::vector<cv::Mat> must remain expandable (Collapsed)');

    const session = {
        id: 'cpp-vec-view',
        type: 'cppdbg',
        async customRequest(command, args) {
            if (command === 'threads') { return { threads: [{ id: 1 }] }; }
            if (command === 'stackTrace') { return { stackFrames: [{ id: 10 }] }; }
            if (command === 'scopes') { return { scopes: [{ name: 'Locals', variablesReference: 1, expensive: false }] }; }
            if (command === 'variables') {
                if (args.variablesReference === 1) { return { variables: [vecNode.variable] }; }
                if (args.variablesReference === 50) {
                    return { variables: [{ name: '[0]', type: 'cv::Mat', value: '{...}', variablesReference: 51 }] };
                }
            }
            return { variables: [] };
        }
    };
    pauseDebugSession(session.id);
    await view.refresh(session);
    const roots = await view.getChildren();
    assertEqual(roots.length, 1);
    const children = await view.getChildren(roots[0]);
    assertEqual(children.length, 1, 'std::vector<cv::Mat> must expand to its element cv::Mat');
    assertEqual(children[0].expression, 'frames[0]');
    assertEqual(view.getTreeItem(children[0]).collapsibleState, 0, 'element cv::Mat should be a visualizable leaf');
    stopDebugSession(session.id);
});

addTest('never falls back to cv::Mat stack memoryReference when data child has pointer value or is missing', async () => {
    const readRefs = [];
    const raw = Buffer.alloc(2 * 2 * 3, 0x33);
    const dapValueOnly = {
        session: { id: 'cv-data-no-stack-fallback', type: 'codelldb' },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff4010), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '0x7f001000 "\\x33"', variablesReference: 0 }
            ];
        },
        async readMemory(ref, count, offset = 0) {
            readRefs.push(ref);
            return { data: raw.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx = makeContext(dapValueOnly);
    ctx.source = 'scan';
    const item = await new OpenCvMatExtractor().extract(
        {
            expression: 'img',
            type: 'cv::Mat',
            variablesReference: 60,
            variable: { name: 'img', type: 'cv::Mat', value: '{...}', variablesReference: 60, memoryReference: '0xSTACK' }
        },
        ctx
    );
    assert(item, 'must extract using pointer parsed from data.value');
    assertEqual(item.dataSource.memoryReference, '0x7f001000');
    assert(readRefs.every(ref => ref !== '0xSTACK'), 'must NEVER read from stack header memoryReference');

    const dapMissingData = {
        session: { id: 'cv-missing-data-no-stack', type: 'codelldb' },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff4010), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '<optimized out>', variablesReference: 0 }
            ];
        },
        async readMemory() { throw new Error('must not attempt readMemory on stack address'); }
    };
    const scanMissingCtx = makeContext(dapMissingData);
    scanMissingCtx.source = 'scan';
    const missingItem = await new OpenCvMatExtractor().extract(
        {
            expression: 'opt_img',
            type: 'cv::Mat',
            variablesReference: 61,
            variable: { name: 'opt_img', type: 'cv::Mat', value: '{...}', variablesReference: 61, memoryReference: '0xSTACK' }
        },
        scanMissingCtx
    );
    assertEqual(missingItem, null, 'missing data address in scan mode must return null rather than reading &mat');
});

addTest('merges Natvis [Raw View], unwraps shared_ptr<cv::Mat>, and evaluates raw fields for custom typedefs', async () => {
    const rawRgb = Buffer.alloc(2 * 2 * 3, 0x55);

    // 1. Natvis view with top-level rows/cols and [Raw View] containing flags/step/dummy/data
    let natvisEvals = 0;
    const natvisDap = {
        session: { id: 'cv-natvis-raw-view', type: 'cppvsdbg' },
        async evaluate() { natvisEvals++; throw new Error('passive scan must not evaluate'); },
        async getVariables(ref) {
            if (ref === 70) {
                return [
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: '[Raw View]', value: '{...}', variablesReference: 71 }
                ];
            }
            if (ref === 71) {
                return [
                    { name: 'flags', value: String(0x42ff4040), variablesReference: 0 }, // CV5 CV_8UC3
                    { name: 'dummy', value: '153', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x6000', variablesReference: 0, memoryReference: '0x6000' }
                ];
            }
            throw new Error(`unexpected ref ${ref}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const natvisCtx = makeContext(natvisDap);
    natvisCtx.source = 'scan';
    const natvisItem = await new OpenCvMatExtractor().extract(
        { expression: 'nv_img', type: 'cv::Mat', variablesReference: 70 },
        natvisCtx
    );
    assert(natvisItem, 'Natvis Mat with [Raw View] must extract in passive scan');
    assertEqual(natvisEvals, 0);
    assertEqual(natvisItem.channels, 3);
    assertEqual(natvisItem.dataSource.nativeBuffer.matTypeCode, 64);

    // 2. std::shared_ptr<cv::Mat> in watch mode unwraps _M_ptr and dereferences (*(sp_img))
    const spDap = {
        session: { id: 'cv-shared-ptr-watch', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 80) {
                return [{ name: '_M_ptr', type: 'cv::Mat *', value: '0x8000', variablesReference: 81 }];
            }
            if (ref === 81) {
                return [
                    { name: 'flags', value: String(0x42ff4010), variablesReference: 0 }, // CV4 CV_8UC3
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x8100', variablesReference: 0, memoryReference: '0x8100' }
                ];
            }
            return [];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const extractor = new OpenCvMatExtractor();
    const spCtx = makeContext(spDap);
    assert(extractor.canExtract({ expression: 'sp_img', type: 'std::shared_ptr<cv::Mat>' }, spCtx),
        'watch mode must allow std::shared_ptr<cv::Mat>');
    const spItem = await extractor.extract(
        { expression: 'sp_img', type: 'std::shared_ptr<cv::Mat>', variablesReference: 80 },
        spCtx
    );
    assert(spItem, 'std::shared_ptr<cv::Mat> must extract in watch mode');
    assertEqual(spItem.dataSource.expression, '(*(sp_img))');
    assertEqual(spItem.channels, 3);

    // 3. Custom typedef MyCustomFrame succeeds in watch mode via raw .flags and .step.buf[0]
    const aliasCalls = [];
    const aliasDap = {
        session: { id: 'cv-custom-alias-watch', type: 'cppdbg' },
        async getVariables() { return []; },
        async evaluate(expression) {
            aliasCalls.push(expression);
            if (expression.includes('my_frame.rows')) { return { result: '2' }; }
            if (expression.includes('my_frame.cols')) { return { result: '2' }; }
            if (expression.includes('my_frame.flags')) { return { result: String(0x42ff4010) }; }
            if (expression.includes('my_frame.step.buf[0]')) { return { result: '6' }; }
            if (expression.includes('my_frame.data')) { return { result: '0x8200', memoryReference: '0x8200' }; }
            throw new Error(`must not call inline method: ${expression}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const aliasCtx = makeContext(aliasDap);
    assert(extractor.canExtract({ expression: 'my_frame', type: 'MyCustomFrame' }, aliasCtx),
        'watch mode must allow custom typedef/subclass names');
    const aliasItem = await extractor.extract(
        { expression: 'my_frame', type: 'MyCustomFrame' },
        aliasCtx
    );
    assert(aliasItem, 'custom typedef watch must extract via raw .flags/.step.buf[0]');
    assertEqual(aliasItem.channels, 3);
    assert(aliasCalls.some(expr => expr.includes('my_frame.flags')));
    assert(aliasCalls.some(expr => expr.includes('my_frame.step.buf[0]')));
    assert(!aliasCalls.some(expr => expr.includes('.type()') || expr.includes('.channels()') || expr.includes('.step[0]')),
        'raw fields must be preferred before inline methods');
});

addTest('decodes mixed OpenCV 4 and OpenCV 5 Mats accurately in the same session', async () => {
    const cv4DecodedWithCv5Hint = decodeOpenCvFlags(0x42ff4010, { majorVersion: 5 });
    assert(cv4DecodedWithCv5Hint, 'unambiguous CV4 CV_8UC3 (16) must decode even with CV5 session hint');
    assertEqual(cv4DecodedWithCv5Hint.channelShift, 3);
    assertEqual(cv4DecodedWithCv5Hint.channels, 3);

    const cv5DecodedWithCv4Hint = decodeOpenCvFlags(0x42ff4040, { majorVersion: 4 });
    assert(cv5DecodedWithCv4Hint, 'unambiguous CV5 CV_8UC3 (64) must decode even with CV4 session hint');
    assertEqual(cv5DecodedWithCv4Hint.channelShift, 5);
    assertEqual(cv5DecodedWithCv4Hint.channels, 3);

    const rawRgb = Buffer.alloc(2 * 2 * 3, 0x66);
    const mixedDap = {
        session: { id: 'mixed-cv4-cv5-session', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so.500']; },
        async getVariables(ref) {
            if (ref === 90) {
                return [
                    { name: 'flags', value: String(0x42ff4040), variablesReference: 0 }, // CV5 CV_8UC3
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x9000', variablesReference: 0, memoryReference: '0x9000' }
                ];
            }
            return [
                { name: 'flags', value: String(0x42ff4010), variablesReference: 0 }, // CV4 CV_8UC3
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '0x9100', variablesReference: 0, memoryReference: '0x9100' }
            ];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const extractor = new OpenCvMatExtractor();
    const ctx = makeContext(mixedDap);
    ctx.source = 'scan';
    const cv5Item = await extractor.extract({ expression: 'm5', type: 'cv::Mat', variablesReference: 90 }, ctx);
    const cv4Item = await extractor.extract({ expression: 'm4', type: 'cv::Mat', variablesReference: 91 }, ctx);
    assert(cv5Item && cv4Item, 'both CV5 and CV4 Mats must extract in the same mixed session');
    assertEqual(cv5Item.dataSource.nativeBuffer.matTypeCode, 64);
    assertEqual(cv4Item.dataSource.nativeBuffer.matTypeCode, 16);
});

addTest('steps readMemoryBytes down through 256 KiB -> 64 KiB -> 16 KiB fallback ladder', async () => {
    const requestedSizes = [];
    const totalBytes = 40 * 1024;
    const payload = Buffer.alloc(totalBytes, 0x2a);
    const reader = {
        async readMemory(_ref, count, offset = 0) {
            requestedSizes.push(count);
            if (count > 16 * 1024) {
                throw new Error(`chunk ${count} too large`);
            }
            return { data: payload.subarray(offset, offset + count).toString('base64') };
        }
    };
    const bytes = await readMemoryBytes(reader, '0x1000', totalBytes, 1024 * 1024);
    assert(bytes, 'must succeed after stepping down to 16 KiB chunks');
    assertEqual(bytes.length, totalBytes);
    assert(requestedSizes.includes(totalBytes), 'tries initial request size');
    assert(requestedSizes.includes(16 * 1024), 'falls back to 16 KiB');
    assertEqual(bytes[0], 0x2a);
    assertEqual(bytes[totalBytes - 1], 0x2a);

    const bigRequested = [];
    const bigBytes = 1024 * 1024;
    const bigPayload = Buffer.alloc(bigBytes, 0x1f);
    const bigReader = {
        async readMemory(_ref, count, offset = 0) {
            bigRequested.push(count);
            if (count > 16 * 1024) {
                return { data: '', unreadableBytes: count };
            }
            return { data: bigPayload.subarray(offset, offset + count).toString('base64') };
        }
    };
    const result = await readMemoryBytes(bigReader, '0x2000', bigBytes);
    assert(result, 'must step down from 1 MiB through 256/64/16 KiB on unreadable response');
    assertEqual(bigRequested[0], 1024 * 1024);
    assertEqual(bigRequested[1], 256 * 1024);
    assertEqual(bigRequested[2], 64 * 1024);
    assertEqual(bigRequested[3], 16 * 1024);
});

addTest('reads narrow heavily padded ROI row-by-row instead of fetching a huge contiguous span', async () => {
    const calls = [];
    const rowStride = 60000;
    const dap = {
        async readMemory(_ref, count, offset = 0) {
            calls.push({ count, offset });
            const rowIndex = Math.floor(offset / rowStride);
            return { data: Buffer.alloc(count, rowIndex & 0xff).toString('base64') };
        }
    };
    const source = {
        kind: 'dap',
        expression: 'huge_img',
        frameId: 1,
        byteLength: rowStride * 500,
        memoryReference: '0xA000',
        rowStride,
        elementBytes: 1,
        nativeFormat: 'uint8'
    };
    const roi = await readDapImageRegion(dap, source, { x: 10, y: 2, width: 10, height: 400, stepX: 1, stepY: 1 }, 3, 'uint8');
    assert(roi, 'narrow vertical ROI must read cleanly');
    assertEqual(roi.length, 10 * 3 * 400);
    assertEqual(calls.length, 400, 'must issue one compact 30-byte read per row');
    assert(calls.every(call => call.count === 30), 'each row read must be exactly rowBytes (30)');
    assertEqual(calls[0].offset, 2 * rowStride + 30);
    assertEqual(calls[399].offset, 401 * rowStride + 30);
    assertEqual(roi[0], 2);
    assertEqual(roi[roi.length - 1], 401 & 0xff);
});

addTest('tracks stopped threadId and ignores single-thread continued events from other threads', async () => {
    const sessionId = 'mt-session-1';
    startDebugSession(sessionId);
    updateDebugSessionState(sessionId, { type: 'event', event: 'stopped', body: { threadId: 7 } });
    assert(isDebugSessionStopped(sessionId));
    assertEqual(getStoppedThreadId(sessionId), 7);

    // A different thread continuing with allThreadsContinued: false must keep the session stopped on thread 7.
    updateDebugSessionState(sessionId, {
        type: 'event',
        event: 'continued',
        body: { threadId: 3, allThreadsContinued: false }
    });
    assert(isDebugSessionStopped(sessionId), 'other thread continued event must not mark paused session running');
    assertEqual(getStoppedThreadId(sessionId), 7);

    const calls = [];
    const client = new DapClient({
        id: sessionId,
        type: 'cppdbg',
        async customRequest(command, args) {
            calls.push({ command, args });
            if (command === 'stackTrace') {
                return { stackFrames: [{ id: 77 }] };
            }
            if (command === 'threads') {
                return { threads: [{ id: 1 }, { id: 7 }] };
            }
            throw new Error(`unexpected command ${command}`);
        }
    });
    const frameId = await client.getActiveFrameId();
    assertEqual(frameId, 77);
    assert(calls.some(call => call.command === 'stackTrace' && call.args.threadId === 7),
        'getActiveFrameId must query stopped thread 7 instead of threads[0]');
    assert(!calls.some(call => call.command === 'threads'), 'should not fall back to threads when stoppedThreadId is known');

    // Full continue clears stopped state and stoppedThreadId.
    updateDebugSessionState(sessionId, {
        type: 'event',
        event: 'continued',
        body: { threadId: 7, allThreadsContinued: true }
    });
    assert(!isDebugSessionStopped(sessionId));
    assertEqual(getStoppedThreadId(sessionId), undefined);
    stopDebugSession(sessionId);
});

addTest('skips Registers scope and survives optimized-out Arguments scope in scan and DebugVariablesView', async () => {
    const rawRgb = Buffer.alloc(2 * 2 * 3, 0x22);
    const requestedScopes = [];
    const dap = {
        session: { id: 'gdb-o2-opt-out', type: 'cppdbg' },
        async getScopes() {
            return [
                { name: 'Arguments', presentationHint: 'arguments', variablesReference: 1, expensive: false },
                { name: 'Locals', presentationHint: 'locals', variablesReference: 2, expensive: false },
                { name: 'Registers', presentationHint: 'registers', variablesReference: 3, expensive: false }
            ];
        },
        async getVariables(ref) {
            requestedScopes.push(ref);
            if (ref === 1) { throw new Error('value has been optimized out'); }
            if (ref === 3) { throw new Error('registers scope must be skipped'); }
            if (ref === 2) {
                return [
                    { name: 'blurred', type: 'cv::Mat', value: '', namedVariables: 12, variablesReference: 20 }
                ];
            }
            if (ref === 20) {
                return [
                    { name: 'flags', value: String(0x42ff4010), variablesReference: 0 },
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x1234', variablesReference: 0, memoryReference: '0x1234' }
                ];
            }
            return [];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const scanCtx = makeContext(dap);
    scanCtx.source = 'scan';
    const items = await new CppVisualizationProvider().scan(scanCtx);
    assertEqual(items.length, 1, 'scan must recover valid Locals after Arguments throws optimized out');
    assertEqual(items[0].name, 'blurred');
    assert(!requestedScopes.includes(3), 'scan must skip Registers scope');

    const view = new DebugVariablesView();
    const viewSession = {
        id: 'gdb-o2-opt-out-view',
        type: 'cppdbg',
        async customRequest(command, args) {
            if (command === 'threads') { return { threads: [{ id: 1 }] }; }
            if (command === 'stackTrace') { return { stackFrames: [{ id: 10 }] }; }
            if (command === 'scopes') { return { scopes: await dap.getScopes() }; }
            if (command === 'variables') { return { variables: await dap.getVariables(args.variablesReference) }; }
            return {};
        }
    };
    pauseDebugSession(viewSession.id);
    await view.refresh(viewSession);
    const roots = await view.getChildren();
    assertEqual(roots.map(r => r.variable.name).join(','), 'blurred',
        'DebugVariablesView must keep Locals when Arguments throws');
    stopDebugSession(viewSession.id);
});

addTest('unwraps GDB 15.1 DAP pointer child named "value" during passive scan', async () => {
    const rawRgb = Buffer.alloc(2 * 2 * 4, 0x77);
    const dap = {
        session: { id: 'gdb-ptr-value-child', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 10) {
                return [{ name: 'value', type: 'const cv::Mat', value: '', namedVariables: 12, variablesReference: 11 }];
            }
            if (ref === 11) {
                return [
                    { name: 'flags', value: String(0x42ff4010), variablesReference: 0 },
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x4000', variablesReference: 0, memoryReference: '0x4000' }
                ];
            }
            if (ref === 20) {
                return [{ name: 'value', type: 'cv::Mat_<float>', value: '', namedVariables: 1, variablesReference: 21 }];
            }
            if (ref === 21) {
                return [{ name: 'cv::Mat', type: 'cv::Mat', value: '', namedVariables: 12, variablesReference: 22 }];
            }
            if (ref === 22) {
                return [
                    { name: 'flags', value: String(0x42ff4005), variablesReference: 0 },
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '8', variablesReference: 0 },
                    { name: 'data', value: '0x4100', variablesReference: 0, memoryReference: '0x4100' }
                ];
            }
            return [];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx = makeContext(dap);
    ctx.source = 'scan';
    const extractor = new OpenCvMatExtractor();
    const constPtr = await extractor.extract({ expression: 'ptr_const_mat', type: 'const cv::Mat *', variablesReference: 10 }, ctx);
    assert(constPtr, 'const cv::Mat * with GDB "value" child must scan');
    assertEqual(constPtr.channels, 3);
    assertEqual(constPtr.dataSource.expression, '(*(ptr_const_mat))');

    const floatPtr = await extractor.extract({ expression: 'ptr_mat_float', type: 'cv::Mat_<float> *', variablesReference: 20 }, ctx);
    assert(floatPtr, 'cv::Mat_<float> * with GDB "value" -> cv::Mat must scan');
    assertEqual(floatPtr.dataSource.nativeFormat, 'float32');
});

addTest('recovers pretty-printed cv::Mat in scan via raw fields and unwraps std::optional<cv::Mat> in watch', async () => {
    const rawRgb = Buffer.alloc(2 * 2 * 3, 0x33);
    const evals = [];
    const ppDap = {
        session: { id: 'gdb-pp-scan', type: 'cppdbg' },
        async getVariables() {
            // Pretty-printer exposes only rows, cols, type_str (no flags, no data)
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'type_str', value: '"depth=0,cn=3"', variablesReference: 0 }
            ];
        },
        async evaluate(expr) {
            evals.push(expr);
            if (expr.includes('pp_img.flags')) { return { result: String(0x42ff4010) }; }
            if (expr.includes('pp_img.step.buf[0]')) { return { result: '6' }; }
            if (expr.includes('pp_img.data')) { return { result: '0x5000', memoryReference: '0x5000' }; }
            throw new Error(`must not call inline method during scan: ${expr}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const scanCtx = makeContext(ppDap);
    scanCtx.source = 'scan';
    const ppItem = await new OpenCvMatExtractor().extract({ expression: 'pp_img', type: 'cv::Mat', variablesReference: 30 }, scanCtx);
    assert(ppItem, 'pretty-printed cv::Mat must recover via pure raw fields in scan mode');
    assertEqual(ppItem.channels, 3);
    assert(evals.every(e => !/\(\)/.test(e)), 'scan recovery must never call C++ methods');

    // std::optional<cv::Mat> unwrapping in watch mode via libstdc++ _M_payload._M_payload._M_value
    const optDap = {
        session: { id: 'gdb-optional-watch', type: 'cppdbg' },
        async getVariables() {
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'type_str', value: '"depth=0,cn=1"', variablesReference: 0 }
            ];
        },
        async evaluate(expr) {
            if (expr.includes('(rig.maybe_mask)._M_payload._M_payload._M_value.flags')) { return { result: String(0x42ff4000) }; }
            if (expr.includes('(rig.maybe_mask)._M_payload._M_payload._M_value.step.buf[0]')) { return { result: '2' }; }
            if (expr.includes('(rig.maybe_mask)._M_payload._M_payload._M_value.data')) { return { result: '0x5100', memoryReference: '0x5100' }; }
            throw new Error(`unexpected optional eval: ${expr}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const optItem = await new OpenCvMatExtractor().extract(
        { expression: 'rig.maybe_mask', type: 'std::optional<cv::Mat>', variablesReference: 31 },
        makeContext(optDap)
    );
    assert(optItem, 'std::optional<cv::Mat> must unwrap in watch mode');
    assertEqual(optItem.channels, 1);
    assertEqual(optItem.dataSource.expression, '(rig.maybe_mask)._M_payload._M_payload._M_value');
});

addTest('discovers custom typedef and subclass cv::Mat locals in scan while skipping STL containers', async () => {
    const rawRgb = Buffer.alloc(2 * 2 * 3, 0x44);
    const dap = {
        session: { id: 'gdb-typedef-scan', type: 'cppdbg' },
        async getScopes() {
            return [{ name: 'Locals', presentationHint: 'locals', variablesReference: 1, expensive: false }];
        },
        async getVariables(ref) {
            if (ref === 1) {
                return [
                    { name: 'frame_alias', type: 'vision::core::FrameBuffer', namedVariables: 12, variablesReference: 10 },
                    { name: 'tracked', type: 'vision::core::TrackedFrame', namedVariables: 3, variablesReference: 11 },
                    { name: 'rig', type: 'vision::core::CameraRig', namedVariables: 6, variablesReference: 12 },
                    { name: 'views', type: 'std::vector<cv::Mat>', namedVariables: 2, variablesReference: 13 }
                ];
            }
            if (ref === 10 || ref === 14) {
                return [
                    { name: 'flags', value: String(0x42ff4010), variablesReference: 0 },
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'data', value: '0x6000', variablesReference: 0, memoryReference: '0x6000' }
                ];
            }
            if (ref === 11) {
                return [{ name: 'cv::Mat', type: 'cv::Mat', namedVariables: 12, variablesReference: 14 }];
            }
            if (ref === 12) {
                return [{ name: 'rig_name', type: 'std::string', value: '"front"', variablesReference: 0 }];
            }
            throw new Error(`must not expand STL container ref=${ref}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx = makeContext(dap);
    ctx.source = 'scan';
    const items = await new CppVisualizationProvider().scan(ctx);
    assertEqual(items.map(i => i.name).join(','), 'frame_alias,tracked',
        'scan must discover typedef FrameBuffer and subclass TrackedFrame without touching CameraRig or vector');
});

addTest('ignores transient GDB function-call stopSequence bumps and uses watch context for cppdbg side effects', async () => {
    const sessionId = 'gdb-fn-call-stop';
    startDebugSession(sessionId);
    updateDebugSessionState(sessionId, { type: 'event', event: 'stopped', body: { threadId: 6, reason: 'breakpoint' } });
    const seqBefore = getDebugSessionStopSequence(sessionId);
    updateDebugSessionState(sessionId, { type: 'event', event: 'stopped', body: { threadId: 1, reason: 'function call' } });
    assertEqual(getDebugSessionStopSequence(sessionId), seqBefore, 'function call stop must not increment stopSequence');
    assertEqual(getStoppedThreadId(sessionId), 6, 'function call stop must not overwrite stoppedThreadId');
    stopDebugSession(sessionId);

    const contexts = [];
    const dap = {
        session: { id: 'gdb-side-effect-ctx', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so.406']; },
        async getVariables() {
            return [
                { name: 'flags', value: String(0x42ff4010), variablesReference: 0 },
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '0xCAFE', variablesReference: 0, memoryReference: 'gpu-dev' }
            ];
        },
        async evaluate(expr, _frameId, evalContext) {
            contexts.push({ expr, evalContext });
            if (evalContext === 'repl') { throw new Error('GDB repl must not receive C++ expressions'); }
            if (expr.includes('cv::fastMalloc')) { return { result: '0x7777' }; }
            if (expr.includes('.download(')) { return { result: 'true' }; }
            if (expr.includes('cv::fastFree')) { return { result: 'true' }; }
            throw new Error(`unexpected eval: ${expr}`);
        },
        async readMemory(_ref, count) {
            return { data: Buffer.alloc(count, 0x11).toString('base64') };
        }
    };
    const extractor = new OpenCvMatExtractor();
    const ctx = makeContext(dap);
    ctx.source = 'scan';
    const item = await extractor.extract({ expression: 'gpu_gdb', type: 'cv::cuda::GpuMat', variablesReference: 1 }, ctx);
    assert(item, 'cppdbg GpuMat must allocate/download using watch context');
    pauseDebugSession(dap.session.id);
    await extractor.disposeSession(dap.session.id);
    assert(contexts.every(c => c.evalContext === 'watch'), 'cppdbg must never send C++ side-effect expressions in repl context');
    assert(contexts.some(c => c.expr.includes('cv::fastFree')));
});

addTest('extracts 4D NCHW planar CV_32F DNN blob via size.p/step.p memory reads', async () => {
    const shapeBuf = Buffer.alloc(16);
    [1, 3, 2, 2].forEach((d, i) => shapeBuf.writeInt32LE(d, i * 4));
    const stepBuf = Buffer.alloc(32);
    [48n, 16n, 8n, 4n].forEach((s, i) => stepBuf.writeBigUInt64LE(s, i * 8));
    // Planar NCHW: plane 0 (ch0) = [1,2,3,4], plane 1 (ch1) = [10,20,30,40], plane 2 (ch2) = [100,200,250,50]
    const floats = new Float32Array([
        1, 2, 3, 4,
        10, 20, 30, 40,
        100, 200, 250, 50
    ]);
    const dataBuf = Buffer.from(floats.buffer);

    const blobDap = {
        session: { id: 'dnn-blob-4d-test', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so.406']; },
        async getVariables(ref) {
            if (ref === 1) {
                return [
                    { name: 'flags', value: String(0x42ff0005), variablesReference: 0 }, // CV_32FC1
                    { name: 'dims', value: '4', variablesReference: 0 },
                    { name: 'rows', value: '-1', variablesReference: 0 },
                    { name: 'cols', value: '-1', variablesReference: 0 },
                    { name: 'size', value: '{...}', variablesReference: 2 },
                    { name: 'step', value: '{...}', variablesReference: 3 },
                    { name: 'data', value: '0xD000', variablesReference: 0, memoryReference: '0xD000' }
                ];
            }
            if (ref === 2) { return [{ name: 'p', value: '0xD100', variablesReference: 0, memoryReference: '0xD100' }]; }
            if (ref === 3) { return [{ name: 'p', value: '0xD200', variablesReference: 0, memoryReference: '0xD200' }]; }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            const src = ref === '0xD100' ? shapeBuf : (ref === '0xD200' ? stepBuf : dataBuf);
            return { data: src.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx = makeContext(blobDap);
    ctx.source = 'scan';
    const item = await new OpenCvMatExtractor().extract(
        { expression: 'dnn_blob_4d', type: 'cv::Mat', variablesReference: 1 },
        ctx
    );
    assert(item, '4D NCHW DNN blob must extract in scan mode');
    assertEqual(item.width, 2);
    assertEqual(item.height, 2);
    assertEqual(item.channels, 3);
    assertEqual(item.dataSource.planeStride, 16);
    assert(item.typeInfo.includes('1x3x2x2 NCHW[0]'), `typeInfo should include shape label, got: ${item.typeInfo}`);

    const interleaved = await readDapImageRegion(
        blobDap,
        item.dataSource,
        { x: 0, y: 0, width: 2, height: 2, stepX: 1, stepY: 1 },
        3,
        'uint8'
    );
    assert(interleaved, 'planar NCHW region read must succeed');
    // Pixel (0,0) = [1,10,100], pixel (1,1) = [4,40,50]
    assertEqual(Array.from(interleaved.subarray(0, 3)).join(','), '1,10,100');
    assertEqual(Array.from(interleaved.subarray(9, 12)).join(','), '4,40,50');
});

addTest('gates cv::UMat inspection behind imageWatch.enableOpenCvUMat in watch mode', async () => {
    const vscodeStub = require('./vscode-stub.js');
    const prevGetConfig = vscodeStub.workspace.getConfiguration;
    const rawRgb = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const evals = [];
    const uMatDap = {
        session: { id: 'cv-umat-optin', type: 'cppdbg' },
        async getLoadedModules() { return ['libopencv_core.so.406']; },
        async getVariables(ref) {
            if (ref === 1) {
                return [
                    { name: 'flags', value: String(0x42ff4010), variablesReference: 0 }, // CV4 CV_8UC3
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'step', value: '6', variablesReference: 0 },
                    { name: 'offset', value: '0', variablesReference: 0 },
                    { name: 'u', value: '0xE000', variablesReference: 2 }
                ];
            }
            if (ref === 2) {
                return [{ name: 'data', value: '0xE100', variablesReference: 0, memoryReference: '0xE100' }];
            }
            return [];
        },
        async evaluate(expr) {
            evals.push(expr);
            throw new Error(`should not call evaluate when u->data is already available: ${expr}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const extractor = new OpenCvMatExtractor();
    try {
        // Default (setting absent / false): rejected in both scan and watch
        vscodeStub.workspace.getConfiguration = undefined;
        assert(!extractor.canExtract({ expression: 'umat_img', type: 'cv::UMat' }, makeContext(uMatDap)),
            'cv::UMat must be rejected when enableOpenCvUMat is disabled');

        // Enabled: rejected in scan, allowed in watch
        vscodeStub.workspace.getConfiguration = section => ({
            get(key, fallback) {
                return section === 'imageWatch' && key === 'enableOpenCvUMat' ? true : fallback;
            }
        });
        const scanCtx = makeContext(uMatDap);
        scanCtx.source = 'scan';
        assert(!extractor.canExtract({ expression: 'umat_img', type: 'cv::UMat' }, scanCtx),
            'cv::UMat must never auto-run in passive scan mode');
        const watchCtx = makeContext(uMatDap);
        assert(extractor.canExtract({ expression: 'umat_img', type: 'cv::UMat' }, watchCtx),
            'cv::UMat must be allowed in watch mode when enableOpenCvUMat is true');
        const item = await extractor.extract({ expression: 'umat_img', type: 'cv::UMat', variablesReference: 1 }, watchCtx);
        assert(item, 'cv::UMat must extract when opted in and u->data is mapped');
        assertEqual(item.origin.extractorId, 'opencv-umat');
        assertEqual(item.dataSource.memoryReference, '0xE100');
        assertEqual(item.dataSource.byteOffset ?? 0, 0);
        assertEqual(evals.length, 0);
    } finally {
        vscodeStub.workspace.getConfiguration = prevGetConfig;
    }
});

addTest('recovers pretty-printed typedef FrameBuffer in scan mode via pure raw fields', async () => {
    const rawRgb = Buffer.alloc(2 * 2 * 3, 0x5a);
    const evals = [];
    const ppTypedefDap = {
        session: { id: 'gdb-pp-typedef-scan', type: 'cppdbg' },
        async getScopes() {
            return [{ name: 'Locals', presentationHint: 'locals', variablesReference: 1, expensive: false }];
        },
        async getVariables(ref) {
            if (ref === 1) {
                return [{ name: 'frame_alias', type: 'vision::core::FrameBuffer', namedVariables: 3, variablesReference: 10 }];
            }
            if (ref === 10) {
                return [
                    { name: 'rows', value: '2', variablesReference: 0 },
                    { name: 'cols', value: '2', variablesReference: 0 },
                    { name: 'type_str', value: '"depth=0,cn=3"', variablesReference: 0 }
                ];
            }
            return [];
        },
        async evaluate(expr) {
            evals.push(expr);
            if (expr.includes('frame_alias.flags')) { return { result: String(0x42ff4010) }; }
            if (expr.includes('frame_alias.step.buf[0]')) { return { result: '6' }; }
            if (expr.includes('frame_alias.data')) { return { result: '0xF000', memoryReference: '0xF000' }; }
            throw new Error(`unexpected eval in passive scan: ${expr}`);
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: rawRgb.subarray(offset, offset + count).toString('base64') };
        }
    };
    const scanCtx = makeContext(ppTypedefDap);
    scanCtx.source = 'scan';
    const items = await new CppVisualizationProvider().scan(scanCtx);
    assertEqual(items.map(i => i.name).join(','), 'frame_alias',
        'pretty-printed typedef FrameBuffer must be recovered in passive scan');
    assertEqual(items[0].channels, 3);
    assert(evals.every(e => !/\(\)/.test(e)), 'passive scan must only evaluate pure fields, never methods');
});

const { EigenMatrixExtractor } = require('../out/providers/cpp/eigenMatrixExtractor');
const { LibTorchTensorExtractor } = require('../out/providers/cpp/libTorchTensorExtractor');
const { CppPointCloudExtractor } = require('../out/providers/cpp/pointCloudExtractor');
const { PythonPointCloudExtractor } = require('../out/providers/python/pointCloudExtractor');
const { RustVisualizationProvider } = require('../out/providers/rust/rustProvider');
const { VisualizationService } = require('../out/services/visualizationService');

addTest('routes Eigen matrices by runtime shape (1D line, cols==2 scatter, rows>1 cols>2 image with defaultAutoContrast) and supports @pc()', async () => {
    // 2x3 column-major float: row0=[10,20,30], row1=[40,50,60] -> [10,40,20,50,30,60]
    const colMajorFloats = new Float32Array([10, 40, 20, 50, 30, 60]);
    const colBuf = Buffer.from(colMajorFloats.buffer);
    const fixedScatterU8 = Buffer.from([1, 2, 3, 4]); // 2x2 row-major -> (1,2), (3,4)
    const fixedImgU8 = Buffer.from([10, 20, 30, 40, 50, 60]); // 2x3 row-major image
    const vec3Buf = Buffer.from(new Float32Array([5, 10, 15]).buffer);
    const pcFloats = new Float32Array([1, 4, 2, 5, 3, 6]); // 2x3 col-major -> p0=(1,2,3), p1=(4,5,6)
    const pcBuf = Buffer.from(pcFloats.buffer);

    const dap = {
        session: { id: 'eigen-test', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'm_storage', variablesReference: 2 }]; }
            if (ref === 2) {
                return [
                    { name: 'm_data', value: '0x1000', memoryReference: '0x1000', variablesReference: 0 },
                    { name: 'm_rows', value: '2', variablesReference: 0 },
                    { name: 'm_cols', value: '3', variablesReference: 0 }
                ];
            }
            if (ref === 3) { return [{ name: 'm_storage', variablesReference: 4 }]; }
            if (ref === 4) { return [{ name: 'm_data', type: 'Eigen::internal::plain_array<unsigned char, 4, 0, 0>', variablesReference: 5 }]; }
            if (ref === 5) { return [{ name: 'array', value: '0x2000', memoryReference: '0x2000', variablesReference: 0 }]; }
            if (ref === 6) { return [{ name: 'm_storage', variablesReference: 7 }]; }
            if (ref === 7) {
                return [
                    { name: 'm_data', value: '0x3000', memoryReference: '0x3000', variablesReference: 0 },
                    { name: 'm_rows', value: '2', variablesReference: 0 },
                    { name: 'm_cols', value: '3', variablesReference: 0 }
                ];
            }
            if (ref === 8) { return [{ name: 'm_storage', variablesReference: 9 }]; }
            if (ref === 9) { return [{ name: 'm_data', type: 'Eigen::internal::plain_array<unsigned char, 6, 0, 0>', variablesReference: 10 }]; }
            if (ref === 10) { return [{ name: 'array', value: '0x4000', memoryReference: '0x4000', variablesReference: 0 }]; }
            if (ref === 11) { return [{ name: 'm_storage', variablesReference: 12 }]; }
            if (ref === 12) { return [{ name: 'm_data', type: 'Eigen::internal::plain_array<float, 3, 0, 0>', variablesReference: 13 }]; }
            if (ref === 13) { return [{ name: 'array', value: '0x5000', memoryReference: '0x5000', variablesReference: 0 }]; }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            const map = { '0x1000': colBuf, '0x2000': fixedScatterU8, '0x3000': pcBuf, '0x4000': fixedImgU8, '0x5000': vec3Buf };
            const src = map[ref];
            return { data: src.subarray(offset, offset + count).toString('base64') };
        }
    };

    const extractor = new EigenMatrixExtractor();
    const scanCtx = makeContext(dap);
    scanCtx.source = 'scan';

    const dynItem = await extractor.extract(
        { expression: 'eig_dyn', type: 'Eigen::Matrix<float, -1, -1, 0>', variablesReference: 1 },
        scanCtx
    );
    assert(dynItem && dynItem.kind === 'image', 'Eigen 2x3 dynamic matrix must extract as image');
    assertEqual(dynItem.width, 3);
    assertEqual(dynItem.height, 2);
    assertEqual(dynItem.defaultAutoContrast, true, 'Eigen image must enable defaultAutoContrast');
    assertEqual(dynItem.dataSource.columnMajor, true);
    const dynPx = await readDapImageRegion(dap, dynItem.dataSource, { x: 0, y: 0, width: 3, height: 2 }, 1, 'uint8');
    assertEqual(Array.from(dynPx).join(','), '10,20,30,40,50,60');

    const fixScatter = await extractor.extract(
        { expression: 'eig_fix', type: 'Eigen::Matrix<unsigned char, 2, 2, 1>', variablesReference: 3 },
        scanCtx
    );
    assert(fixScatter && fixScatter.kind === 'plot' && fixScatter.plotMode === 'scatter', 'Eigen cols==2 must route to 2D scatter plot');
    assertEqual(Array.from(new Float64Array(fixScatter.xData)).join(','), '1,3');
    assertEqual(Array.from(new Float64Array(fixScatter.yData)).join(','), '2,4');

    const fixImg = await extractor.extract(
        { expression: 'eig_fix_img', type: 'Eigen::Array<unsigned char, 2, 3, 1>', variablesReference: 8 },
        scanCtx
    );
    assert(fixImg && fixImg.kind === 'image' && fixImg.defaultAutoContrast === true, 'Eigen::Array 2x3 row-major must extract as image with defaultAutoContrast');
    const fixPx = await readDapImageRegion(dap, fixImg.dataSource, { x: 0, y: 0, width: 3, height: 2 }, 1, 'uint8');
    assertEqual(Array.from(fixPx).join(','), '10,20,30,40,50,60');

    const vec3Line = await extractor.extract(
        { expression: 'pos', type: 'Eigen::Vector3f', variablesReference: 11 },
        scanCtx
    );
    assert(vec3Line && vec3Line.kind === 'plot' && vec3Line.plotMode === 'line', 'Eigen::Vector3f must route to 1D line plot');
    assertEqual(Array.from(new Float64Array(vec3Line.yData)).join(','), '5,10,15');

    const watchCtx = makeContext(dap);
    const pcItem = await extractor.extract(
        { expression: '@pc(eig_pts)', type: 'Eigen::Matrix<float, -1, -1, 0>', variablesReference: 6 },
        watchCtx
    );
    assert(pcItem && pcItem.kind === 'pointCloud', '@pc(eig_pts) must produce PointCloudVisualization');
    assertEqual(pcItem.pointCount, 2);
    assertEqual(Array.from(new Float32Array(pcItem.positions.rawData)).join(','), '1,2,3,4,5,6');
});

addTest('supports Wave C GpuMat cudaMemcpy2D/malloc/warning, expired weak_ptr, QImage, ROS2 Image, and C++ 1D plots', async () => {
    const { QImageExtractor } = require('../out/providers/cpp/qImageExtractor');
    const { RosImageExtractor } = require('../out/providers/cpp/rosImageExtractor');
    const { CppPlotExtractor } = require('../out/providers/cpp/cppPlotExtractor');

    // 1. GpuMat on GDB prefers cudaMemcpy2D + malloc/free fallback when fastMalloc fails
    const gdbCalls = [];
    const gpuDap = {
        session: { id: 'gpu-cuda-memcpy2d', type: 'cppdbg' },
        async getLoadedModules() { return ['/usr/lib/libopencv_core.so.410']; },
        async getVariables() {
            return [
                { name: 'rows', value: '2', variablesReference: 0 },
                { name: 'cols', value: '2', variablesReference: 0 },
                { name: 'flags', value: '16', variablesReference: 0 },
                { name: 'step', value: '6', variablesReference: 0 },
                { name: 'data', value: '0xDEADBEEF', memoryReference: '0xDEADBEEF', variablesReference: 0 }
            ];
        },
        async evaluate(expr) {
            gdbCalls.push(expr);
            if (expr.includes('cv::fastMalloc')) { throw new Error('no symbol fastMalloc'); }
            if (expr.includes('malloc(')) { return { result: '0xCAFE00' }; }
            if (expr.includes('cudaMemcpy2D')) { return { result: '0' }; }
            if (expr.includes('free(')) { return { result: 'void' }; }
            throw new Error(`unexpected: ${expr}`);
        },
        async readMemory(_ref, count) { return { data: Buffer.alloc(count, 0x22).toString('base64') }; }
    };
    const gpuExtractor = new OpenCvMatExtractor();
    const gpuItem = await gpuExtractor.extract({ expression: 'g_mat', type: 'cv::cuda::GpuMat', variablesReference: 1 }, makeContext(gpuDap));
    assert(gpuItem && gpuItem.kind === 'image', 'GpuMat must succeed via malloc + cudaMemcpy2D');
    assert(gdbCalls.some(e => e.includes('cudaMemcpy2D') && e.endsWith(', 2)')), 'GDB GpuMat must call cudaMemcpy2D with DeviceToHost=2');
    assert(!gdbCalls.some(e => e.includes('.download(')), 'should not fall back to download() when cudaMemcpy2D returns 0');
    pauseDebugSession(gpuDap.session.id);
    await gpuExtractor.disposeSession(gpuDap.session.id);
    assert(gdbCalls.some(e => e.includes('free((void*)0xCAFE00)')), 'malloc fallback buffer must be freed with free()');

    // 2. Expired weak_ptr<cv::Mat> safely returns null
    const weakDap = {
        session: { id: 'weak-expired', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'std::__weak_ptr<cv::Mat>', variablesReference: 2 }]; }
            if (ref === 2) {
                return [
                    { name: '_M_ptr', value: '0x9999', variablesReference: 3 },
                    { name: '_M_refcount', variablesReference: 4 }
                ];
            }
            if (ref === 4) { return [{ name: '_M_pi', value: '0x8888', variablesReference: 5 }]; }
            if (ref === 5) { return [{ name: '_M_use_count', value: '0', variablesReference: 0 }]; }
            throw new Error('must never dereference expired weak_ptr target');
        },
        async evaluate() { return { result: '1' }; }
    };
    const weakRes = await gpuExtractor.extract(
        { expression: 'wp_img', type: 'std::weak_ptr<cv::Mat>', variablesReference: 1 },
        { ...makeContext(weakDap), source: 'scan' }
    );
    assertEqual(weakRes, null, 'expired weak_ptr<cv::Mat> must return null');

    // 3. QImage (Format_RGB888) and shared_ptr<QImage>
    const qBuf = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const qDap = {
        session: { id: 'qimage-test', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'std::__shared_ptr<QImage>', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: '_M_ptr', value: '0x2000', variablesReference: 3 }]; }
            if (ref === 3) { return [{ name: 'd', value: '0x2100', variablesReference: 4 }]; }
            if (ref === 4) {
                return [
                    { name: 'width', value: '2', variablesReference: 0 },
                    { name: 'height', value: '2', variablesReference: 0 },
                    { name: 'bytes_per_line', value: '6', variablesReference: 0 },
                    { name: 'format', value: 'QImage::Format_RGB888', variablesReference: 0 },
                    { name: 'data', value: '0x2200', memoryReference: '0x2200', variablesReference: 0 }
                ];
            }
            return [];
        },
        async readMemory(_ref, count, offset = 0) { return { data: qBuf.subarray(offset, offset + count).toString('base64') }; }
    };
    const qItem = await new QImageExtractor().extract(
        { expression: 'sp_qimg', type: 'std::shared_ptr<QImage>', variablesReference: 1 },
        { ...makeContext(qDap), source: 'scan' }
    );
    assert(qItem && qItem.kind === 'image' && qItem.width === 2 && qItem.height === 2 && qItem.channels === 3 && qItem.channelOrder === 'rgb');

    // 4. ROS 2 sensor_msgs::msg::Image (mono16 big-endian)
    const rosBeBuf = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    const rosDap = {
        session: { id: 'ros-img-test', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) {
                return [
                    { name: 'width', value: '2', variablesReference: 0 },
                    { name: 'height', value: '2', variablesReference: 0 },
                    { name: 'encoding', value: '"mono16"', variablesReference: 0 },
                    { name: 'is_bigendian', value: '1', variablesReference: 0 },
                    { name: 'step', value: '4', variablesReference: 0 },
                    { name: 'data', variablesReference: 2 }
                ];
            }
            if (ref === 2) { return [{ name: '_M_impl', variablesReference: 3 }]; }
            if (ref === 3) {
                return [
                    { name: '_M_start', value: '0x3000', memoryReference: '0x3000', variablesReference: 0 },
                    { name: '_M_finish', value: '0x3008', memoryReference: '0x3008', variablesReference: 0 }
                ];
            }
            return [];
        },
        async readMemory(_ref, count, offset = 0) { return { data: rosBeBuf.subarray(offset, offset + count).toString('base64') }; }
    };
    const rosImg = await new RosImageExtractor().extract(
        { expression: 'msg_img', type: 'sensor_msgs::msg::Image_<std::allocator<void> >', variablesReference: 1 },
        { ...makeContext(rosDap), source: 'scan' }
    );
    assert(rosImg && rosImg.kind === 'image' && rosImg.dtype === 'uint16' && rosImg.encoding === 'raw');
    assertEqual(new Uint16Array(rosImg.pixelData)[0], 0x0102, 'big-endian mono16 must byte-swap to LE uint16');

    // 5. C++ 1D std::vector<float> and std::array<double, 3>
    const vfBuf = Buffer.from(new Float32Array([1.5, 2.5, 3.5]).buffer);
    const adBuf = Buffer.from(new Float64Array([-1, 0, 2]).buffer);
    const plotDap = {
        session: { id: 'cpp-plot-test', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: '_M_impl', variablesReference: 2 }]; }
            if (ref === 2) {
                return [
                    { name: '_M_start', value: '0x4000', memoryReference: '0x4000', variablesReference: 0 },
                    { name: '_M_finish', value: '0x400c', memoryReference: '0x400c', variablesReference: 0 }
                ];
            }
            if (ref === 3) { return [{ name: '_M_elems', value: '0x5000', memoryReference: '0x5000', variablesReference: 0 }]; }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            const src = ref === '0x4000' ? vfBuf : adBuf;
            return { data: src.subarray(offset, offset + count).toString('base64') };
        }
    };
    const plotExt = new CppPlotExtractor();
    const vecPlot = await plotExt.extract({ expression: 'sig_f', type: 'std::vector<float>', variablesReference: 1 }, { ...makeContext(plotDap), source: 'scan' });
    assert(vecPlot && vecPlot.kind === 'plot' && vecPlot.plotMode === 'line');
    assertEqual(Array.from(new Float64Array(vecPlot.yData)).join(','), '1.5,2.5,3.5');
    const arrPlot = await plotExt.extract({ expression: 'sig_d', type: 'std::array<double, 3>', variablesReference: 3 }, { ...makeContext(plotDap), source: 'scan' });
    assert(arrPlot && arrPlot.kind === 'plot' && arrPlot.plotMode === 'line');
    assertEqual(Array.from(new Float64Array(arrPlot.yData)).join(','), '-1,0,2');
});

addTest('extracts CPU LibTorch NCHW tensor, safely skips CUDA tensor, and supports @pc()', async () => {
    const nchw = new Float32Array([1, 2, 3, 4, 10, 20, 30, 40, 100, 200, 250, 50]);
    const nchwBuf = Buffer.from(nchw.buffer);
    const inlineCpu = Buffer.alloc(80);
    [1n, 3n, 2n, 2n, 0n, 12n, 4n, 2n, 1n, 0n].forEach((v, i) => inlineCpu.writeBigInt64LE(v, i * 8));

    const pcBuf = Buffer.from(new Float32Array([1, 2, 3, 1, 0, 0.5, 4, 5, 6, 0, 1, 0]).buffer);
    const inlinePc = Buffer.alloc(80);
    [2n, 6n, 0n, 0n, 0n, 6n, 1n, 0n, 0n, 0n].forEach((v, i) => inlinePc.writeBigInt64LE(v, i * 8));

    const dap = {
        session: { id: 'libtorch-test', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'impl_', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: 'target_', variablesReference: 3 }]; }
            if (ref === 3) {
                return [
                    { name: 'storage_', variablesReference: 4 },
                    { name: 'sizes_and_strides_', variablesReference: 5 },
                    { name: 'storage_offset_', value: '0', variablesReference: 0 },
                    { name: 'data_type_', variablesReference: 6 },
                    { name: 'device_opt_', variablesReference: 7 }
                ];
            }
            if (ref === 4) { return [{ name: 'storage_impl_', variablesReference: 8 }]; }
            if (ref === 8) { return [{ name: 'data_ptr_', variablesReference: 9 }]; }
            if (ref === 9) { return [{ name: 'data_', value: '0x4000', memoryReference: '0x4000', variablesReference: 0 }]; }
            if (ref === 5) {
                return [
                    { name: 'size_', value: '4', variablesReference: 0 },
                    { name: 'inlineStorage_', value: '0x4100', memoryReference: '0x4100', variablesReference: 0 }
                ];
            }
            if (ref === 6) { return [{ name: 'index_', value: '6', variablesReference: 0 }]; } // Float
            if (ref === 7) { return [{ name: 'device_', variablesReference: 10 }]; }
            if (ref === 10) { return [{ name: 'type_', value: '0', variablesReference: 0 }]; } // CPU
            // CUDA tensor
            if (ref === 20) { return [{ name: 'impl_', variablesReference: 21 }]; }
            if (ref === 21) {
                return [
                    { name: 'storage_', variablesReference: 4 },
                    { name: 'sizes_and_strides_', variablesReference: 5 },
                    { name: 'device_opt_', variablesReference: 22 }
                ];
            }
            if (ref === 22) { return [{ name: 'device_', variablesReference: 23 }]; }
            if (ref === 23) { return [{ name: 'type_', value: '1', variablesReference: 0 }]; } // CUDA
            // Point cloud tensor [2, 6]
            if (ref === 30) { return [{ name: 'impl_', variablesReference: 31 }]; }
            if (ref === 31) {
                return [
                    { name: 'storage_', variablesReference: 32 },
                    { name: 'sizes_and_strides_', variablesReference: 33 },
                    { name: 'storage_offset_', value: '0', variablesReference: 0 },
                    { name: 'data_type_', variablesReference: 6 },
                    { name: 'device_opt_', variablesReference: 7 }
                ];
            }
            if (ref === 32) { return [{ name: 'data_', value: '0x5000', memoryReference: '0x5000', variablesReference: 0 }]; }
            if (ref === 33) {
                return [
                    { name: 'size_', value: '2', variablesReference: 0 },
                    { name: 'inlineStorage_', value: '0x5100', memoryReference: '0x5100', variablesReference: 0 }
                ];
            }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            const map = { '0x4000': nchwBuf, '0x4100': inlineCpu, '0x5000': pcBuf, '0x5100': inlinePc };
            return { data: map[ref].subarray(offset, offset + count).toString('base64') };
        }
    };

    const extractor = new LibTorchTensorExtractor();
    const scanCtx = makeContext(dap);
    scanCtx.source = 'scan';
    const item = await extractor.extract({ expression: 't_cpu', type: 'at::Tensor', variablesReference: 1 }, scanCtx);
    assert(item && item.kind === 'image', 'CPU LibTorch tensor must extract');
    assertEqual(item.width, 2);
    assertEqual(item.height, 2);
    assertEqual(item.channels, 3);
    const px = await readDapImageRegion(dap, item.dataSource, { x: 0, y: 0, width: 2, height: 2 }, 3, 'uint8');
    assertEqual(Array.from(px.subarray(0, 3)).join(','), '1,10,100');
    assertEqual(Array.from(px.subarray(9, 12)).join(','), '4,40,50');

    const cudaItem = await extractor.extract({ expression: 't_cuda', type: 'torch::Tensor', variablesReference: 20 }, scanCtx);
    assertEqual(cudaItem, null, 'CUDA LibTorch tensor must be safely skipped');

    const pcItem = await extractor.extract({ expression: '@pc(t_pts)', type: 'at::Tensor', variablesReference: 30 }, makeContext(dap));
    assert(pcItem && pcItem.kind === 'pointCloud', '@pc(t_pts) must extract [2,6] tensor as colored point cloud');
    assertEqual(Array.from(new Uint8Array(pcItem.colors.rawData).subarray(0, 3)).join(','), '255,0,128');
});

addTest('extracts PCL XYZRGB/XYZI, Open3D PointCloud, and @pc(std::vector<Eigen::Vector3f>)', async () => {
    const pclRgb = Buffer.alloc(64);
    pclRgb.writeFloatLE(1, 0); pclRgb.writeFloatLE(2, 4); pclRgb.writeFloatLE(3, 8);
    pclRgb.writeUInt32LE(0xFF112233, 16); // B=0x33, G=0x22, R=0x11
    pclRgb.writeFloatLE(4, 32); pclRgb.writeFloatLE(5, 36); pclRgb.writeFloatLE(6, 40);
    pclRgb.writeUInt32LE(0xFF445566, 48);

    const pclI = Buffer.alloc(64);
    pclI.writeFloatLE(-1, 0); pclI.writeFloatLE(0, 4); pclI.writeFloatLE(2.5, 8); pclI.writeFloatLE(0.75, 16);
    pclI.writeFloatLE(2, 32); pclI.writeFloatLE(3, 36); pclI.writeFloatLE(-0.5, 40); pclI.writeFloatLE(0.25, 48);

    const o3dPts = Buffer.alloc(48);
    [0.5, 1.5, 2.5, -0.5, -1.5, 3.5].forEach((v, i) => o3dPts.writeDoubleLE(v, i * 8));
    const o3dCols = Buffer.alloc(48);
    [1.0, 0.0, 0.5, 0.0, 1.0, 0.0].forEach((v, i) => o3dCols.writeDoubleLE(v, i * 8));

    const vecPts = Buffer.from(new Float32Array([7, 8, 9, -1, -2, -3]).buffer);

    const dap = {
        session: { id: 'cpp-pc-test', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'points', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: '_M_impl', variablesReference: 3 }]; }
            if (ref === 3) { return [{ name: '_M_start', value: '0x6000', memoryReference: '0x6000' }, { name: '_M_finish', value: '0x6040', memoryReference: '0x6040' }]; }
            if (ref === 10) { return [{ name: 'points', variablesReference: 11 }]; }
            if (ref === 11) { return [{ name: '_M_impl', variablesReference: 12 }]; }
            if (ref === 12) { return [{ name: '_M_start', value: '0x6100', memoryReference: '0x6100' }, { name: '_M_finish', value: '0x6140', memoryReference: '0x6140' }]; }
            if (ref === 20) { return [{ name: 'points_', variablesReference: 21 }, { name: 'colors_', variablesReference: 22 }]; }
            if (ref === 21) { return [{ name: '__begin_', value: '0x6200', memoryReference: '0x6200' }, { name: '__end_', value: '0x6230', memoryReference: '0x6230' }]; }
            if (ref === 22) { return [{ name: '__begin_', value: '0x6300', memoryReference: '0x6300' }, { name: '__end_', value: '0x6330', memoryReference: '0x6330' }]; }
            if (ref === 30) { return [{ name: '_M_impl', variablesReference: 31 }]; }
            if (ref === 31) { return [{ name: '_M_start', value: '0x6400', memoryReference: '0x6400' }, { name: '_M_finish', value: '0x6418', memoryReference: '0x6418' }]; }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            const map = { '0x6000': pclRgb, '0x6100': pclI, '0x6200': o3dPts, '0x6300': o3dCols, '0x6400': vecPts };
            return { data: map[ref].subarray(offset, offset + count).toString('base64') };
        }
    };

    const extractor = new CppPointCloudExtractor();
    const scanCtx = makeContext(dap);
    scanCtx.source = 'scan';

    const rgbPc = await extractor.extract({ expression: 'cloud_rgb', type: 'pcl::PointCloud<pcl::PointXYZRGB>', variablesReference: 1 }, scanCtx);
    assert(rgbPc && rgbPc.pointCount === 2);
    assertEqual(Array.from(new Uint8Array(rgbPc.colors.rawData).subarray(0, 3)).join(','), '17,34,51');

    const iPc = await extractor.extract({ expression: 'cloud_i', type: 'pcl::PointCloud<pcl::PointXYZI>', variablesReference: 10 }, scanCtx);
    assert(iPc && iPc.pointCount === 2);
    assertEqual(new Float32Array(iPc.intensity.rawData)[0], 0.75);

    const o3dPc = await extractor.extract({ expression: 'o3d_cloud', type: 'open3d::geometry::PointCloud', variablesReference: 20 }, scanCtx);
    assert(o3dPc && o3dPc.pointCount === 2);
    assertEqual(Array.from(new Uint8Array(o3dPc.colors.rawData).subarray(0, 3)).join(','), '255,0,128');

    const vecPc = await extractor.extract({ expression: '@pc(pts_vec)', type: 'std::vector<Eigen::Vector3f>', variablesReference: 30 }, makeContext(dap));
    assert(vecPc && vecPc.pointCount === 2);
    assertEqual(new Float32Array(vecPc.positions.rawData)[0], 7);
});

addTest('supports Wave D direct vector/array<cv::Point3f/d>, Qt5/Qt6 QVector3D, ROS2 PointCloud2, and smart pointers', async () => {
    const { RosPointCloudExtractor } = require('../out/providers/cpp/rosPointCloudExtractor');
    const pt3fBuf = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const pt3dBuf = Buffer.from(new Float64Array([-1, -2, -3, 7, 8, 9]).buffer);

    // Qt5 QVector buffer: 16-byte header + 2 QVector3D points (24 bytes)
    const qt5Buf = Buffer.alloc(16 + 24);
    qt5Buf.writeFloatLE(2, 16); qt5Buf.writeFloatLE(4, 20); qt5Buf.writeFloatLE(6, 24);
    qt5Buf.writeFloatLE(8, 28); qt5Buf.writeFloatLE(10, 32); qt5Buf.writeFloatLE(12, 36);

    // ROS2 PointCloud2: 2 points, point_step=20 (x,y,z float32, rgb uint32, intensity float32)
    const pc2Buf = Buffer.alloc(40);
    pc2Buf.writeFloatLE(1, 0); pc2Buf.writeFloatLE(2, 4); pc2Buf.writeFloatLE(3, 8);
    pc2Buf.writeUInt32LE(0x00112233, 12); pc2Buf.writeFloatLE(0.5, 16);
    pc2Buf.writeFloatLE(4, 20); pc2Buf.writeFloatLE(5, 24); pc2Buf.writeFloatLE(6, 28);
    pc2Buf.writeUInt32LE(0x00445566, 32); pc2Buf.writeFloatLE(0.9, 36);

    const dap = {
        session: { id: 'wave-d-pc', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: '_M_impl', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: '_M_start', value: '0x1000', memoryReference: '0x1000' }, { name: '_M_finish', value: '0x1018', memoryReference: '0x1018' }]; }
            if (ref === 3) { return [{ name: '_M_elems', value: '0x2000', memoryReference: '0x2000' }]; }
            // Qt5 QVector<QVector3D>
            if (ref === 4) { return [{ name: 'd', value: '0x3000', memoryReference: '0x3000', variablesReference: 5 }]; }
            if (ref === 5) { return [{ name: 'size', value: '2' }, { name: 'offset', value: '16' }]; }
            // Qt6 QList<QVector3D>
            if (ref === 6) { return [{ name: 'd', variablesReference: 7 }]; }
            if (ref === 7) { return [{ name: 'ptr', value: '0x1000', memoryReference: '0x1000' }, { name: 'size', value: '2' }]; }
            // ROS2 PointCloud2
            if (ref === 10) {
                return [
                    { name: 'width', value: '2' },
                    { name: 'height', value: '1' },
                    { name: 'is_bigendian', value: '0' },
                    { name: 'point_step', value: '20' },
                    { name: 'row_step', value: '40' },
                    { name: 'fields', variablesReference: 11 },
                    { name: 'data', variablesReference: 17 }
                ];
            }
            if (ref === 11) {
                return [
                    { name: '[0]', variablesReference: 12 },
                    { name: '[1]', variablesReference: 13 },
                    { name: '[2]', variablesReference: 14 },
                    { name: '[3]', variablesReference: 15 },
                    { name: '[4]', variablesReference: 16 }
                ];
            }
            if (ref === 12) { return [{ name: 'name', value: '"x"' }, { name: 'offset', value: '0' }, { name: 'datatype', value: '7' }]; }
            if (ref === 13) { return [{ name: 'name', value: '"y"' }, { name: 'offset', value: '4' }, { name: 'datatype', value: '7' }]; }
            if (ref === 14) { return [{ name: 'name', value: '"z"' }, { name: 'offset', value: '8' }, { name: 'datatype', value: '7' }]; }
            if (ref === 15) { return [{ name: 'name', value: '"rgb"' }, { name: 'offset', value: '12' }, { name: 'datatype', value: '6' }]; }
            if (ref === 16) { return [{ name: 'name', value: '"intensity"' }, { name: 'offset', value: '16' }, { name: 'datatype', value: '7' }]; }
            if (ref === 17) { return [{ name: '_M_impl', variablesReference: 18 }]; }
            if (ref === 18) { return [{ name: '_M_start', value: '0x4000', memoryReference: '0x4000' }, { name: '_M_finish', value: '0x4028', memoryReference: '0x4028' }]; }
            // shared_ptr<std::vector<cv::Point3f>>
            if (ref === 20) { return [{ name: 'std::__shared_ptr<std::vector<cv::Point3f>>', variablesReference: 21 }]; }
            if (ref === 21) { return [{ name: '_M_ptr', value: '0x5000', variablesReference: 1 }]; }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            if (ref === '0x1000') { return { data: pt3fBuf.subarray(offset, offset + count).toString('base64') }; }
            if (ref === '0x2000') { return { data: pt3dBuf.subarray(offset, offset + count).toString('base64') }; }
            if (ref === '0x3010') { return { data: qt5Buf.subarray(16 + offset, 16 + offset + count).toString('base64') }; }
            if (ref === '0x4000') { return { data: pc2Buf.subarray(offset, offset + count).toString('base64') }; }
            throw new Error(`unexpected memory read ${ref}`);
        }
    };

    const pcExt = new CppPointCloudExtractor();
    const scanCtx = { ...makeContext(dap), source: 'scan' };
    assert(pcExt.canExtract({ expression: 'v', type: 'std::vector<cv::Point3f>' }, scanCtx));
    const vPc = await pcExt.extract({ expression: 'v', type: 'std::vector<cv::Point3f>', variablesReference: 1 }, scanCtx);
    assert(vPc && vPc.pointCount === 2);
    assertEqual(Array.from(new Float32Array(vPc.positions.rawData)).join(','), '1,2,3,4,5,6');

    const aPc = await pcExt.extract({ expression: 'a', type: 'std::array<cv::Point3d, 2>', variablesReference: 3 }, scanCtx);
    assert(aPc && aPc.pointCount === 2);
    assertEqual(Array.from(new Float32Array(aPc.positions.rawData)).join(','), '-1,-2,-3,7,8,9');

    const qt5Pc = await pcExt.extract({ expression: 'q5', type: 'QVector<QVector3D>', variablesReference: 4 }, scanCtx);
    assert(qt5Pc && qt5Pc.pointCount === 2);
    assertEqual(Array.from(new Float32Array(qt5Pc.positions.rawData)).join(','), '2,4,6,8,10,12');

    const qt6Pc = await pcExt.extract({ expression: 'q6', type: 'QList<QVector3D>', variablesReference: 6 }, scanCtx);
    assert(qt6Pc && qt6Pc.pointCount === 2);
    assertEqual(Array.from(new Float32Array(qt6Pc.positions.rawData)).join(','), '1,2,3,4,5,6');

    const spVecPc = await pcExt.extract({ expression: 'spv', type: 'std::shared_ptr<std::vector<cv::Point3f>>', variablesReference: 20 }, scanCtx);
    assert(spVecPc && spVecPc.pointCount === 2);

    const rosPc = await new RosPointCloudExtractor().extract({ expression: 'pc2', type: 'sensor_msgs::msg::PointCloud2::SharedPtr', variablesReference: 10 }, scanCtx);
    assert(rosPc && rosPc.pointCount === 2 && rosPc.colors && rosPc.intensity);
    assertEqual(Array.from(new Uint8Array(rosPc.colors.rawData).subarray(0, 3)).join(','), '17,34,51');
    assert(Math.abs(new Float32Array(rosPc.intensity.rawData)[1] - 0.9) < 1e-5);
});

addTest('extracts Python open3d/trimesh and @pc() Nx3/Nx4/Nx6 point clouds while leaving image heuristics untouched', async () => {
    const posBuf = Buffer.from(new Float32Array([0, 0, 0, 1, 2, 3]).buffer);
    const colBuf = Buffer.from(new Uint8Array([255, 0, 0, 0, 255, 0]));
    const intBuf = Buffer.from(new Float32Array([0.1, 0.9]).buffer);

    const dap = {
        session: { id: 'py-pc-test', type: 'debugpy' },
        async evaluate(expr) {
            if (expr.includes("json').dumps")) {
                if (expr.includes('o3d_cloud')) {
                    return { result: JSON.stringify({ kind: 'open3d-pointcloud', count: 2, hasColors: true, hasIntensity: false }) };
                }
                if (expr.includes('tm_cloud')) {
                    return { result: JSON.stringify({ kind: 'trimesh-pointcloud', count: 2, hasColors: false, hasIntensity: false }) };
                }
                return { result: JSON.stringify({ kind: 'array-pointcloud', count: 2, hasColors: false, hasIntensity: true }) };
            }
            if (expr.includes("dtype='float32')")) {
                return { result: 'mem', memoryReference: expr.includes(', 3]') ? 'int-ref' : 'pos-ref' };
            }
            if (expr.includes("dtype='uint8'")) {
                return { result: 'mem', memoryReference: 'col-ref' };
            }
            throw new Error(`unexpected python eval: ${expr}`);
        },
        async readMemory(ref, count, offset = 0) {
            const src = ref === 'pos-ref' ? posBuf : (ref === 'col-ref' ? colBuf : intBuf);
            return { data: src.subarray(offset, offset + count).toString('base64') };
        }
    };

    const extractor = new PythonPointCloudExtractor();
    const o3dItem = await extractor.extract({ expression: 'o3d_cloud', type: 'open3d.geometry.PointCloud' }, makeContext(dap));
    assert(o3dItem && o3dItem.pointCount === 2 && o3dItem.colors);
    assertEqual(Array.from(new Uint8Array(o3dItem.colors.rawData).subarray(0, 3)).join(','), '255,0,0');

    const tmItem = await extractor.extract({ expression: 'tm_cloud', type: 'trimesh.points.PointCloud' }, makeContext(dap));
    assert(tmItem && tmItem.pointCount === 2 && !tmItem.colors);

    assert(extractor.canExtract({ expression: 'arr', type: 'numpy.ndarray' }, { ...makeContext(dap), source: 'scan' }));
    assert(extractor.canExtract({ expression: '@pc(arr)', type: 'numpy.ndarray' }, makeContext(dap)));
    const arrPc = await extractor.extract({ expression: '@pc(arr)', type: 'numpy.ndarray' }, makeContext(dap));
    assert(arrPc && arrPc.intensity);
    assert(Math.abs(new Float32Array(arrPc.intensity.rawData)[1] - 0.9) < 1e-5);
});

addTest('supports Python cv2.UMat, direct ndarray (N,3)/(N,6) & list/tuple point clouds, and 1D/2D plot routing', async () => {
    const { OpenCvUMatExtractor } = require('../out/providers/python/opencvUMatExtractor');
    const { PythonPlotExtractor } = require('../out/providers/python/pythonPlotExtractor');
    const { PythonVisualizationProvider } = require('../out/providers/python/pythonProvider');

    const imgBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]); // 2x2x3 BGR
    const ptsN3 = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const colsN6 = Buffer.from([255, 0, 128, 0, 255, 64]);
    const vec1d = Buffer.from(new Float64Array([10, 20, 30, 40]).buffer);
    const pairs2d = Buffer.from(new Float64Array([1, 10, 2, 20, 3, 30]).buffer);

    const dap = {
        session: { id: 'py-wave-b', type: 'debugpy' },
        async getScopes() { return [{ name: 'Locals', variablesReference: 1, expensive: false }]; },
        async getVariables(ref) {
            if (ref === 1) {
                return [
                    { name: 'umat_img', type: 'cv2.UMat', variablesReference: 10 },
                    { name: 'np_img', type: 'numpy.ndarray', variablesReference: 11 },
                    { name: 'np_pc3', type: 'numpy.ndarray', variablesReference: 12 },
                    { name: 'np_pc6', type: 'numpy.ndarray', variablesReference: 13 },
                    { name: 'list_pc', type: 'list', variablesReference: 14 },
                    { name: 'np_1d', type: 'numpy.ndarray', variablesReference: 15 },
                    { name: 'np_2d', type: 'numpy.ndarray', variablesReference: 18 },
                    { name: 'tuple_1d', type: 'tuple', variablesReference: 16 },
                    { name: 'pairs_2d', type: 'list', variablesReference: 17 }
                ];
            }
            return [];
        },
        async evaluate(expr) {
            if (expr.includes("json').dumps")) {
                if (expr.includes('(umat_img)')) { return { result: JSON.stringify({ shape: [2, 2, 3], dtype: 'uint8' }) }; }
                if (expr.includes('(np_img)')) {
                    if (expr.includes('ndarray-pointcloud') || expr.includes('ndarray-1d')) { return { result: JSON.stringify(null) }; }
                    return { result: JSON.stringify({ shape: [2, 2, 3], dtype: 'uint8' }) };
                }
                if (expr.includes('(np_pc3)')) {
                    if (expr.includes('ndarray-pointcloud')) { return { result: JSON.stringify({ kind: 'ndarray-pointcloud', count: 2, hasColors: false, hasIntensity: false }) }; }
                    return { result: JSON.stringify(null) };
                }
                if (expr.includes('(np_pc6)')) {
                    if (expr.includes('ndarray-pointcloud')) { return { result: JSON.stringify({ kind: 'ndarray-pointcloud', count: 2, hasColors: true, hasIntensity: false }) }; }
                    return { result: JSON.stringify(null) };
                }
                if (expr.includes('(list_pc)')) {
                    if (expr.includes('sequence-pointcloud')) { return { result: JSON.stringify({ kind: 'sequence-pointcloud', count: 2, hasColors: false, hasIntensity: false }) }; }
                    return { result: JSON.stringify(null) };
                }
                if (expr.includes('(np_1d)')) {
                    if (expr.includes('ndarray-1d')) { return { result: JSON.stringify({ kind: 'ndarray-1d', count: 4, dtype: 'float64' }) }; }
                    if (expr.includes('ndarray-pointcloud')) { return { result: JSON.stringify(null) }; }
                    return { result: JSON.stringify({ shape: [4], dtype: 'float64' }) };
                }
                if (expr.includes('(np_2d)')) {
                    if (expr.includes('ndarray-2d')) { return { result: JSON.stringify({ kind: 'ndarray-2d', count: 3, dtype: 'float64' }) }; }
                    if (expr.includes('ndarray-pointcloud')) { return { result: JSON.stringify(null) }; }
                    return { result: JSON.stringify({ shape: [3, 2], dtype: 'float64' }) };
                }
                if (expr.includes('(tuple_1d)')) {
                    if (expr.includes('seq-1d')) { return { result: JSON.stringify({ kind: 'seq-1d', count: 4 }) }; }
                    return { result: JSON.stringify(null) };
                }
                if (expr.includes('(pairs_2d)')) {
                    if (expr.includes('seq-2d')) { return { result: JSON.stringify({ kind: 'seq-2d', count: 3 }) }; }
                    return { result: JSON.stringify(null) };
                }
            }
            if (expr.includes('umat_img') && expr.includes('b64encode')) {
                return { result: `'${imgBytes.toString('base64')}'` };
            }
            if (expr.includes('np_img') && expr.includes('b64encode')) {
                return { result: `'${imgBytes.toString('base64')}'` };
            }
            if (expr.includes('list_pc') && expr.includes('struct')) {
                return { result: `'${ptsN3.toString('base64')}'` };
            }
            if (expr.includes('np_pc3') && expr.includes('b64encode')) {
                return { result: `'${ptsN3.toString('base64')}'` };
            }
            if (expr.includes('np_pc6') && expr.includes('3:6') && expr.includes('b64encode')) {
                return { result: `'${colsN6.toString('base64')}'` };
            }
            if (expr.includes('np_pc6') && expr.includes(':3') && expr.includes('b64encode')) {
                return { result: `'${ptsN3.toString('base64')}'` };
            }
            if (expr.includes('np_1d') && expr.includes('b64encode')) {
                return { result: `'${vec1d.toString('base64')}'` };
            }
            if (expr.includes('np_2d') && expr.includes('b64encode')) {
                return { result: `'${pairs2d.toString('base64')}'` };
            }
            if (expr.includes('tuple_1d') && expr.includes('struct')) {
                return { result: `'${vec1d.toString('base64')}'` };
            }
            if (expr.includes('pairs_2d') && expr.includes('struct')) {
                return { result: `'${pairs2d.toString('base64')}'` };
            }
            return { result: '0' };
        }
    };

    const umatExtractor = new OpenCvUMatExtractor();
    assert(umatExtractor.canExtract({ expression: 'u', type: 'cv2.UMat' }));
    assert(!umatExtractor.canExtract({ expression: 'a', type: 'numpy.ndarray' }));

    const plotExtractor = new PythonPlotExtractor();
    assert(!plotExtractor.canExtract({ expression: '@pc(a)', type: 'numpy.ndarray' }));

    const provider = new PythonVisualizationProvider();
    const ctx = makeContext(dap);
    ctx.source = 'scan';
    const items = await provider.scan(ctx);
    const byName = new Map(items.map(item => [item.name, item]));

    assertEqual(byName.get('umat_img')?.kind, 'image');
    assertEqual(byName.get('umat_img')?.channelOrder, 'bgr');
    assertEqual(byName.get('np_img')?.kind, 'image');
    assertEqual(byName.get('np_pc3')?.kind, 'pointCloud');
    assertEqual(byName.get('np_pc6')?.kind, 'pointCloud');
    assert(byName.get('np_pc6')?.colors, 'np_pc6 must extract RGB colors');
    assertEqual(byName.get('list_pc')?.kind, 'pointCloud');
    assertEqual(Array.from(new Float32Array(byName.get('list_pc').positions.rawData)).join(','), '1,2,3,4,5,6');
    assertEqual(byName.get('np_1d')?.kind, 'plot');
    assertEqual(byName.get('np_1d')?.plotMode, 'line');
    assertEqual(byName.get('np_2d')?.kind, 'plot');
    assertEqual(byName.get('np_2d')?.plotMode, 'scatter');
    assertEqual(Array.from(new Float64Array(byName.get('np_2d').xData)).join(','), '1,2,3');
    assertEqual(Array.from(new Float64Array(byName.get('np_2d').yData)).join(','), '10,20,30');
    assertEqual(byName.get('tuple_1d')?.kind, 'plot');
    assertEqual(byName.get('tuple_1d')?.plotMode, 'line');
    assertEqual(byName.get('pairs_2d')?.kind, 'plot');
    assertEqual(byName.get('pairs_2d')?.plotMode, 'scatter');
    assertEqual(Array.from(new Float64Array(byName.get('pairs_2d').xData)).join(','), '1,2,3');
    assertEqual(Array.from(new Float64Array(byName.get('pairs_2d').yData)).join(','), '10,20,30');
});

addTest('supports Rust image, DynamicImage, ndarray C/F order, Vec<[f32;3]>, and multi-provider coexistence', async () => {
    const { isRustPointCloudType: isRustPcExtractorType } = require('../out/providers/rust/rustPointCloudExtractor');
    const { isRustPointCloudType: isRustPcContainerType } = require('../out/providers/containerTypes');
    for (const check of [isRustPcExtractorType, isRustPcContainerType]) {
        assertEqual(check('alloc::vec::Vec<image_watch_rust_sample::glam::Vec3, alloc::alloc::Global>'), true);
        assertEqual(check('Vec<bevy::math::glam::DVec3>'), true);
        assertEqual(check('Vec<u32>'), false);
    }

    const rgbBuf = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
    const fArrBuf = Buffer.from(new Float32Array([1, 4, 2, 5, 3, 6]).buffer);
    const pcBuf = Buffer.from(new Float32Array([1, 2, 3, -1, -2, -3]).buffer);

    const sessionId = 'multi-provider-rust-cpp';
    pauseDebugSession(sessionId);
    const session = {
        id: sessionId,
        type: 'cppdbg',
        async customRequest(command, args) {
            if (command === 'threads') { return { threads: [{ id: 1 }] }; }
            if (command === 'stackTrace') { return { stackFrames: [{ id: 1 }] }; }
            if (command === 'scopes') { return { scopes: [{ name: 'Locals', variablesReference: 1, expensive: false }] }; }
            if (command === 'variables') {
                const ref = args.variablesReference;
                if (ref === 1) {
                    return {
                        variables: [
                            { name: 'r_img', type: 'image::ImageBuffer<image::Rgb<u8>, Vec<u8>>', variablesReference: 10 },
                            { name: 'r_dyn', type: 'image::DynamicImage', variablesReference: 20 },
                            { name: 'r_nd', type: 'ndarray::ArrayBase<ndarray::data_repr::OwnedRepr<f32>, ndarray::Ix2>', variablesReference: 30 },
                            { name: 'r_pc', type: 'alloc::vec::Vec<[f32; 3]>', variablesReference: 40 }
                        ]
                    };
                }
                if (ref === 10 || ref === 21) {
                    return { variables: [{ name: 'width', value: '2' }, { name: 'height', value: '2' }, { name: 'data', variablesReference: 11 }] };
                }
                if (ref === 20) {
                    return { variables: [{ name: 'ImageRgb8', variablesReference: 21 }] };
                }
                if (ref === 11) {
                    return { variables: [{ name: 'buf', variablesReference: 12 }, { name: 'len', value: '12' }] };
                }
                if (ref === 12) { return { variables: [{ name: 'inner', variablesReference: 13 }] }; }
                if (ref === 13) { return { variables: [{ name: 'ptr', variablesReference: 14 }] }; }
                if (ref === 14) { return { variables: [{ name: 'pointer', variablesReference: 15 }] }; }
                if (ref === 15) { return { variables: [{ name: 'pointer', value: '0x7000', memoryReference: '0x7000', variablesReference: 0 }] }; }
                if (ref === 30) {
                    return {
                        variables: [
                            { name: 'ptr', value: '0x7100', memoryReference: '0x7100', variablesReference: 0 },
                            { name: 'dim', variablesReference: 31 },
                            { name: 'strides', variablesReference: 32 }
                        ]
                    };
                }
                if (ref === 31) { return { variables: [{ name: 'ix', variablesReference: 33 }] }; }
                if (ref === 33) { return { variables: [{ name: '0', value: '2' }, { name: '1', value: '3' }] }; }
                if (ref === 32) { return { variables: [{ name: 'ix', variablesReference: 34 }] }; }
                if (ref === 34) { return { variables: [{ name: '0', value: '1' }, { name: '1', value: '2' }] }; }
                if (ref === 40) { return { variables: [{ name: 'buf', variablesReference: 41 }, { name: 'len', value: '2' }] }; }
                if (ref === 41) { return { variables: [{ name: 'ptr', variablesReference: 42 }] }; }
                if (ref === 42) { return { variables: [{ name: 'pointer', value: '0x7200', memoryReference: '0x7200', variablesReference: 0 }] }; }
                return { variables: [] };
            }
            if (command === 'readMemory') {
                const map = { '0x7000': rgbBuf, '0x7100': fArrBuf, '0x7200': pcBuf };
                const src = map[args.memoryReference];
                const off = args.offset || 0;
                return { data: src.subarray(off, off + args.count).toString('base64') };
            }
            return {};
        }
    };

    const service = new VisualizationService();
    const scanned = await service.scan(session);
    assertEqual(scanned.map(i => i.name).sort().join(','), 'r_dyn,r_img,r_nd,r_pc',
        'multi-provider VisualizationService must return all Rust items under cppdbg session');

    const rNd = scanned.find(i => i.name === 'r_nd');
    assertEqual(rNd.dtype, 'float32', 'Rust f32 ndarray must preserve float32 dtype');
    const ndPx = await service.readImageRegion(rNd, session, { x: 0, y: 0, width: 3, height: 2 });
    const ndVals = Array.from(new Float32Array(ndPx.buffer, ndPx.byteOffset, ndPx.byteLength / 4));
    assertEqual(ndVals.join(','), '1,2,3,4,5,6', 'F-order Rust ndarray must transpose to row-major float32');

    const rPc = scanned.find(i => i.name === 'r_pc');
    assertEqual(rPc.kind, 'pointCloud');
    assertEqual(new Float32Array(rPc.positions.rawData)[3], -1);

    const rustOnly = new RustVisualizationProvider();
    assert(rustOnly.supports({ id: 'r1', type: 'rust-lldb' }));
    stopDebugSession(sessionId);
});

addTest('RawMemoryExtractor prefers pointer result over stack memoryReference, supports eager/lazy reads, and rejects bad syntax', async () => {
    const { RawMemoryExtractor } = require('../out/providers/cpp/rawMemoryExtractor');
    const heap = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
    const readRefs = [];
    const dap = {
        session: { id: 'raw-mem-test', type: 'cppdbg' },
        async evaluate(expr) {
            if (expr === 'ptr') {
                return { result: '0x9000', memoryReference: '0xSTACK', variablesReference: 0 };
            }
            if (expr === 'w') { return { result: '2', variablesReference: 0 }; }
            if (expr === 'h') { return { result: '2', variablesReference: 0 }; }
            if (expr === 'big_ptr') { return { result: '0xa000', variablesReference: 0 }; }
            throw new Error(`unexpected eval ${expr}`);
        },
        async readMemory(ref, count, offset = 0) {
            readRefs.push(ref);
            if (ref === '0x9000') {
                return { data: heap.subarray(offset, offset + count).toString('base64') };
            }
            if (ref === '0xa000') {
                return { data: Buffer.alloc(count, 42).toString('base64') };
            }
            throw new Error(`unexpected readMemory ref ${ref}`);
        }
    };
    const ctx = makeContext(dap);
    ctx.source = 'watch';
    const extractor = new RawMemoryExtractor();
    const item = await extractor.extract({ expression: '@mem(ptr, u8, rgb, w, h)' }, ctx);
    assert(item, 'eager @mem item should extract');
    assertEqual(item.encoding, 'raw');
    assertEqual(item.dataSource.memoryReference, '0x9000');
    assert(readRefs.every(ref => ref === '0x9000'), 'must read target pointer 0x9000, never stack slot 0xSTACK');
    assertEqual(Array.from(new Uint8Array(item.pixelData)).join(','), Array.from(heap).join(','));

    // > 4 MiB switches to lazy DAP mode
    const lazyItem = await extractor.extract({ expression: '@mem(big_ptr, u8, 1, 2500, 2000)' }, ctx);
    assertEqual(lazyItem.encoding, 'dap');
    assertEqual(lazyItem.width, 2500);
    assertEqual(lazyItem.height, 2000);

    let badRejected = false;
    try {
        await extractor.extract({ expression: '@mem(ptr, u8, 9, 2, 2)' }, ctx);
    } catch {
        badRejected = true;
    }
    assert(badRejected, 'invalid channel count must throw');
});

addTest('VisualizationService evaluates nested watch operators and materializes lazy DAP operands', async () => {
    const { VisualizationService } = require('../out/services/visualizationService');
    const sessionId = 'watch-op-svc';
    pauseDebugSession(sessionId);
    const bufA = new Uint8Array([10, 20, 30, 40]);
    const bufB = new Uint8Array([10, 30, 50, 20]);
    const bufRgb = new Uint8Array([1, 2, 100, 3, 4, 200]);

    const fakeProvider = {
        id: 'fake',
        supports: () => true,
        scan: async () => [],
        extractExpression: async (expr) => {
            if (expr === 'a') {
                return {
                    id: 'a', kind: 'image', name: 'a', source: 'watch', width: 2, height: 2,
                    channels: 1, dtype: 'uint8', channelOrder: 'gray', encoding: 'raw',
                    pixelData: bufA.buffer.slice(0), isFile: false
                };
            }
            if (expr === 'b') {
                return {
                    id: 'b', kind: 'image', name: 'b', source: 'watch', width: 2, height: 2,
                    channels: 1, dtype: 'uint8', channelOrder: 'gray', encoding: 'dap',
                    dataSource: { kind: 'dap', expression: 'b', frameId: 1, byteLength: 4, memoryReference: '0xb000', rowStride: 2 },
                    isFile: false
                };
            }
            if (expr === 'rgb') {
                return {
                    id: 'rgb', kind: 'image', name: 'rgb', source: 'watch', width: 2, height: 1,
                    channels: 3, dtype: 'uint8', channelOrder: 'bgr', encoding: 'raw',
                    pixelData: bufRgb.buffer.slice(0), isFile: false
                };
            }
            if (expr === 'huge') {
                return {
                    id: 'huge', kind: 'image', name: 'huge', source: 'watch', width: 3000, height: 3000,
                    channels: 1, dtype: 'uint8', channelOrder: 'gray', encoding: 'dap',
                    dataSource: { kind: 'dap', expression: 'huge', frameId: 1, byteLength: 9000000, memoryReference: '0xc000', rowStride: 3000 },
                    isFile: false
                };
            }
            return null;
        }
    };

    const session = {
        id: sessionId,
        type: 'cppdbg',
        async customRequest(command, args) {
            if (command === 'threads') { return { threads: [{ id: 1 }] }; }
            if (command === 'stackTrace') { return { stackFrames: [{ id: 1 }] }; }
            if (command === 'readMemory' && args.memoryReference === '0xb000') {
                return { data: Buffer.from(bufB.subarray(args.offset || 0, (args.offset || 0) + args.count)).toString('base64') };
            }
            return {};
        }
    };

    const svc = new VisualizationService(new (require('../out/providers/providerRegistry').ProviderRegistry)([fakeProvider]));
    const diff = await svc.extractExpression('@diff(a, b)', session);
    assertEqual(Array.from(new Uint8Array(diff.pixelData)).join(','), '0,10,20,20');

    const nested = await svc.extractExpression('@norm(@band(rgb, r))', session);
    assertEqual(Array.from(new Uint8Array(nested.pixelData)).join(','), '0,255');

    let tooLargeRejected = false;
    try {
        await svc.extractExpression('@norm(huge)', session);
    } catch (err) {
        tooLargeRejected = /too large/i.test(String(err));
    }
    assert(tooLargeRejected, 'huge lazy operand must fail with size-limit error');
    stopDebugSession(sessionId);
});

addTest('RawMemoryExtractor appends NaN/Inf health warning to float typeInfo only when non-finite values exist', async () => {
    const { RawMemoryExtractor } = require('../out/providers/cpp/rawMemoryExtractor');
    const badFloat = Buffer.from(new Float32Array([0.1, Number.NaN, -Infinity, 0.9]).buffer);
    const okFloat = Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.9]).buffer);
    const dap = {
        session: { id: 'raw-mem-health', type: 'cppdbg' },
        async evaluate(expr) {
            if (expr === 'bad_ptr') { return { result: '0x1100', variablesReference: 0 }; }
            if (expr === 'ok_ptr') { return { result: '0x1200', variablesReference: 0 }; }
            throw new Error(`unexpected eval ${expr}`);
        },
        async readMemory(ref, count, offset = 0) {
            const src = ref === '0x1100' ? badFloat : okFloat;
            return { data: src.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx = makeContext(dap);
    ctx.source = 'watch';
    const extractor = new RawMemoryExtractor();
    const badItem = await extractor.extract({ expression: '@mem(bad_ptr, f32, 1, 2, 2)' }, ctx);
    assert(badItem && badItem.typeInfo.includes('[NaN:1 Inf:1]'),
        `expected NaN/Inf warning in typeInfo, got: ${badItem && badItem.typeInfo}`);

    const cleanItem = await extractor.extract({ expression: '@mem(ok_ptr, f32, 1, 2, 2)' }, ctx);
    assert(cleanItem && !cleanItem.typeInfo.includes('NaN:') && !cleanItem.typeInfo.includes('Inf:'),
        `expected clean typeInfo for finite floats, got: ${cleanItem && cleanItem.typeInfo}`);
});

addTest('Rust ndarray appends NaN/Inf health warning and supports sliceIndices on 4D tensors', async () => {
    const { RustNdarrayExtractor } = require('../out/providers/rust/rustNdarrayExtractor');
    const buf = Buffer.from(new Float32Array([
        1, 2, 3, 4,
        10, Number.NaN, Infinity, 40
    ]).buffer);
    const dap = {
        session: { id: 'rust-slice-health', type: 'rust-lldb' },
        async getVariables(ref) {
            if (ref === 30) {
                return [
                    { name: 'ptr', value: '0x7300', memoryReference: '0x7300', variablesReference: 0 },
                    { name: 'dim', variablesReference: 31 },
                    { name: 'strides', variablesReference: 32 }
                ];
            }
            if (ref === 31) { return [{ name: 'ix', variablesReference: 33 }]; }
            if (ref === 33) { return [{ name: '0', value: '2' }, { name: '1', value: '2' }, { name: '2', value: '2' }]; }
            if (ref === 32) { return [{ name: 'ix', variablesReference: 34 }]; }
            if (ref === 34) { return [{ name: '0', value: '4' }, { name: '1', value: '2' }, { name: '2', value: '1' }]; }
            return [];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: buf.subarray(offset, offset + count).toString('base64') };
        }
    };
    const ctx = makeContext(dap);
    ctx.sliceIndices = [1];
    const item = await new RustNdarrayExtractor().extract(
        { expression: 'batch', type: 'ndarray::ArrayBase<ndarray::data_repr::OwnedRepr<f32>, ndarray::Ix3>', variablesReference: 30 },
        ctx
    );
    assert(item, 'sliced Rust ndarray must extract');
    assertEqual(item.dtype, 'float32');
    assert(item.typeInfo.includes('[NaN:1 Inf:1]'), `expected NaN/Inf warning in Rust typeInfo, got ${item.typeInfo}`);
    assertEqual(item.dataSource.byteOffset, 16);
    assert(item.typeInfo.includes('[1]'), `expected slice label [1], got ${item.typeInfo}`);
});

addTest('OpenCvMatExtractor and LibTorchTensorExtractor apply context.sliceIndices byte offsets', async () => {
    const { LibTorchTensorExtractor } = require('../out/providers/cpp/libTorchTensorExtractor');
    const cvBuf = Buffer.from(new Float32Array([
        0, 1, 2, 3,
        10, 20, 30, 40
    ]).buffer);
    const sizeBuf = Buffer.alloc(12);
    sizeBuf.writeInt32LE(2, 0);
    sizeBuf.writeInt32LE(2, 4);
    sizeBuf.writeInt32LE(2, 8);
    const stepBuf = Buffer.alloc(24);
    stepBuf.writeBigUInt64LE(16n, 0);
    stepBuf.writeBigUInt64LE(8n, 8);
    stepBuf.writeBigUInt64LE(4n, 16);
    const cvDap = {
        session: { id: 'cv4-slice', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 10) {
                return [
                    { name: 'flags', value: String(0x42ff4005), variablesReference: 0 },
                    { name: 'dims', value: '3', variablesReference: 0 },
                    { name: 'rows', value: '-1', variablesReference: 0 },
                    { name: 'cols', value: '-1', variablesReference: 0 },
                    { name: 'size', variablesReference: 11 },
                    { name: 'step', variablesReference: 12 },
                    { name: 'data', value: '0x4000', memoryReference: '0x4000', variablesReference: 0 }
                ];
            }
            if (ref === 11) { return [{ name: 'p', value: '0x4010', memoryReference: '0x4010', variablesReference: 0 }]; }
            if (ref === 12) { return [{ name: 'p', value: '0x4020', memoryReference: '0x4020', variablesReference: 0 }]; }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            const src = ref === '0x4010' ? sizeBuf : (ref === '0x4020' ? stepBuf : cvBuf);
            return { data: src.subarray(offset, offset + count).toString('base64') };
        }
    };
    const cvCtx = makeContext(cvDap);
    cvCtx.source = 'watch';
    cvCtx.sliceIndices = [1];
    const cvItem = await new OpenCvMatExtractor().extract(
        { expression: 'vol', type: 'cv::Mat', variablesReference: 10 },
        cvCtx
    );
    assert(cvItem, 'sliced OpenCV 3D Mat must extract');
    assertEqual(cvItem.width, 2);
    assertEqual(cvItem.height, 2);
    assertEqual(cvItem.dtype, 'float32');
    assertEqual(cvItem.dataSource.byteOffset, 16);
    assert(cvItem.typeInfo.includes('[1]'), `expected [1] in OpenCV typeInfo, got ${cvItem.typeInfo}`);

    const torchBuf = Buffer.from(new Float32Array([
        1, 2, 3, 4,
        5, 6, 7, 8
    ]).buffer);
    const torchDap = {
        session: { id: 'torch-slice', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'impl_', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: 'target_', variablesReference: 3 }]; }
            if (ref === 3) {
                return [
                    { name: 'storage_', variablesReference: 4 },
                    { name: 'sizes_and_strides_', variablesReference: 5 },
                    { name: 'storage_offset_', value: '0', variablesReference: 0 },
                    { name: 'data_type_', variablesReference: 6 },
                    { name: 'device_opt_', variablesReference: 7 }
                ];
            }
            if (ref === 4) { return [{ name: 'storage_impl_', variablesReference: 8 }]; }
            if (ref === 8) { return [{ name: 'data_ptr_', variablesReference: 9 }]; }
            if (ref === 9) { return [{ name: 'data_', value: '0x6000', memoryReference: '0x6000', variablesReference: 0 }]; }
            if (ref === 5) { return [{ name: 'size_', value: '4', variablesReference: 0 }, { name: 'inlineStorage_', variablesReference: 15 }]; }
            if (ref === 15) {
                return [
                    { name: '0', value: '2' }, { name: '1', value: '1' }, { name: '2', value: '2' }, { name: '3', value: '2' },
                    { name: '5', value: '4' }, { name: '6', value: '4' }, { name: '7', value: '2' }, { name: '8', value: '1' }
                ];
            }
            if (ref === 6) { return [{ name: 'index_', value: '6', variablesReference: 0 }]; }
            if (ref === 7) { return [{ name: 'has_value_', value: 'true', variablesReference: 0 }, { name: 'device_', variablesReference: 16 }]; }
            if (ref === 16) { return [{ name: 'type_', value: '0', variablesReference: 0 }]; }
            return [];
        },
        async readMemory(_ref, count, offset = 0) {
            return { data: torchBuf.subarray(offset, offset + count).toString('base64') };
        }
    };
    const tCtx = makeContext(torchDap);
    tCtx.source = 'watch';
    tCtx.sliceIndices = [1];
    const tItem = await new LibTorchTensorExtractor().extract(
        { expression: 'batch_t', type: 'at::Tensor', variablesReference: 1 },
        tCtx
    );
    assert(tItem, 'sliced LibTorch 4D tensor must extract');
    assertEqual(tItem.dtype, 'float32');
    assertEqual(tItem.dataSource.byteOffset, 16);
    assert(tItem.typeInfo.includes('[1]'), `expected [1] in LibTorch typeInfo, got ${tItem.typeInfo}`);
});

addTest('VisualizationService evaluates @slice, @grid, and @overlay watch expressions', async () => {
    const sessionId = 'svc-tensor-ops';
    pauseDebugSession(sessionId);
    const fakeProvider = {
        id: 'fake-tensor',
        supports: () => true,
        scan: async () => [],
        async extractExpression(expression, context) {
            if (expression === 't') {
                const idx = context?.sliceIndices?.[0] ?? 0;
                const val = idx === 0 ? 10 : (idx === 1 ? 20 : 30);
                return {
                    id: `t_${idx}`, kind: 'image', name: `t[${idx}]`, source: 'watch',
                    width: 2, height: 1, channels: 1, dtype: 'uint8', channelOrder: 'gray',
                    encoding: 'raw', isFile: false, pixelData: new Uint8Array([val, val + 1]).buffer
                };
            }
            if (expression === 'img') {
                return {
                    id: 'img', kind: 'image', name: 'img', source: 'watch',
                    width: 2, height: 1, channels: 1, dtype: 'uint8', channelOrder: 'gray',
                    encoding: 'raw', isFile: false, pixelData: new Uint8Array([50, 100]).buffer
                };
            }
            if (expression === 'mask') {
                return {
                    id: 'mask', kind: 'image', name: 'mask', source: 'watch',
                    width: 2, height: 1, channels: 1, dtype: 'uint8', channelOrder: 'gray',
                    encoding: 'raw', isFile: false, pixelData: new Uint8Array([0, 1]).buffer
                };
            }
            return null;
        }
    };
    const session = {
        id: sessionId,
        type: 'cppdbg',
        async customRequest(command) {
            if (command === 'threads') { return { threads: [{ id: 1 }] }; }
            if (command === 'stackTrace') { return { stackFrames: [{ id: 1 }] }; }
            return {};
        }
    };
    const svc = new VisualizationService(new (require('../out/providers/providerRegistry').ProviderRegistry)([fakeProvider]));
    const sliced = await svc.extractExpression('@slice(t, 1)', session);
    assertEqual(Array.from(new Uint8Array(sliced.pixelData)).join(','), '20,21');

    const grid = await svc.extractExpression('@grid(t, 2, 3)', session);
    assertEqual(grid.width, 5);
    assertEqual(grid.height, 3);
    assertEqual(Array.from(new Uint8Array(grid.pixelData)).slice(0, 5).join(','), '10,11,0,20,21');

    const overlaid = await svc.extractExpression('@overlay(img, mask, 0.5)', session);
    assertEqual(overlaid.channels, 3);
    const oBytes = new Uint8Array(overlaid.pixelData);
    assertEqual(oBytes[0], 50);
    assert(oBytes[3] !== 100 || oBytes[4] !== 100 || oBytes[5] !== 100);
    stopDebugSession(sessionId);
});

addTest('handles GDB 15.1 get() smart-pointer child, value pointer wrapper, and hidden weak_ptr refcount', async () => {
    const { QImageExtractor } = require('../out/providers/cpp/qImageExtractor');
    const qBuf = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const qDap = {
        session: { id: 'gdb15-qimg', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'get()', value: '0x2000', type: 'std::__shared_ptr<QImage>::element_type *', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: 'value', type: 'QImage', variablesReference: 3 }]; }
            if (ref === 3) { return [{ name: 'd', value: '0x2100', type: 'QImageData *', variablesReference: 4 }]; }
            if (ref === 4) { return [{ name: 'value', type: 'QImageData', variablesReference: 5 }]; }
            if (ref === 5) {
                return [
                    { name: 'width', value: '2', variablesReference: 0 },
                    { name: 'height', value: '2', variablesReference: 0 },
                    { name: 'bytes_per_line', value: '6', variablesReference: 0 },
                    { name: 'format', value: 'QImage::Format_RGB888', variablesReference: 0 },
                    { name: 'data', value: '0x2200', memoryReference: '0x2200', variablesReference: 0 }
                ];
            }
            if (ref === 10) { return [{ name: 'get()', value: '0x2000', type: 'QImage *', variablesReference: 3 }]; }
            return [];
        },
        async evaluate(expr) {
            if (expr.includes('_M_refcount._M_pi')) { return { result: '1' }; }
            throw new Error(`unexpected eval: ${expr}`);
        },
        async readMemory(_ref, count, offset = 0) { return { data: qBuf.subarray(offset, offset + count).toString('base64') }; }
    };
    const qExt = new QImageExtractor();
    const spItem = await qExt.extract(
        { expression: 'sp_qimg', type: 'std::shared_ptr<QImage>', variablesReference: 1 },
        { ...makeContext(qDap), source: 'scan' }
    );
    assert(spItem && spItem.kind === 'image' && spItem.width === 2 && spItem.height === 2 && spItem.channelOrder === 'rgb');
    const expiredItem = await qExt.extract(
        { expression: 'wp_qimg_expired', type: 'std::weak_ptr<QImage>', variablesReference: 10, variable: { name: 'wp_qimg_expired', value: '', variablesReference: 10 } },
        { ...makeContext(qDap), source: 'scan' }
    );
    assertEqual(expiredItem, null, 'pretty-printed weak_ptr with empty value must be rejected via pure refcount probe');

    const ptsBuf = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const qt5Dap = {
        session: { id: 'gdb15-qt5', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 1) { return [{ name: 'd', value: '0x7000', memoryReference: '0x7000', variablesReference: 2 }]; }
            if (ref === 2) { return [{ name: 'value', type: 'QArrayDataQt5', variablesReference: 3 }]; }
            if (ref === 3) {
                return [
                    { name: 'size', value: '2', variablesReference: 0 },
                    { name: 'offset', value: '16', variablesReference: 0 }
                ];
            }
            return [];
        },
        async readMemory(ref, count, offset = 0) {
            assertEqual(ref, '0x7010');
            return { data: ptsBuf.subarray(offset, offset + count).toString('base64') };
        }
    };
    const qt5Item = await new CppPointCloudExtractor().extract(
        { expression: 'qt5_vec3d', type: 'QVector<QVector3D>', variablesReference: 1 },
        { ...makeContext(qt5Dap), source: 'scan' }
    );
    assert(qt5Item && qt5Item.kind === 'pointCloud' && qt5Item.pointCount === 2);
});

addTest('supports C arrays, Qt5/Qt6 QVector/QList/QPolygonF/QVector2D curves, smart pointers, and Eigen 3.4 aliases', async () => {
    const { CppPlotExtractor } = require('../out/providers/cpp/cppPlotExtractor');
    const { EigenMatrixExtractor, parseEigenTypeDescriptor } = require('../out/providers/cpp/eigenMatrixExtractor');
    const { unwrapCppPointerType } = require('../out/providers/cpp/cppTypeUtils');

    // Type utils: T(&)[N], T(*)[N], shared_ptr<T[N]>
    assertEqual(unwrapCppPointerType('float (&)[4]').innerType, 'float [4]');
    assertEqual(unwrapCppPointerType('float (&)[4]').kind, 'value');
    assertEqual(unwrapCppPointerType('float (*)[4]').innerType, 'float [4]');
    assertEqual(unwrapCppPointerType('float (*)[4]').kind, 'rawPtr');
    assertEqual(unwrapCppPointerType('std::shared_ptr<float[4]>').innerType, 'float[4]');
    assertEqual(unwrapCppPointerType('std::shared_ptr<float[4]>').kind, 'sharedPtr');
    assertEqual(unwrapCppPointerType('std::vector<float>*').innerType, 'std::vector<float>');
    assertEqual(unwrapCppPointerType('std::vector<float>*').kind, 'rawPtr');
    assertEqual(unwrapCppPointerType('std::vector<cv::Mat>*').innerType, 'std::vector<cv::Mat>');
    assertEqual(unwrapCppPointerType('std::vector<cv::Mat>*').kind, 'rawPtr');
    const { isExplicitOpenCvMatType } = require('../out/providers/cpp/openCvFormat');
    assertEqual(unwrapCppPointerType('std::__shared_ptr<cv::Mat, (__gnu_cxx::_Lock_policy)2>::element_type').innerType, 'cv::Mat');
    assertEqual(unwrapCppPointerType('std::__shared_ptr<cv::Mat, (__gnu_cxx::_Lock_policy)2>::element_type').kind, 'value');
    assertEqual(unwrapCppPointerType('std::__weak_ptr<cv::Mat, (__gnu_cxx::_Lock_policy)2>::element_type *').innerType, 'cv::Mat');
    assertEqual(unwrapCppPointerType('std::__weak_ptr<cv::Mat, (__gnu_cxx::_Lock_policy)2>::element_type *').kind, 'rawPtr');
    assertEqual(isExplicitOpenCvMatType('std::__shared_ptr<cv::Mat, (__gnu_cxx::_Lock_policy)2>::element_type'), true);

    // Eigen 3.4 aliases & Array3f fix
    const arr3 = parseEigenTypeDescriptor('Eigen::Array3f');
    assert(arr3 && arr3.compileRows === 3 && arr3.compileCols === 1, 'Eigen::Array3f must be 3x1');
    const vecT = parseEigenTypeDescriptor('Eigen::Vector<float, 4>');
    assert(vecT && vecT.compileRows === 4 && vecT.compileCols === 1, 'Eigen::Vector<float,4> must be 4x1');
    const rvecT = parseEigenTypeDescriptor('Eigen::RowVector<double, 3>');
    assert(rvecT && rvecT.compileRows === 1 && rvecT.compileCols === 3, 'Eigen::RowVector<double,3> must be 1x3');
    const vecXT = parseEigenTypeDescriptor('Eigen::VectorX<int>');
    assert(vecXT && vecXT.compileRows === -1 && vecXT.compileCols === 1, 'Eigen::VectorX<int> must be Dynamic x 1');

    const f4Buf = Buffer.from(new Float32Array([1.5, 2.5, 3.5, 4.5]).buffer);
    const d3Buf = Buffer.from(new Float64Array([0.5, 1.5, 2.5]).buffer);
    const qlist5SlotBuf = Buffer.alloc(24);
    qlist5SlotBuf.writeFloatLE(-1, 0);
    qlist5SlotBuf.writeFloatLE(2, 8);
    qlist5SlotBuf.writeFloatLE(5, 16);
    const i3Buf = Buffer.from(new Int32Array([10, 20, 30]).buffer);
    const polyBuf = Buffer.from(new Float64Array([0, 1, 10, 11, 20, 21]).buffer);
    const v2dBuf = Buffer.from(new Float32Array([1, 2, 3, 4]).buffer);
    const eigScatterBuf = Buffer.from(new Float32Array([10, 20, 30, 1, 2, 3]).buffer);

    const memMap = {
        '0x1000': f4Buf,
        '0x2010': d3Buf,
        '0x3010': qlist5SlotBuf,
        '0x4000': i3Buf,
        '0x5010': polyBuf,
        '0x6000': polyBuf,
        '0x7010': v2dBuf,
        '0x8000': v2dBuf,
        '0x9000': eigScatterBuf
    };

    const dap = {
        session: { id: 'cpp-curves-full', type: 'cppdbg' },
        async getVariables(ref) {
            if (ref === 10) { return [{ name: 'get()', value: '0x1000', memoryReference: '0x1000', variablesReference: 0 }]; }
            // Qt5 QVector<double>: d=0x2000, offset=16
            if (ref === 20) { return [{ name: 'd', value: '0x2000', memoryReference: '0x2000', variablesReference: 21 }]; }
            if (ref === 21) { return [{ name: 'size', value: '3' }, { name: 'offset', value: '16' }]; }
            // Qt5 QList<float>: p.d=0x3000 -> begin=0, end=3, array=0x3010 (8-byte inline slots)
            if (ref === 30) { return [{ name: 'p', variablesReference: 31 }]; }
            if (ref === 31) { return [{ name: 'd', value: '0x3000', memoryReference: '0x3000', variablesReference: 32 }]; }
            if (ref === 32) { return [{ name: 'begin', value: '0' }, { name: 'end', value: '3' }, { name: 'array', value: '0x3010', memoryReference: '0x3010' }]; }
            // Qt6 QList<int>: d.ptr=0x4000, d.size=3
            if (ref === 40) { return [{ name: 'd', variablesReference: 41 }]; }
            if (ref === 41) { return [{ name: 'ptr', value: '0x4000', memoryReference: '0x4000' }, { name: 'size', value: '3' }]; }
            // Qt5 QPolygonF inheriting QVector<QPointF>
            if (ref === 50) { return [{ name: 'QVector<QPointF>', variablesReference: 51 }]; }
            if (ref === 51) { return [{ name: 'd', value: '0x5000', memoryReference: '0x5000', variablesReference: 52 }]; }
            if (ref === 52) { return [{ name: 'size', value: '3' }, { name: 'offset', value: '16' }]; }
            // std::shared_ptr<QPolygonF> (Qt6)
            if (ref === 60) { return [{ name: 'get()', value: '0x6001', variablesReference: 61 }]; }
            if (ref === 61) { return [{ name: 'QList<QPointF>', variablesReference: 62 }]; }
            if (ref === 62) { return [{ name: 'd', variablesReference: 63 }]; }
            if (ref === 63) { return [{ name: 'ptr', value: '0x6000', memoryReference: '0x6000' }, { name: 'size', value: '3' }]; }
            // Qt5 QVector<QVector2D> & Qt5 QList<QVector2D> (8-byte inline slots)
            if (ref === 70) { return [{ name: 'd', value: '0x7000', memoryReference: '0x7000', variablesReference: 71 }]; }
            if (ref === 71) { return [{ name: 'size', value: '2' }, { name: 'offset', value: '16' }]; }
            if (ref === 72) { return [{ name: 'd', value: '0x7ff0', memoryReference: '0x7ff0', variablesReference: 73 }]; }
            if (ref === 73) { return [{ name: 'begin', value: '0' }, { name: 'end', value: '2' }, { name: 'array', value: '0x8000', memoryReference: '0x8000' }]; }
            // live & expired weak_ptr<QList<QVector2D>> (Qt6)
            if (ref === 80) { return [{ name: 'get()', value: '0x8001', variablesReference: 81 }]; }
            if (ref === 81) { return [{ name: 'd', variablesReference: 82 }]; }
            if (ref === 82) { return [{ name: 'ptr', value: '0x8000', memoryReference: '0x8000' }, { name: 'size', value: '2' }]; }
            if (ref === 85) { return [{ name: 'get()', value: '0x8001', variablesReference: 81 }]; }
            // Eigen::Matrix<float, 3, 2>*
            if (ref === 90) { return [{ name: 'm_storage', variablesReference: 91 }]; }
            if (ref === 91) { return [{ name: 'm_data', value: '0x9000', memoryReference: '0x9000' }, { name: 'm_rows', value: '3' }, { name: 'm_cols', value: '2' }]; }
            return [];
        },
        async evaluate(expr) {
            if (expr.includes('wp_exp')) { return { result: '1' }; }
            if (expr.includes('wp_live')) { return { result: '0' }; }
            throw new Error(`unexpected eval: ${expr}`);
        },
        async readMemory(ref, count, offset = 0) {
            const buf = memMap[ref];
            assert(buf, `unexpected readMemory ref ${ref}`);
            return { data: buf.subarray(offset, offset + count).toString('base64') };
        }
    };

    const plotExt = new CppPlotExtractor();
    const scanCtx = { ...makeContext(dap), source: 'scan' };

    assert(!plotExt.canExtract({ expression: 's', type: 'char[16]' }), 'char[16] must be excluded');
    const cVal = await plotExt.extract({ expression: 'a', type: 'float [4]', variablesReference: 0, variable: { name: 'a', value: '', memoryReference: '0x1000', variablesReference: 0 } }, scanCtx);
    assert(cVal && cVal.plotMode === 'line' && Array.from(new Float64Array(cVal.yData)).join(',') === '1.5,2.5,3.5,4.5');
    const cPtr = await plotExt.extract({ expression: 'pa', type: 'float (*)[4]', variablesReference: 0, variable: { name: 'pa', value: '0x1000', variablesReference: 0 } }, scanCtx);
    assert(cPtr && cPtr.plotMode === 'line' && Array.from(new Float64Array(cPtr.yData)).join(',') === '1.5,2.5,3.5,4.5');
    const cNull = await plotExt.extract({ expression: 'np', type: 'float (*)[4]', variablesReference: 0, variable: { name: 'np', value: '0x0', variablesReference: 0 } }, scanCtx);
    assertEqual(cNull, null, 'null float (*)[4] must return null');
    const cSp = await plotExt.extract({ expression: 'spa', type: 'std::shared_ptr<float[4]>', variablesReference: 10 }, scanCtx);
    assert(cSp && cSp.plotMode === 'line' && Array.from(new Float64Array(cSp.yData)).join(',') === '1.5,2.5,3.5,4.5');

    const q5v = await plotExt.extract({ expression: 'q5v', type: 'QVector<double>', variablesReference: 20 }, scanCtx);
    assert(q5v && q5v.plotMode === 'line' && Array.from(new Float64Array(q5v.yData)).join(',') === '0.5,1.5,2.5');
    const q5l = await plotExt.extract({ expression: 'q5l', type: 'QList<float>', variablesReference: 30 }, scanCtx);
    assert(q5l && q5l.plotMode === 'line' && Array.from(new Float64Array(q5l.yData)).join(',') === '-1,2,5');
    const q6l = await plotExt.extract({ expression: 'q6l', type: 'QList<int>', variablesReference: 40 }, scanCtx);
    assert(q6l && q6l.plotMode === 'line' && Array.from(new Float64Array(q6l.yData)).join(',') === '10,20,30');

    const q5p = await plotExt.extract({ expression: 'q5p', type: 'QPolygonF', variablesReference: 50 }, scanCtx);
    assert(q5p && q5p.plotMode === 'scatter' && Array.from(new Float64Array(q5p.xData)).join(',') === '0,10,20');
    const spP = await plotExt.extract({ expression: 'spp', type: 'std::shared_ptr<QPolygonF>', variablesReference: 60 }, scanCtx);
    assert(spP && spP.plotMode === 'scatter' && Array.from(new Float64Array(spP.yData)).join(',') === '1,11,21');
    const rawP = await plotExt.extract({ expression: 'rp', type: 'QPolygonF*', variablesReference: 61, variable: { name: 'rp', value: '0x6001', variablesReference: 61 } }, scanCtx);
    assert(rawP && rawP.plotMode === 'scatter');

    const q5v2 = await plotExt.extract({ expression: 'q5v2', type: 'QVector<QVector2D>', variablesReference: 70 }, scanCtx);
    assert(q5v2 && q5v2.plotMode === 'scatter' && Array.from(new Float64Array(q5v2.xData)).join(',') === '1,3');
    const q5l2 = await plotExt.extract({ expression: 'q5l2', type: 'QList<QVector2D>', variablesReference: 72 }, scanCtx);
    assert(q5l2 && q5l2.plotMode === 'scatter' && Array.from(new Float64Array(q5l2.yData)).join(',') === '2,4');
    const wpLive = await plotExt.extract({ expression: 'wp_live', type: 'std::weak_ptr<QList<QVector2D>>', variablesReference: 80, variable: { name: 'wp_live', value: 'std::weak_ptr (use count 1, weak count 1)', variablesReference: 80 } }, scanCtx);
    assert(wpLive && wpLive.plotMode === 'scatter' && Array.from(new Float64Array(wpLive.xData)).join(',') === '1,3');
    const wpExp = await plotExt.extract({ expression: 'wp_exp', type: 'std::weak_ptr<QList<QVector2D>>', variablesReference: 85, variable: { name: 'wp_exp', value: '', variablesReference: 85 } }, scanCtx);
    assertEqual(wpExp, null, 'expired weak_ptr<QList<QVector2D>> must return null');

    const eigPtr = await new EigenMatrixExtractor().extract({ expression: 'ep', type: 'Eigen::Matrix<float, 3, 2>*', variablesReference: 90, variable: { name: 'ep', value: '0x9001', variablesReference: 90 } }, scanCtx);
    assert(eigPtr && eigPtr.kind === 'plot' && eigPtr.plotMode === 'scatter');
    assertEqual(Array.from(new Float64Array(eigPtr.xData)).join(','), '10,20,30');
    assertEqual(Array.from(new Float64Array(eigPtr.yData)).join(','), '1,2,3');
});

addTest('supports real-SDK DWARF quirks: Rust image 0.25 & ndarray 0.16, bare Qt6 QVector, Eigen::Map, and stripped QImage', async () => {
    const { isRustImageType: isRustImgExt } = require('../out/providers/rust/rustImageExtractor');
    const { isRustImageType: isRustImgCtr } = require('../out/providers/containerTypes');
    const { readRustIntegerChildren } = require('../out/providers/rust/rustMemoryHelpers');
    const { isBareQtVectorType } = require('../out/providers/cpp/cppMemoryHelpers');
    const { CppPointCloudExtractor } = require('../out/providers/cpp/pointCloudExtractor');
    const { CppPlotExtractor } = require('../out/providers/cpp/cppPlotExtractor');
    const { EigenMatrixExtractor } = require('../out/providers/cpp/eigenMatrixExtractor');
    const { QImageExtractor } = require('../out/providers/cpp/qImageExtractor');

    // 1. Rust image 0.25 nested module paths
    for (const fn of [isRustImgExt, isRustImgCtr]) {
        assertEqual(fn('image::images::buffer::ImageBuffer<image::color::Rgb<u8>, alloc::vec::Vec<u8, alloc::alloc::Global>>'), true);
        assertEqual(fn('image::images::dynimage::DynamicImage'), true);
    }

    // 2. Rust ndarray 0.16 Dim::index child field
    const ndCtx = {
        frameId: 1,
        source: 'scan',
        createId: (p, n) => `${p}:${n}`,
        dap: {
            session: { id: 'nd-idx', type: 'cppdbg' },
            async getVariables(ref) {
                if (ref === 1) { return [{ name: 'index', type: '[usize; 2]', value: '', variablesReference: 2 }]; }
                if (ref === 2) { return [{ name: '0', value: '24', variablesReference: 0 }, { name: '1', value: '32', variablesReference: 0 }]; }
                return [];
            }
        }
    };
    const dims = await readRustIntegerChildren(1, ndCtx);
    assertEqual((dims ?? []).join(','), '24,32');

    // 3. Bare Qt6 QVector alias (point cloud & 1D curve)
    assertEqual(isBareQtVectorType('QVector'), true);
    assertEqual(isBareQtVectorType('QVector<QVector3D>'), false);

    const pcBuf = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const dBuf = Buffer.from(new Float64Array([0.5, 1.5, 2.5]).buffer);
    const eigBuf = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const qimgBuf = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);

    const memMap = { '0x1100': pcBuf, '0x1200': dBuf, '0x1300': eigBuf, '0x1400': qimgBuf };
    const evalMap = {
        '((int(*)(const void*))&_ZNK6QImage5widthEv)((const void*)(0x1500))': { result: '2' },
        '((int(*)(const void*))&_ZNK6QImage6heightEv)((const void*)(0x1500))': { result: '2' },
        '((long(*)(const void*))&_ZNK6QImage12bytesPerLineEv)((const void*)(0x1500))': { result: '6' },
        '((int(*)(const void*))&_ZNK6QImage6formatEv)((const void*)(0x1500))': { result: '13' },
        '((const void*(*)(const void*))&_ZNK6QImage9constBitsEv)((const void*)(0x1500))': { result: '0x1400', memoryReference: '0x1400' }
    };
    const varMap = {
        10: [
            { name: 'QListSpecialMethods<QVector3D>', type: 'QListSpecialMethods<QVector3D>', value: '', variablesReference: 0 },
            { name: 'd', type: 'QList<QVector3D>::DataPointer', value: '', variablesReference: 11 }
        ],
        11: [
            { name: 'ptr', type: 'QVector3D *', value: '0x1100', memoryReference: '0x1100', variablesReference: 0 },
            { name: 'size', type: 'qsizetype', value: '2', variablesReference: 0 }
        ],
        20: [
            { name: 'd', type: 'QList<double>::DataPointer', value: '', variablesReference: 21 }
        ],
        21: [
            { name: 'ptr', type: 'double *', value: '0x1200', memoryReference: '0x1200', variablesReference: 0 },
            { name: 'size', type: 'qsizetype', value: '3', variablesReference: 0 }
        ],
        30: [{ name: 'Eigen::MapBase<Eigen::Map<Eigen::Matrix<float, -1, -1, 0, -1, -1>, 0, Eigen::Stride<0, 0> >, 1>', value: '', variablesReference: 31 }],
        31: [{ name: 'Eigen::MapBase<Eigen::Map<Eigen::Matrix<float, -1, -1, 0, -1, -1>, 0, Eigen::Stride<0, 0> >, 0>', value: '', variablesReference: 32 }],
        32: [
            { name: 'm_data', type: 'float *', value: '0x1300', memoryReference: '0x1300', variablesReference: 0 },
            { name: 'm_rows', type: 'Eigen::internal::variable_if_dynamic<long, -1>', value: '', variablesReference: 33 },
            { name: 'm_cols', type: 'Eigen::internal::variable_if_dynamic<long, -1>', value: '', variablesReference: 34 }
        ],
        33: [{ name: 'm_value', type: 'long', value: '2', variablesReference: 0 }],
        34: [{ name: 'm_value', type: 'long', value: '3', variablesReference: 0 }],
        40: []
    };

    const realCtx = {
        frameId: 1,
        source: 'scan',
        createId: (p, n) => `${p}:${n}`,
        dap: {
            session: { id: 'real-sdk', type: 'cppdbg' },
            async getVariables(ref) { return varMap[ref] ?? []; },
            async readMemory(addr, count, offset = 0) {
                const buf = memMap[addr];
                if (!buf) { return null; }
                return { data: buf.subarray(offset, offset + count).toString('base64') };
            },
            async evaluate(expr) {
                if (evalMap[expr]) { return evalMap[expr]; }
                throw new Error(`unexpected eval: ${expr}`);
            }
        }
    };

    const qvPc = await new CppPointCloudExtractor().extract({ expression: 'qt_cloud', type: 'QVector', variablesReference: 10 }, realCtx);
    assert(qvPc && qvPc.kind === 'pointCloud' && qvPc.pointCount === 2, 'bare QVector<QVector3D> must extract as pointCloud');

    const qvPlot = await new CppPlotExtractor().extract({ expression: 'qt_curve', type: 'QVector', variablesReference: 20 }, realCtx);
    assert(qvPlot && qvPlot.kind === 'plot' && qvPlot.plotMode === 'line', 'bare QVector<double> must extract as line plot');
    assertEqual(Array.from(new Float64Array(qvPlot.yData)).join(','), '0.5,1.5,2.5');

    // 4. Eigen::Map through Eigen::MapBase with variable_if_dynamic m_value
    const eigMap = await new EigenMatrixExtractor().extract(
        { expression: 'eig_map', type: 'Eigen::Map<Eigen::Matrix<float, -1, -1, 0, -1, -1>, 0, Eigen::Stride<0, 0> >', variablesReference: 30 },
        realCtx
    );
    assert(eigMap && eigMap.kind === 'image' && eigMap.width === 3 && eigMap.height === 2 && eigMap.dtype === 'float32',
        'Eigen::Map must unwrap MapBase and m_value dimensions');

    // 5. Stripped Qt6 QImage (<incomplete type>) via Itanium ABI const getters
    const strippedQImg = await new QImageExtractor().extract(
        { expression: 'qt_img', type: 'QImage', variablesReference: 40, variable: { name: 'qt_img', value: '', memoryReference: '0x1500', variablesReference: 40 } },
        realCtx
    );
    assert(strippedQImg && strippedQImg.kind === 'image' && strippedQImg.width === 2 && strippedQImg.height === 2 && strippedQImg.channels === 3,
        'stripped QImage must fall back to Itanium ABI const getters');
});
