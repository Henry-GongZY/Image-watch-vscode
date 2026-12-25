import type { PointCloudAttribute, PointCloudVisualization } from '../../src/core/visualization';
import { b64ToU8, JET } from './imageRenderer';
import type { PointCloudColorMode, PointCloudViewPreset } from './types';

type NumericArrayView = Uint8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array;

export interface BuiltPointCloudBuffers {
    positions: Float32Array;
    colors: Uint8Array;
    pointCount: number;
    center: [number, number, number];
    radius: number;
    bounds: { min: [number, number, number]; max: [number, number, number] };
    hasColors: boolean;
    hasIntensity: boolean;
    effectiveMode: Exclude<PointCloudColorMode, 'auto'>;
}

export function decodePointCloudAttribute(attr: PointCloudAttribute | undefined): NumericArrayView | null {
    if (!attr) { return null; }
    let bytes: Uint8Array | null = null;
    if (attr.rawData) {
        if (attr.rawData instanceof ArrayBuffer) {
            bytes = new Uint8Array(attr.rawData);
        } else if (ArrayBuffer.isView(attr.rawData)) {
            const view = attr.rawData as ArrayBufferView;
            bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        }
    } else if (attr.base64Data) {
        bytes = b64ToU8(attr.base64Data);
    }
    if (!bytes) { return null; }

    const copyAligned = <T extends NumericArrayView>(
        bpe: number,
        Ctor: new (buffer: ArrayBufferLike, byteOffset: number, length: number) => T
    ): T => {
        const count = Math.floor(bytes!.byteLength / bpe);
        if (bytes!.byteOffset % bpe === 0) {
            return new Ctor(bytes!.buffer, bytes!.byteOffset, count);
        }
        const copy = new Uint8Array(count * bpe);
        copy.set(bytes!.subarray(0, count * bpe));
        return new Ctor(copy.buffer, 0, count);
    };

    switch (attr.dtype) {
        case 'float32': return copyAligned(4, Float32Array);
        case 'float64': return copyAligned(8, Float64Array);
        case 'uint16': return copyAligned(2, Uint16Array);
        case 'int16': return copyAligned(2, Int16Array);
        case 'int32': return copyAligned(4, Int32Array);
        default: return bytes;
    }
}

