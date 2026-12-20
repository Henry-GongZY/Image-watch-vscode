import { NativeScalarFormat, ScalarType } from '../../core/visualization';
import { DapVariable } from '../../debug/types';
import { ExtractionContext } from '../types';
import { isNullPointer, parseIntegerFromString, parsePointerFromString } from '../cpp/cppMemoryHelpers';

export interface RustVecBuffer {
    dataPointer: string;
    length: number;
}

export interface RustScalarDescriptor {
    nativeFormat: NativeScalarFormat;
    displayDtype: ScalarType;
    elementBytes: number;
    label: string;
}

const RUST_SCALAR_MAP: Readonly<Record<string, RustScalarDescriptor>> = {
    u8: { nativeFormat: 'uint8', displayDtype: 'uint8', elementBytes: 1, label: 'u8' },
    i8: { nativeFormat: 'int8', displayDtype: 'uint8', elementBytes: 1, label: 'i8' },
    u16: { nativeFormat: 'uint16', displayDtype: 'uint16', elementBytes: 2, label: 'u16' },
    i16: { nativeFormat: 'int16', displayDtype: 'uint8', elementBytes: 2, label: 'i16' },
    u32: { nativeFormat: 'uint32', displayDtype: 'uint8', elementBytes: 4, label: 'u32' },
    i32: { nativeFormat: 'int32', displayDtype: 'uint8', elementBytes: 4, label: 'i32' },
    u64: { nativeFormat: 'uint64', displayDtype: 'uint8', elementBytes: 8, label: 'u64' },
    i64: { nativeFormat: 'int64', displayDtype: 'uint8', elementBytes: 8, label: 'i64' },
    f32: { nativeFormat: 'float32', displayDtype: 'uint8', elementBytes: 4, label: 'f32' },
    f64: { nativeFormat: 'float64', displayDtype: 'uint8', elementBytes: 8, label: 'f64' },
    bool: { nativeFormat: 'bool', displayDtype: 'uint8', elementBytes: 1, label: 'bool' }
};

export function parseRustScalarType(typeName?: string): RustScalarDescriptor | null {
    if (!typeName) { return null; }
    const cleaned = typeName.trim().toLowerCase().replace(/^.*::/, '');
    return RUST_SCALAR_MAP[cleaned] ?? null;
}

export async function unwrapRustPointerVar(
    variablesReference: number | undefined,
    context: ExtractionContext,
    stopPredicate: (children: readonly DapVariable[]) => boolean,
    maxDepth = 4
): Promise<readonly DapVariable[]> {
    if (!variablesReference) { return []; }
    const visited = new Set<number>([variablesReference]);
    let children = await context.dap.getVariables(variablesReference, 32);
    for (let depth = 0; depth < maxDepth; depth++) {
        if (stopPredicate(children)) { return children; }
        const next = children.find(child =>
            child.variablesReference > 0 &&
            !visited.has(child.variablesReference) &&
            /^(?:\*.*|value|deref|__0|0)$/i.test(child.name.trim())
        );
        if (!next) { return children; }
        visited.add(next.variablesReference);
        children = await context.dap.getVariables(next.variablesReference, 32);
    }
    return children;
}

export async function readRustVecBuffer(
    vecVar: DapVariable | undefined,
    context: ExtractionContext
): Promise<RustVecBuffer | null> {
    if (!vecVar?.variablesReference) { return null; }
    const children = await unwrapRustPointerVar(
        vecVar.variablesReference,
        context,
        vars => vars.some(v => /^(?:buf|len|length|size|data_ptr|ptr)$/i.test(v.name.trim()))
    );

    const lenVar = children.find(v => /^(?:len|length|size)$/i.test(v.name.trim()));
    const length = parseIntegerFromString(lenVar?.value);
    if (length === null || length < 0) { return null; }
    if (length === 0) { return { dataPointer: '0x0', length: 0 }; }

    // Direct slice (&[T]): data_ptr + length
    const directPtrVar = children.find(v => /^(?:data_ptr|ptr)$/i.test(v.name.trim()));
    if (directPtrVar) {
        const ptr = await followNestedPointerField(directPtrVar, context);
        if (ptr && !isNullPointer(ptr)) {
            return { dataPointer: ptr, length };
        }
    }

    // Vec<T> -> buf (RawVec<T>) -> [inner (RawVecInner)] -> ptr (Unique<T>) -> pointer (NonNull<T>) -> pointer (*const T)
    const bufVar = children.find(v => v.name.trim() === 'buf');
    if (bufVar?.variablesReference) {
        const ptr = await followNestedPointerField(bufVar, context);
        if (ptr && !isNullPointer(ptr)) {
            return { dataPointer: ptr, length };
        }
    }
    return null;
}

