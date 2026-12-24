import { buildPlotVisualization, MAX_PLOT_POINTS } from '../../core/plot';
import { NativeScalarFormat, PlotVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    isNullPointer,
    readScalarFromDataView,
    readStdArrayBuffer,
    readStdVectorBuffer,
    resolveCppDerefExpression,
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

const PLOT_SCALAR_MAP: Readonly<Record<string, CppPlotScalarDescriptor>> = {
    float: { nativeFormat: 'float32', elementBytes: 4, label: 'float' },
    double: { nativeFormat: 'float64', elementBytes: 8, label: 'double' },
    'signed char': { nativeFormat: 'int8', elementBytes: 1, label: 'int8_t' },
    int8_t: { nativeFormat: 'int8', elementBytes: 1, label: 'int8_t' },
    'std::int8_t': { nativeFormat: 'int8', elementBytes: 1, label: 'int8_t' },
    'unsigned char': { nativeFormat: 'uint8', elementBytes: 1, label: 'uint8_t' },
    uint8_t: { nativeFormat: 'uint8', elementBytes: 1, label: 'uint8_t' },
    'std::uint8_t': { nativeFormat: 'uint8', elementBytes: 1, label: 'uint8_t' },
    short: { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    'short int': { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    int16_t: { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    'std::int16_t': { nativeFormat: 'int16', elementBytes: 2, label: 'int16_t' },
    'unsigned short': { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    'unsigned short int': { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    uint16_t: { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    'std::uint16_t': { nativeFormat: 'uint16', elementBytes: 2, label: 'uint16_t' },
    int: { nativeFormat: 'int32', elementBytes: 4, label: 'int32_t' },
    int32_t: { nativeFormat: 'int32', elementBytes: 4, label: 'int32_t' },
    'std::int32_t': { nativeFormat: 'int32', elementBytes: 4, label: 'int32_t' },
    'unsigned int': { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    unsigned: { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    uint32_t: { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    'std::uint32_t': { nativeFormat: 'uint32', elementBytes: 4, label: 'uint32_t' },
    long: { nativeFormat: 'int64', elementBytes: 8, label: 'long' },
    'long int': { nativeFormat: 'int64', elementBytes: 8, label: 'long' },
    'long long': { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    'long long int': { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    int64_t: { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    'std::int64_t': { nativeFormat: 'int64', elementBytes: 8, label: 'int64_t' },
    'unsigned long': { nativeFormat: 'uint64', elementBytes: 8, label: 'unsigned long' },
    'unsigned long int': { nativeFormat: 'uint64', elementBytes: 8, label: 'unsigned long' },
    'unsigned long long': { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    'unsigned long long int': { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    uint64_t: { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' },
    'std::uint64_t': { nativeFormat: 'uint64', elementBytes: 8, label: 'uint64_t' }
};

interface ParsedPlotContainer {
    container: 'vector' | 'array';
    scalar: CppPlotScalarDescriptor;
    arrayCount?: number;
}

function parsePlotContainerType(type?: string): ParsedPlotContainer | null {
    if (!type) { return null; }
    const { innerType } = unwrapCppPointerType(type);
    if (!innerType) { return null; }
    const vecMatch = /^std::(?:__1::|__cxx11::)?vector\s*<([\s\S]+)>$/i.exec(innerType);
    if (vecMatch) {
        const args = splitTopLevelTemplateArgs(vecMatch[1]);
        const elem = (args[0] ?? '').replace(/\b(?:const|volatile)\b/gi, '').replace(/\s+/g, ' ').trim();
        const scalar = PLOT_SCALAR_MAP[elem];
        return scalar ? { container: 'vector', scalar } : null;
    }
    const arrMatch = /^std::(?:__1::|__cxx11::)?array\s*<([\s\S]+)>$/i.exec(innerType);
    if (arrMatch) {
        const args = splitTopLevelTemplateArgs(arrMatch[1]);
        const elem = (args[0] ?? '').replace(/\b(?:const|volatile)\b/gi, '').replace(/\s+/g, ' ').trim();
        const scalar = PLOT_SCALAR_MAP[elem];
        const count = args[1] ? Number.parseInt(args[1].trim().replace(/[uUlL]+$/, ''), 10) : 0;
        if (scalar && Number.isInteger(count) && count > 0) {
            return { container: 'array', scalar, arrayCount: count };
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
        return isExplicitCppPlotType(target.type);
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PlotVisualization | null> {
        const parsed = parsePlotContainerType(target.type);
        if (!parsed) { return null; }

        const ptrInfo = unwrapCppPointerType(target.type);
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

        let dataPointer: string | null = null;
        let count = 0;
        if (parsed.container === 'vector') {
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
                const innerMatch = unwrapped.find(v => /^(?:_M_impl|__begin_|_Mypair)$/i.test(v.name.trim()));
                if (innerMatch) {
                    vectorVar = undefined;
                    const resolved = await this.readVectorFromUnwrapped(unwrapped, parsed.scalar.elementBytes, context);
                    if (resolved) {
                        dataPointer = resolved.dataPointer;
                        count = resolved.count;
                    }
                }
            }
            if (!dataPointer) {
                const vec = await readStdVectorBuffer(vectorVar, accessExpr, parsed.scalar.elementBytes, context);
                if (vec) {
                    dataPointer = vec.dataPointer;
                    count = vec.count;
                }
            }
        } else {
            count = parsed.arrayCount ?? 0;
            dataPointer = await readStdArrayBuffer(target, accessExpr, count, context);
        }

        const minCount = context.source === 'scan' ? 2 : 1;
        if (!dataPointer || isNullPointer(dataPointer) || count < minCount) {
            return null;
        }

        const elemBytes = parsed.scalar.elementBytes;
        const totalBytes = count * elemBytes;
        const step = count > MAX_PLOT_POINTS ? Math.ceil(count / MAX_PLOT_POINTS) : 1;
        const sampledCount = Math.ceil(count / step);
        const y = new Float64Array(sampledCount);
        const x = step > 1 ? new Float64Array(sampledCount) : undefined;

        if (totalBytes <= MAX_PLOT_READ_BYTES) {
            const raw = await readMemoryBytes(context.dap, dataPointer, totalBytes);
            if (!raw || raw.byteLength < totalBytes) { return null; }
            const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                y[i] = readScalarFromDataView(view, idx * elemBytes, parsed.scalar.nativeFormat, true);
                if (x) { x[i] = idx; }
            }
        } else {
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                const raw = await readMemoryBytes(context.dap, dataPointer, elemBytes, undefined, idx * elemBytes);
                if (!raw || raw.byteLength < elemBytes) { return null; }
                const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                y[i] = readScalarFromDataView(view, 0, parsed.scalar.nativeFormat, true);
                if (x) { x[i] = idx; }
            }
        }

        const label = parsed.container === 'array'
            ? `std::array<${parsed.scalar.label}, ${count}>`
            : `std::vector<${parsed.scalar.label}>`;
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
                runtime: selectCppDialect(context.dap.session).id
            }
        });
    }

    private async readVectorFromUnwrapped(
        children: readonly import('../../debug/types').DapVariable[],
        elementBytes: number,
        context: ExtractionContext
    ): Promise<{ dataPointer: string; count: number } | null> {
        const mImpl = children.find(v => v.name === '_M_impl');
        if (mImpl?.variablesReference) {
            const sub = await context.dap.getVariables(mImpl.variablesReference, 16);
            const start = sub.find(v => v.name === '_M_start');
            const finish = sub.find(v => v.name === '_M_finish');
            const startPtr = start?.memoryReference ?? /0x[0-9a-f]+/i.exec(start?.value ?? '')?.[0];
            const endPtr = finish?.memoryReference ?? /0x[0-9a-f]+/i.exec(finish?.value ?? '')?.[0];
            if (startPtr && endPtr) {
                try {
                    const span = Number(BigInt(endPtr) - BigInt(startPtr));
                    if (span > 0 && span % elementBytes === 0) {
                        return { dataPointer: startPtr, count: span / elementBytes };
                    }
                } catch {
                    return null;
                }
            }
        }
        return null;
    }
}
