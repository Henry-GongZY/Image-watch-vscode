import { buildPlotVisualization, MAX_PLOT_POINTS } from '../../core/plot';
import { NativeScalarFormat, PlotVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    isBareQtVectorType,
    isNullPointer,
    parsePointerFromString,
    parseStdVectorFromChildren,
    readCArrayBuffer,
    readQtArrayContainer,
    readScalarFromDataView,
    readStdArrayBuffer,
    readStdVectorBuffer,
    resolveCppDerefExpression,
    resolveQtVectorInnerType,
    splitTopLevelTemplateArgs,
    unwrapCppPointerType,
    unwrapCppVariable
} from './cppMemoryHelpers';

interface CppPlotScalarDescriptor {
    nativeFormat: NativeScalarFormat;
    elementBytes: number;
    label: string;
}

const MAX_PLOT_READ_BYTES = 32 * 1024 * 1024;

// Note: bare `char` is intentionally excluded so C strings (`char buf[64]`) are not plotted.
const PLOT_SCALAR_MAP: Readonly<Record<string, CppPlotScalarDescriptor>> = {
    float: { nativeFormat: 'float32', elementBytes: 4, label: 'float' },
    double: { nativeFormat: 'float64', elementBytes: 8, label: 'double' },
    qreal: { nativeFormat: 'float64', elementBytes: 8, label: 'qreal' },
    'signed char': { nativeFormat: 'int8', elementBytes: 1, label: 'int8_t' },
    int8_t: { nativeFormat: 'int8', elementBytes: 1, label: 'int8_t' },
    'std::int8_t': { nativeFormat: 'int8', elementBytes: 1, label: 'int8_t' },
    qint8: { nativeFormat: 'int8', elementBytes: 1, label: 'qint8' },
    'unsigned char': { nativeFormat: 'uint8', elementBytes: 1, label: 'uint8_t' },
    uint8_t: { nativeFormat: 'uint8', elementBytes: 1, label: 'uint8_t' },
    'std::uint8_t': { nativeFormat: 'uint8', elementBytes: 1, label: 'uint8_t' },
    quint8: { nativeFormat: 'uint8', elementBytes: 1, label: 'quint8' },
    short: { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    'short int': { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    int16_t: { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    'std::int16_t': { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    qint16: { nativeFormat: 'int16', elementBytes: 2, label: 'qint16' },
    'unsigned short': { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    'unsigned short int': { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    uint16_t: { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    'std::uint16_t': { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    quint16: { nativeFormat: 'uint16', elementBytes: 2, label: 'quint16' },
    int: { nativeFormat: 'int32', elementBytes: 4, label: 'int32_t' },
    int32_t: { nativeFormat: 'int32', elementBytes: 4, label: 'int32_t' },
    'std::int32_t': { nativeFormat: 'int32', elementBytes: 4, label: 'int32_t' },
    qint32: { nativeFormat: 'int32', elementBytes: 4, label: 'qint32' },
    'unsigned int': { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    unsigned: { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    uint32_t: { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    'std::uint32_t': { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    quint32: { nativeFormat: 'uint32', elementBytes: 4, label: 'quint32' },
    long: { nativeFormat: 'int64', elementBytes: 8, label: 'long' },
    'long int': { nativeFormat: 'int64', elementBytes: 8, label: 'long' },
    'long long': { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    'long long int': { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    int64_t: { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    'std::int64_t': { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    qint64: { nativeFormat: 'int64', elementBytes: 8, label: 'qint64' },
    ptrdiff_t: { nativeFormat: 'int64', elementBytes: 8, label: 'ptrdiff_t' },
    'std::ptrdiff_t': { nativeFormat: 'int64', elementBytes: 8, label: 'ptrdiff_t' },
    qsizetype: { nativeFormat: 'int64', elementBytes: 8, label: 'qsizetype' },
    'unsigned long': { nativeFormat: 'uint64', elementBytes: 8, label: 'unsigned long' },
    'unsigned long int': { nativeFormat: 'uint64', elementBytes: 8, label: 'unsigned long' },
    'unsigned long long': { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    'unsigned long long int': { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    uint64_t: { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    'std::uint64_t': { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    quint64: { nativeFormat: 'uint64', elementBytes: 8, label: 'quint64' },
    size_t: { nativeFormat: 'uint64', elementBytes: 8, label: 'size_t' },
    'std::size_t': { nativeFormat: 'uint64', elementBytes: 8, label: 'size_t' }
};

type PlotContainerKind =
    | 'std-vector'
    | 'std-array'
    | 'c-array'
    | 'qt-scalar'
    | 'qt-polygonf'
    | 'qt-vec2d';

interface ParsedPlotContainer {
    container: PlotContainerKind;
    scalar?: CppPlotScalarDescriptor;
    arrayCount?: number;
    qtClassName?: string;
}

function normalizeElemType(raw: string | undefined): string {
    return (raw ?? '').replace(/\b(?:const|volatile)\b/gi, '').replace(/\s+/g, ' ').trim();
}

function parsePlotContainerType(type?: string): ParsedPlotContainer | null {
    if (!type) { return null; }
    const { innerType } = unwrapCppPointerType(type);
    if (!innerType) { return null; }

    const vecMatch = /^std::(?:__1::|__cxx11::)?vector\s*<([\s\S]+)>$/i.exec(innerType);
    if (vecMatch) {
        const args = splitTopLevelTemplateArgs(vecMatch[1]);
        const scalar = PLOT_SCALAR_MAP[normalizeElemType(args[0])];
        return scalar ? { container: 'std-vector', scalar } : null;
    }

    const arrMatch = /^std::(?:__1::|__cxx11::)?array\s*<([\s\S]+)>$/i.exec(innerType);
    if (arrMatch) {
        const args = splitTopLevelTemplateArgs(arrMatch[1]);
        const scalar = PLOT_SCALAR_MAP[normalizeElemType(args[0])];
        const count = args[1] ? Number.parseInt(args[1].trim().replace(/[uUlL]+$/, ''), 10) : 0;
        if (scalar && Number.isInteger(count) && count > 0) {
            return { container: 'std-array', scalar, arrayCount: count };
        }
        return null;
    }

    if (/^(?:qt\d*::)?QPolygonF$/i.test(innerType)) {
        return { container: 'qt-polygonf', qtClassName: 'QPolygonF' };
    }

    const qtMatch = /^(?:qt\d*::)?(QVector|QList)\s*<([\s\S]+)>$/i.exec(innerType);
    if (qtMatch) {
        const qtClassName = qtMatch[1];
        const args = splitTopLevelTemplateArgs(qtMatch[2]);
        const elem = normalizeElemType(args[0]);
        if (/^(?:(?:class|struct)\s+)?(?:qt\d*::)?QPointF$/i.test(elem)) {
            return { container: 'qt-polygonf', qtClassName: `${qtClassName}<QPointF>` };
        }
        if (/^(?:(?:class|struct)\s+)?(?:qt\d*::)?QVector2D$/i.test(elem)) {
            return { container: 'qt-vec2d', qtClassName: `${qtClassName}<QVector2D>` };
        }
        const scalar = PLOT_SCALAR_MAP[elem];
        if (scalar) {
            return { container: 'qt-scalar', scalar, qtClassName: `${qtClassName}<${scalar.label}>` };
        }
        return null;
    }

    const cArrMatch = /^([^[\]]+?)\s*\[\s*(\d+)\s*\]$/.exec(innerType);
    if (cArrMatch) {
        const scalar = PLOT_SCALAR_MAP[normalizeElemType(cArrMatch[1])];
        const count = Number.parseInt(cArrMatch[2], 10);
        if (scalar && Number.isInteger(count) && count > 0) {
            return { container: 'c-array', scalar, arrayCount: count };
        }
    }

    return null;
}

export function isExplicitCppPlotType(type?: string): boolean {
    return parsePlotContainerType(type) !== null;
}

export class CppPlotExtractor implements ContainerExtractor {
    public readonly id = 'cpp-plot';

    public canExtract(target: ExtractionTarget): boolean {
        return isExplicitCppPlotType(target.type) ||
            (isBareQtVectorType(target.type) && Boolean(target.variablesReference));
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PlotVisualization | null> {
        let effectiveType = target.type;
        if (isBareQtVectorType(target.type)) {
            effectiveType = (await resolveQtVectorInnerType(target, context)) ?? undefined;
        }
        const parsed = parsePlotContainerType(effectiveType);
        if (!parsed) { return null; }

        const ptrInfo = unwrapCppPointerType(target.type);
        if (ptrInfo.kind === 'rawPtr') {
            const valPtr = parsePointerFromString(target.variable?.value);
            if ((valPtr !== null && isNullPointer(valPtr)) || /^\s*(?:0x0+|0|nullptr|NULL)\s*$/i.test(target.variable?.value ?? '')) {
                return null;
            }
        }

        let accessExpr = ptrInfo.kind === 'value' ? target.expression : `(*(${target.expression}))`;
        if (ptrInfo.kind === 'weakPtr') {
            const resolved = await resolveCppDerefExpression(target.expression, target.type, context);
            if (resolved) {
                accessExpr = resolved;
            } else if (context.source !== 'scan') {
                return null;
            } else {
                accessExpr = target.expression;
            }
        }

        const minCount = context.source === 'scan' ? 2 : 1;
        const runtime = selectCppDialect(context.dap.session).id;

        if (parsed.container === 'qt-polygonf' || parsed.container === 'qt-vec2d') {
            return await this.extractQtScatter(target, accessExpr, parsed, minCount, runtime, context);
        }

        const scalar = parsed.scalar;
        if (!scalar) { return null; }

        let dataPointer: string | null = null;
        let count = 0;
        let slotStride = scalar.elementBytes;
        let indirect = false;
        let label = '';

        if (parsed.container === 'std-vector') {
            label = `std::vector<${scalar.label}>`;
            let vectorVar = target.variablesReference
                ? { name: target.expression, value: target.variable?.value ?? '', variablesReference: target.variablesReference }
                : undefined;
            if (ptrInfo.kind !== 'value' && target.variablesReference) {
                const unwrapped = await unwrapCppVariable(
                    target.variablesReference,
                    context,
                    vars => vars.some(v => /^(?:_M_impl|__begin_|_Mypair|\[raw view\])$/i.test(v.name.trim())),
                    10,
                    { variableValue: target.variable?.value, type: target.type, expression: target.expression }
                );
                if (unwrapped.length === 0) { return null; }
                const innerMatch = unwrapped.find(v => /^(?:_M_impl|__begin_|_Mypair|\[raw view\])$/i.test(v.name.trim()));
                if (innerMatch) {
                    vectorVar = undefined;
                    const resolved = await parseStdVectorFromChildren(unwrapped, scalar.elementBytes, context);
                    if (resolved) {
                        dataPointer = resolved.dataPointer;
                        count = resolved.count;
                    }
                }
            }
            if (!dataPointer) {
                const vec = await readStdVectorBuffer(vectorVar, accessExpr, scalar.elementBytes, context);
                if (vec) {
                    dataPointer = vec.dataPointer;
                    count = vec.count;
                }
            }
        } else if (parsed.container === 'std-array') {
            count = parsed.arrayCount ?? 0;
            label = `std::array<${scalar.label}, ${count}>`;
            dataPointer = await readStdArrayBuffer(target, accessExpr, count, context);
        } else if (parsed.container === 'c-array') {
            count = parsed.arrayCount ?? 0;
            label = `${scalar.label}[${count}]`;
            dataPointer = await readCArrayBuffer(target, accessExpr, context);
        } else if (parsed.container === 'qt-scalar') {
            label = parsed.qtClassName ?? `QVector<${scalar.label}>`;
            const qtBuf = await readQtArrayContainer(target, accessExpr, scalar.elementBytes, context);
            if (qtBuf) {
                dataPointer = qtBuf.dataPointer;
                count = qtBuf.count;
                slotStride = qtBuf.slotStride;
                indirect = qtBuf.indirect;
            }
        }

        if (!dataPointer || isNullPointer(dataPointer) || count < minCount) {
            return null;
        }

        const elemBytes = scalar.elementBytes;
        const step = count > MAX_PLOT_POINTS ? Math.ceil(count / MAX_PLOT_POINTS) : 1;
        const sampledCount = Math.ceil(count / step);
        const y = new Float64Array(sampledCount);
        const x = step > 1 ? new Float64Array(sampledCount) : undefined;
        const totalBytes = count * slotStride;

        if (!indirect && totalBytes <= MAX_PLOT_READ_BYTES) {
            const raw = await readMemoryBytes(context.dap, dataPointer, totalBytes);
            if (!raw || raw.byteLength < (sampledCount - 1) * step * slotStride + elemBytes) { return null; }
            const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                y[i] = readScalarFromDataView(view, idx * slotStride, scalar.nativeFormat, true);
                if (x) { x[i] = idx; }
            }
        } else {
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                if (indirect) {
                    const ptrRaw = await readMemoryBytes(context.dap, dataPointer, 8, undefined, idx * slotStride);
                    if (!ptrRaw || ptrRaw.byteLength < 8) { return null; }
                    const elemPtr = `0x${new DataView(ptrRaw.buffer, ptrRaw.byteOffset, 8).getBigUint64(0, true).toString(16)}`;
                    if (isNullPointer(elemPtr)) { return null; }
                    const raw = await readMemoryBytes(context.dap, elemPtr, elemBytes);
                    if (!raw || raw.byteLength < elemBytes) { return null; }
                    y[i] = readScalarFromDataView(new DataView(raw.buffer, raw.byteOffset, raw.byteLength), 0, scalar.nativeFormat, true);
                } else {
                    const raw = await readMemoryBytes(context.dap, dataPointer, elemBytes, undefined, idx * slotStride);
                    if (!raw || raw.byteLength < elemBytes) { return null; }
                    y[i] = readScalarFromDataView(new DataView(raw.buffer, raw.byteOffset, raw.byteLength), 0, scalar.nativeFormat, true);
                }
                if (x) { x[i] = idx; }
            }
        }

        return buildPlotVisualization({
            id: context.createId(this.id, target.expression),
            name: target.expression,
            source: context.source,
            plotMode: 'line',
            x,
            y,
            totalPointCount: count,
            xLabel: 'Index',
            yLabel: target.expression,
            typeInfo: `${label} (${count} pts, 1D line)`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime
            }
        });
    }

    private async extractQtScatter(
        target: ExtractionTarget,
        accessExpr: string,
        parsed: ParsedPlotContainer,
        minCount: number,
        runtime: string,
        context: ExtractionContext
    ): Promise<PlotVisualization | null> {
        const isPolygonF = parsed.container === 'qt-polygonf';
        const elemBytes = isPolygonF ? 16 : 8; // QPointF: 2x double; QVector2D: 2x float
        const compBytes = isPolygonF ? 8 : 4;
        const qtBuf = await readQtArrayContainer(target, accessExpr, elemBytes, context);
        if (!qtBuf || isNullPointer(qtBuf.dataPointer) || qtBuf.count < minCount) {
            return null;
        }

        const count = qtBuf.count;
        const step = count > MAX_PLOT_POINTS ? Math.ceil(count / MAX_PLOT_POINTS) : 1;
        const sampledCount = Math.ceil(count / step);
        const x = new Float64Array(sampledCount);
        const y = new Float64Array(sampledCount);
        const slotStride = qtBuf.slotStride;
        const totalBytes = count * slotStride;

        if (!qtBuf.indirect && totalBytes <= MAX_PLOT_READ_BYTES) {
            const raw = await readMemoryBytes(context.dap, qtBuf.dataPointer, totalBytes);
            if (!raw || raw.byteLength < (sampledCount - 1) * step * slotStride + elemBytes) { return null; }
            const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
            for (let i = 0; i < sampledCount; i++) {
                const base = i * step * slotStride;
                x[i] = isPolygonF ? view.getFloat64(base, true) : view.getFloat32(base, true);
                y[i] = isPolygonF ? view.getFloat64(base + compBytes, true) : view.getFloat32(base + compBytes, true);
            }
        } else {
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                let elemRaw: Uint8Array | null;
                if (qtBuf.indirect) {
                    const ptrRaw = await readMemoryBytes(context.dap, qtBuf.dataPointer, 8, undefined, idx * slotStride);
                    if (!ptrRaw || ptrRaw.byteLength < 8) { return null; }
                    const elemPtr = `0x${new DataView(ptrRaw.buffer, ptrRaw.byteOffset, 8).getBigUint64(0, true).toString(16)}`;
                    if (isNullPointer(elemPtr)) { return null; }
                    elemRaw = await readMemoryBytes(context.dap, elemPtr, elemBytes);
                } else {
                    elemRaw = await readMemoryBytes(context.dap, qtBuf.dataPointer, elemBytes, undefined, idx * slotStride);
                }
                if (!elemRaw || elemRaw.byteLength < elemBytes) { return null; }
                const view = new DataView(elemRaw.buffer, elemRaw.byteOffset, elemRaw.byteLength);
                x[i] = isPolygonF ? view.getFloat64(0, true) : view.getFloat32(0, true);
                y[i] = isPolygonF ? view.getFloat64(compBytes, true) : view.getFloat32(compBytes, true);
            }
        }

        const label = parsed.qtClassName ?? (isPolygonF ? 'QPolygonF' : 'QVector<QVector2D>');
        return buildPlotVisualization({
            id: context.createId(this.id, target.expression),
            name: target.expression,
            source: context.source,
            plotMode: 'scatter',
            x,
            y,
            totalPointCount: count,
            xLabel: 'X',
            yLabel: 'Y',
            typeInfo: `${label} (${count} pts, 2D scatter)`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime
            }
        });
    }
}