export function buildPointCloudBuffers(
    item: PointCloudVisualization | null | undefined,
    requestedMode: PointCloudColorMode = 'auto'
): BuiltPointCloudBuffers {
    const posRaw = decodePointCloudAttribute(item?.positions);
    if (!item || !posRaw || posRaw.length < 3) {
        return {
            positions: new Float32Array(0),
            colors: new Uint8Array(0),
            pointCount: 0,
            center: [0, 0, 0],
            radius: 1,
            bounds: { min: [0, 0, 0], max: [0, 0, 0] },
            hasColors: false,
            hasIntensity: false,
            effectiveMode: 'solid'
        };
    }

    const pointCount = Math.floor(posRaw.length / 3);
    const positions = posRaw instanceof Float32Array && posRaw.length === pointCount * 3
        ? posRaw
        : Float32Array.from(posRaw.subarray(0, pointCount * 3));

    const colorRaw = decodePointCloudAttribute(item.colors);
    const intensityRaw = decodePointCloudAttribute(item.intensity);
    const hasColors = Boolean(colorRaw && colorRaw.length >= pointCount * 3);
    const hasIntensity = Boolean(intensityRaw && intensityRaw.length >= pointCount);

    let effectiveMode: Exclude<PointCloudColorMode, 'auto'>;
    if (requestedMode === 'auto') {
        effectiveMode = hasColors ? 'rgb' : (hasIntensity ? 'intensity' : 'height');
    } else if (requestedMode === 'rgb' && !hasColors) {
        effectiveMode = hasIntensity ? 'intensity' : 'height';
    } else if (requestedMode === 'intensity' && !hasIntensity) {
        effectiveMode = hasColors ? 'rgb' : 'height';
    } else {
        effectiveMode = requestedMode;
    }

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let found = false;
    for (let i = 0; i < pointCount; i++) {
        const x = positions[i * 3];
        const y = positions[i * 3 + 1];
        const z = positions[i * 3 + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { continue; }
        found = true;
        if (x < minX) { minX = x; }
        if (y < minY) { minY = y; }
        if (z < minZ) { minZ = z; }
        if (x > maxX) { maxX = x; }
        if (y > maxY) { maxY = y; }
        if (z > maxZ) { maxZ = z; }
    }
    if (!found) {
        minX = minY = minZ = 0;
        maxX = maxY = maxZ = 0;
    }

    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const spanZ = maxZ - minZ;
    const radius = Math.max(1e-4, Math.hypot(spanX, spanY, spanZ) * 0.5);

    const colors = new Uint8Array(pointCount * 3);
    if (effectiveMode === 'rgb' && hasColors && colorRaw) {
        const isFloatColor = item.colors?.dtype === 'float32' || item.colors?.dtype === 'float64';
        for (let i = 0; i < pointCount * 3; i++) {
            const v = colorRaw[i];
            colors[i] = isFloatColor && v >= 0 && v <= 1
                ? Math.max(0, Math.min(255, Math.round(v * 255)))
                : Math.max(0, Math.min(255, Math.round(v)));
        }
    } else if (effectiveMode === 'intensity' && hasIntensity && intensityRaw) {
        let minI = Infinity;
        let maxI = -Infinity;
        for (let i = 0; i < pointCount; i++) {
            const v = intensityRaw[i];
            if (!Number.isFinite(v)) { continue; }
            if (v < minI) { minI = v; }
            if (v > maxI) { maxI = v; }
        }
        const spanI = maxI > minI ? (maxI - minI) : 1;
        for (let i = 0; i < pointCount; i++) {
            const v = intensityRaw[i];
            const t = Number.isFinite(v) ? Math.max(0, Math.min(1, (v - minI) / spanI)) : 0;
            const idx = Math.round(t * 255) * 3;
            colors[i * 3] = JET[idx];
            colors[i * 3 + 1] = JET[idx + 1];
            colors[i * 3 + 2] = JET[idx + 2];
        }
    } else if (effectiveMode === 'height') {
        const useY = spanZ <= 1e-6 && spanY > 1e-6;
        const axisMin = useY ? minY : minZ;
        const axisSpan = useY ? spanY : (spanZ > 1e-6 ? spanZ : 1);
        const axisOffset = useY ? 1 : 2;
        for (let i = 0; i < pointCount; i++) {
            const v = positions[i * 3 + axisOffset];
            const t = Number.isFinite(v) ? Math.max(0, Math.min(1, (v - axisMin) / axisSpan)) : 0;
            const idx = Math.round(t * 255) * 3;
            colors[i * 3] = JET[idx];
            colors[i * 3 + 1] = JET[idx + 1];
            colors[i * 3 + 2] = JET[idx + 2];
        }
    } else {
        for (let i = 0; i < pointCount; i++) {
            colors[i * 3] = 96;
            colors[i * 3 + 1] = 190;
            colors[i * 3 + 2] = 255;
        }
    }

    return {
        positions,
        colors,
        pointCount,
        center: [cx, cy, cz],
        radius,
        bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
        hasColors,
        hasIntensity,
        effectiveMode
    };
}

export function drawPointCloudThumbnail(canvas: HTMLCanvasElement, item: PointCloudVisualization): void {
    const tw = 64;
    const th = 48;
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }
    ctx.fillStyle = '#14181f';
    ctx.fillRect(0, 0, tw, th);

    const built = buildPointCloudBuffers(item, 'auto');
    if (built.pointCount > 0) {
        const step = Math.max(1, Math.ceil(built.pointCount / 4000));
        const [cx, cy, cz] = built.center;
        const invR = 1 / built.radius;
        const yaw = 0.7;
        const pitch = 0.55;
        const cyaw = Math.cos(yaw);
        const syaw = Math.sin(yaw);
        const cp = Math.cos(pitch);
        const sp = Math.sin(pitch);
        const scale = Math.min(tw, th) * 0.42;
        for (let i = 0; i < built.pointCount; i += step) {
            const px = (built.positions[i * 3] - cx) * invR;
            const py = (built.positions[i * 3 + 1] - cy) * invR;
            const pz = (built.positions[i * 3 + 2] - cz) * invR;
            if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) { continue; }
            const rx = cyaw * px - syaw * py;
            const ry = syaw * px + cyaw * py;
            const sy = cp * pz - sp * ry;
            const sx = tw * 0.5 + rx * scale;
            const ty = th * 0.5 - sy * scale;
            ctx.fillStyle = `rgb(${built.colors[i * 3]},${built.colors[i * 3 + 1]},${built.colors[i * 3 + 2]})`;
            ctx.fillRect(sx, ty, 1.5, 1.5);
        }
    }

    ctx.fillStyle = 'rgba(0,0,0,0.65)';
    ctx.fillRect(tw - 19, 2, 17, 11);
    ctx.fillStyle = '#7cd4ff';
    ctx.font = 'bold 8px sans-serif';
    ctx.fillText('3D', tw - 16, 10);
}

export interface PickedPointInfo {
    index: number;
    world: [number, number, number];
    normalized: [number, number, number];
    color: [number, number, number];
    intensity?: number;
}

export function projectNormalizedPoint(
    mvp: Float32Array,
    nx: number,
    ny: number,
    nz: number,
    w: number,
    h: number,
    ortho = false
): [number, number] | null {
    const cw = mvp[3] * nx + mvp[7] * ny + mvp[11] * nz + mvp[15];
    if (!ortho && cw <= 0.01) { return null; }
    if (ortho && Math.abs(cw) < 1e-6) { return null; }
    const x = (mvp[0] * nx + mvp[4] * ny + mvp[8] * nz + mvp[12]) / cw;
    const y = (mvp[1] * nx + mvp[5] * ny + mvp[9] * nz + mvp[13]) / cw;
    return [(x * 0.5 + 0.5) * w, (0.5 - y * 0.5) * h];
}

