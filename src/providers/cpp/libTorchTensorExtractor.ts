import { inferImageLayout, isValidImageSize } from '../../core/imageLayout';
import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS, parsePointCloudWatchExpression } from '../../core/pointCloud';
import {
    ChannelOrder,
    DapImageDataSource,
    ImageVisualization,
    NativeScalarFormat,
    PointCloudVisualization,
    ScalarType
} from '../../core/visualization';
import { imageWatchWarn } from '../../debug/logger';
import { readMemoryBytes } from '../../debug/memory';
import { displayDtypeForNativeFormat } from '../../debug/nativeScalar';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    fingerprintDirectNativeImageWithHealth,
    isNullPointer,
    parseIntegerFromString,
    parsePointerFromString,
    unwrapCppVariable
} from './cppMemoryHelpers';

interface TorchScalarDescriptor {
    nativeFormat: NativeScalarFormat;
    displayDtype: ScalarType;
    elementBytes: number;
    label: string;
}

function ts(nativeFormat: NativeScalarFormat, elementBytes: number, label: string): TorchScalarDescriptor {
    return { nativeFormat, displayDtype: displayDtypeForNativeFormat(nativeFormat), elementBytes, label };
}

const TORCH_SCALAR_MAP: Readonly<Record<number, TorchScalarDescriptor>> = {
    0: ts('uint8', 1, 'uint8'),
    1: ts('int8', 1, 'int8'),
    2: ts('int16', 2, 'int16'),
    3: ts('int32', 4, 'int32'),
    4: ts('int64', 8, 'int64'),
    5: ts('float16', 2, 'float16'),
    6: ts('float32', 4, 'float32'),
    7: ts('float64', 8, 'float64'),
    11: ts('bool', 1, 'bool'),
    15: ts('bfloat16', 2, 'bfloat16'),
    18: ts('uint16', 2, 'uint16'),
    19: ts('uint32', 4, 'uint32'),
    20: ts('uint64', 8, 'uint64'),
    23: ts('float8_e4m3fn', 1, 'float8_e4m3fn'),
    24: ts('float8_e4m3fnuz', 1, 'float8_e4m3fnuz')
};

export function mapLibTorchScalarType(id: number): TorchScalarDescriptor | undefined {
    return TORCH_SCALAR_MAP[id];
}

