#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(__dirname, 'cpp_smoke.cpp');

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
                    if (msg.success) {
                        entry.resolve(msg.body ?? {});
                    } else {
                        entry.reject(new Error(`DAP '${msg.command}' failed: ${msg.message || 'error'}`));
                    }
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

    send(cmd, args = {}, timeoutMs = 15000) {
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

    waitFor(event, pred = () => true, timeoutMs = 15000) {
        const matcher = msg => msg.event === event && pred(msg);
        const idx = this.eventQueue.findIndex(matcher);
        if (idx >= 0) {
            return Promise.resolve(this.eventQueue.splice(idx, 1)[0]);
        }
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

function floatsOf(bytes) {
    return Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}

async function main() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iw-ci-cpp-'));
    const binPath = path.join(tmpDir, 'cpp_smoke');
    const sessionId = 'ci-cpp-gdb-smoke';
    let transport = null;

    try {
        execFileSync('g++', ['-std=c++17', '-g', '-O0', SRC, '-o', binPath], { stdio: 'inherit' });
        const bpLine = fs.readFileSync(SRC, 'utf8').split(/\r?\n/).findIndex(l => l.includes('BP_CI_CPP_SMOKE')) + 1;
        assert(bpLine > 0, 'BP_CI_CPP_SMOKE marker line not found');

        startDebugSession(sessionId);
        transport = new GdbDapTransport(sessionId);
        const session = {
            id: sessionId,
            type: 'cppdbg',
            name: 'ci-gdb-smoke',
            customRequest: (cmd, args) => transport.send(cmd, args)
        };
        const service = new VisualizationService();

        const initEv = transport.waitFor('initialized');
        await transport.send('initialize', {
            clientID: 'iw-ci-cpp',
            adapterID: 'gdb',
            linesStartAt1: true,
            columnsStartAt1: true,
            supportsVariableType: true,
            supportsMemoryReferences: true
        });
        await initEv;

        // Register pending breakpoint before launch (`set breakpoint pending on` is active),
        // then send `launch` and `configurationDone` without awaiting `launch` first:
        // GDB >= 17 withholds the `launch` response (and execution) until `configurationDone` arrives,
        // whereas GDB <= 16 starts executing immediately on `launch` (so `configurationDone` may return `notStopped`).
        await transport.send('setBreakpoints', { source: { path: SRC }, breakpoints: [{ line: bpLine }] });
        const bpStopP = transport.waitFor('stopped', m => m.body?.reason !== 'function call');
        const launchP = transport.send('launch', { program: binPath, cwd: tmpDir, stopAtBeginningOfMainSubprogram: false });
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

        console.log('\n[CI C++ GDB Smoke] scanning frame variables and evaluating watch operators');
        const scanned = await service.scan(session);
        const byName = new Map(scanned.map(item => [item.name, item]));

        const eigen = byName.get('eigen_col_dyn');
        assert(eigen && eigen.kind === 'image', 'eigen_col_dyn must be scanned');
        assert.equal(eigen.dtype, 'float32');
        assert.equal(eigen.width, 3);
        assert.equal(eigen.height, 2);
        const eigenBytes = await service.readImageRegion(eigen, session, { x: 0, y: 0, width: 3, height: 2 });
        assert.deepEqual(floatsOf(eigenBytes), [10, 20, 30, 40, 50, 60]);
        console.log('  PASS: eigen_col_dyn (3x2 float32 col-major)');

        const torch = byName.get('torch_batch_nchw');
        assert(torch && torch.kind === 'image', 'torch_batch_nchw must be scanned');
        assert.equal(torch.dtype, 'float32');
        assert.equal(torch.width, 2);
        assert.equal(torch.height, 2);
        assert.equal(torch.channels, 3);
        console.log('  PASS: torch_batch_nchw (2x2x3 float32 NCHW)');

        const pcl = byName.get('pcl_rgb');
        assert(pcl && pcl.kind === 'pointCloud' && pcl.pointCount === 2, 'pcl_rgb must scan 2 points');
        const pclColors = new Uint8Array(pcl.colors.rawData);
        assert.deepEqual(Array.from(pclColors.slice(0, 3)), [0x11, 0x22, 0x33]);
        console.log('  PASS: pcl_rgb (2 points + RGB)');

        const o3d = byName.get('o3d_pc');
        assert(o3d && o3d.kind === 'pointCloud' && o3d.pointCount === 2, 'o3d_pc must scan 2 points');
        const o3dPos = new Float32Array(o3d.positions.rawData);
        assert.deepEqual(Array.from(o3dPos.slice(0, 3)), [0.5, 1.5, 2.5]);
        console.log('  PASS: o3d_pc (2 points + colors)');

        const memExpr = '@mem(raw_a, float32, 1, 2, 2)';
        const memItem = await service.extractExpression(memExpr, session);
        assert(memItem && memItem.kind === 'image' && memItem.dtype === 'float32');
        assert.equal(memItem.width, 2);
        assert.equal(memItem.height, 2);
        const memBytes = memItem.pixelData ? new Uint8Array(memItem.pixelData) : await service.readImageRegion(memItem, session, { x: 0, y: 0, width: 2, height: 2 });
        assert.deepEqual(floatsOf(memBytes), [10, 20, 30, 40]);
        console.log('  PASS: @mem(raw_a, float32, 1, 2, 2)');

        const diffItem = await service.extractExpression('@diff(@mem(raw_a, float32, 1, 2, 2), @mem(raw_b, float32, 1, 2, 2))', session);
        assert(diffItem && diffItem.kind === 'image' && diffItem.dtype === 'float32');
        const diffBytes = new Uint8Array(diffItem.pixelData);
        assert.deepEqual(floatsOf(diffBytes), [5, 10, 15, 20]);
        console.log('  PASS: @diff(@mem(...), @mem(...))');

        const sliceItem = await service.extractExpression('@slice(torch_batch_nchw, 1)', session);
        assert(sliceItem && sliceItem.kind === 'image' && sliceItem.dtype === 'float32');
        const sliceBytes = sliceItem.pixelData ? new Uint8Array(sliceItem.pixelData) : await service.readImageRegion(sliceItem, session, { x: 0, y: 0, width: 2, height: 2 });
        assert.deepEqual(floatsOf(sliceBytes), [5, 50, 200, 6, 60, 201, 7, 70, 202, 8, 80, 203]);
        console.log('  PASS: @slice(torch_batch_nchw, 1)');

        const gridItem = await service.extractExpression('@grid(torch_batch_nchw, 2, 2)', session);
        assert(gridItem && gridItem.kind === 'image' && gridItem.dtype === 'float32');
        assert.equal(gridItem.width, 5);
        assert.equal(gridItem.height, 2);
        assert.equal(gridItem.channels, 3);
        console.log('  PASS: @grid(torch_batch_nchw, 2, 2) -> 5x2x3');

        const overlayItem = await service.extractExpression('@overlay(@mem(raw_a, float32, 1, 2, 2), @mem(mask_u8, uint8, 1, 2, 2), 0.5)', session);
        assert(overlayItem && overlayItem.kind === 'image');
        assert.equal(overlayItem.width, 2);
        assert.equal(overlayItem.height, 2);
        assert.equal(overlayItem.channels, 3);
        console.log('  PASS: @overlay(@mem(...), @mem(...), 0.5)');

        assert.equal(eigen.defaultAutoContrast, true, 'eigen_col_dyn must enable defaultAutoContrast');

        const eigLine = byName.get('eigen_line_1d');
        assert(eigLine && eigLine.kind === 'plot' && eigLine.plotMode === 'line', 'eigen_line_1d must scan as 1D line plot');
        assert.deepEqual(Array.from(new Float64Array(eigLine.yData)), [1, 4, 2, 8]);
        console.log('  PASS: eigen_line_1d (4x1 -> 1D line plot)');

        const eigScatter = byName.get('eigen_scatter_2d');
        assert(eigScatter && eigScatter.kind === 'plot' && eigScatter.plotMode === 'scatter', 'eigen_scatter_2d must scan as 2D scatter plot');
        assert.deepEqual(Array.from(new Float64Array(eigScatter.xData)), [10, 20, 30]);
        assert.deepEqual(Array.from(new Float64Array(eigScatter.yData)), [1, 2, 3]);
        console.log('  PASS: eigen_scatter_2d (3x2 col-major -> 2D scatter plot)');

        const qtImg = byName.get('qt_img');
        assert(qtImg && qtImg.kind === 'image' && qtImg.width === 2 && qtImg.height === 2 && qtImg.channelOrder === 'rgb', 'qt_img must scan as 2x2 RGB888 QImage');
        console.log('  PASS: qt_img (QImage Format_RGB888)');

        for (const spName of ['sp_qimg', 'up_qimg', 'wp_qimg_live']) {
            const spItem = byName.get(spName);
            assert(spItem && spItem.kind === 'image' && spItem.width === 2 && spItem.height === 2, `${spName} must scan via smart-pointer unwrapping`);
        }
        assert(!byName.has('wp_qimg_expired'), 'wp_qimg_expired must NOT be extracted');
        console.log('  PASS: sp_qimg / up_qimg / wp_qimg_live unwrapped; wp_qimg_expired safely skipped');

        const rosImg = byName.get('ros_img');
        assert(rosImg && rosImg.kind === 'image' && rosImg.width === 2 && rosImg.height === 2 && rosImg.channelOrder === 'rgb', 'ros_img must scan as 2x2 rgb8');
        console.log('  PASS: ros_img (sensor_msgs::msg::Image rgb8)');

        const cvVec = byName.get('cv_pts_vec');
        assert(cvVec && cvVec.kind === 'pointCloud' && cvVec.pointCount === 2, 'cv_pts_vec must scan as 2-point cloud');
        assert.deepEqual(Array.from(new Float32Array(cvVec.positions.rawData)), [1, 2, 3, 4, 5, 6]);
        console.log('  PASS: cv_pts_vec (std::vector<cv::Point3f>)');

        const cvArr = byName.get('cv_pts_arr');
        assert(cvArr && cvArr.kind === 'pointCloud' && cvArr.pointCount === 2, 'cv_pts_arr must scan as 2-point cloud');
        assert.deepEqual(Array.from(new Float32Array(cvArr.positions.rawData)), [-1, -2, -3, 7, 8, 9]);
        console.log('  PASS: cv_pts_arr (std::array<cv::Point3d, 2>)');

        const qt5Vec = byName.get('qt5_vec3d');
        assert(qt5Vec && qt5Vec.kind === 'pointCloud' && qt5Vec.pointCount === 2, 'qt5_vec3d must scan as Qt5 QVector<QVector3D>');
        assert.deepEqual(Array.from(new Float32Array(qt5Vec.positions.rawData)), [1, 2, 3, 4, 5, 6]);
        console.log('  PASS: qt5_vec3d (Qt5 QVector<QVector3D>)');

        const qt6List = byName.get('qt6_list3d');
        assert(qt6List && qt6List.kind === 'pointCloud' && qt6List.pointCount === 2, 'qt6_list3d must scan as Qt6 QList<QVector3D>');
        assert.deepEqual(Array.from(new Float32Array(qt6List.positions.rawData)), [7, 8, 9, 10, 11, 12]);
        console.log('  PASS: qt6_list3d (Qt6 QList<QVector3D>)');

        const rosPc2 = byName.get('ros_pc2');
        assert(rosPc2 && rosPc2.kind === 'pointCloud' && rosPc2.pointCount === 2 && rosPc2.colors, 'ros_pc2 must scan as 2-point colored PointCloud2');
        assert.deepEqual(Array.from(new Uint8Array(rosPc2.colors.rawData).slice(0, 3)), [0xff, 0x22, 0x44]);
        console.log('  PASS: ros_pc2 (sensor_msgs::msg::PointCloud2 XYZ+RGB)');

        const vec1d = byName.get('buf_a');
        assert(vec1d && vec1d.kind === 'plot' && vec1d.plotMode === 'line', 'buf_a must scan as 1D line plot');
        assert.deepEqual(Array.from(new Float64Array(vec1d.yData)), [10, 20, 30, 40]);
        console.log('  PASS: buf_a (std::vector<float> -> 1D line plot)');

        for (const vName of ['sp_vec_f', 'wp_vec_f_live', 'ptr_vec_f']) {
            const vItem = byName.get(vName);
            assert(vItem && vItem.kind === 'plot' && vItem.plotMode === 'line', `${vName} must scan as 1D line plot`);
            assert.deepEqual(Array.from(new Float64Array(vItem.yData)), [10, 20, 30, 40]);
        }
        assert(!byName.has('wp_vec_f_expired'), 'wp_vec_f_expired must NOT be extracted');
        console.log('  PASS: sp_vec_f / wp_vec_f_live / ptr_vec_f unwrapped; wp_vec_f_expired skipped');

        for (const aName of ['c_arr_1d', 'ptr_c_arr', 'sp_c_arr']) {
            const aItem = byName.get(aName);
            assert(aItem && aItem.kind === 'plot' && aItem.plotMode === 'line', `${aName} must scan as 1D line plot`);
            assert.deepEqual(Array.from(new Float64Array(aItem.yData)), [1.5, 2.5, 3.5, 4.5]);
        }
        assert(!byName.has('c_str'), 'c_str (char[8]) must NOT be scanned as plot');
        console.log('  PASS: c_arr_1d / ptr_c_arr / sp_c_arr -> 1D line plot; c_str excluded');

        const qt5VecD = byName.get('qt5_vec_d');
        assert(qt5VecD && qt5VecD.kind === 'plot' && qt5VecD.plotMode === 'line', 'qt5_vec_d must scan as 1D line plot');
        assert.deepEqual(Array.from(new Float64Array(qt5VecD.yData)), [0.5, 1.5, 2.5]);
        console.log('  PASS: qt5_vec_d (Qt5 QVector<double> -> 1D line plot)');

        const qt6ListF = byName.get('qt6_list_f');
        assert(qt6ListF && qt6ListF.kind === 'plot' && qt6ListF.plotMode === 'line', 'qt6_list_f must scan as 1D line plot');
        assert.deepEqual(Array.from(new Float64Array(qt6ListF.yData)), [-2, 0, 4]);
        console.log('  PASS: qt6_list_f (Qt6 QList<float> -> 1D line plot)');

        for (const pName of ['qt_poly', 'sp_poly']) {
            const pItem = byName.get(pName);
            assert(pItem && pItem.kind === 'plot' && pItem.plotMode === 'scatter', `${pName} must scan as 2D scatter plot`);
            assert.deepEqual(Array.from(new Float64Array(pItem.xData)), [0, 10, 20]);
            assert.deepEqual(Array.from(new Float64Array(pItem.yData)), [1, 11, 21]);
        }
        console.log('  PASS: qt_poly / sp_poly (QPolygonF -> 2D scatter plot)');

        const qt5Vec2d = byName.get('qt5_vec2d');
        assert(qt5Vec2d && qt5Vec2d.kind === 'plot' && qt5Vec2d.plotMode === 'scatter', 'qt5_vec2d must scan as 2D scatter plot');
        assert.deepEqual(Array.from(new Float64Array(qt5Vec2d.xData)), [1, 3]);
        assert.deepEqual(Array.from(new Float64Array(qt5Vec2d.yData)), [2, 4]);
        console.log('  PASS: qt5_vec2d (Qt5 QVector<QVector2D> -> 2D scatter plot)');

        const qt6List2d = byName.get('qt6_list2d');
        assert(qt6List2d && qt6List2d.kind === 'plot' && qt6List2d.plotMode === 'scatter', 'qt6_list2d must scan as 2D scatter plot');
        assert.deepEqual(Array.from(new Float64Array(qt6List2d.xData)), [5, 7]);
        assert.deepEqual(Array.from(new Float64Array(qt6List2d.yData)), [6, 8]);
        console.log('  PASS: qt6_list2d (Qt6 QList<QVector2D> -> 2D scatter plot)');

        console.log('\nCI C++ GDB smoke tests: 26 passed, 0 failed');
    } catch (err) {
        try {
            const gdbVersion = execFileSync('gdb', ['--version'], { encoding: 'utf8' }).split(/\r?\n/)[0];
            console.error(`[CI C++ GDB Smoke] ${gdbVersion}`);
        } catch {
            // Ignore if gdb version lookup fails.
        }
        if (transport) {
            console.error(transport.formatDiagnostics());
        }
        throw err;
    } finally {
        if (transport) { await transport.disconnect(); }
        stopDebugSession(sessionId);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error('[CI C++ GDB Smoke] FAILED:', err);
    process.exit(1);
});
