import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS, parsePointCloudWatchExpression } from '../../core/pointCloud';
import { isValidBase64ByteLength } from '../../core/imageLayout';
import { PointCloudVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { parseDebuggerJson, unwrapDebuggerString } from './pythonResult';

interface PythonPointCloudMetadata {
    kind: string;
    count: number;
    hasColors?: boolean;
    hasIntensity?: boolean;
}

const PYTHON_POINT_CLOUD_TYPE = /open3d\..*PointCloud|trimesh\..*(?:PointCloud|Trimesh)/i;
const PYTHON_ARRAY_OR_SEQ_TYPE = /\b(?:numpy\.)?ndarray\b|\b(?:builtins\.)?(?:list|tuple)\b/i;

export class PythonPointCloudExtractor implements ContainerExtractor {
    public readonly id = 'python-pointcloud';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        const parsed = parsePointCloudWatchExpression(target.expression);
        if (parsed.explicit && context?.source !== 'scan') {
            return true;
        }
        const type = target.type ?? '';
        if (PYTHON_POINT_CLOUD_TYPE.test(type) || PYTHON_ARRAY_OR_SEQ_TYPE.test(type)) {
            return true;
        }
        return !type && context?.source !== 'scan';
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const parsedExpr = parsePointCloudWatchExpression(target.expression);
        const expr = parsedExpr.innerExpression;
        try {
            const metaExpr = this.metadataExpression(expr, parsedExpr.explicit);
            const metaRes = await context.dap.evaluate(metaExpr, context.frameId, 'watch');
            const meta = parseDebuggerJson<PythonPointCloudMetadata>(metaRes.result);
            if (!meta || !Number.isInteger(meta.count) || meta.count <= 0) {
                return null;
            }
            const totalPoints = meta.count;
            const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
            const sampledCount = Math.ceil(totalPoints / step);

            let posBytes: Uint8Array | null;
            if (meta.kind === 'sequence-pointcloud') {
                posBytes = await this.readSequencePositions(expr, step, sampledCount * 3 * 4, context);
            } else {
                const posExpr = this.positionsExpression(expr, meta.kind, step);
                posBytes = await this.readArrayBytes(posExpr, sampledCount * 3 * 4, context);
            }
            if (!posBytes) { return null; }
            const posAligned = new Float32Array(
                posBytes.buffer.slice(posBytes.byteOffset, posBytes.byteOffset + sampledCount * 3 * 4)
            );

            let colors: Uint8Array | undefined;
            if (meta.hasColors && meta.kind !== 'sequence-pointcloud') {
                const colExpr = this.colorsExpression(expr, meta.kind, step);
                const colBytes = await this.readArrayBytes(colExpr, sampledCount * 3, context);
                if (colBytes) {
                    colors = new Uint8Array(
                        colBytes.buffer.slice(colBytes.byteOffset, colBytes.byteOffset + sampledCount * 3)
                    );
                }
            }

            let intensity: Float32Array | undefined;
            if (meta.hasIntensity && meta.kind !== 'sequence-pointcloud') {
                const intExpr = this.intensityExpression(expr, meta.kind, step);
                const intBytes = await this.readArrayBytes(intExpr, sampledCount * 4, context);
                if (intBytes) {
                    intensity = new Float32Array(
                        intBytes.buffer.slice(intBytes.byteOffset, intBytes.byteOffset + sampledCount * 4)
                    );
                }
            }

            return buildPointCloudVisualization({
                id: context.createId(this.id, target.expression),
                name: target.expression,
                source: context.source,
                positions: posAligned,
                colors,
                intensity,
                totalPointCount: totalPoints,
                typeInfo: `${meta.kind} (${totalPoints} pts)`,
                origin: {
                    providerId: 'python',
                    extractorId: this.id,
                    runtime: context.dap.session.type
                }
            });
        } catch {
            return null;
        }
    }

    private metadataExpression(expr: string, allowExplicitOnlyShapes: boolean): string {
        const colsTuple = allowExplicitOnlyShapes ? '(3, 4, 6)' : '(3, 6)';
        const isReal = `(lambda c: isinstance(c, __import__('numbers').Real) and not isinstance(c, bool))`;
        const isTriple = `(lambda p: ((isinstance(p, (list, tuple)) and len(p) == 3) or (hasattr(p, 'shape') and getattr(p, 'shape', None) == (3,) and hasattr(p, 'dtype') and 'numpy' in type(p).__module__.lower())) and ${isReal}(p[0]) and ${isReal}(p[1]) and ${isReal}(p[2]))`;
        const seqCheck =
            `(lambda s: {'kind': 'sequence-pointcloud', 'count': len(s), 'hasColors': False, 'hasIntensity': False} ` +
            `if (0 < len(s) <= 2000000 and all(` +
            `${isTriple}(s[i]) ` +
            `for i in ({0, len(s) - 1} | set(range(0, len(s), max(1, len(s) // 64))))` +
            `)) else None)`;
        const ndarrayDirect =
            `({'kind': 'ndarray-pointcloud', 'count': int(v.shape[0]), 'hasColors': int(v.shape[1]) == 6, 'hasIntensity': int(v.shape[1]) == 4} ` +
            `if (len(v.shape) == 2 and int(v.shape[0]) > 0 and int(v.shape[1]) in ${colsTuple} and ` +
            `getattr(v.dtype, 'kind', '') in ('f', 'i', 'u')) else None)`;
        const torchFallback = allowExplicitOnlyShapes
            ? `(lambda a: {'kind': 'array-pointcloud', 'count': int(a.shape[0]), 'hasColors': int(a.shape[1]) == 6, 'hasIntensity': int(a.shape[1]) == 4} ` +
              `if (a.ndim == 2 and int(a.shape[0]) > 0 and a.shape[1] in (3, 4, 6)) else None)(v.detach().cpu().numpy())`
            : 'None';
        return `(lambda v: __import__('json').dumps((` +
            `{'kind': 'open3d-pointcloud', 'count': int(len(v.points)), 'hasColors': bool(hasattr(v, 'colors') and len(v.colors) == len(v.points)), 'hasIntensity': False} ` +
            `if (hasattr(v, 'points') and 'open3d' in type(v).__module__.lower()) else (` +
            `{'kind': 'trimesh-pointcloud', 'count': int(len(v.vertices)), 'hasColors': bool((hasattr(v, 'colors') and v.colors is not None and len(v.colors) == len(v.vertices)) or (hasattr(v, 'visual') and getattr(v.visual, 'vertex_colors', None) is not None and len(v.visual.vertex_colors) == len(v.vertices))), 'hasIntensity': False} ` +
            `if (hasattr(v, 'vertices') and 'trimesh' in type(v).__module__.lower()) else (` +
            `${seqCheck}(v) if isinstance(v, (list, tuple)) else (` +
            `${ndarrayDirect} if (hasattr(v, 'shape') and hasattr(v, 'dtype') and 'numpy' in type(v).__module__.lower()) else (` +
            `${torchFallback} if (hasattr(v, 'detach') and hasattr(v, 'cpu')) else None)))))))(${expr})`;
    }

    private arrayExpr(expr: string, kind: string): string {
        if (kind === 'open3d-pointcloud') { return `__import__('numpy').asarray((${expr}).points)`; }
        if (kind === 'trimesh-pointcloud') { return `__import__('numpy').asarray((${expr}).vertices)`; }
        return `((${expr}).detach().cpu().numpy() if (hasattr((${expr}), 'detach') and hasattr((${expr}), 'cpu')) else __import__('numpy').asarray(${expr}))`;
    }

    private positionsExpression(expr: string, kind: string, step: number): string {
        const arr = this.arrayExpr(expr, kind);
        return `__import__('numpy').ascontiguousarray((${arr})[::${step}, :3], dtype='float32')`;
    }

    private colorsExpression(expr: string, kind: string, step: number): string {
        if (kind === 'open3d-pointcloud') {
            return `__import__('numpy').ascontiguousarray(__import__('numpy').clip(__import__('numpy').asarray((${expr}).colors)[::${step}, :3] * 255, 0, 255), dtype='uint8')`;
        }
        if (kind === 'trimesh-pointcloud') {
            return `(lambda v: __import__('numpy').ascontiguousarray(__import__('numpy').clip((__import__('numpy').asarray(v.colors if (hasattr(v, 'colors') and v.colors is not None and len(v.colors) == len(v.vertices)) else v.visual.vertex_colors)[::${step}, :3]), 0, 255), dtype='uint8'))(${expr})`;
        }
        const arr = this.arrayExpr(expr, kind);
        return `(lambda c: __import__('numpy').ascontiguousarray(__import__('numpy').clip((c * 255 if c.dtype.kind == 'f' and c.size and float(c.max()) <= 1 else c), 0, 255), dtype='uint8'))((${arr})[::${step}, 3:6])`;
    }

    private intensityExpression(expr: string, kind: string, step: number): string {
        const arr = this.arrayExpr(expr, kind);
        return `__import__('numpy').ascontiguousarray((${arr})[::${step}, 3], dtype='float32')`;
    }

    private async readSequencePositions(
        expr: string,
        step: number,
        expectedBytes: number,
        context: ExtractionContext
    ): Promise<Uint8Array | null> {
        const b64Res = await context.dap.evaluate(
            `__import__('base64').b64encode(b''.join(__import__('struct').pack('<fff', float(p[0]), float(p[1]), float(p[2])) for p in (${expr})[::${step}])).decode()`,
            context.frameId,
            'clipboard'
        );
        const b64 = unwrapDebuggerString(b64Res.result);
        if (!isValidBase64ByteLength(b64, expectedBytes)) { return null; }
        const bytes = Buffer.from(b64, 'base64');
        return bytes.byteLength === expectedBytes ? bytes : null;
    }

    private async readArrayBytes(
        arrayExpression: string,
        expectedBytes: number,
        context: ExtractionContext
    ): Promise<Uint8Array | null> {
        const memoryExpression = `${arrayExpression}.view('uint8')`;
        try {
            const memRes = await context.dap.evaluate(memoryExpression, context.frameId, 'clipboard');
            if (memRes.memoryReference) {
                const rawBytes = await readMemoryBytes(context.dap, memRes.memoryReference, expectedBytes);
                if (rawBytes && rawBytes.byteLength === expectedBytes) { return rawBytes; }
            }
        } catch {
            // Fall back to base64 transfer below.
        }
        const b64Res = await context.dap.evaluate(
            `__import__('base64').b64encode(${arrayExpression}.tobytes()).decode()`,
            context.frameId,
            'clipboard'
        );
        const b64 = unwrapDebuggerString(b64Res.result);
        if (!isValidBase64ByteLength(b64, expectedBytes)) { return null; }
        const bytes = Buffer.from(b64, 'base64');
        return bytes.byteLength === expectedBytes ? bytes : null;
    }
}