export function isExplicitLibTorchTensorType(type?: string): boolean {
    if (!type) { return false; }
    if (/\b(?:TensorOptions|TensorIterator|TensorImpl|TensorGeometry|TensorList|TensorRef)\b/i.test(type)) {
        return false;
    }
    if (/\b(?:std::(?:__1::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*</i.test(type)) {
        return false;
    }
    const cleaned = type
        .replace(/^(?:(?:const|volatile|class|struct)\s+)+/i, '')
        .replace(/\s*(?:const|volatile)?\s*[&*]+\s*$/i, '')
        .trim();
    if (/^(?:std::(?:__1::)?|boost::)(?:shared_ptr|unique_ptr|weak_ptr)\s*<\s*(?:const\s+)?(?:at|torch)::Tensor(?:Base)?\s*>$/i.test(cleaned)) {
        return true;
    }
    return /^(?:at|torch)::Tensor(?:Base)?$/i.test(cleaned);
}

interface TorchTensorMeta {
    sizes: number[];
    strides: number[];
    scalar: TorchScalarDescriptor;
    dataPointer: string;
    storageOffset: number;
    isCpu: boolean;
}

export class LibTorchTensorExtractor implements ContainerExtractor {
    public readonly id = 'libtorch-tensor';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        const parsed = parsePointCloudWatchExpression(target.expression);
        if (parsed.explicit && context?.source !== 'scan') {
            return !target.type || isExplicitLibTorchTensorType(target.type);
        }
        return isExplicitLibTorchTensorType(target.type);
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<ImageVisualization | PointCloudVisualization | null> {
        const parsedExpr = parsePointCloudWatchExpression(target.expression);
        const expr = parsedExpr.innerExpression;
        const accessExpr = target.type && /\*\s*(?:const|volatile)?\s*$/.test(target.type.trim())
            ? `(*(${expr}))`
            : expr;

        const meta = await this.readTensorMeta(target, accessExpr, context);
        if (!meta) { return null; }
        if (!meta.isCpu) {
            imageWatchWarn(`[Image Watch][LibTorch] skipped non-CPU tensor '${target.expression}' (device memory cannot be read directly via DAP)`);
            return null;
        }
        if (meta.sizes.length === 0 || isNullPointer(meta.dataPointer)) { return null; }

        const runtime = selectCppDialect(context.dap.session).id;
        const elemBytes = meta.scalar.elementBytes;
        let byteOffset = Math.max(0, meta.storageOffset) * elemBytes;
        let sizes = meta.sizes;
        let strides = meta.strides;
        let sliceLabel = '';

        if (context.sliceIndices && context.sliceIndices.length > 0) {
            const count = context.sliceIndices.length;
            if (sizes.length - count < 2) { return null; }
            for (let axis = 0; axis < count; axis++) {
                const idx = context.sliceIndices[axis];
                if (!Number.isInteger(idx) || idx < 0 || idx >= sizes[axis]) { return null; }
                let axisStride = strides[axis];
                if (axisStride === undefined) {
                    axisStride = 1;
                    for (let k = axis + 1; k < sizes.length; k++) { axisStride *= sizes[k]; }
                }
                byteOffset += idx * axisStride * elemBytes;
            }
            sizes = sizes.slice(count);
            strides = strides.slice(count);
            sliceLabel = `[${context.sliceIndices.join(',')}]`;
        }

        if (parsedExpr.explicit && sizes.length === 2 &&
            (sizes[1] === 3 || sizes[1] === 4 || sizes[1] === 6) &&
            (meta.scalar.nativeFormat === 'float32' || meta.scalar.nativeFormat === 'float64')) {
            return await this.extractPointCloud(target.expression, meta, byteOffset, runtime, context);
        }

        const layout = inferImageLayout(sizes);
        if (!layout || !isValidImageSize(layout)) { return null; }

        const ndim = sizes.length;
        const isPlanar = layout.transform === 'chw' || layout.transform === 'nchw-first';
        const innerStride = strides[ndim - 1] ?? 1;
        if (isPlanar) {
            if (innerStride !== 1) { return null; }
        } else if (layout.channels === 1) {
            if (innerStride !== 1) { return null; }
        } else if (innerStride !== 1 || (strides[ndim - 2] ?? layout.channels) !== layout.channels) {
            return null;
        }

        const rowStrideElems = isPlanar
            ? (strides[ndim - 2] ?? layout.width)
            : (strides[ndim === 2 ? 0 : ndim - 3] ?? layout.width * layout.channels);
        const planeStrideElems = isPlanar ? (strides[ndim - 3] ?? rowStrideElems * layout.height) : 0;
        const rowStride = rowStrideElems * elemBytes;
        const planeStride = planeStrideElems > 0 ? planeStrideElems * elemBytes : undefined;
        const minRowBytes = (isPlanar ? layout.width : layout.width * layout.channels) * elemBytes;
        if (rowStride < minRowBytes) { return null; }

        const byteLength = planeStride
            ? planeStride * layout.channels
            : rowStride * layout.height;
        const channelOrder: ChannelOrder = layout.channels === 1
            ? 'gray'
            : (layout.channels === 2 ? 'rg' : (layout.channels === 3 ? 'rgb' : 'rgba'));

        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: accessExpr,
            frameId: context.frameId,
            byteLength,
            memoryReference: meta.dataPointer,
            byteOffset: byteOffset > 0 ? byteOffset : undefined,
            rowStride,
            planeStride,
            elementBytes: elemBytes,
            nativeFormat: meta.scalar.nativeFormat
        };

        const fp = await fingerprintDirectNativeImageWithHealth(
            context.dap,
            layout.width,
            layout.height,
            layout.channels,
            meta.scalar.displayDtype,
            channelOrder,
            meta.scalar.nativeFormat,
            dataSource
        );
        if (!fp) { return null; }

        return {
            id: context.createId(this.id, target.expression),
            kind: 'image',
            name: target.expression,
            width: layout.width,
            height: layout.height,
            channels: layout.channels,
            dtype: meta.scalar.displayDtype,
            channelOrder,
            encoding: 'dap',
            dataSource,
            contentFingerprint: fp.fingerprint,
            isFile: false,
            source: context.source,
            typeInfo: `Tensor [${meta.sizes.join('x')}]${sliceLabel} ${meta.scalar.label} (${layout.transform})${fp.healthWarning}`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime
            }
        };
    }

    private async extractPointCloud(
        name: string,
        meta: TorchTensorMeta,
        byteOffset: number,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const totalPoints = meta.sizes[0];
        const cols = meta.sizes[1];
        if (meta.strides[1] !== 1) { return null; }
        const rowStrideElems = meta.strides[0] ?? cols;
        if (rowStrideElems < cols) { return null; }

        const elemBytes = meta.scalar.elementBytes;
        const rowStrideBytes = rowStrideElems * elemBytes;
        const isF64 = meta.scalar.nativeFormat === 'float64';
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);

        const raw = await readMemoryBytes(context.dap, meta.dataPointer, totalPoints * rowStrideBytes, undefined, byteOffset);
        if (!raw || raw.byteLength < (totalPoints - 1) * rowStrideBytes + cols * elemBytes) { return null; }

        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const readAt = (offset: number): number => isF64 ? view.getFloat64(offset, true) : view.getFloat32(offset, true);

        const positions = new Float32Array(sampledCount * 3);
        const colors = cols === 6 ? new Uint8Array(sampledCount * 3) : undefined;
        const intensity = cols === 4 ? new Float32Array(sampledCount) : undefined;

        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            const base = i * rowStrideBytes;
            positions[out * 3] = readAt(base);
            positions[out * 3 + 1] = readAt(base + elemBytes);
            positions[out * 3 + 2] = readAt(base + elemBytes * 2);
            if (colors) {
                const r = readAt(base + elemBytes * 3);
                const g = readAt(base + elemBytes * 4);
                const b = readAt(base + elemBytes * 5);
                const scale = r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1 ? 255 : 1;
                colors[out * 3] = Math.max(0, Math.min(255, Math.round(r * scale)));
                colors[out * 3 + 1] = Math.max(0, Math.min(255, Math.round(g * scale)));
                colors[out * 3 + 2] = Math.max(0, Math.min(255, Math.round(b * scale)));
            }
            if (intensity) {
                intensity[out] = readAt(base + elemBytes * 3);
            }
            out++;
        }

        return buildPointCloudVisualization({
            id: context.createId('libtorch-pc', name),
            name,
            source: context.source,
            positions,
            colors,
            intensity,
            totalPointCount: totalPoints,
            typeInfo: `Tensor PointCloud [${meta.sizes.join('x')}] ${meta.scalar.label}`,
            origin: {
                providerId: 'cpp',
                extractorId: 'libtorch-pointcloud',
                runtime
            }
        });
    }

    private async readTensorMeta(
        target: ExtractionTarget,
        accessExpr: string,
        context: ExtractionContext
    ): Promise<TorchTensorMeta | null> {
        let sizes: number[] | null = null;
        let strides: number[] | null = null;
        let scalarId: number | null = null;
        let dataPointer: string | null = null;
        let storageOffset = 0;
        let isCpu = true;

        if (target.variablesReference) {
            const top = await unwrapCppVariable(
                target.variablesReference,
                context,
                vars => vars.some(v => v.name === 'impl_' || v.name === 'sizes_and_strides_')
            );
            let implChildren: readonly DapVariable[] = top;
            const implVar = top.find(v => v.name === 'impl_');
            if (implVar?.variablesReference) {
                implChildren = await unwrapCppVariable(
                    implVar.variablesReference,
                    context,
                    vars => vars.some(v => v.name === 'sizes_and_strides_' || v.name === 'storage_')
                );
            }

            if (implChildren.some(v => v.name === 'sizes_and_strides_' || v.name === 'storage_')) {
                isCpu = await this.checkDeviceIsCpu(implChildren, context);
                if (!isCpu) {
                    return {
                        sizes: [],
                        strides: [],
                        scalar: TORCH_SCALAR_MAP[6],
                        dataPointer: '0x0',
                        storageOffset: 0,
                        isCpu: false
                    };
                }
                const dtypeVar = implChildren.find(v => v.name === 'data_type_');
                scalarId = await this.readScalarTypeId(dtypeVar, context);
                const offsetVar = implChildren.find(v => v.name === 'storage_offset_');
                storageOffset = Math.max(0, parseIntegerFromString(offsetVar?.value) ?? 0);

                const ssVar = implChildren.find(v => v.name === 'sizes_and_strides_');
                const ss = await this.readSizesAndStrides(ssVar, context);
                if (ss) {
                    sizes = ss.sizes;
                    strides = ss.strides;
                }

                const storageVar = implChildren.find(v => v.name === 'storage_');
                dataPointer = await this.readStorageDataPtr(storageVar, context);
            }
        }

        if (context.source !== 'scan' && (!sizes || !strides || scalarId === null || isNullPointer(dataPointer))) {
            try {
                const cpuRes = await context.dap.evaluate(`(int)((${accessExpr}).is_cpu())`, context.frameId, 'watch');
                const cpuFlag = parseIntegerFromString(cpuRes.result);
                if (cpuFlag === 0) {
                    return {
                        sizes: [],
                        strides: [],
                        scalar: TORCH_SCALAR_MAP[6],
                        dataPointer: '0x0',
                        storageOffset: 0,
                        isCpu: false
                    };
                }
                const dimRes = await context.dap.evaluate(`(int)((${accessExpr}).dim())`, context.frameId, 'watch');
                const ndim = parseIntegerFromString(dimRes.result);
                if (ndim !== null && ndim > 0 && ndim <= 8) {
                    if (scalarId === null) {
                        const dtRes = await context.dap.evaluate(`(int)((${accessExpr}).scalar_type())`, context.frameId, 'watch');
                        scalarId = parseIntegerFromString(dtRes.result);
                    }
                    const evalSizes: number[] = [];
                    const evalStrides: number[] = [];
                    for (let i = 0; i < ndim; i++) {
                        const sRes = await context.dap.evaluate(`(long long)((${accessExpr}).size(${i}))`, context.frameId, 'watch');
                        const stRes = await context.dap.evaluate(`(long long)((${accessExpr}).stride(${i}))`, context.frameId, 'watch');
                        const sv = parseIntegerFromString(sRes.result);
                        const stv = parseIntegerFromString(stRes.result);
                        if (sv === null || sv <= 0 || stv === null || stv < 0) { return null; }
                        evalSizes.push(sv);
                        evalStrides.push(stv);
                    }
                    sizes = evalSizes;
                    strides = evalStrides;
                    if (isNullPointer(dataPointer)) {
                        const ptrRes = await context.dap.evaluate(`(const void*)((${accessExpr}).data_ptr())`, context.frameId, 'watch');
                        dataPointer = ptrRes.memoryReference ?? parsePointerFromString(ptrRes.result);
                        storageOffset = 0;
                    }
                }
            } catch {
                // Ignore watch fallback errors when structured fields were insufficient.
            }
        }

        const scalar = scalarId !== null ? mapLibTorchScalarType(scalarId) : undefined;
        if (!sizes || !strides || !scalar || isNullPointer(dataPointer)) { return null; }
        return { sizes, strides, scalar, dataPointer: dataPointer!, storageOffset, isCpu };
    }

    private async checkDeviceIsCpu(implChildren: readonly DapVariable[], context: ExtractionContext): Promise<boolean> {
        const deviceOpt = implChildren.find(v => v.name === 'device_opt_' || v.name === 'device_');
        if (!deviceOpt) { return true; }
        const valText = (deviceOpt.value ?? '').trim();
        if (/cuda|mps|xpu|meta|vulkan|privateuse/i.test(valText)) { return false; }
        if (!deviceOpt.variablesReference) { return true; }

        const devChildren = await context.dap.getVariables(deviceOpt.variablesReference, 16);
        const typeField = devChildren.find(v => v.name === 'type_' || v.name === 'device_type_');
        if (typeField) {
            const tv = (typeField.value ?? '').trim();
            if (/cuda|mps|xpu|meta|vulkan|privateuse/i.test(tv)) { return false; }
            const num = parseIntegerFromString(tv);
            if (num !== null && num !== 0) { return false; }
        }
        const nestedDev = devChildren.find(v => v.name === 'device_' || v.name === 'value_');
        if (nestedDev?.variablesReference) {
            const inner = await context.dap.getVariables(nestedDev.variablesReference, 16);
            const innerType = inner.find(v => v.name === 'type_' || v.name === 'device_type_');
            if (innerType) {
                const tv = (innerType.value ?? '').trim();
                if (/cuda|mps|xpu|meta|vulkan|privateuse/i.test(tv)) { return false; }
                const num = parseIntegerFromString(tv);
                if (num !== null && num !== 0) { return false; }
            }
        }
        return true;
    }

    private async readScalarTypeId(dtypeVar: DapVariable | undefined, context: ExtractionContext): Promise<number | null> {
        if (!dtypeVar) { return null; }
        const direct = parseIntegerFromString(dtypeVar.value);
        if (direct !== null) { return direct; }
        if (!dtypeVar.variablesReference) { return null; }
        const children = await context.dap.getVariables(dtypeVar.variablesReference, 16);
        const indexVar = children.find(v => v.name === 'index_' || v.name === 'id_');
        return parseIntegerFromString(indexVar?.value);
    }

    private async readSizesAndStrides(
        ssVar: DapVariable | undefined,
        context: ExtractionContext
    ): Promise<{ sizes: number[]; strides: number[] } | null> {
        if (!ssVar?.variablesReference) { return null; }
        const children = await context.dap.getVariables(ssVar.variablesReference, 16);
        const sizeVar = children.find(v => v.name === 'size_');
        const ndim = parseIntegerFromString(sizeVar?.value);
        if (ndim === null || ndim <= 0 || ndim > 8) { return null; }

        if (ndim <= 5) {
            const inlineVar = children.find(v => v.name === 'inlineStorage_' || v.name === 'inline_storage_');
            if (inlineVar) {
                const inlinePtr = inlineVar.memoryReference ?? parsePointerFromString(inlineVar.value);
                if (inlinePtr && !isNullPointer(inlinePtr)) {
                    const raw = await readMemoryBytes(context.dap, inlinePtr, 10 * 8);
                    if (raw && raw.byteLength >= 10 * 8) {
                        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                        const sizes = Array.from({ length: ndim }, (_, i) => Number(view.getBigInt64(i * 8, true)));
                        const strides = Array.from({ length: ndim }, (_, i) => Number(view.getBigInt64((5 + i) * 8, true)));
                        return { sizes, strides };
                    }
                }
                if (inlineVar.variablesReference) {
                    const elems = await context.dap.getVariables(inlineVar.variablesReference, 16);
                    const valAt = (idx: number): number | null => {
                        const e = elems.find(v => v.name === `[${idx}]` || v.name === String(idx));
                        return parseIntegerFromString(e?.value);
                    };
                    const sizes: number[] = [];
                    const strides: number[] = [];
                    for (let i = 0; i < ndim; i++) {
                        const s = valAt(i);
                        const st = valAt(5 + i);
                        if (s === null || st === null) { return null; }
                        sizes.push(s);
                        strides.push(st);
                    }
                    return { sizes, strides };
                }
            }
        } else {
            const outOfLine = children.find(v => v.name === 'outOfLineStorage_' || v.name === 'out_of_line_storage_');
            const ptr = outOfLine?.memoryReference ?? parsePointerFromString(outOfLine?.value);
            if (ptr && !isNullPointer(ptr)) {
                const raw = await readMemoryBytes(context.dap, ptr, ndim * 2 * 8);
                if (raw && raw.byteLength >= ndim * 2 * 8) {
                    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                    const sizes = Array.from({ length: ndim }, (_, i) => Number(view.getBigInt64(i * 8, true)));
                    const strides = Array.from({ length: ndim }, (_, i) => Number(view.getBigInt64((ndim + i) * 8, true)));
                    return { sizes, strides };
                }
            }
        }
        return null;
    }

    private async readStorageDataPtr(storageVar: DapVariable | undefined, context: ExtractionContext): Promise<string | null> {
        if (!storageVar?.variablesReference) { return null; }
        let children = await context.dap.getVariables(storageVar.variablesReference, 16);
        for (let depth = 0; depth < 6; depth++) {
            const direct = children.find(v => v.name === 'data_' || v.name === 'ptr_');
            if (direct) {
                const ptr = direct.memoryReference ?? parsePointerFromString(direct.value);
                if (ptr && !isNullPointer(ptr) && !direct.variablesReference) {
                    return ptr;
                }
                if (direct.name === 'data_' && ptr && !isNullPointer(ptr)) {
                    return ptr;
                }
                if (direct.variablesReference) {
                    children = await context.dap.getVariables(direct.variablesReference, 16);
                    continue;
                }
                if (ptr && !isNullPointer(ptr)) { return ptr; }
            }
            const next = children.find(v =>
                v.variablesReference > 0 &&
                /^(?:storage_impl_|target_|data_ptr_|data_|value)$/i.test(v.name.trim())
            );
            if (!next) { break; }
            children = await context.dap.getVariables(next.variablesReference, 16);
        }
        return null;
    }
}
