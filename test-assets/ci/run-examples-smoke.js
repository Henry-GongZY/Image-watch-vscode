#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const vscode = require(path.join(REPO_ROOT, 'test-assets', 'vscode-stub.js'));
const { VisualizationService } = require(path.join(REPO_ROOT, 'out', 'services', 'visualizationService.js'));
const { FileLoaderRegistry } = require(path.join(REPO_ROOT, 'out', 'files', 'fileLoaderRegistry.js'));
const { startDebugSession, stopDebugSession, updateDebugSessionState } = require(path.join(REPO_ROOT, 'out', 'debug', 'sessionState.js'));

class GdbDapTransport {
    constructor(sessionId) {
        this.sessionId = sessionId;
        this.seq = 1;
        this.pending = new Map();
        this.eventQueue = [];
        this.eventWaiters = [];
        this.recentEvents = [];
        this.stderrChunks = [];
        this.buf = Buffer.alloc(0);
        this.proc = spawn(
            'gdb',
            [
                '-q', '-i=dap', '--nx',
                '-iex', 'set debuginfod enabled off',
                '-iex', 'set pagination off',
                '-iex', 'set confirm off',
                '-iex', 'set breakpoint pending on'
            ],
            { stdio: ['pipe', 'pipe', 'pipe'] }
        );
        this.proc.stdout.on('data', chunk => this.onData(chunk));
        this.proc.stderr.on('data', chunk => this.stderrChunks.push(chunk.toString('utf8')));
        this.proc.on('exit', () => {
            for (const [, p] of this.pending) { p.reject(new Error('gdb exited')); }
            this.pending.clear();
        });
    }

    onData(chunk) {
        this.buf = Buffer.concat([this.buf, chunk]);
        while (true) {
            const sep = this.buf.indexOf('\r\n\r\n');
            if (sep < 0) { break; }
            const header = this.buf.subarray(0, sep).toString('ascii');
            const m = header.match(/Content-Length:\s*(\d+)/i);
            if (!m) { this.buf = this.buf.subarray(sep + 4); continue; }
            const len = parseInt(m[1], 10);
            if (this.buf.length < sep + 4 + len) { break; }
            const body = this.buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
            this.buf = this.buf.subarray(sep + 4 + len);
            let msg;
            try { msg = JSON.parse(body); } catch { continue; }
            if (msg.type === 'response') {
                this.recentEvents.push({
                    event: `resp ${msg.command}`,
                    body: { ok: msg.success, ...(msg.message ? { message: msg.message } : {}) }
                });
                if (this.recentEvents.length > 30) { this.recentEvents.shift(); }
                const entry = this.pending.get(msg.request_seq);
                if (entry) {
                    this.pending.delete(msg.request_seq);
                    if (msg.success) { entry.resolve(msg.body ?? {}); }
                    else { entry.reject(new Error(`DAP '${msg.command}' failed: ${msg.message || 'error'}`)); }
                }
            } else if (msg.type === 'event') {
                this.recentEvents.push(msg);
                if (this.recentEvents.length > 30) { this.recentEvents.shift(); }
                updateDebugSessionState(this.sessionId, msg);
                const idx = this.eventWaiters.findIndex(w => w.pred(msg));
                if (idx >= 0) {
                    const [waiter] = this.eventWaiters.splice(idx, 1);
                    clearTimeout(waiter.timer);
                    waiter.resolve(msg);
                } else {
                    this.eventQueue.push(msg);
                }
            }
        }
    }

    formatDiagnostics() {
        const stderr = this.stderrChunks.join('').trim();
        const events = this.recentEvents.map(ev => `${ev.event}: ${JSON.stringify(ev.body ?? {})}`).join('\n  ');
        return `GDB stderr:\n${stderr || '<empty>'}\nRecent DAP events:\n  ${events || '<none>'}`;
    }

