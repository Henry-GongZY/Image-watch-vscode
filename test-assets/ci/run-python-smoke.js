#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const { encodeNpy } = require(path.join(REPO_ROOT, 'out', 'core', 'exportEncoder.js'));
const { ScientificImageLoader } = require(path.join(REPO_ROOT, 'out', 'files', 'scientificImageLoader.js'));

function runPython(script, args) {
    return execFileSync('python3', ['-c', script, ...args], { encoding: 'utf8' });
}

const PY_READ_NPY = `
import ast, math, struct, sys
path = sys.argv[1]
with open(path, 'rb') as f:
    magic = f.read(6)
    assert magic == b'\\x93NUMPY', f'bad magic: {magic!r}'
    ver = f.read(2)
    hlen = struct.unpack('<H', f.read(2))[0] if ver[0] == 1 else struct.unpack('<I', f.read(4))[0]
    header = ast.literal_eval(f.read(hlen).decode('ascii'))
    data = f.read()

descr = header['descr']
shape = header['shape']
fmt_map = {'|u1': 'B', '<u2': 'H', '<i2': 'h', '<i4': 'i', '<f4': 'f', '<f8': 'd'}
code = fmt_map[descr]
count = 1
for d in shape:
    count *= d
vals = list(struct.unpack('<' + code * count, data))
out = []
for v in vals:
    if isinstance(v, float):
        if math.isnan(v):
            out.append('NaN')
        elif math.isinf(v):
            out.append('+Inf' if v > 0 else '-Inf')
        else:
            out.append(str(v))
    else:
        out.append(str(v))
print(descr + '|' + ','.join(str(d) for d in shape) + '|' + ','.join(out))
`;

const PY_WRITE_FIXTURES = `
import os, struct, sys

out_dir = sys.argv[1]

def write_npy(name, descr, shape, fmt, values):
    shape_str = f'({shape[0]},)' if len(shape) == 1 else '(' + ', '.join(str(s) for s in shape) + ')'
    base = f"{{'descr': '{descr}', 'fortran_order': False, 'shape': {shape_str}, }}"
    raw_len = len(base) + 1
    pad = (64 - ((10 + raw_len) % 64)) % 64
    header = (base + (' ' * pad) + '\\n').encode('ascii')
    payload = struct.pack('<' + fmt * len(values), *values)
    with open(os.path.join(out_dir, name), 'wb') as f:
        f.write(b'\\x93NUMPY\\x01\\x00')
        f.write(struct.pack('<H', len(header)))
        f.write(header)
        f.write(payload)

write_npy('f32.npy', '<f4', (2, 2), 'f', [1.5, -2.0, float('nan'), 4.25])
write_npy('u16.npy', '<u2', (2, 2), 'H', [0, 1024, 32768, 65535])
write_npy('i16.npy', '<i2', (2, 2), 'h', [-32768, -1, 0, 32767])
write_npy('u8_rgb.npy', '|u1', (2, 2, 3), 'B', [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120])

# PFM Pf (bottom-to-top rows in file -> loader flips to top-to-bottom)
with open(os.path.join(out_dir, 'gray.pfm'), 'wb') as f:
    f.write(b'Pf\\n2 2\\n-1.0\\n')
    f.write(struct.pack('<4f', 3.0, 4.0, 1.0, 2.0))

# PGM P5 16-bit big-endian
with open(os.path.join(out_dir, 'gray16.pgm'), 'wb') as f:
    f.write(b'P5\\n2 2\\n65535\\n')
    f.write(struct.pack('>4H', 100, 200, 300, 65535))

try:
    import numpy as np
    arr = np.load(os.path.join(out_dir, 'f32.npy'))
    assert arr.shape == (2, 2) and str(arr.dtype) == 'float32'
    print('NUMPY_AVAILABLE=1')
except Exception:
    print('NUMPY_AVAILABLE=0')
`;

