#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const vscode = require(path.join(REPO_ROOT, 'test-assets', 'vscode-stub.js'));
const { VisualizationService } = require(path.join(REPO_ROOT, 'out', 'services', 'visualizationService.js'));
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

    send(cmd, args = {}, timeoutMs = 30000) {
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

    waitFor(event, pred = () => true, timeoutMs = 30000) {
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

async function dumpMissingVariableTree(transport, varNames) {
    if (varNames.length === 0) { return; }
    try {
        const frames = await transport.send('stackTrace', { threadId: 1, startFrame: 0, levels: 1 });
        const frameId = frames.stackFrames?.[0]?.id ?? 0;
        const scopes = await transport.send('scopes', { frameId });
        const locals = scopes.scopes?.find(s => /locals/i.test(s.name));
        if (!locals) { return; }
        const vars = await transport.send('variables', { variablesReference: locals.variablesReference, count: 256 });
        for (const name of varNames) {
            const v = vars.variables?.find(x => x.name === name);
            if (!v) {
                console.error(`  [DEBUG] Variable '${name}' not found in Locals`);
                continue;
            }
            console.error(`  [DEBUG] '${name}': type=${JSON.stringify(v.type)} value=${JSON.stringify(v.value)} ref=${v.variablesReference}`);
            if (v.variablesReference > 0) {
                const c1 = await transport.send('variables', { variablesReference: v.variablesReference, count: 32 });
                console.error(`    children: ${JSON.stringify(c1.variables?.map(c => ({ name: c.name, type: c.type, value: c.value, ref: c.variablesReference })))}`);
                for (const sub of (c1.variables ?? []).slice(0, 6)) {
                    if (sub.variablesReference > 0 && /get\(\)|value|d|data|ptr|dim|strides|m_storage|points/i.test(sub.name)) {
                        const c2 = await transport.send('variables', { variablesReference: sub.variablesReference, count: 16 });
                        console.error(`      ${sub.name} -> ${JSON.stringify(c2.variables?.map(c => ({ name: c.name, type: c.type, value: c.value, ref: c.variablesReference })))}`);
                    }
                }
            }
        }
    } catch (err) {
        console.error('  [DEBUG] Failed to dump missing variable tree:', err.message);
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

        await fn(session, service, transport);
    } catch (err) {
        if (transport) { console.error(transport.formatDiagnostics()); }
        throw err;
    } finally {
        if (transport) { await transport.disconnect(); }
        stopDebugSession(sessionId);
    }
}

function checkExpected(byName, expected, transport) {
    const missing = [];
    const mismatches = [];
    for (const [name, kind, extra] of expected) {
        const item = byName.get(name);
        if (!item) {
            missing.push(name);
            continue;
        }
        if (item.kind !== kind) {
            mismatches.push(`${name}: expected kind=${kind}, got ${item.kind}`);
            continue;
        }
        if (extra?.width !== undefined && item.width !== extra.width) {
            mismatches.push(`${name}: expected width=${extra.width}, got ${item.width}`);
        }
        if (extra?.height !== undefined && item.height !== extra.height) {
            mismatches.push(`${name}: expected height=${extra.height}, got ${item.height}`);
        }
        if (extra?.channels !== undefined && item.channels !== extra.channels) {
            mismatches.push(`${name}: expected channels=${extra.channels}, got ${item.channels}`);
        }
        if (extra?.dtype !== undefined && item.dtype !== extra.dtype) {
            mismatches.push(`${name}: expected dtype=${extra.dtype}, got ${item.dtype}`);
        }
        if (extra?.pointCount !== undefined && item.pointCount !== extra.pointCount) {
            mismatches.push(`${name}: expected pointCount=${extra.pointCount}, got ${item.pointCount}`);
        }
        if (extra?.plotMode !== undefined && item.plotMode !== extra.plotMode) {
            mismatches.push(`${name}: expected plotMode=${extra.plotMode}, got ${item.plotMode}`);
        }
    }
    if (missing.length > 0 || mismatches.length > 0) {
        return dumpMissingVariableTree(transport, missing).then(() => {
            throw new Error(`Real-deps scan failures:\n  Missing: ${missing.join(', ') || 'none'}\n  Mismatches: ${mismatches.join('; ') || 'none'}`);
        });
    }
    return Promise.resolve();
}

async function verifyCppOpenCvReal(tmpRoot) {
    console.log('\n[1/4] Building & live-GDB scanning examples/cpp (REAL OpenCV)');
    const buildDir = path.join(tmpRoot, 'build-cpp-opencv-real');
    execFileSync('cmake', ['-S', path.join(REPO_ROOT, 'examples', 'cpp'), '-B', buildDir, '-DCMAKE_BUILD_TYPE=Debug'], { stdio: 'inherit' });
    execFileSync('cmake', ['--build', buildDir, '--parallel'], { stdio: 'inherit' });
    const binPath = path.join(buildDir, 'image_watch_cpp_sample');
    execFileSync(binPath, ['--no-break'], { stdio: 'inherit' });

    const src = path.join(REPO_ROOT, 'examples', 'cpp', 'main.cpp');
    await runGdbSession('smoke-real-cpp-opencv', binPath, buildDir, src, 'BP_CPP_OPENCV_SAMPLE', async (session, service, transport) => {
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));
        console.log(`  scanned ${scanned.length} items: ${scanned.map(i => i.name).join(', ')}`);

        await checkExpected(byName, [
            ['bgr_image', 'image', { width: 640, height: 480, channels: 3, dtype: 'uint8' }],
            ['gray_image_copy', 'image', { width: 640, height: 480, channels: 1, dtype: 'uint8' }],
            ['bgra_image', 'image', { width: 640, height: 480, channels: 4, dtype: 'uint8' }],
            ['mask_image', 'image', { width: 640, height: 480, channels: 1, dtype: 'uint8' }],
            ['roi_image', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['contiguous_roi_image', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['flipped_image', 'image', { width: 640, height: 480, channels: 3, dtype: 'uint8' }],
            ['uint16_depth', 'image', { width: 640, height: 480, channels: 1, dtype: 'uint16' }],
            ['int16_signed', 'image', { width: 320, height: 240, channels: 1, dtype: 'int16' }],
            ['int32_labels', 'image', { width: 320, height: 240, channels: 1, dtype: 'int32' }],
            ['float32_hdr', 'image', { width: 320, height: 240, channels: 1, dtype: 'float32' }],
            ['float64_surface', 'image', { width: 160, height: 120, channels: 1, dtype: 'float64' }],
            ['optical_flow_2ch', 'image', { width: 320, height: 240, channels: 2, dtype: 'float32' }],
            ['typed_mat_bgr', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['sp_mat', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['up_mat', 'image', { width: 640, height: 480, channels: 1, dtype: 'uint8' }],
            ['wp_mat_live', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['ptr_mat', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['cv_ptr_mat', 'image', { width: 320, height: 240, channels: 3, dtype: 'uint8' }],
            ['cv_pts_vec_f', 'pointCloud', { pointCount: 64 }],
            ['cv_pts_vec_d', 'pointCloud', { pointCount: 64 }],
            ['cv_pts_arr_f', 'pointCloud', { pointCount: 64 }],
            ['cv_pts_arr_d', 'pointCloud', { pointCount: 32 }]
        ], transport);
        assert(!byName.has('wp_mat_expired'), 'wp_mat_expired must be skipped');
        assert(!byName.has('gray_image'), 'released gray_image must be skipped');

        const slice = await service.extractExpression('@slice(dnn_blob_nchw, 1)', session);
        assert(slice && slice.kind === 'image' && slice.width === 64 && slice.height === 64 && slice.channels === 3,
            '@slice(dnn_blob_nchw, 1) failed');
        const grid = await service.extractExpression('@grid(dnn_blob_nchw, 2, 2)', session);
        assert(grid && grid.kind === 'image' && grid.width === 129 && grid.height === 64 && grid.channels === 3,
            '@grid(dnn_blob_nchw, 2, 2) failed');
        console.log('  PASS: real OpenCV 4.6 full scan + @slice + @grid verified');
    });
}

async function verifyCppRealMultimodal(tmpRoot) {
    console.log('\n[2/4] Building & live-GDB scanning examples/cpp-real (OpenCV + Eigen3 + Qt6 + PCL)');
    const buildDir = path.join(tmpRoot, 'build-cpp-real');
    execFileSync('cmake', ['-S', path.join(REPO_ROOT, 'examples', 'cpp-real'), '-B', buildDir, '-DCMAKE_BUILD_TYPE=Debug'], { stdio: 'inherit' });
    execFileSync('cmake', ['--build', buildDir, '--parallel'], { stdio: 'inherit' });
    const binPath = path.join(buildDir, 'image_watch_cpp_real');
    execFileSync(binPath, ['--no-break', '--steps', '2'], { stdio: 'inherit' });

    const src = path.join(REPO_ROOT, 'examples', 'cpp-real', 'main.cpp');
    await runGdbSession('smoke-real-cpp-mm', binPath, buildDir, src, 'BP_CPP_REAL_SAMPLE', async (session, service, transport) => {
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));
        console.log(`  scanned ${scanned.length} items: ${scanned.map(i => i.name).join(', ')}`);

        await checkExpected(byName, [
            // OpenCV
            ['cv_bgr', 'image', { width: 64, height: 48, channels: 3, dtype: 'uint8' }],
            ['cv_gray', 'image', { width: 64, height: 48, channels: 1, dtype: 'uint8' }],
            ['cv_edges', 'image', { width: 64, height: 48, channels: 1, dtype: 'uint8' }],
            ['cv_depth_u16', 'image', { width: 64, height: 48, channels: 1, dtype: 'uint16' }],
            ['cv_float_nan_inf', 'image', { width: 64, height: 48, channels: 1, dtype: 'float32' }],
            ['cv_flow_2ch', 'image', { width: 64, height: 48, channels: 2, dtype: 'float32' }],
            ['cv_roi', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['cv_typed_bgr', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['sp_cv_mat', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['up_cv_mat', 'image', { width: 64, height: 48, channels: 1, dtype: 'uint8' }],
            ['wp_cv_live', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['ptr_cv_mat', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['cv_ptr_mat', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['cv_cloud_f', 'pointCloud', { pointCount: 64 }],
            ['cv_cloud_arr_d', 'pointCloud', { pointCount: 32 }],
            // Eigen3
            ['eigen_heatmap_col', 'image', { width: 24, height: 16, channels: 1, dtype: 'float32' }],
            ['eigen_heatmap_row', 'image', { width: 24, height: 16, channels: 1, dtype: 'float32' }],
            ['eigen_array_2d', 'image', { width: 24, height: 16, channels: 1, dtype: 'float32' }],
            ['eigen_map_2d', 'image', { width: 24, height: 16, channels: 1, dtype: 'float32' }],
            ['sp_eigen', 'image', { width: 24, height: 16, channels: 1, dtype: 'float32' }],
            ['wp_eigen_live', 'image', { width: 24, height: 16, channels: 1, dtype: 'float32' }],
            ['eigen_residual_1d', 'plot', { plotMode: 'line' }],
            ['eigen_traj_2d', 'plot', { plotMode: 'scatter' }],
            // Qt6
            ['qt_rgb_img', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['qt_gray16_img', 'image', { width: 32, height: 24, channels: 1, dtype: 'uint16' }],
            ['sp_qt_img', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['qt_cloud_3d', 'pointCloud', { pointCount: 32 }],
            ['qt_signal_1d', 'plot', { plotMode: 'line' }],
            ['qt_contour_2d', 'plot', { plotMode: 'scatter' }],
            ['qt_keypoints_2d', 'plot', { plotMode: 'scatter' }],
            // PCL
            ['pcl_xyz', 'pointCloud', { pointCount: 64 }],
            ['pcl_rgb', 'pointCloud', { pointCount: 64 }],
            ['pcl_xyzi', 'pointCloud', { pointCount: 64 }],
            ['pcl_rgb_ptr', 'pointCloud', { pointCount: 64 }],
            // Standard C++ curves
            ['std_vec_error_1d', 'plot', { plotMode: 'line' }],
            ['std_arr_signal_1d', 'plot', { plotMode: 'line' }],
            ['c_arr_signal_1d', 'plot', { plotMode: 'line' }]
        ], transport);

        for (const skip of ['wp_cv_expired', 'wp_eigen_expired', 'c_str_ignored']) {
            assert(!byName.has(skip), `${skip} must be safely skipped`);
        }

        const memA = await service.extractExpression('@mem(raw_a_ptr, float32, 1, 32, 24)', session);
        assert(memA && memA.kind === 'image' && memA.width === 32 && memA.height === 24, '@mem raw_a_ptr failed');
        const memStrided = await service.extractExpression('@mem(raw_rgb_strided_ptr, u8, rgb, 32, 24, 128)', session);
        assert(memStrided && memStrided.kind === 'image' && memStrided.channels === 3, '@mem strided RGB failed');
        const diff = await service.extractExpression('@diff(@mem(raw_a_ptr, f32, 1, 32, 24), @mem(raw_b_ptr, f32, 1, 32, 24))', session);
        assert(diff && diff.kind === 'image' && diff.dtype === 'float32', '@diff failed');
        const overlay = await service.extractExpression('@overlay(@mem(raw_a_ptr, f32, 1, 32, 24), @mem(raw_mask_ptr, u8, 1, 32, 24), 0.45)', session);
        assert(overlay && overlay.kind === 'image' && overlay.channels === 3, '@overlay failed');
        console.log('  PASS: real OpenCV + Eigen3 + Qt6 + PCL + std curves + @mem/@diff/@overlay verified');
    });
}

async function verifyRustReal(tmpRoot) {
    console.log('\n[3/4] Building & live-GDB scanning examples/rust-real (image + ndarray + glam + nalgebra + mint)');
    const targetDir = path.join(tmpRoot, 'rust-real-target');
    execFileSync('cargo', ['build', '--manifest-path', path.join(REPO_ROOT, 'examples', 'rust-real', 'Cargo.toml')], {
        stdio: 'inherit',
        env: { ...process.env, CARGO_TARGET_DIR: targetDir }
    });
    const binPath = path.join(targetDir, 'debug', 'image_watch_rust_real');
    execFileSync(binPath, ['--no-break', '--steps', '2'], { stdio: 'inherit' });

    const src = path.join(REPO_ROOT, 'examples', 'rust-real', 'src', 'main.rs');
    await runGdbSession('smoke-real-rust', binPath, targetDir, src, 'BP_RUST_REAL_SAMPLE', async (session, service, transport) => {
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));
        console.log(`  scanned ${scanned.length} items: ${scanned.map(i => i.name).join(', ')}`);

        await checkExpected(byName, [
            ['rgb_img', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['rgba_img', 'image', { width: 32, height: 24, channels: 4, dtype: 'uint8' }],
            ['gray_img', 'image', { width: 32, height: 24, channels: 1, dtype: 'uint8' }],
            ['rgb32f_img', 'image', { width: 16, height: 16, channels: 3, dtype: 'float32' }],
            ['dyn_img', 'image', { width: 32, height: 24, channels: 3, dtype: 'uint8' }],
            ['c_array', 'image', { width: 32, height: 24, channels: 1, dtype: 'float32' }],
            ['f_array', 'image', { width: 32, height: 24, channels: 1, dtype: 'float32' }],
            ['hwc_rgb_nd', 'image', { width: 24, height: 16, channels: 3, dtype: 'uint8' }],
            ['nchw_nd', 'image', { width: 8, height: 8, channels: 3, dtype: 'float32' }],
            ['cloud_f32', 'pointCloud', { pointCount: 64 }],
            ['cloud_f64', 'pointCloud', { pointCount: 64 }],
            ['cloud_glam_f32', 'pointCloud', { pointCount: 64 }],
            ['cloud_glam_f64', 'pointCloud', { pointCount: 64 }],
            ['cloud_nalgebra_f32', 'pointCloud', { pointCount: 64 }],
            ['cloud_nalgebra_f64', 'pointCloud', { pointCount: 64 }],
            ['cloud_mint_f32', 'pointCloud', { pointCount: 64 }]
        ], transport);

        const memRust = await service.extractExpression('@mem(raw_f32_ptr, f32, 1, 32, 24)', session);
        assert(memRust && memRust.kind === 'image' && memRust.width === 32 && memRust.height === 24 && memRust.dtype === 'float32',
            '@mem(raw_f32_ptr, f32, 1, 32, 24) failed');
        const sliceRust = await service.extractExpression('@slice(nchw_nd, 1)', session);
        assert(sliceRust && sliceRust.kind === 'image' && sliceRust.width === 8 && sliceRust.height === 8 && sliceRust.channels === 3,
            '@slice(nchw_nd, 1) failed');
        console.log('  PASS: real Rust crates (image, ndarray, glam, nalgebra, mint) + @mem + @slice verified');
    });
}

function verifyPythonReal() {
    const pyBin = process.env.PYTHON_BIN || 'python3';
    console.log(`\n[4/4] Running real-dependency Python samples with ${pyBin}`);
    execFileSync(pyBin, [path.join(REPO_ROOT, 'examples', 'python', 'main.py'), '--no-break'], { stdio: 'inherit' });
    execFileSync(pyBin, [path.join(REPO_ROOT, 'examples', 'python', 'watch_operators_demo.py'), '--no-break'], { stdio: 'inherit' });
    const out = execFileSync(pyBin, [path.join(REPO_ROOT, 'examples', 'python', 'rgbd_pipeline_demo.py'), '--no-break', '--steps', '2'], { encoding: 'utf8' });
    console.log(`  ${out.trim()}`);
    assert(out.includes("'has_umat': True"), 'cv2.UMat must be active in real Python run');
    assert(out.includes("'has_nan_inf': True"), 'NaN/Inf bands must be present in real Python run');
    assert(out.includes("'trimesh_points': 1200"), 'trimesh point cloud must have 1200 points');
    assert(out.includes("'seg_classes': 3"), 'Canny edge segmentation class 3 must be present');
    const kpMatch = /'keypoints_count':\s*(\d+)/.exec(out);
    assert(kpMatch && Number(kpMatch[1]) >= 20, `expected >= 20 edge keypoints, got ${kpMatch?.[1]}`);
    console.log('  PASS: Python main.py + watch_operators_demo.py + rgbd_pipeline_demo.py verified');
}

async function main() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iw-real-examples-'));
    try {
        await verifyCppOpenCvReal(tmpRoot);
        await verifyCppRealMultimodal(tmpRoot);
        await verifyRustReal(tmpRoot);
        verifyPythonReal();
        console.log('\nAll REAL-DEPENDENCY examples smoke checks PASSED!');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error('[Real Examples Smoke] FAILED:', err);
    process.exit(1);
});