    send(cmd, args = {}, timeoutMs = 20000) {
        const seq = this.seq++;
        const payload = JSON.stringify({ seq, type: 'request', command: cmd, arguments: args });
        const frame = `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(seq);
                reject(new Error(`DAP request timeout: ${cmd}`));
            }, timeoutMs);
            this.pending.set(seq, {
                resolve: value => { clearTimeout(timer); resolve(value); },
                reject: error => { clearTimeout(timer); reject(error); }
            });
            this.proc.stdin.write(frame);
        });
    }

    waitFor(event, pred = () => true, timeoutMs = 20000) {
        const matcher = msg => msg.event === event && pred(msg);
        const idx = this.eventQueue.findIndex(matcher);
        if (idx >= 0) { return Promise.resolve(this.eventQueue.splice(idx, 1)[0]); }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`DAP event timeout: ${event}`)), timeoutMs);
            this.eventWaiters.push({ pred: matcher, resolve, timer });
        });
    }

    async disconnect() {
        for (const waiter of this.eventWaiters.splice(0, this.eventWaiters.length)) {
            clearTimeout(waiter.timer);
        }
        try { await this.send('disconnect', { terminateDebuggee: true }, 2000); } catch { /* ignore */ }
        try { this.proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
}

async function runGdbSession(sessionId, binPath, cwd, sourcePath, bpMarker, fn) {
    const bpLine = fs.readFileSync(sourcePath, 'utf8').split(/\r?\n/).findIndex(l => l.includes(bpMarker)) + 1;
    assert(bpLine > 0, `Marker ${bpMarker} not found in ${sourcePath}`);

    let transport = null;
    startDebugSession(sessionId);
    try {
        transport = new GdbDapTransport(sessionId);
        const session = {
            id: sessionId,
            type: 'cppdbg',
            name: sessionId,
            customRequest: (cmd, args) => transport.send(cmd, args)
        };
        const service = new VisualizationService();

        const initEv = transport.waitFor('initialized');
        await transport.send('initialize', {
            clientID: sessionId,
            adapterID: 'gdb',
            linesStartAt1: true,
            columnsStartAt1: true,
            supportsVariableType: true,
            supportsMemoryReferences: true
        });
        await initEv;

        await transport.send('setBreakpoints', { source: { path: sourcePath }, breakpoints: [{ line: bpLine }] });
        const bpStopP = transport.waitFor('stopped', m => m.body?.reason !== 'function call');
        const launchP = transport.send('launch', { program: binPath, cwd, stopAtBeginningOfMainSubprogram: false });
        const configDoneP = transport.send('configurationDone').catch(err => {
            if (!/notStopped/i.test(String(err?.message ?? err))) { throw err; }
        });
        let [, , stopEv] = await Promise.all([launchP, configDoneP, bpStopP]);
        if (stopEv.body?.reason === 'entry') {
            const nextStopP = transport.waitFor('stopped', m => m.body?.reason !== 'function call');
            await transport.send('continue', { threadId: stopEv.body?.threadId ?? 1 });
            stopEv = await nextStopP;
        }
        vscode.debug.activeStackItem = undefined;

        await fn(session, service);
    } catch (err) {
        if (transport) { console.error(transport.formatDiagnostics()); }
        throw err;
    } finally {
        if (transport) { await transport.disconnect(); }
        stopDebugSession(sessionId);
    }
}

async function verifyFixtures() {
    console.log('\n[1/5] Verifying 18 examples/files fixtures via FileLoaderRegistry');
    const registry = new FileLoaderRegistry();
    const filesDir = path.join(REPO_ROOT, 'examples', 'files');

    const loadFixture = async name => {
        const fullPath = path.join(filesDir, name);
        const bytes = new Uint8Array(fs.readFileSync(fullPath));
        const ext = path.extname(name).slice(1).toLowerCase();
        return registry.load({ id: `fixture:${name}`, name, extension: ext, bytes });
    };

    const imageExpectations = [
        ['sample_rgb_u8.npy', 48, 32, 3, 'uint8'],
        ['sample_depth_u16.npy', 48, 32, 1, 'uint16'],
        ['sample_signed_i16.npy', 48, 32, 1, 'int16'],
        ['sample_float32_nan_inf.npy', 48, 32, 1, 'float32'],
        ['sample_optical_flow_2ch.npy', 48, 32, 2, 'float32'],
        ['sample_labels_i32.npy', 48, 32, 1, 'int32'],
        ['sample_depth_gray.pfm', 48, 32, 1, 'float32'],
        ['sample_color_hdr.pfm', 48, 32, 3, 'float32'],
        ['sample_gray16.pgm', 48, 32, 1, 'uint16'],
        ['sample_color8.ppm', 48, 32, 3, 'uint8'],
        ['sample_float32_le.tiff', 48, 32, 1, 'float32'],
        ['sample_uint16_be.tiff', 48, 32, 1, 'uint16']
    ];
    for (const [name, w, h, ch, dtype] of imageExpectations) {
        const { item } = await loadFixture(name);
        assert.equal(item.kind, 'image', `${name} must load as image`);
        assert.equal(item.width, w, `${name} width`);
        assert.equal(item.height, h, `${name} height`);
        assert.equal(item.channels, ch, `${name} channels`);
        assert.equal(item.dtype, dtype, `${name} dtype`);
        if (name === 'sample_float32_nan_inf.npy') {
            assert(/NaN/i.test(item.typeInfo) && /Inf/i.test(item.typeInfo),
                `sample_float32_nan_inf.npy must report NaN/Inf health warning, got: ${item.typeInfo}`);
        }
        console.log(`  PASS: ${name} (${w}x${h}x${ch} ${dtype})`);
    }

    const pngRes = await loadFixture('sample_png_rgba.png');
    assert.equal(pngRes.item.kind, 'image', 'sample_png_rgba.png must load as image');
    console.log('  PASS: sample_png_rgba.png (encoded image)');

    const cloudExpectations = [
        ['sample_helix_ascii.ply', 160, true, false],
        ['sample_torus_bin_le.ply', 240, true, true],
        ['sample_cube_ascii.pcd', 125, true, false],
        ['sample_sphere_bin.pcd', 180, false, true],
        ['sample_spiral_compressed.pcd', 160, true, false]
    ];
    for (const [name, count, hasColors, hasIntensity] of cloudExpectations) {
        const { item } = await loadFixture(name);
        assert.equal(item.kind, 'pointCloud', `${name} must load as pointCloud`);
        assert.equal(item.pointCount, count, `${name} pointCount`);
        assert.equal(Boolean(item.colors), hasColors, `${name} hasColors`);
        assert.equal(Boolean(item.intensity), hasIntensity, `${name} hasIntensity`);
        console.log(`  PASS: ${name} (${count} pts, rgb=${hasColors}, intensity=${hasIntensity})`);
    }
}

function verifyPythonSamples() {
    console.log('\n[2/5] Verifying Python sample scripts');
    execFileSync('python3', [path.join(REPO_ROOT, 'examples', 'python', 'pure_python_sample.py'), '--no-break'], { stdio: 'inherit' });
    execFileSync('python3', [
        '-m', 'py_compile',
        path.join(REPO_ROOT, 'examples', 'python', 'main.py'),
        path.join(REPO_ROOT, 'examples', 'python', 'watch_operators_demo.py')
    ], { stdio: 'inherit' });
    console.log('  PASS: pure_python_sample.py executed + main.py & watch_operators_demo.py compiled');
}

async function verifyCppOpenCvSample(tmpRoot) {
    console.log('\n[3/5] Building & live-GDB scanning examples/cpp (forced mock)');
    const buildDir = path.join(tmpRoot, 'build-cpp');
    execFileSync('cmake', ['-S', path.join(REPO_ROOT, 'examples', 'cpp'), '-B', buildDir, '-DCMAKE_BUILD_TYPE=Debug', '-DIMAGE_WATCH_FORCE_MOCK=ON'], { stdio: 'inherit' });
    execFileSync('cmake', ['--build', buildDir, '--parallel'], { stdio: 'inherit' });
    const binPath = path.join(buildDir, 'image_watch_cpp_sample');
    execFileSync(binPath, ['--no-break'], { stdio: 'inherit' });

    const mockSrc = path.join(REPO_ROOT, 'examples', 'cpp', 'mock_main.cpp');
    await runGdbSession('smoke-examples-cpp', binPath, buildDir, mockSrc, 'BP_CPP_OPENCV_SAMPLE', async (session, service) => {
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));
        console.log(`  scanned ${scanned.length} items: ${scanned.map(i => i.name).join(', ')}`);

        for (const [name, w, h, ch, dtype] of [
            ['bgr_image', 64, 48, 3, 'uint8'],
            ['uint16_depth', 48, 32, 1, 'uint16'],
            ['float32_nan_inf', 48, 32, 1, 'float32'],
            ['optical_flow_2ch', 48, 32, 2, 'float32'],
            ['cv5_bf16', 16, 16, 1, 'float32'],
            ['cv5_bool', 16, 16, 1, 'uint8'],
            ['sp_mat', 32, 24, 3, 'uint8'],
            ['up_mat', 64, 48, 1, 'uint8'],
            ['wp_mat_live', 32, 24, 3, 'uint8'],
            ['ptr_mat', 32, 24, 3, 'uint8']
        ]) {
            const item = byName.get(name);
            assert(item && item.kind === 'image', `${name} must scan as image`);
            assert.equal(item.width, w, `${name} width`);
            assert.equal(item.height, h, `${name} height`);
            assert.equal(item.channels, ch, `${name} channels`);
            assert.equal(item.dtype, dtype, `${name} dtype`);
            console.log(`  PASS: ${name} (${w}x${h}x${ch} ${dtype})`);
        }
        assert(!byName.has('wp_mat_expired'), 'wp_mat_expired must be skipped');

        const vec = byName.get('cv_pts_vec_f');
        const arr = byName.get('cv_pts_arr_d');
        assert(vec && vec.kind === 'pointCloud' && vec.pointCount === 32, 'cv_pts_vec_f must scan 32 points');
        assert(arr && arr.kind === 'pointCloud' && arr.pointCount === 32, 'cv_pts_arr_d must scan 32 points');
        console.log('  PASS: cv_pts_vec_f & cv_pts_arr_d (32 pts each)');

        const slice = await service.extractExpression('@slice(dnn_blob_nchw, 1)', session);
        assert(slice && slice.kind === 'image' && slice.width === 16 && slice.height === 16 && slice.channels === 3,
            '@slice(dnn_blob_nchw, 1) failed');
        const grid = await service.extractExpression('@grid(dnn_blob_nchw, 2, 2)', session);
        assert(grid && grid.kind === 'image' && grid.width === 33 && grid.height === 16 && grid.channels === 3,
            '@grid(dnn_blob_nchw, 2, 2) failed');
        console.log('  PASS: @slice(dnn_blob_nchw, 1) & @grid(dnn_blob_nchw, 2, 2)');
    });
}

async function verifyCppMultimodalSample(tmpRoot) {
    console.log('\n[4/5] Building & live-GDB scanning examples/cpp-multimodal');
    const buildDir = path.join(tmpRoot, 'build-cpp-mm');
    execFileSync('cmake', ['-S', path.join(REPO_ROOT, 'examples', 'cpp-multimodal'), '-B', buildDir, '-DCMAKE_BUILD_TYPE=Debug'], { stdio: 'inherit' });
    execFileSync('cmake', ['--build', buildDir, '--parallel'], { stdio: 'inherit' });
    const binPath = path.join(buildDir, 'image_watch_cpp_multimodal');
    execFileSync(binPath, ['--no-break'], { stdio: 'inherit' });

    const src = path.join(REPO_ROOT, 'examples', 'cpp-multimodal', 'main.cpp');
    await runGdbSession('smoke-examples-cpp-mm', binPath, buildDir, src, 'BP_CPP_MULTIMODAL_SAMPLE', async (session, service) => {
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));
        console.log(`  scanned ${scanned.length} items: ${scanned.map(i => i.name).join(', ')}`);

        for (const name of [
            'eigen_img_col', 'eigen_array_row', 'sp_eigen_img', 'up_eigen_img', 'wp_eigen_live', 'ptr_eigen_img',
            'torch_batch_nchw', 'qt_img', 'sp_qimg', 'up_qimg', 'wp_qimg_live', 'ptr_qimg',
            'ros_img_rgb', 'ros_img_be'
        ]) {
            const item = byName.get(name);
            assert(item && item.kind === 'image', `${name} must scan as image`);
        }
        for (const skipName of ['wp_eigen_expired', 'torch_cuda_skip', 'wp_qimg_expired', 'wp_vec_expired', 'c_string_ignored']) {
            assert(!byName.has(skipName), `${skipName} must be safely skipped`);
        }
        console.log('  PASS: images & safe skips verified');

        for (const name of ['pcl_xyz', 'pcl_rgb', 'pcl_xyzi', 'sp_pcl', 'o3d_pc', 'sp_o3d', 'cv_pts_vec_f', 'cv_pts_arr_d', 'qt5_vec3d', 'qt6_list3d', 'ros_pc2']) {
            const item = byName.get(name);
            assert(item && item.kind === 'pointCloud' && item.pointCount > 0, `${name} must scan as pointCloud`);
        }
        console.log('  PASS: all 11 point clouds verified');

        for (const name of ['eigen_line_1d', 'vec_signal_f', 'arr_signal_d', 'c_arr_1d', 'ptr_c_arr', 'sp_c_arr', 'sp_vec_f', 'up_vec_f', 'wp_vec_live', 'ptr_vec_f', 'qt5_vec_d', 'qt6_list_f']) {
            const item = byName.get(name);
            assert(item && item.kind === 'plot' && item.plotMode === 'line', `${name} must scan as 1D line plot`);
        }
        for (const name of ['eigen_scatter_2d', 'qt_poly', 'sp_poly', 'qt5_vec2d', 'qt6_list2d']) {
            const item = byName.get(name);
            assert(item && item.kind === 'plot' && item.plotMode === 'scatter', `${name} must scan as 2D scatter plot`);
        }
        console.log('  PASS: all 17 1D/2D curves verified');

        const memA = await service.extractExpression('@mem(raw_frame_a, float32, 1, 32, 24)', session);
        assert(memA && memA.kind === 'image' && memA.width === 32 && memA.height === 24, '@mem raw_frame_a failed');
        const memStrided = await service.extractExpression('@mem(raw_rgb_strided, u8, rgb, 32, 24, 128)', session);
        assert(memStrided && memStrided.kind === 'image' && memStrided.width === 32 && memStrided.height === 24 && memStrided.channels === 3,
            '@mem strided RGB failed');
        const diff = await service.extractExpression('@diff(@mem(raw_frame_a, f32, 1, 32, 24), @mem(raw_frame_b, f32, 1, 32, 24))', session);
        assert(diff && diff.kind === 'image' && diff.dtype === 'float32', '@diff failed');
        const overlay = await service.extractExpression('@overlay(@mem(raw_frame_a, f32, 1, 32, 24), @mem(raw_seg_mask, u8, 1, 32, 24), 0.45)', session);
        assert(overlay && overlay.kind === 'image' && overlay.channels === 3, '@overlay failed');
        console.log('  PASS: @mem, @mem strided, @diff, @overlay verified');
    });
}

async function verifyRustSample(tmpRoot) {
    console.log('\n[5/5] Building & live-GDB scanning examples/rust');
    const targetDir = path.join(tmpRoot, 'rust-target');
    execFileSync('cargo', ['build', '--manifest-path', path.join(REPO_ROOT, 'examples', 'rust', 'Cargo.toml')], {
        stdio: 'inherit',
        env: { ...process.env, CARGO_TARGET_DIR: targetDir }
    });
    const binPath = path.join(targetDir, 'debug', 'image_watch_rust_sample');
    execFileSync(binPath, ['--no-break'], { stdio: 'inherit' });

    const src = path.join(REPO_ROOT, 'examples', 'rust', 'src', 'main.rs');
    await runGdbSession('smoke-examples-rust', binPath, targetDir, src, 'BP_RUST_SAMPLE', async (session, service) => {
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));
        console.log(`  scanned ${scanned.length} items: ${scanned.map(i => i.name).join(', ')}`);

        for (const [name, w, h, ch, dtype] of [
            ['rgb_img', 32, 24, 3, 'uint8'],
            ['rgba_img', 32, 24, 4, 'uint8'],
            ['gray_img', 32, 24, 1, 'uint8'],
            ['rgb32f_img', 16, 16, 3, 'float32'],
            ['dyn_img', 32, 24, 3, 'uint8'],
            ['c_array', 32, 24, 1, 'float32'],
            ['f_array', 32, 24, 1, 'float32'],
            ['hwc_rgb_nd', 24, 16, 3, 'uint8']
        ]) {
            const item = byName.get(name);
            assert(item && item.kind === 'image', `${name} must scan as image`);
            assert.equal(item.width, w, `${name} width`);
            assert.equal(item.height, h, `${name} height`);
            assert.equal(item.channels, ch, `${name} channels`);
            assert.equal(item.dtype, dtype, `${name} dtype`);
            console.log(`  PASS: ${name} (${w}x${h}x${ch} ${dtype})`);
        }

        for (const name of ['cloud_f32', 'cloud_f64', 'cloud_glam', 'cloud_nalgebra']) {
            const item = byName.get(name);
            assert(item && item.kind === 'pointCloud' && item.pointCount === 64, `${name} must scan 64 points`);
            console.log(`  PASS: ${name} (64 pts)`);
        }

        const memRust = await service.extractExpression('@mem(raw_f32_ptr, f32, 1, 32, 24)', session);
        assert(memRust && memRust.kind === 'image' && memRust.width === 32 && memRust.height === 24 && memRust.dtype === 'float32',
            '@mem(raw_f32_ptr, f32, 1, 32, 24) failed');
        console.log('  PASS: @mem(raw_f32_ptr, f32, 1, 32, 24)');
    });
}

async function main() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iw-examples-smoke-'));
    try {
        await verifyFixtures();
        verifyPythonSamples();
        await verifyCppOpenCvSample(tmpRoot);
        await verifyCppMultimodalSample(tmpRoot);
        await verifyRustSample(tmpRoot);
        console.log('\nAll examples smoke checks PASSED!');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error('[Examples Smoke] FAILED:', err);
    process.exit(1);
});