async function main() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iw-ci-py-'));
    try {
        console.log('\n[CI Python Smoke] verifying .npy / .pfm / .pgm round-trip with python3');

        // 1. encodeNpy -> python3 readback
        const u8Rgb = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        const u8Path = path.join(tmpDir, 'out_u8.npy');
        fs.writeFileSync(u8Path, encodeNpy([2, 2, 3], 'uint8', u8Rgb));
        assert.equal(runPython(PY_READ_NPY, [u8Path]).trim(), '|u1|2,2,3|1,2,3,4,5,6,7,8,9,10,11,12');

        const u16 = new Uint16Array([0, 500, 40000, 65535]);
        const u16Path = path.join(tmpDir, 'out_u16.npy');
        fs.writeFileSync(u16Path, encodeNpy([2, 2], 'uint16', new Uint8Array(u16.buffer)));
        assert.equal(runPython(PY_READ_NPY, [u16Path]).trim(), '<u2|2,2|0,500,40000,65535');

        const i16 = new Int16Array([-1234, -1, 0, 5678]);
        const i16Path = path.join(tmpDir, 'out_i16.npy');
        fs.writeFileSync(i16Path, encodeNpy([2, 2], 'int16', new Uint8Array(i16.buffer)));
        assert.equal(runPython(PY_READ_NPY, [i16Path]).trim(), '<i2|2,2|-1234,-1,0,5678');

        const f32 = new Float32Array([0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
        const f32Path = path.join(tmpDir, 'out_f32.npy');
        fs.writeFileSync(f32Path, encodeNpy([2, 2], 'float32', new Uint8Array(f32.buffer)));
        assert.equal(runPython(PY_READ_NPY, [f32Path]).trim(), '<f4|2,2|0.5,NaN,+Inf,-Inf');
        console.log('  PASS: encodeNpy round-trip (uint8 RGB, uint16, int16, float32 NaN/Inf)');

        // 2. python3-written files -> ScientificImageLoader
        const numpyStatus = runPython(PY_WRITE_FIXTURES, [tmpDir]).trim();
        const loader = new ScientificImageLoader();

        const loadedF32 = await loader.load({ id: 'f32', name: 'f32.npy', extension: 'npy', bytes: fs.readFileSync(path.join(tmpDir, 'f32.npy')) });
        assert.equal(loadedF32.image.dtype, 'float32');
        assert.equal(loadedF32.image.width, 2);
        assert.equal(loadedF32.image.height, 2);
        const f32Vals = new Float32Array(loadedF32.image.pixelData);
        assert.equal(f32Vals[0], 1.5);
        assert.equal(f32Vals[1], -2.0);
        assert(Number.isNaN(f32Vals[2]));
        assert.equal(f32Vals[3], 4.25);

        const loadedU16 = await loader.load({ id: 'u16', name: 'u16.npy', extension: 'npy', bytes: fs.readFileSync(path.join(tmpDir, 'u16.npy')) });
        assert.equal(loadedU16.image.dtype, 'uint16');
        assert.deepEqual(Array.from(new Uint16Array(loadedU16.image.pixelData)), [0, 1024, 32768, 65535]);

        const loadedI16 = await loader.load({ id: 'i16', name: 'i16.npy', extension: 'npy', bytes: fs.readFileSync(path.join(tmpDir, 'i16.npy')) });
        assert.equal(loadedI16.image.dtype, 'int16');
        assert.deepEqual(Array.from(new Int16Array(loadedI16.image.pixelData)), [-32768, -1, 0, 32767]);

        const loadedRgb = await loader.load({ id: 'rgb', name: 'u8_rgb.npy', extension: 'npy', bytes: fs.readFileSync(path.join(tmpDir, 'u8_rgb.npy')) });
        assert.equal(loadedRgb.image.dtype, 'uint8');
        assert.equal(loadedRgb.image.channels, 3);
        assert.deepEqual(Array.from(new Uint8Array(loadedRgb.image.pixelData)), [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
        console.log(`  PASS: Python-generated .npy loaded (${numpyStatus})`);

        const loadedPfm = await loader.load({ id: 'pfm', name: 'gray.pfm', extension: 'pfm', bytes: fs.readFileSync(path.join(tmpDir, 'gray.pfm')) });
        assert.equal(loadedPfm.image.dtype, 'float32');
        assert.deepEqual(Array.from(new Float32Array(loadedPfm.image.pixelData)), [1.0, 2.0, 3.0, 4.0]);
        console.log('  PASS: Python-generated .pfm loaded with vertical flip');

        const loadedPgm = await loader.load({ id: 'pgm', name: 'gray16.pgm', extension: 'pgm', bytes: fs.readFileSync(path.join(tmpDir, 'gray16.pgm')) });
        assert.equal(loadedPgm.image.dtype, 'uint16');
        assert.deepEqual(Array.from(new Uint16Array(loadedPgm.image.pixelData)), [100, 200, 300, 65535]);
        console.log('  PASS: Python-generated 16-bit .pgm loaded');

        // 3. Execute real PythonPointCloudExtractor & PythonPlotExtractor expressions on pure-Python list/tuple data
        require(path.join(REPO_ROOT, 'test-assets', 'vscode-stub.js'));
        const { PythonPointCloudExtractor } = require(path.join(REPO_ROOT, 'out', 'providers', 'python', 'pointCloudExtractor.js'));
        const { PythonPlotExtractor } = require(path.join(REPO_ROOT, 'out', 'providers', 'python', 'pythonPlotExtractor.js'));
        const pyEnv = {
            pts_list: '[(1.0, 2.0, 3.0), [4, 5, 6]]',
            sig_list: '[10, 20.5, 30, 40]',
            xy_tuples: '[(1, 2), (3, 4), (5, 6)]'
        };
        const pyDap = {
            session: { id: 'ci-py-live', type: 'debugpy' },
            async evaluate(expr) {
                const script = `pts_list = ${pyEnv.pts_list}\nsig_list = ${pyEnv.sig_list}\nxy_tuples = ${pyEnv.xy_tuples}\nprint(${expr})`;
                const out = runPython(script, []).trim();
                return { result: out };
            }
        };
        const ctx = { dap: pyDap, frameId: 1, source: 'scan', createId: (p, n) => `${p}:${n}` };
        const pcItem = await new PythonPointCloudExtractor().extract({ expression: 'pts_list', type: 'list' }, ctx);
        assert(pcItem && pcItem.kind === 'pointCloud' && pcItem.pointCount === 2, 'live Python 3-tuple list point cloud must extract');
        assert.deepEqual(Array.from(new Float32Array(pcItem.positions.rawData)), [1, 2, 3, 4, 5, 6]);

        const plot1d = await new PythonPlotExtractor().extract({ expression: 'sig_list', type: 'list' }, ctx);
        assert(plot1d && plot1d.kind === 'plot' && plot1d.plotMode === 'line', 'live Python 1D list plot must extract');
        assert.deepEqual(Array.from(new Float64Array(plot1d.yData)), [10, 20.5, 30, 40]);

        const plot2d = await new PythonPlotExtractor().extract({ expression: 'xy_tuples', type: 'list' }, ctx);
        assert(plot2d && plot2d.kind === 'plot' && plot2d.plotMode === 'scatter', 'live Python 2-tuple list scatter must extract');
        assert.deepEqual(Array.from(new Float64Array(plot2d.xData)), [1, 3, 5]);
        assert.deepEqual(Array.from(new Float64Array(plot2d.yData)), [2, 4, 6]);

        const plotRealCheck = runPython(`
import numbers
is_real = lambda x: isinstance(x, numbers.Real) and not isinstance(x, bool)
print(is_real(1.5) and is_real(3) and not is_real(True) and not is_real(False))
`, []).trim();
        assert.equal(plotRealCheck, 'True', 'numbers.Real check must accept numbers and reject bool');

        if (numpyStatus === 'NUMPY_AVAILABLE=1') {
            const npDap = {
                session: { id: 'ci-py-np', type: 'debugpy' },
                async evaluate(expr) {
                    const script = `import numpy as np\narr_2d = np.array([[1.0, 10.0], [2.0, 20.0], [3.0, 30.0]], dtype=np.float32)\nprint(${expr})`;
                    return { result: runPython(script, []).trim() };
                }
            };
            const npCtx = { dap: npDap, frameId: 1, source: 'scan', createId: (p, n) => `${p}:${n}` };
            const np2d = await new PythonPlotExtractor().extract({ expression: 'arr_2d', type: 'numpy.ndarray' }, npCtx);
            assert(np2d && np2d.kind === 'plot' && np2d.plotMode === 'scatter', 'live NumPy (3,2) must extract as 2D scatter');
            assert.deepEqual(Array.from(new Float64Array(np2d.xData)), [1, 2, 3]);
            assert.deepEqual(Array.from(new Float64Array(np2d.yData)), [10, 20, 30]);
        }
        console.log('  PASS: live python3 pure-Python point cloud & 1D/2D plot expressions verified');

        console.log('\nCI Python smoke tests: 4 passed, 0 failed');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error('[CI Python Smoke] FAILED:', err);
    process.exit(1);
});