export async function followNestedPointerField(
    variable: DapVariable,
    context: ExtractionContext,
    maxDepth = 8
): Promise<string | null> {
    const directPtr = variable.memoryReference ?? parsePointerFromString(variable.value);
    const isRawPtrType = /^\s*\*(?:const|mut)\b/i.test(variable.type ?? '');
    if (directPtr && !isNullPointer(directPtr) && (!variable.variablesReference || isRawPtrType)) {
        return directPtr;
    }
    if (!variable.variablesReference) {
        return directPtr && !isNullPointer(directPtr) ? directPtr : null;
    }

    let current: readonly DapVariable[] = await context.dap.getVariables(variable.variablesReference, 16);
    for (let depth = 0; depth < maxDepth; depth++) {
        let advanced = false;
        for (const candidateName of ['pointer', 'data_ptr', 'ptr', 'inner']) {
            const found = current.find(v => v.name.trim() === candidateName);
            if (!found) { continue; }
            const ptr = found.memoryReference ?? parsePointerFromString(found.value);
            const foundRawPtr = /^\s*\*(?:const|mut)\b/i.test(found.type ?? '');
            if (found.name.trim() !== 'inner' && ptr && !isNullPointer(ptr) && (!found.variablesReference || foundRawPtr)) {
                return ptr;
            }
            if (found.name.trim() === 'pointer' && ptr && !isNullPointer(ptr) && !/\b(?:NonNull|Unique)\b/i.test(found.type ?? '')) {
                return ptr;
            }
            if (found.variablesReference) {
                current = await context.dap.getVariables(found.variablesReference, 16);
                advanced = true;
                break;
            }
            if (ptr && !isNullPointer(ptr)) { return ptr; }
        }
        if (advanced) { continue; }
        const single = current.length === 1 ? current[0] : undefined;
        if (single) {
            const ptr = single.memoryReference ?? parsePointerFromString(single.value);
            const singleRawPtr = /^\s*\*(?:const|mut)\b/i.test(single.type ?? '');
            if (ptr && !isNullPointer(ptr) && (!single.variablesReference || singleRawPtr)) {
                return ptr;
            }
            if (single.variablesReference && /^(?:pointer|ptr|__0|0)$/i.test(single.name.trim())) {
                current = await context.dap.getVariables(single.variablesReference, 16);
                continue;
            }
        }
        break;
    }
    return directPtr && !isNullPointer(directPtr) ? directPtr : null;
}

export async function readRustIntegerChildren(
    variablesReference: number | undefined,
    context: ExtractionContext,
    maxDepth = 4
): Promise<number[] | null> {
    if (!variablesReference) { return null; }
    let children = await context.dap.getVariables(variablesReference, 16);
    for (let depth = 0; depth < maxDepth; depth++) {
        const directInts = children
            .filter(v => /^(?:\[?\d+\]?|__\d+)$/.test(v.name.trim()))
            .map(v => parseIntegerFromString(v.value));
        if (directInts.length > 0 && directInts.every((v): v is number => v !== null)) {
            return directInts;
        }
        const wrapper = children.find(v =>
            v.variablesReference > 0 && /^(?:ix|__0|0|dims|dim|strides|value)$/i.test(v.name.trim())
        );
        if (!wrapper) { break; }
        children = await context.dap.getVariables(wrapper.variablesReference, 16);
    }
    return null;
}
