import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS, parsePointCloudWatchExpression } from '../../core/pointCloud';
import { PointCloudVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import { isNullPointer, readStdVectorBuffer, unwrapCppVariable } from './cppMemoryHelpers';

interface PclPointLayout {
    stride: number;
    rgbOffset?: number;
    intensityOffset?: number;
    label: string;
}

interface VectorPointLayout {
    stride: number;
    isDouble: boolean;
    label: string;
}

const PCL_LAYOUT_TABLE: readonly { pattern: RegExp; layout: PclPointLayout }[] = [
    { pattern: /PointXYZRGBNormal\b/i, layout: { stride: 48, rgbOffset: 32, label: 'PointXYZRGBNormal' } },
    { pattern: /PointXYZRGBA\b/i, layout: { stride: 32, rgbOffset: 16, label: 'PointXYZRGBA' } },
    { pattern: /PointXYZRGB\b/i, layout: { stride: 32, rgbOffset: 16, label: 'PointXYZRGB' } },
    { pattern: /PointXYZI\b/i, layout: { stride: 32, intensityOffset: 16, label: 'PointXYZI' } },
    { pattern: /PointNormal\b/i, layout: { stride: 48, label: 'PointNormal' } },
    { pattern: /PointXYZ\b/i, layout: { stride: 16, label: 'PointXYZ' } }
];

export function isExplicitCppPointCloudType(type?: string): boolean {
    if (!type) { return false; }
    if (/\b(?:std::(?:__1::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*<\s*(?:const\s+)?(?:pcl::|open3d::)/i.test(type)) {
        return false;
    }
    return /\bpcl::PointCloud\s*</i.test(type) || /\bopen3d::geometry::PointCloud\b/i.test(type);
}

function resolvePclLayout(type: string): PclPointLayout | null {
    for (const entry of PCL_LAYOUT_TABLE) {
        if (entry.pattern.test(type)) { return entry.layout; }
    }
    return null;
}

function resolveVectorPointLayout(type?: string): VectorPointLayout | null {
    if (!type) { return null; }
    if (/Eigen::(?:Matrix<\s*float\s*,\s*3\s*,\s*1|Vector3f)/i.test(type)) {
        return { stride: 12, isDouble: false, label: 'Eigen::Vector3f' };
    }
    if (/Eigen::(?:Matrix<\s*double\s*,\s*3\s*,\s*1|Vector3d)/i.test(type)) {
        return { stride: 24, isDouble: true, label: 'Eigen::Vector3d' };
    }
    if (/cv::(?:Point3_<float>|Point3f|Vec<float,\s*3>|Vec3f)/i.test(type)) {
        return { stride: 12, isDouble: false, label: 'cv::Point3f' };
    }
    if (/cv::(?:Point3_<double>|Point3d|Vec<double,\s*3>|Vec3d)/i.test(type)) {
        return { stride: 24, isDouble: true, label: 'cv::Point3d' };
    }
    return null;
}

export class CppPointCloudExtractor implements ContainerExtractor {
    public readonly id = 'cpp-pointcloud';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        if (isExplicitCppPointCloudType(target.type)) { return true; }
        const parsed = parsePointCloudWatchExpression(target.expression);
        if (parsed.explicit && context?.source !== 'scan') {
            return resolveVectorPointLayout(target.type) !== null ||
                /^\s*std::(?:__1::)?vector\s*</i.test(target.type ?? '');
        }
        return false;
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const parsedExpr = parsePointCloudWatchExpression(target.expression);
        const expr = parsedExpr.innerExpression;
        const type = target.type ?? '';
        const runtime = selectCppDialect(context.dap.session).id;

        if (/\bpcl::PointCloud\s*</i.test(type)) {
            return await this.extractPcl(target, expr, type, runtime, context);
        }
        if (/\bopen3d::geometry::PointCloud\b/i.test(type)) {
            return await this.extractOpen3d(target, expr, runtime, context);
        }
        if (parsedExpr.explicit) {
            return await this.extractStdVector(target, expr, type, runtime, context);
        }
        return null;
    }

    private async extractPcl(
        target: ExtractionTarget,
        expr: string,
        type: string,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const layout = resolvePclLayout(type);
        const expectedStride = layout?.stride;
        const accessExpr = /(?:\*|::Ptr|::ConstPtr|shared_ptr|unique_ptr)\s*$/i.test(type.trim()) ||
            /(?:shared_ptr|unique_ptr)\s*</i.test(type)
            ? `(*(${expr}))`
            : expr;

        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'points')
        );
        const pointsVar = children.find(v => v.name === 'points');
        const vec = await readStdVectorBuffer(pointsVar, `(${accessExpr}).points`, expectedStride, context);
        if (!vec || vec.count <= 0 || isNullPointer(vec.dataPointer)) { return null; }

        const stride = vec.byteSpan && vec.count > 0 && vec.byteSpan % vec.count === 0
            ? vec.byteSpan / vec.count
            : (expectedStride ?? 0);
        if (stride < 12) { return null; }

        const totalPoints = vec.count;
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);
        const raw = await readMemoryBytes(context.dap, vec.dataPointer, totalPoints * stride);
        if (!raw || raw.byteLength < totalPoints * stride) { return null; }

        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const positions = new Float32Array(sampledCount * 3);
        const rgbOffset = layout?.rgbOffset !== undefined && layout.rgbOffset + 4 <= stride ? layout.rgbOffset : undefined;
        const intensityOffset = layout?.intensityOffset !== undefined && layout.intensityOffset + 4 <= stride ? layout.intensityOffset : undefined;
        const colors = rgbOffset !== undefined ? new Uint8Array(sampledCount * 3) : undefined;
        const intensity = intensityOffset !== undefined ? new Float32Array(sampledCount) : undefined;

        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            const base = i * stride;
            positions[out * 3] = view.getFloat32(base, true);
            positions[out * 3 + 1] = view.getFloat32(base + 4, true);
            positions[out * 3 + 2] = view.getFloat32(base + 8, true);
            if (colors && rgbOffset !== undefined) {
                // PCL packs BGRA bytes into uint32/float at rgbOffset.
                colors[out * 3] = view.getUint8(base + rgbOffset + 2);
                colors[out * 3 + 1] = view.getUint8(base + rgbOffset + 1);
                colors[out * 3 + 2] = view.getUint8(base + rgbOffset);
            }
            if (intensity && intensityOffset !== undefined) {
                intensity[out] = view.getFloat32(base + intensityOffset, true);
            }
            out++;
        }

        return buildPointCloudVisualization({
            id: context.createId('pcl-pc', target.expression),
            name: target.expression,
            source: context.source,
            positions,
            colors,
            intensity,
            totalPointCount: totalPoints,
            typeInfo: `pcl::PointCloud<${layout?.label ?? 'PointT'}>`,
            origin: {
                providerId: 'cpp',
                extractorId: 'pcl-pointcloud',
                runtime
            }
        });
    }

    private async extractOpen3d(
        target: ExtractionTarget,
        expr: string,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const type = target.type ?? '';
        const accessExpr = /(?:\*|shared_ptr|unique_ptr)\s*$/i.test(type.trim()) ||
            /(?:shared_ptr|unique_ptr)\s*</i.test(type)
            ? `(*(${expr}))`
            : expr;

        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'points_')
        );
        const pointsVar = children.find(v => v.name === 'points_');
        const colorsVar = children.find(v => v.name === 'colors_');
        const vecPts = await readStdVectorBuffer(pointsVar, `(${accessExpr}).points_`, 24, context);
        if (!vecPts || vecPts.count <= 0 || isNullPointer(vecPts.dataPointer)) { return null; }

        const totalPoints = vecPts.count;
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);

        const rawPts = await readMemoryBytes(context.dap, vecPts.dataPointer, totalPoints * 24);
        if (!rawPts || rawPts.byteLength < totalPoints * 24) { return null; }
        const ptsView = new DataView(rawPts.buffer, rawPts.byteOffset, rawPts.byteLength);
        const positions = new Float32Array(sampledCount * 3);
        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            const base = i * 24;
            positions[out * 3] = ptsView.getFloat64(base, true);
            positions[out * 3 + 1] = ptsView.getFloat64(base + 8, true);
            positions[out * 3 + 2] = ptsView.getFloat64(base + 16, true);
            out++;
        }

        let colors: Uint8Array | undefined;
        const vecCols = await readStdVectorBuffer(colorsVar, `(${accessExpr}).colors_`, 24, context);
        if (vecCols && vecCols.count === totalPoints && !isNullPointer(vecCols.dataPointer)) {
            const rawCols = await readMemoryBytes(context.dap, vecCols.dataPointer, totalPoints * 24);
            if (rawCols && rawCols.byteLength >= totalPoints * 24) {
                const colView = new DataView(rawCols.buffer, rawCols.byteOffset, rawCols.byteLength);
                colors = new Uint8Array(sampledCount * 3);
                let colOut = 0;
                for (let i = 0; i < totalPoints; i += step) {
                    const base = i * 24;
                    const r = colView.getFloat64(base, true);
                    const g = colView.getFloat64(base + 8, true);
                    const b = colView.getFloat64(base + 16, true);
                    colors[colOut * 3] = Math.max(0, Math.min(255, Math.round(r * 255)));
                    colors[colOut * 3 + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
                    colors[colOut * 3 + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
                    colOut++;
                }
            }
        }

        return buildPointCloudVisualization({
            id: context.createId('open3d-pc', target.expression),
            name: target.expression,
            source: context.source,
            positions,
            colors,
            totalPointCount: totalPoints,
            typeInfo: 'open3d::geometry::PointCloud',
            origin: {
                providerId: 'cpp',
                extractorId: 'open3d-pointcloud',
                runtime
            }
        });
    }

    private async extractStdVector(
        target: ExtractionTarget,
        expr: string,
        type: string,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const layout = resolveVectorPointLayout(type);
        if (!layout) { return null; }

        const vec = await readStdVectorBuffer(
            target.variablesReference ? { name: expr, value: '', variablesReference: target.variablesReference } : undefined,
            expr,
            layout.stride,
            context
        );
        if (!vec || vec.count <= 0 || isNullPointer(vec.dataPointer)) { return null; }

        const totalPoints = vec.count;
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);
        const raw = await readMemoryBytes(context.dap, vec.dataPointer, totalPoints * layout.stride);
        if (!raw || raw.byteLength < totalPoints * layout.stride) { return null; }

        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const positions = new Float32Array(sampledCount * 3);
        const compBytes = layout.isDouble ? 8 : 4;
        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            const base = i * layout.stride;
            positions[out * 3] = layout.isDouble ? view.getFloat64(base, true) : view.getFloat32(base, true);
            positions[out * 3 + 1] = layout.isDouble ? view.getFloat64(base + compBytes, true) : view.getFloat32(base + compBytes, true);
            positions[out * 3 + 2] = layout.isDouble ? view.getFloat64(base + compBytes * 2, true) : view.getFloat32(base + compBytes * 2, true);
            out++;
        }

        return buildPointCloudVisualization({
            id: context.createId('vec-pc', target.expression),
            name: target.expression,
            source: context.source,
            positions,
            totalPointCount: totalPoints,
            typeInfo: `std::vector<${layout.label}>`,
            origin: {
                providerId: 'cpp',
                extractorId: 'cpp-vector-pointcloud',
                runtime
            }
        });
    }
}
