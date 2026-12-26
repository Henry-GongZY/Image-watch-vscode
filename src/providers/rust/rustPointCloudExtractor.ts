import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS, parsePointCloudWatchExpression } from '../../core/pointCloud';
import { PointCloudVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { isNullPointer } from '../cpp/cppMemoryHelpers';
import { readRustVecBuffer } from './rustMemoryHelpers';

export function isRustPointCloudType(type?: string): boolean {
    if (!type) { return false; }
    const cleaned = type.trim().replace(/^(?:&(?:\s*mut)?|\*(?:const|mut))\s+/i, '');
    return /^(?:alloc::vec::)?Vec<\s*(?:(?:[a-zA-Z_]\w*::)*(?:nalgebra::.*Point<|glam::.*(?:Vec3|DVec3)|mint::.*Point3<)|\[(?:f32|f64);\s*3\]|.*Point3(?:f|d)?\b)/i.test(cleaned);
}

function elementDescriptor(type: string): { isDouble: boolean; stride: number; label: string } | null {
    if (/\[f64;\s*3\]|DVec3|Point3d|Point<f64/i.test(type)) {
        return { isDouble: true, stride: 24, label: 'f64x3' };
    }
    if (/\[f32;\s*3\]|Vec3|Point3f|Point3<f32>|Point<f32/i.test(type)) {
        return { isDouble: false, stride: 12, label: 'f32x3' };
    }
    return null;
}

export class RustPointCloudExtractor implements ContainerExtractor {
    public readonly id = 'rust-pointcloud';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        if (isRustPointCloudType(target.type)) { return true; }
        const parsed = parsePointCloudWatchExpression(target.expression);
        if (parsed.explicit && context?.source !== 'scan') {
            return /^(?:alloc::vec::)?Vec</i.test(target.type?.trim() ?? '');
        }
        return false;
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        if (!target.variablesReference || !target.type) { return null; }
        const elem = elementDescriptor(target.type);
        if (!elem) { return null; }

        const vec = await readRustVecBuffer(
            { name: target.expression, value: '', type: target.type, variablesReference: target.variablesReference },
            context
        );
        if (!vec || vec.length <= 0 || isNullPointer(vec.dataPointer)) { return null; }

        const totalPoints = vec.length;
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);
        const raw = await readMemoryBytes(context.dap, vec.dataPointer, totalPoints * elem.stride);
        if (!raw || raw.byteLength < totalPoints * elem.stride) { return null; }

        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const positions = new Float32Array(sampledCount * 3);
        const compBytes = elem.isDouble ? 8 : 4;
        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            const base = i * elem.stride;
            positions[out * 3] = elem.isDouble ? view.getFloat64(base, true) : view.getFloat32(base, true);
            positions[out * 3 + 1] = elem.isDouble ? view.getFloat64(base + compBytes, true) : view.getFloat32(base + compBytes, true);
            positions[out * 3 + 2] = elem.isDouble ? view.getFloat64(base + compBytes * 2, true) : view.getFloat32(base + compBytes * 2, true);
            out++;
        }

        return buildPointCloudVisualization({
            id: context.createId(this.id, target.expression),
            name: target.expression,
            source: context.source,
            positions,
            totalPointCount: totalPoints,
            typeInfo: `Rust Vec<${elem.label}>`,
            origin: {
                providerId: 'rust',
                extractorId: this.id,
                runtime: context.dap.session.type
            }
        });
    }
}
