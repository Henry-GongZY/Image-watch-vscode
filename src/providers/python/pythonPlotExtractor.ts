import { isValidBase64ByteLength } from '../../core/imageLayout';
import { buildPlotVisualization, MAX_PLOT_POINTS } from '../../core/plot';
import { parsePointCloudWatchExpression } from '../../core/pointCloud';
import { PlotVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { parseDebuggerJson, unwrapDebuggerString } from './pythonResult';

interface PythonPlotMetadata {
    kind: 'ndarray-1d' | 'ndarray-2d' | 'torch-1d' | 'seq-1d' | 'seq-2d';
    count: number;
    dtype?: string;
}

const PYTHON_PLOT_TYPE = /ndarray|numpy|tensor|torch|\b(?:builtins\.)?(?:list|tuple)\b/i;

export class PythonPlotExtractor implements ContainerExtractor {
    public readonly id = 'python-plot';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        if (parsePointCloudWatchExpression(target.expression).explicit) {
            return false;
        }
        const type = target.type ?? '';
        if (PYTHON_PLOT_TYPE.test(type)) {
            return true;
        }
        return !type && context?.source !== 'scan';
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PlotVisualization | null> {
        const expr = target.expression;
        const minLen = context.source === 'scan' ? 2 : 1;
        try {
            const metaRes = await context.dap.evaluate(this.metadataExpression(expr, minLen), context.frameId, 'watch');
            const meta = parseDebuggerJson<PythonPlotMetadata>(metaRes.result);
            if (!meta || !Number.isInteger(meta.count) || meta.count < minLen) {
                return null;
            }
            const totalCount = meta.count;
            const step = Math.max(1, Math.ceil(totalCount / MAX_PLOT_POINTS));
            const sampledCount = Math.ceil(totalCount / step);
            const dtypeLabel = meta.dtype ? ` ${meta.dtype}` : '';

            if (meta.kind === 'seq-2d' || meta.kind === 'ndarray-2d') {
                let rawBytes: Uint8Array | null;
                if (meta.kind === 'seq-2d') {
                    rawBytes = await this.readBase64Bytes(
                        `__import__('base64').b64encode(b''.join(__import__('struct').pack('<dd', float(p[0]), float(p[1])) for p in (${expr})[::${step}])).decode()`,
                        sampledCount * 16,
                        context
                    );
                } else {
                    const contExpr = `__import__('numpy').ascontiguousarray(__import__('numpy').asarray(${expr})[::${step}, :2], dtype='<f8')`;
                    rawBytes = await this.readArrayBytes(contExpr, sampledCount * 16, context);
                }
                if (!rawBytes) { return null; }
                const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
                const x = new Float64Array(sampledCount);
                const y = new Float64Array(sampledCount);
                for (let i = 0; i < sampledCount; i++) {
                    x[i] = view.getFloat64(i * 16, true);
                    y[i] = view.getFloat64(i * 16 + 8, true);
                }
                return buildPlotVisualization({
                    id: context.createId(this.id, expr),
                    name: expr,
                    source: context.source,
                    plotMode: 'scatter',
                    x,
                    y,
                    totalPointCount: totalCount,
                    xLabel: 'X',
                    yLabel: 'Y',
                    typeInfo: `${target.type ?? meta.kind}${dtypeLabel} (${totalCount} pts, 2D scatter)`,
                    origin: {
                        providerId: 'python',
                        extractorId: this.id,
                        runtime: context.dap.session.type
                    }
                });
            }

            let rawBytes: Uint8Array | null;
            if (meta.kind === 'seq-1d') {
                rawBytes = await this.readBase64Bytes(
                    `__import__('base64').b64encode(b''.join(__import__('struct').pack('<d', float(v)) for v in (${expr})[::${step}])).decode()`,
                    sampledCount * 8,
                    context
                );
            } else {
                const arrExpr = meta.kind === 'torch-1d'
                    ? `(${expr}).detach().cpu().numpy()`
                    : `__import__('numpy').asarray(${expr})`;
                const contExpr = `__import__('numpy').ascontiguousarray((${arrExpr})[::${step}], dtype='<f8')`;
                rawBytes = await this.readArrayBytes(contExpr, sampledCount * 8, context);
            }
            if (!rawBytes) { return null; }

            const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
            const y = new Float64Array(sampledCount);
            const x = step > 1 ? new Float64Array(sampledCount) : undefined;
            for (let i = 0; i < sampledCount; i++) {
                y[i] = view.getFloat64(i * 8, true);
                if (x) { x[i] = i * step; }
            }

            return buildPlotVisualization({
                id: context.createId(this.id, expr),
                name: expr,
                source: context.source,
                plotMode: 'line',
                x,
                y,
                totalPointCount: totalCount,
                xLabel: 'Index',
                yLabel: expr,
                typeInfo: `${target.type ?? meta.kind}${dtypeLabel} (${totalCount} pts, 1D line)`,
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

    private metadataExpression(expr: string, minLen: number): string {
        const isReal = `(lambda c: isinstance(c, __import__('numbers').Real) and not isinstance(c, bool))`;
        const isPair = `(lambda p: ((isinstance(p, (list, tuple)) and len(p) == 2) or (hasattr(p, 'shape') and getattr(p, 'shape', None) == (2,) and hasattr(p, 'dtype') and 'numpy' in type(p).__module__.lower())) and ${isReal}(p[0]) and ${isReal}(p[1]))`;
        const seqCheck =
            `(lambda s: (` +
            `{'kind': 'seq-1d', 'count': len(s)} ` +
            `if all(${isReal}(s[i]) for i in ({0, len(s) - 1} | set(range(0, len(s), max(1, len(s) // 64))))) else (` +
            `{'kind': 'seq-2d', 'count': len(s)} ` +
            `if (len(s) >= ${minLen} and all(${isPair}(s[i]) for i in ({0, len(s) - 1} | set(range(0, len(s), max(1, len(s) // 64)))))) else None)` +
            `) if (${minLen} <= len(s) <= 2000000) else None)`;
        const tensorCheck =
            `({'kind': 'torch-1d', 'count': int(v.shape[0]), 'dtype': str(v.dtype)} ` +
            `if (len(v.shape) == 1 and int(v.shape[0]) >= ${minLen} and 'bool' not in str(v.dtype).lower() and 'complex' not in str(v.dtype).lower()) else None)`;
        const ndarrayCheck =
            `({'kind': 'ndarray-1d', 'count': int(v.shape[0]), 'dtype': str(v.dtype)} ` +
            `if (len(v.shape) == 1 and int(v.shape[0]) >= ${minLen} and getattr(v.dtype, 'kind', '') in ('f', 'i', 'u')) else (` +
            `{'kind': 'ndarray-2d', 'count': int(v.shape[0]), 'dtype': str(v.dtype)} ` +
            `if (len(v.shape) == 2 and int(v.shape[0]) >= ${minLen} and int(v.shape[1]) == 2 and getattr(v.dtype, 'kind', '') in ('f', 'i', 'u')) else None))`;
        return `(lambda v: __import__('json').dumps((` +
            `${seqCheck}(v) if isinstance(v, (list, tuple)) else (` +
            `${tensorCheck} if (hasattr(v, 'detach') and hasattr(v, 'cpu') and hasattr(v, 'shape')) else (` +
            `${ndarrayCheck} if (hasattr(v, 'shape') and hasattr(v, 'dtype') and 'numpy' in type(v).__module__.lower()) else None)))))(${expr})`;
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
        return await this.readBase64Bytes(
            `__import__('base64').b64encode(${arrayExpression}.tobytes()).decode()`,
            expectedBytes,
            context
        );
    }

    private async readBase64Bytes(
        b64Expression: string,
        expectedBytes: number,
        context: ExtractionContext
    ): Promise<Uint8Array | null> {
        const b64Res = await context.dap.evaluate(b64Expression, context.frameId, 'clipboard');
        const b64 = unwrapDebuggerString(b64Res.result);
        if (!isValidBase64ByteLength(b64, expectedBytes)) { return null; }
        const bytes = Buffer.from(b64, 'base64');
        return bytes.byteLength === expectedBytes ? bytes : null;
    }
}
