import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS, parsePointCloudWatchExpression } from '../../core/pointCloud';
import { PointCloudVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    isNullPointer,
    parseIntegerFromString,
    parsePointerBigInt,
    parsePointerFromString,
    readStdArrayBuffer,
    readStdVectorBuffer,
    resolveCppDerefExpression,
    splitTopLevelTemplateArgs,
    unwrapCppPointerType,
    unwrapCppVariable
} from './cppMemoryHelpers';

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

function resolveCvPoint3Layout(elemType: string): VectorPointLayout | null {
    if (/cv::(?:Point3_<float>|Point3f)/i.test(elemType)) {
        return { stride: 12, isDouble: false, label: 'cv::Point3f' };
    }
    if (/cv::(?:Point3_<double>|Point3d)/i.test(elemType)) {
        return { stride: 24, isDouble: true, label: 'cv::Point3d' };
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

function parseStdArrayPoint3(innerType: string): { layout: VectorPointLayout; count: number } | null {
    const match = /^std::(?:__1::|__cxx11::)?array\s*<([\s\S]+)>$/i.exec(innerType);
    if (!match) { return null; }
    const args = splitTopLevelTemplateArgs(match[1]);
    const layout = args[0] ? resolveCvPoint3Layout(args[0]) : null;
    const count = args[1] ? Number.parseInt(args[1].trim().replace(/[uUlL]+$/, ''), 10) : 0;
    if (!layout || !Number.isInteger(count) || count <= 0) { return null; }
    return { layout, count };
}

function parseStdVectorCvPoint3(innerType: string): VectorPointLayout | null {
    const match = /^std::(?:__1::|__cxx11::)?vector\s*<([\s\S]+)>$/i.exec(innerType);
    if (!match) { return null; }
    const args = splitTopLevelTemplateArgs(match[1]);
    return args[0] ? resolveCvPoint3Layout(args[0]) : null;
}

function isQVector3DType(innerType: string): boolean {
    return /^(?:QVector|QList)\s*<\s*(?:const\s+)?QVector3D\s*>$/i.test(innerType);
}

export function isExplicitCppPointCloudType(type?: string): boolean {
    if (!type) { return false; }
    const { innerType } = unwrapCppPointerType(type);
    if (!innerType) { return false; }
    if (/\b(?:std::(?:__1::|__cxx11::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*<\s*(?:const\s+)?(?:pcl::|open3d::)/i.test(innerType)) {
        return false;
    }
    return /^pcl::PointCloud\s*</i.test(innerType) ||
        /^open3d::geometry::PointCloud\b/i.test(innerType) ||
        parseStdVectorCvPoint3(innerType) !== null ||
        parseStdArrayPoint3(innerType) !== null ||
        isQVector3DType(innerType);
}

function resolvePclLayout(type: string): PclPointLayout | null {
    for (const entry of PCL_LAYOUT_TABLE) {
        if (entry.pattern.test(type)) { return entry.layout; }
    }
    return null;
}

export class CppPointCloudExtractor implements ContainerExtractor {
    public readonly id = 'cpp-pointcloud';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        if (isExplicitCppPointCloudType(target.type)) { return true; }
        const parsed = parsePointCloudWatchExpression(target.expression);
        if (parsed.explicit && context?.source !== 'scan') {
            const { innerType } = unwrapCppPointerType(target.type);
            return resolveVectorPointLayout(innerType) !== null ||
                /^std::(?:__1::|__cxx11::)?vector\s*</i.test(innerType);
        }
        return false;
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const parsedExpr = parsePointCloudWatchExpression(target.expression);
        const expr = parsedExpr.innerExpression;
        const { innerType, kind } = unwrapCppPointerType(target.type);
        const runtime = selectCppDialect(context.dap.session).id;

        let accessExpr = kind === 'value' ? expr : `(*(${expr}))`;
        if (kind === 'weakPtr') {
            const resolved = await resolveCppDerefExpression(expr, target.type, context);
            if (resolved) {
                accessExpr = resolved;
            } else if (context.source !== 'scan') {
                return null;
            } else {
                accessExpr = expr;
            }
        }

        if (/^pcl::PointCloud\s*</i.test(innerType)) {
            return await this.extractPcl(target, accessExpr, innerType, runtime, context);
        }
        if (/^open3d::geometry::PointCloud\b/i.test(innerType)) {
            return await this.extractOpen3d(target, accessExpr, runtime, context);
        }
        if (isQVector3DType(innerType)) {
            return await this.extractQVector3D(target, accessExpr, runtime, context);
        }
        const arrInfo = parseStdArrayPoint3(innerType);
        if (arrInfo) {
            return await this.extractStdArray(target, accessExpr, arrInfo.layout, arrInfo.count, runtime, context);
        }
        const vecCvLayout = parseStdVectorCvPoint3(innerType);
        if (vecCvLayout || parsedExpr.explicit) {
            return await this.extractStdVector(target, accessExpr, innerType, vecCvLayout, runtime, context);
        }
        return null;
    }

    private async extractPcl(
        target: ExtractionTarget,
        accessExpr: string,
        innerType: string,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const layout = resolvePclLayout(innerType);
        const expectedStride = layout?.stride;

        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'points'),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (target.variablesReference && children.length === 0) { return null; }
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
        accessExpr: string,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'points_'),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (target.variablesReference && children.length === 0) { return null; }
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
        accessExpr: string,
        innerType: string,
        explicitLayout: VectorPointLayout | null,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const layout = explicitLayout ?? resolveVectorPointLayout(innerType);
        if (!layout) { return null; }

        let dataPointer: string | null = null;
        let totalPoints = 0;
        if (target.variablesReference && unwrapCppPointerType(target.type).kind !== 'value') {
            const unwrapped = await unwrapCppVariable(
                target.variablesReference,
                context,
                vars => vars.some(v => /^(?:_M_impl|__begin_|_Mypair|\[raw view\])$/i.test(v.name.trim())),
                10,
                { variableValue: target.variable?.value, type: target.type, expression: target.expression }
            );
            if (unwrapped.length === 0) { return null; }
            const mImpl = unwrapped.find(v => v.name === '_M_impl');
            if (mImpl?.variablesReference) {
                const sub = await context.dap.getVariables(mImpl.variablesReference, 16);
                const start = sub.find(v => v.name === '_M_start');
                const finish = sub.find(v => v.name === '_M_finish');
                const startPtr = start?.memoryReference ?? parsePointerFromString(start?.value);
                const endPtr = finish?.memoryReference ?? parsePointerFromString(finish?.value);
                const startBig = parsePointerBigInt(startPtr);
                const endBig = parsePointerBigInt(endPtr);
                if (startPtr && startBig !== null && endBig !== null && endBig > startBig) {
                    const span = Number(endBig - startBig);
                    if (span % layout.stride === 0) {
                        dataPointer = startPtr;
                        totalPoints = span / layout.stride;
                    }
                }
            }
        }
        if (!dataPointer) {
            const vec = await readStdVectorBuffer(
                target.variablesReference ? { name: target.expression, value: target.variable?.value ?? '', variablesReference: target.variablesReference } : undefined,
                accessExpr,
                layout.stride,
                context
            );
            if (!vec || vec.count <= 0 || isNullPointer(vec.dataPointer)) { return null; }
            dataPointer = vec.dataPointer;
            totalPoints = vec.count;
        }

        return await this.buildPointCloudFromBuffer(
            target.expression,
            'vec-pc',
            `std::vector<${layout.label}>`,
            'cpp-vector-pointcloud',
            dataPointer,
            totalPoints,
            layout,
            runtime,
            context
        );
    }

    private async extractStdArray(
        target: ExtractionTarget,
        accessExpr: string,
        layout: VectorPointLayout,
        count: number,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const dataPointer = await readStdArrayBuffer(target, accessExpr, count, context);
        if (!dataPointer || isNullPointer(dataPointer)) { return null; }
        return await this.buildPointCloudFromBuffer(
            target.expression,
            'arr-pc',
            `std::array<${layout.label}, ${count}>`,
            'cpp-array-pointcloud',
            dataPointer,
            count,
            layout,
            runtime,
            context
        );
    }

    private async extractQVector3D(
        target: ExtractionTarget,
        accessExpr: string,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        let dataPointer: string | null = null;
        let count = 0;

        if (target.variablesReference) {
            const children = await unwrapCppVariable(
                target.variablesReference,
                context,
                vars => vars.some(v => v.name === 'd' || /^(?:\[size\]|size)$/i.test(v.name)),
                10,
                { variableValue: target.variable?.value, type: target.type, expression: target.expression }
            );
            if (children.length === 0) { return null; }

            const dVar = children.find(v => v.name === 'd');
            if (dVar) {
                const dBasePtr = dVar.memoryReference ?? parsePointerFromString(dVar.value);
                if (dBasePtr !== null && isNullPointer(dBasePtr)) { return null; }
                if (dVar.variablesReference > 0) {
                    const dChildren = await unwrapCppVariable(
                        dVar.variablesReference,
                        context,
                        vars => vars.some(v => /^(?:size|ptr|offset)$/i.test(v.name)),
                        4
                    );
                    const ptrVar = dChildren.find(v => v.name === 'ptr');
                    const sizeVar = dChildren.find(v => v.name === 'size');
                    const offsetVar = dChildren.find(v => v.name === 'offset');
                    const parsedSize = parseIntegerFromString(sizeVar?.value);
                    if (parsedSize !== null && parsedSize > 0) {
                        count = parsedSize;
                    }
                    // Qt6: QArrayDataPointer<QVector3D> d -> d.ptr, d.size
                    if (ptrVar) {
                        const ptr = ptrVar.memoryReference ?? parsePointerFromString(ptrVar.value);
                        if (ptr && !isNullPointer(ptr)) { dataPointer = ptr; }
                    }
                    // Qt5: QTypedArrayData<QVector3D> *d -> d + d->offset, d->size
                    if (!dataPointer && offsetVar && dBasePtr && !isNullPointer(dBasePtr)) {
                        const offset = parseIntegerFromString(offsetVar.value);
                        const baseBig = parsePointerBigInt(dBasePtr);
                        if (offset !== null && offset >= 0 && baseBig !== null) {
                            dataPointer = `0x${(baseBig + BigInt(offset)).toString(16)}`;
                        }
                    }
                }
            }

            if (!dataPointer) {
                const sizeVar = children.find(v => /^(?:\[size\]|size)$/i.test(v.name));
                const firstVar = children.find(v => /^\[0\]$|^0$/.test(v.name));
                const parsedSize = parseIntegerFromString(sizeVar?.value);
                const firstPtr = firstVar?.memoryReference ?? parsePointerFromString(firstVar?.value);
                if (parsedSize && parsedSize > 0 && firstPtr && !isNullPointer(firstPtr)) {
                    count = parsedSize;
                    dataPointer = firstPtr;
                }
            }
        }

        if (context.source !== 'scan') {
            if (count <= 0) {
                try {
                    const res = await context.dap.evaluate(`(long long)((${accessExpr}).size())`, context.frameId, 'watch');
                    count = parseIntegerFromString(res.result) ?? 0;
                } catch {
                    // ignore
                }
            }
            if (isNullPointer(dataPointer)) {
                try {
                    const res = await context.dap.evaluate(`(const void*)((${accessExpr}).constData())`, context.frameId, 'watch');
                    dataPointer = res.memoryReference ?? parsePointerFromString(res.result);
                } catch {
                    // ignore
                }
            }
        }

        if (!dataPointer || isNullPointer(dataPointer) || count <= 0) {
            return null;
        }
        return await this.buildPointCloudFromBuffer(
            target.expression,
            'qt-pc',
            'QVector<QVector3D>',
            'qt-qvector3d-pointcloud',
            dataPointer,
            count,
            { stride: 12, isDouble: false, label: 'QVector3D' },
            runtime,
            context
        );
    }

    private async buildPointCloudFromBuffer(
        name: string,
        idPrefix: string,
        typeInfo: string,
        extractorId: string,
        dataPointer: string,
        totalPoints: number,
        layout: VectorPointLayout,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);
        const raw = await readMemoryBytes(context.dap, dataPointer, totalPoints * layout.stride);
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
            id: context.createId(idPrefix, name),
            name,
            source: context.source,
            positions,
            totalPointCount: totalPoints,
            typeInfo,
            origin: {
                providerId: 'cpp',
                extractorId,
                runtime
            }
        });
    }
}