export function pickClosestPoint(
    built: BuiltPointCloudBuffers | null | undefined,
    mvp: Float32Array,
    w: number,
    h: number,
    screenX: number,
    screenY: number,
    maxRadiusPx = 14,
    ortho = false,
    intensityRaw?: NumericArrayView | null
): PickedPointInfo | null {
    if (!built || built.pointCount === 0) { return null; }
    const [cx, cy, cz] = built.center;
    const invR = 1 / built.radius;
    const maxDistSq = maxRadiusPx * maxRadiusPx;
    let bestIdx = -1;
    let bestDistSq = maxDistSq;
    let bestNorm: [number, number, number] = [0, 0, 0];

    for (let i = 0; i < built.pointCount; i++) {
        const wx = built.positions[i * 3];
        const wy = built.positions[i * 3 + 1];
        const wz = built.positions[i * 3 + 2];
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) { continue; }
        const nx = (wx - cx) * invR;
        const ny = (wy - cy) * invR;
        const nz = (wz - cz) * invR;
        const pt = projectNormalizedPoint(mvp, nx, ny, nz, w, h, ortho);
        if (!pt) { continue; }
        const dx = pt[0] - screenX;
        const dy = pt[1] - screenY;
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
            bestDistSq = dSq;
            bestIdx = i;
            bestNorm = [nx, ny, nz];
        }
    }

    if (bestIdx < 0) { return null; }
    return {
        index: bestIdx,
        world: [
            built.positions[bestIdx * 3],
            built.positions[bestIdx * 3 + 1],
            built.positions[bestIdx * 3 + 2]
        ],
        normalized: bestNorm,
        color: [
            built.colors[bestIdx * 3],
            built.colors[bestIdx * 3 + 1],
            built.colors[bestIdx * 3 + 2]
        ],
        intensity: intensityRaw && bestIdx < intensityRaw.length ? intensityRaw[bestIdx] : undefined
    };
}

export interface PointCloudRendererOptions {
    pane: HTMLElement;
    canvas: HTMLCanvasElement;
    overlayCanvas?: HTMLCanvasElement | null;
    controls?: HTMLElement | null;
    pixelBar?: HTMLElement | null;
    colorSelect?: HTMLSelectElement | null;
    sizeInput?: HTMLInputElement | null;
    resetBtn?: HTMLElement | null;
}

