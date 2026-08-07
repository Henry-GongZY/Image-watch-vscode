const { NumpyExtractor } = require('../out/providers/python/numpyExtractor');
const { readMemoryBytes } = require('../out/debug/memory');
const { readDapImageRegion } = require('../out/debug/imageRegion');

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
    return {
        dap,
        frameId: 7,
        source: 'watch',
        createId: (prefix, name) => `${prefix}:${name}`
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

addTest('reads normalized pixels through chunked memory references', async () => {
    const raw = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const dap = makeDap(raw, true);
    const item = await new NumpyExtractor().extract(
        { expression: 'frame', type: 'numpy.ndarray' },
        makeContext(dap)
    );

    assert(item);
    assertEqual(Buffer.from(item.base64Data, 'base64').compare(raw), 0);
    assertEqual(dap.readCalls.length, 1);
    assertEqual(dap.readCalls[0].memoryReference, 'python-buffer');
    assert(!dap.evaluateCalls.some(expression => expression.includes("__import__('base64')")),
        'memory path should not evaluate a Base64 payload');
});

addTest('falls back to Base64 when the adapter has no memory reference', async () => {
    const raw = Buffer.from([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
    const dap = makeDap(raw, false);
    const item = await new NumpyExtractor().extract(
        { expression: 'frame', type: 'numpy.ndarray' },
        makeContext(dap)
    );

    assert(item);
    assertEqual(Buffer.from(item.base64Data, 'base64').compare(raw), 0);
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
    assertEqual(readCalls[0].count, 6, 'probe should read one RGB uint16 pixel');
    assert(!evaluateCalls.some(expression => expression.includes('[0:16000')),
        'extraction must not request the full image');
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