export function createPointCloudRenderer(options: PointCloudRendererOptions) {
    const { pane, canvas, overlayCanvas, controls, pixelBar, colorSelect, sizeInput, resetBtn } = options;

    let activeItem: PointCloudVisualization | null = null;
    let built: BuiltPointCloudBuffers | null = null;
    let intensityRaw: NumericArrayView | null = null;
    let colorMode: PointCloudColorMode = 'auto';
    let pointSize = 2.5;
    let showBounds = false;
    let showGrid = true;
    let ortho = false;
    let rulerMode = false;
    let pickedPoint: PickedPointInfo | null = null;
    let rulerPoints: PickedPointInfo[] = [];
    let lastMvp: Float32Array | null = null;
    const camera = { yaw: 0.78, pitch: 0.5, distance: 3.0, panX: 0, panY: 0 };
    const drag = { active: false, pan: false, startX: 0, startY: 0, lx: 0, ly: 0, moved: false };

    let gl: WebGLRenderingContext | null = null;
    let program: WebGLProgram | null = null;
    let posBuffer: WebGLBuffer | null = null;
    let colBuffer: WebGLBuffer | null = null;
    let axisPosBuffer: WebGLBuffer | null = null;
    let axisColBuffer: WebGLBuffer | null = null;
    let bboxPosBuffer: WebGLBuffer | null = null;
    let bboxColBuffer: WebGLBuffer | null = null;
    let gridPosBuffer: WebGLBuffer | null = null;
    let gridColBuffer: WebGLBuffer | null = null;
    let locPos = -1;
    let locCol = -1;
    let locMvp: WebGLUniformLocation | null = null;
    let locPointSize: WebGLUniformLocation | null = null;
    let hasWebGL = false;

    function compileShader(context: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
        const shader = context.createShader(type);
        if (!shader) { return null; }
        context.shaderSource(shader, source);
        context.compileShader(shader);
        if (!context.getShaderParameter(shader, context.COMPILE_STATUS)) {
            context.deleteShader(shader);
            return null;
        }
        return shader;
    }

    function initWebGL(context: WebGLRenderingContext): boolean {
        const vsSource =
            'attribute vec3 a_pos;' +
            'attribute vec3 a_col;' +
            'uniform mat4 u_mvp;' +
            'uniform float u_pointSize;' +
            'varying vec3 v_col;' +
            'void main() {' +
            '  gl_Position = u_mvp * vec4(a_pos, 1.0);' +
            '  gl_PointSize = u_pointSize;' +
            '  v_col = a_col;' +
            '}';
        const fsSource =
            'precision mediump float;' +
            'varying vec3 v_col;' +
            'void main() {' +
            '  vec2 d = gl_PointCoord - vec2(0.5);' +
            '  if (dot(d, d) > 0.25) discard;' +
            '  gl_FragColor = vec4(v_col, 1.0);' +
            '}';
        const vs = compileShader(context, context.VERTEX_SHADER, vsSource);
        const fs = compileShader(context, context.FRAGMENT_SHADER, fsSource);
        if (!vs || !fs) { return false; }
        const prog = context.createProgram();
        if (!prog) { return false; }
        context.attachShader(prog, vs);
        context.attachShader(prog, fs);
        context.linkProgram(prog);
        if (!context.getProgramParameter(prog, context.LINK_STATUS)) { return false; }
        program = prog;
        locPos = context.getAttribLocation(prog, 'a_pos');
        locCol = context.getAttribLocation(prog, 'a_col');
        locMvp = context.getUniformLocation(prog, 'u_mvp');
        locPointSize = context.getUniformLocation(prog, 'u_pointSize');
        posBuffer = context.createBuffer();
        colBuffer = context.createBuffer();
        axisPosBuffer = context.createBuffer();
        axisColBuffer = context.createBuffer();
        bboxPosBuffer = context.createBuffer();
        bboxColBuffer = context.createBuffer();
        gridPosBuffer = context.createBuffer();
        gridColBuffer = context.createBuffer();
        context.bindBuffer(context.ARRAY_BUFFER, axisPosBuffer);
        context.bufferData(context.ARRAY_BUFFER, new Float32Array([
            0, 0, 0, 0.45, 0, 0,
            0, 0, 0, 0, 0.45, 0,
            0, 0, 0, 0, 0, 0.45
        ]), context.STATIC_DRAW);
        context.bindBuffer(context.ARRAY_BUFFER, axisColBuffer);
        context.bufferData(context.ARRAY_BUFFER, new Float32Array([
            1, 0.25, 0.25, 1, 0.25, 0.25,
            0.25, 0.9, 0.35, 0.25, 0.9, 0.35,
            0.3, 0.6, 1, 0.3, 0.6, 1
        ]), context.STATIC_DRAW);
        const bboxColors = new Float32Array(24 * 3);
        for (let i = 0; i < 24; i++) {
            bboxColors[i * 3] = 0.85;
            bboxColors[i * 3 + 1] = 0.85;
            bboxColors[i * 3 + 2] = 0.35;
        }
        context.bindBuffer(context.ARRAY_BUFFER, bboxColBuffer);
        context.bufferData(context.ARRAY_BUFFER, bboxColors, context.STATIC_DRAW);
        const gridVerts = 22 * 2;
        const gridColors = new Float32Array(gridVerts * 3);
        for (let i = 0; i < gridVerts; i++) {
            gridColors[i * 3] = 0.26;
            gridColors[i * 3 + 1] = 0.30;
            gridColors[i * 3 + 2] = 0.36;
        }
        context.bindBuffer(context.ARRAY_BUFFER, gridColBuffer);
        context.bufferData(context.ARRAY_BUFFER, gridColors, context.STATIC_DRAW);
        return true;
    }

    try {
        const candidate = canvas.getContext('webgl', { antialias: true }) as unknown as Partial<WebGLRenderingContext> | null;
        if (candidate && typeof candidate.createShader === 'function' && typeof candidate.drawArrays === 'function') {
            gl = candidate as WebGLRenderingContext;
            hasWebGL = initWebGL(gl);
        }
    } catch {
        hasWebGL = false;
    }

    function normalizedPositions(data: BuiltPointCloudBuffers): Float32Array {
        const out = new Float32Array(data.pointCount * 3);
        const [cx, cy, cz] = data.center;
        const invR = 1 / data.radius;
        for (let i = 0; i < data.pointCount; i++) {
            out[i * 3] = (data.positions[i * 3] - cx) * invR;
            out[i * 3 + 1] = (data.positions[i * 3 + 1] - cy) * invR;
            out[i * 3 + 2] = (data.positions[i * 3 + 2] - cz) * invR;
        }
        return out;
    }

    function normalizedColors(data: BuiltPointCloudBuffers): Float32Array {
        const out = new Float32Array(data.pointCount * 3);
        for (let i = 0; i < data.pointCount * 3; i++) {
            out[i] = data.colors[i] / 255;
        }
        return out;
    }

    function uploadBuffers(): void {
        if (!hasWebGL || !gl || !built) { return; }
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, normalizedPositions(built), gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, colBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, normalizedColors(built), gl.STATIC_DRAW);
    }

    function computeViewProj(aspect: number): Float32Array {
        const cp = Math.cos(camera.pitch);
        const sp = Math.sin(camera.pitch);
        const cy = Math.cos(camera.yaw);
        const sy = Math.sin(camera.yaw);
        const eyeX = camera.distance * cp * cy + camera.panX;
        const eyeY = camera.distance * cp * sy + camera.panY;
        const eyeZ = camera.distance * sp;

        let fx = camera.panX - eyeX;
        let fy = camera.panY - eyeY;
        let fz = -eyeZ;
        const fLen = Math.hypot(fx, fy, fz) || 1;
        fx /= fLen;
        fy /= fLen;
        fz /= fLen;

        let ux = 0;
        let uy = 0;
        let uz = 1;
        let rx = fy * uz - fz * uy;
        let ry = fz * ux - fx * uz;
        let rz = fx * uy - fy * ux;
        const rLen = Math.hypot(rx, ry, rz) || 1;
        rx /= rLen;
        ry /= rLen;
        rz /= rLen;
        ux = ry * fz - rz * fy;
        uy = rz * fx - rx * fz;
        uz = rx * fy - ry * fx;

        const view = [
            rx, ux, -fx, 0,
            ry, uy, -fy, 0,
            rz, uz, -fz, 0,
            -(rx * eyeX + ry * eyeY + rz * eyeZ),
            -(ux * eyeX + uy * eyeY + uz * eyeZ),
            fx * eyeX + fy * eyeY + fz * eyeZ,
            1
        ];
        const safeAspect = Math.max(0.1, aspect);
        const near = 0.05;
        const far = 200;
        let proj: number[];
        if (ortho) {
            const halfH = Math.max(0.05, camera.distance * Math.tan((45 * Math.PI) / 360));
            const halfW = halfH * safeAspect;
            const oNear = -100;
            const oFar = 200;
            const invRange = 1 / (oNear - oFar);
            proj = [
                1 / halfW, 0, 0, 0,
                0, 1 / halfH, 0, 0,
                0, 0, 2 * invRange, 0,
                0, 0, (oFar + oNear) * invRange, 1
            ];
        } else {
            const f = 1 / Math.tan((45 * Math.PI) / 360);
            const nf = 1 / (near - far);
            proj = [
                f / safeAspect, 0, 0, 0,
                0, f, 0, 0,
                0, 0, (far + near) * nf, -1,
                0, 0, 2 * far * near * nf, 0
            ];
        }
        const mvp = new Float32Array(16);
        for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
                mvp[c * 4 + r] =
                    proj[0 * 4 + r] * view[c * 4 + 0] +
                    proj[1 * 4 + r] * view[c * 4 + 1] +
                    proj[2 * 4 + r] * view[c * 4 + 2] +
                    proj[3 * 4 + r] * view[c * 4 + 3];
            }
        }
        return mvp;
    }

    function computeGridSegments(): Float32Array {
        const z = built && built.pointCount > 0 ? (built.bounds.min[2] - built.center[2]) / built.radius : 0;
        const half = 1.0;
        const divisions = 10;
        const lines: number[] = [];
        for (let i = 0; i <= divisions; i++) {
            const t = -half + (i / divisions) * (half * 2);
            lines.push(-half, t, z, half, t, z);
            lines.push(t, -half, z, t, half, z);
        }
        return new Float32Array(lines);
    }

    function computeBboxSegments(): Float32Array {
        if (!built) { return new Float32Array(0); }
        const [cx, cy, cz] = built.center;
        const invR = 1 / built.radius;
        const minX = (built.bounds.min[0] - cx) * invR;
        const minY = (built.bounds.min[1] - cy) * invR;
        const minZ = (built.bounds.min[2] - cz) * invR;
        const maxX = (built.bounds.max[0] - cx) * invR;
        const maxY = (built.bounds.max[1] - cy) * invR;
        const maxZ = (built.bounds.max[2] - cz) * invR;
        const corners = [
            [minX, minY, minZ], [maxX, minY, minZ], [maxX, maxY, minZ], [minX, maxY, minZ],
            [minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ]
        ];
        const edges = [
            [0, 1], [1, 2], [2, 3], [3, 0],
            [4, 5], [5, 6], [6, 7], [7, 4],
            [0, 4], [1, 5], [2, 6], [3, 7]
        ];
        const out = new Float32Array(edges.length * 6);
        for (let i = 0; i < edges.length; i++) {
            const a = corners[edges[i][0]];
            const b = corners[edges[i][1]];
            out[i * 6] = a[0]; out[i * 6 + 1] = a[1]; out[i * 6 + 2] = a[2];
            out[i * 6 + 3] = b[0]; out[i * 6 + 4] = b[1]; out[i * 6 + 5] = b[2];
        }
        return out;
    }

    function fmt(v: number): string {
        if (!Number.isFinite(v)) { return '0'; }
        return Math.abs(v) >= 100 ? v.toFixed(0) : (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
    }

    function updateStatusBar(): void {
        if (!pixelBar || !activeItem || !built) { return; }
        if (rulerMode && rulerPoints.length === 2) {
            const a = rulerPoints[0].world;
            const b = rulerPoints[1].world;
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const dz = b[2] - a[2];
            const d = Math.hypot(dx, dy, dz);
            pixelBar.textContent = `3D Ruler: d=${fmt(d)}  (dx=${fmt(dx)}, dy=${fmt(dy)}, dz=${fmt(dz)})  |  A(${fmt(a[0])},${fmt(a[1])},${fmt(a[2])}) -> B(${fmt(b[0])},${fmt(b[1])},${fmt(b[2])})`;
            return;
        }
        if (pickedPoint) {
            const p = pickedPoint.world;
            const c = pickedPoint.color;
            const extra = pickedPoint.intensity !== undefined ? `  I=${fmt(pickedPoint.intensity)}` : `  RGB(${c[0]},${c[1]},${c[2]})`;
            const hint = rulerMode ? '  |  Click 2nd point to measure distance' : '';
            pixelBar.textContent = `Point #${pickedPoint.index}: (${fmt(p[0])}, ${fmt(p[1])}, ${fmt(p[2])})${extra}${hint}`;
            return;
        }
        const total = activeItem.totalPointCount && activeItem.totalPointCount > activeItem.pointCount
            ? `${activeItem.pointCount.toLocaleString()} / ${activeItem.totalPointCount.toLocaleString()}`
            : activeItem.pointCount.toLocaleString();
        const b = built.bounds;
        const boundsTxt = `X[${fmt(b.min[0])},${fmt(b.max[0])}] Y[${fmt(b.min[1])},${fmt(b.max[1])}] Z[${fmt(b.min[2])},${fmt(b.max[2])}]`;
        const projLabel = ortho ? 'ORTHO' : 'PERSP';
        const modeHint = rulerMode ? '3D Ruler: Click point A' : 'Click: Pick  Drag: Orbit  Wheel: Zoom';
        pixelBar.textContent = `${total} pts  |  ${boundsTxt}  |  ${built.effectiveMode.toUpperCase()}  |  ${projLabel}  |  ${modeHint}`;
    }

    function drawHud(ctx: CanvasRenderingContext2D, mvp: Float32Array, w: number, h: number): void {
        const axes: ReadonlyArray<readonly [number, number, number, string, string]> = [
            [0.52, 0, 0, '#ff6b6b', 'X'],
            [0, 0.52, 0, '#4ade80', 'Y'],
            [0, 0, 0.52, '#60a5fa', 'Z']
        ];
        ctx.font = 'bold 11px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const [ax, ay, az, color, label] of axes) {
            const pt = projectNormalizedPoint(mvp, ax, ay, az, w, h, ortho);
            if (!pt) { continue; }
            ctx.fillStyle = color;
            ctx.fillText(label, pt[0], pt[1]);
        }

        if (pickedPoint) {
            const pt = projectNormalizedPoint(mvp, pickedPoint.normalized[0], pickedPoint.normalized[1], pickedPoint.normalized[2], w, h, ortho);
            if (pt) {
                ctx.strokeStyle = '#50dcff';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.arc(pt[0], pt[1], 6, 0, Math.PI * 2);
                ctx.stroke();
            }
        }

        if (rulerPoints.length >= 1) {
            const pA = projectNormalizedPoint(mvp, rulerPoints[0].normalized[0], rulerPoints[0].normalized[1], rulerPoints[0].normalized[2], w, h, ortho);
            if (pA) {
                ctx.fillStyle = '#ffd166';
                ctx.beginPath();
                ctx.arc(pA[0], pA[1], 4.5, 0, Math.PI * 2);
                ctx.fill();
            }
            if (rulerPoints.length === 2) {
                const pB = projectNormalizedPoint(mvp, rulerPoints[1].normalized[0], rulerPoints[1].normalized[1], rulerPoints[1].normalized[2], w, h, ortho);
                if (pA && pB) {
                    ctx.strokeStyle = '#ffd166';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(pA[0], pA[1]);
                    ctx.lineTo(pB[0], pB[1]);
                    ctx.stroke();
                    ctx.fillStyle = '#ffd166';
                    ctx.beginPath();
                    ctx.arc(pB[0], pB[1], 4.5, 0, Math.PI * 2);
                    ctx.fill();

                    const a = rulerPoints[0].world;
                    const b = rulerPoints[1].world;
                    const dist = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
                    const label = `d=${fmt(dist)}`;
                    const mx = (pA[0] + pB[0]) * 0.5;
                    const my = (pA[1] + pB[1]) * 0.5;
                    const padW = label.length * 7 + 10;
                    ctx.fillStyle = 'rgba(12,16,24,0.86)';
                    ctx.fillRect(mx - padW * 0.5, my - 9, padW, 18);
                    ctx.fillStyle = '#ffd166';
                    ctx.font = 'bold 11px monospace';
                    ctx.fillText(label, mx, my);
                }
            }
        }
    }

    function renderOverlay(mvp: Float32Array, w: number, h: number): void {
        if (!overlayCanvas) { return; }
        const ctx = overlayCanvas.getContext('2d');
        if (!ctx) { return; }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, w, h);
        drawHud(ctx, mvp, w, h);
    }

    function render2DFallback(mvp: Float32Array, w: number, h: number): void {
        const ctx = canvas.getContext('2d');
        if (!ctx) { return; }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#14181f';
        ctx.fillRect(0, 0, w, h);

        if (showGrid) {
            const grid = computeGridSegments();
            ctx.strokeStyle = 'rgba(90,105,125,0.45)';
            ctx.lineWidth = 1;
            for (let i = 0; i < grid.length; i += 6) {
                const p0 = projectNormalizedPoint(mvp, grid[i], grid[i + 1], grid[i + 2], w, h, ortho);
                const p1 = projectNormalizedPoint(mvp, grid[i + 3], grid[i + 4], grid[i + 5], w, h, ortho);
                if (!p0 || !p1) { continue; }
                ctx.beginPath();
                ctx.moveTo(p0[0], p0[1]);
                ctx.lineTo(p1[0], p1[1]);
                ctx.stroke();
            }
        }

        const origin = projectNormalizedPoint(mvp, 0, 0, 0, w, h, ortho);
        if (origin) {
            ctx.lineWidth = 1.5;
            const axes: ReadonlyArray<readonly [number, number, number, string]> = [
                [0.45, 0, 0, '#ff4d4d'],
                [0, 0.45, 0, '#4ade80'],
                [0, 0, 0.45, '#60a5fa']
            ];
            for (const [ax, ay, az, stroke] of axes) {
                const end = projectNormalizedPoint(mvp, ax, ay, az, w, h, ortho);
                if (!end) { continue; }
                ctx.strokeStyle = stroke;
                ctx.beginPath();
                ctx.moveTo(origin[0], origin[1]);
                ctx.lineTo(end[0], end[1]);
                ctx.stroke();
            }
        }

        if (showBounds && built && built.pointCount > 0) {
            const segs = computeBboxSegments();
            ctx.strokeStyle = 'rgba(220,220,90,0.75)';
            ctx.lineWidth = 1;
            for (let i = 0; i < segs.length; i += 6) {
                const p0 = projectNormalizedPoint(mvp, segs[i], segs[i + 1], segs[i + 2], w, h, ortho);
                const p1 = projectNormalizedPoint(mvp, segs[i + 3], segs[i + 4], segs[i + 5], w, h, ortho);
                if (!p0 || !p1) { continue; }
                ctx.beginPath();
                ctx.moveTo(p0[0], p0[1]);
                ctx.lineTo(p1[0], p1[1]);
                ctx.stroke();
            }
        }

        if (built && built.pointCount > 0) {
            const step = Math.max(1, Math.ceil(built.pointCount / 60000));
            const [cx, cy, cz] = built.center;
            const invR = 1 / built.radius;
            const ps = Math.max(1, pointSize);
            for (let i = 0; i < built.pointCount; i += step) {
                const x = (built.positions[i * 3] - cx) * invR;
                const y = (built.positions[i * 3 + 1] - cy) * invR;
                const z = (built.positions[i * 3 + 2] - cz) * invR;
                if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { continue; }
                const pt = projectNormalizedPoint(mvp, x, y, z, w, h, ortho);
                if (!pt || pt[0] < -ps || pt[0] > w + ps || pt[1] < -ps || pt[1] > h + ps) { continue; }
                ctx.fillStyle = `rgb(${built.colors[i * 3]},${built.colors[i * 3 + 1]},${built.colors[i * 3 + 2]})`;
                ctx.fillRect(pt[0] - ps * 0.5, pt[1] - ps * 0.5, ps, ps);
            }
        }
        if (!overlayCanvas) {
            drawHud(ctx, mvp, w, h);
        }
    }

    function render(): void {
        if (!activeItem || !built) { return; }
        const w = Math.max(1, canvas.width);
        const h = Math.max(1, canvas.height);
        const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
        const mvp = computeViewProj(w / h);
        lastMvp = mvp;
        if (hasWebGL && gl && program) {
            gl.clearColor(0.078, 0.094, 0.122, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            gl.enable(gl.DEPTH_TEST);
            gl.useProgram(program);
            gl.uniformMatrix4fv(locMvp, false, mvp);
            gl.uniform1f(locPointSize, Math.max(1, pointSize * dpr));

            if (showGrid) {
                const gridSegs = computeGridSegments();
                gl.bindBuffer(gl.ARRAY_BUFFER, gridPosBuffer);
                gl.bufferData(gl.ARRAY_BUFFER, gridSegs, gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(locPos);
                gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, gridColBuffer);
                gl.enableVertexAttribArray(locCol);
                gl.vertexAttribPointer(locCol, 3, gl.FLOAT, false, 0, 0);
                gl.drawArrays(gl.LINES, 0, gridSegs.length / 3);
            }

            gl.bindBuffer(gl.ARRAY_BUFFER, axisPosBuffer);
            gl.enableVertexAttribArray(locPos);
            gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
            gl.bindBuffer(gl.ARRAY_BUFFER, axisColBuffer);
            gl.enableVertexAttribArray(locCol);
            gl.vertexAttribPointer(locCol, 3, gl.FLOAT, false, 0, 0);
            gl.drawArrays(gl.LINES, 0, 6);

            if (showBounds && built.pointCount > 0) {
                gl.bindBuffer(gl.ARRAY_BUFFER, bboxPosBuffer);
                gl.bufferData(gl.ARRAY_BUFFER, computeBboxSegments(), gl.DYNAMIC_DRAW);
                gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, bboxColBuffer);
                gl.vertexAttribPointer(locCol, 3, gl.FLOAT, false, 0, 0);
                gl.drawArrays(gl.LINES, 0, 24);
            }

            if (built.pointCount > 0) {
                gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
                gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, colBuffer);
                gl.vertexAttribPointer(locCol, 3, gl.FLOAT, false, 0, 0);
                gl.drawArrays(gl.POINTS, 0, built.pointCount);
            }
        } else {
            render2DFallback(mvp, w, h);
        }
        renderOverlay(mvp, w, h);
    }

    function resize(): void {
        if (!activeItem) { return; }
        const w = Math.max(1, pane.clientWidth || 640);
        const h = Math.max(1, pane.clientHeight || 480);
        const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
        if (overlayCanvas) {
            overlayCanvas.width = canvas.width;
            overlayCanvas.height = canvas.height;
            overlayCanvas.style.width = `${w}px`;
            overlayCanvas.style.height = `${h}px`;
        }
        if (hasWebGL && gl) {
            gl.viewport(0, 0, canvas.width, canvas.height);
        }
        render();
    }

    function resetCamera(): void {
        camera.yaw = 0.78;
        camera.pitch = 0.5;
        camera.distance = 3.0;
        camera.panX = 0;
        camera.panY = 0;
        render();
    }

    function setViewPreset(preset: PointCloudViewPreset): void {
        camera.distance = 3.0;
        camera.panX = 0;
        camera.panY = 0;
        if (preset === 'xy') {
            camera.yaw = 0;
            camera.pitch = 1.5;
        } else if (preset === 'xz') {
            camera.yaw = -Math.PI * 0.5;
            camera.pitch = 0;
        } else if (preset === 'yz') {
            camera.yaw = 0;
            camera.pitch = 0;
        } else {
            camera.yaw = 0.78;
            camera.pitch = 0.5;
        }
        render();
    }

    function setShowBounds(show: boolean): void {
        showBounds = Boolean(show);
        render();
    }

    function setShowGrid(show: boolean): void {
        showGrid = Boolean(show);
        render();
    }

    function setOrtho(enabled: boolean): void {
        ortho = Boolean(enabled);
        render();
        updateStatusBar();
    }

    function setRulerMode(enabled: boolean): void {
        rulerMode = Boolean(enabled);
        if (!rulerMode) {
            rulerPoints = [];
        }
        render();
        updateStatusBar();
    }

    function clearMeasurements(): void {
        pickedPoint = null;
        rulerPoints = [];
        render();
        updateStatusBar();
    }

    function setPointCloud(item: PointCloudVisualization): void {
        const isSameIdentity = activeItem && activeItem.id === item.id;
        activeItem = item;
        built = buildPointCloudBuffers(item, colorMode);
        intensityRaw = decodePointCloudAttribute(item.intensity);
        if (!isSameIdentity) {
            pickedPoint = null;
            rulerPoints = [];
            resetCamera();
        }
        if (colorSelect) { colorSelect.value = colorMode; }
        uploadBuffers();
        resize();
        updateStatusBar();
        if (controls) {
            controls.style.display = 'flex';
            controls.hidden = false;
        }
        if (overlayCanvas) {
            overlayCanvas.style.display = 'block';
            overlayCanvas.hidden = false;
        }
    }

    function clear(): void {
        activeItem = null;
        built = null;
        intensityRaw = null;
        pickedPoint = null;
        rulerPoints = [];
        lastMvp = null;
        if (controls) { controls.style.display = 'none'; }
        if (overlayCanvas) {
            overlayCanvas.style.display = 'none';
            overlayCanvas.hidden = true;
        }
        if (hasWebGL && gl && posBuffer && colBuffer) {
            gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(0), gl.STATIC_DRAW);
            gl.bindBuffer(gl.ARRAY_BUFFER, colBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(0), gl.STATIC_DRAW);
        }
    }

    function handlePickAtClient(clientX: number, clientY: number): void {
        if (!activeItem || !built || !lastMvp) { return; }
        const rect = canvas.getBoundingClientRect();
        const scaleX = canvas.width / Math.max(1, rect.width);
        const scaleY = canvas.height / Math.max(1, rect.height);
        const sx = (clientX - rect.left) * scaleX;
        const sy = (clientY - rect.top) * scaleY;
        const hit = pickClosestPoint(built, lastMvp, canvas.width, canvas.height, sx, sy, 18 * Math.max(1, scaleX), ortho, intensityRaw);
        pickedPoint = hit;
        if (rulerMode && hit) {
            if (rulerPoints.length >= 2) {
                rulerPoints = [hit];
            } else {
                rulerPoints.push(hit);
            }
        }
        render();
        updateStatusBar();
    }

    canvas.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
    });
    canvas.addEventListener('mousedown', e => {
        if (!activeItem) { return; }
        e.preventDefault();
        e.stopPropagation();
        drag.active = true;
        drag.pan = e.button === 2 || e.shiftKey;
        drag.startX = e.clientX;
        drag.startY = e.clientY;
        drag.lx = e.clientX;
        drag.ly = e.clientY;
        drag.moved = false;
    });
    window.addEventListener('mousemove', e => {
        if (!drag.active || !activeItem) { return; }
        const dx = e.clientX - drag.lx;
        const dy = e.clientY - drag.ly;
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) >= 4) {
            drag.moved = true;
        }
        drag.lx = e.clientX;
        drag.ly = e.clientY;
        if (drag.pan) {
            const panScale = camera.distance * 0.002;
            camera.panX -= dx * panScale * Math.sin(camera.yaw);
            camera.panY += dx * panScale * Math.cos(camera.yaw);
            camera.panX += dy * panScale * Math.cos(camera.yaw) * 0.5;
            camera.panY += dy * panScale * Math.sin(camera.yaw) * 0.5;
        } else {
            camera.yaw -= dx * 0.008;
            camera.pitch = Math.max(-1.52, Math.min(1.52, camera.pitch + dy * 0.008));
        }
        render();
    });
    window.addEventListener('mouseup', e => {
        if (drag.active && !drag.moved && e.button === 0 && activeItem) {
            handlePickAtClient(e.clientX, e.clientY);
        }
        drag.active = false;
    });
    canvas.addEventListener('wheel', e => {
        if (!activeItem) { return; }
        e.preventDefault();
        e.stopPropagation();
        const factor = e.deltaY > 0 ? 1.12 : 0.89;
        camera.distance = Math.max(0.15, Math.min(50, camera.distance * factor));
        render();
    }, { passive: false });
    canvas.addEventListener('dblclick', e => {
        if (!activeItem) { return; }
        e.stopPropagation();
        resetCamera();
    });
    colorSelect?.addEventListener('change', () => {
        colorMode = (colorSelect.value || 'auto') as PointCloudColorMode;
        if (!activeItem) { return; }
        built = buildPointCloudBuffers(activeItem, colorMode);
        uploadBuffers();
        render();
        updateStatusBar();
    });
    sizeInput?.addEventListener('input', () => {
        const next = Number(sizeInput.value);
        if (Number.isFinite(next) && next > 0) {
            pointSize = next;
            render();
        }
    });
    resetBtn?.addEventListener('click', () => resetCamera());

    return {
        setPointCloud,
        clear,
        resize,
        setViewPreset,
        setShowBounds,
        getShowBounds: () => showBounds,
        setShowGrid,
        getShowGrid: () => showGrid,
        setOrtho,
        getOrtho: () => ortho,
        setRulerMode,
        getRulerMode: () => rulerMode,
        getPickedPoint: () => pickedPoint,
        getRulerPoints: () => [...rulerPoints],
        clearMeasurements,
        isActive: () => Boolean(activeItem),
        getCameraState: () => ({ ...camera })
    };
}
