import { createHash } from 'crypto';
import { ChannelOrder, DapImageDataSource, NativeScalarFormat, ScalarType } from '../../core/visualization';
import { DapClient } from '../../debug/dapClient';
import { readRawNativeMemoryRegion } from '../../debug/imageRegion';
import { readMemoryBytes } from '../../debug/memory';
import { isFloatNativeFormat, encodeNativePixelsForDisplay, formatFloatHealthWarning, shouldScaleFloatTo255 } from '../../debug/nativeScalar';
import { DapVariable } from '../../debug/types';
import { ExtractionContext, ExtractionTarget } from '../types';
import {
    CppPointerKind,
    splitTopLevelTemplateArgs,
    unwrapCppPointerType
} from './cppTypeUtils';

export { CppPointerKind, splitTopLevelTemplateArgs, unwrapCppPointerType };

const MAX_SAMPLE_COLUMNS = 64;
const MAX_SAMPLE_ROWS = 64;

export interface StdVectorBuffer {
    dataPointer: string;
    count: number;
    endPointer?: string;
    byteSpan?: number;
}

export function parsePointerFromString(value?: string): string | null {
    if (!value) { return null; }
    const match = /\b(0x[0-9a-f]+)\b/i.exec(value);
    return match ? match[1] : null;
}

export function isNullPointer(ptr?: string | null): boolean {
    return !ptr || /^0x0+$/i.test(ptr.trim());
}

export function parsePointerBigInt(ptr?: string | null): bigint | null {
    if (!ptr || isNullPointer(ptr)) { return null; }
    try {
        return BigInt(ptr.trim());
    } catch {
        return null;
    }
}

export function parseIntegerFromString(value?: string): number | null {
    if (!value) { return null; }
    const trimmed = value.trim();
    if (!trimmed || /optimized out|unavailable|cannot access/i.test(trimmed)) { return null; }
    const hexMatch = /^0x([0-9a-f]+)$/i.exec(trimmed);
    if (hexMatch) {
        const parsed = Number.parseInt(hexMatch[1], 16);
        return Number.isSafeInteger(parsed) ? parsed : null;
    }
    const decMatch = /^(-?\d+)\b/.exec(trimmed);
    if (!decMatch) { return null; }
    const parsed = Number.parseInt(decMatch[1], 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

export interface UnwrapCppOptions {
    variableValue?: string;
    type?: string;
    expression?: string;
}

const POINTER_CHILD_NAMES = /^(?:_M_ptr|_Ptr|__ptr_|_M_head_impl|px|ptr|\[ptr\]|get\(\))$/i;
const BASE_WRAPPER_NAMES = /^(?:\*.*|\[0\]|value|deref|get\(\)|_M_ptr|_Ptr|__ptr_|px|ptr|\[ptr\]|obj|target_|_M_t|_M_head_impl|__value_|_Myval2|_Mypair|std::shared_ptr\b|std::weak_ptr\b|std::unique_ptr\b|std::__shared_ptr\b|std::__weak_ptr\b|std::_Ptr_base\b|std::__uniq_ptr_data\b|std::__uniq_ptr_impl\b|std::_Tuple_impl\b|std::_Head_base\b|std::__compressed_pair\b|std::_Compressed_pair\b|QPaintDevice\b|QArrayData\b|QTypedArrayData\b|QVector<|QList<|QPolygonF\b|QListData\b|<anonymous\s+(?:union|struct)>|Eigen::PlainObjectBase\b|Eigen::MatrixBase\b|Eigen::MapBase\b|pcl::PointCloud\b|open3d::geometry::PointCloud\b|at::TensorBase\b)/i;

function getChildPointer(child: DapVariable): string | null {
    return child.memoryReference ?? parsePointerFromString(child.value);
}

async function checkRefcountExpired(
    children: readonly DapVariable[],
    context: ExtractionContext,
    visited: Set<number>,
    depth: number
): Promise<boolean | null> {
    if (depth > 6) { return null; }

    // 1. libstdc++: _M_refcount -> _M_pi -> _M_use_count
    const mRefcount = children.find(c => c.name === '_M_refcount');
    if (mRefcount) {
        if (mRefcount.variablesReference > 0 && !visited.has(mRefcount.variablesReference)) {
            visited.add(mRefcount.variablesReference);
            const rcChildren = await context.dap.getVariables(mRefcount.variablesReference, 16);
            const mPi = rcChildren.find(c => c.name === '_M_pi');
            if (mPi) {
                if (isNullPointer(getChildPointer(mPi))) { return true; }
                if (mPi.variablesReference > 0 && !visited.has(mPi.variablesReference)) {
                    visited.add(mPi.variablesReference);
                    const piChildren = await context.dap.getVariables(mPi.variablesReference, 16);
                    const useCountVar = piChildren.find(c => c.name === '_M_use_count');
                    if (useCountVar) {
                        const val = parseIntegerFromString(useCountVar.value);
                        if (val !== null) { return val <= 0; }
                    }
                }
            }
        }
    }

    // 2. libc++: __cntrl_ -> __shared_owners_ (stored as count - 1)
    const cntrl = children.find(c => c.name === '__cntrl_');
    if (cntrl) {
        if (isNullPointer(getChildPointer(cntrl))) { return true; }
        if (cntrl.variablesReference > 0 && !visited.has(cntrl.variablesReference)) {
            visited.add(cntrl.variablesReference);
            const cntrlChildren = await context.dap.getVariables(cntrl.variablesReference, 16);
            const owners = cntrlChildren.find(c => c.name === '__shared_owners_');
            if (owners) {
                const val = parseIntegerFromString(owners.value);
                if (val !== null) { return val < 0; }
            }
        }
    }

    // 3. MSVC STL: _Rep -> _Uses
    const rep = children.find(c => c.name === '_Rep');
    if (rep) {
        if (isNullPointer(getChildPointer(rep))) { return true; }
        if (rep.variablesReference > 0 && !visited.has(rep.variablesReference)) {
            visited.add(rep.variablesReference);
            const repChildren = await context.dap.getVariables(rep.variablesReference, 16);
            const uses = repChildren.find(c => c.name === '_Uses');
            if (uses) {
                const val = parseIntegerFromString(uses.value);
                if (val !== null) { return val <= 0; }
            }
        }
    }

    // 4. Recurse into base classes / [Raw View]
    for (const child of children) {
        if (child.variablesReference <= 0 || visited.has(child.variablesReference)) { continue; }
        const name = child.name.trim();
        if (/^(?:\[(?:raw view|raw|members)\]|std::__weak_ptr\b|std::_Ptr_base\b|std::__shared_ptr\b)/i.test(name)) {
            visited.add(child.variablesReference);
            const sub = await context.dap.getVariables(child.variablesReference, 32);
            const res = await checkRefcountExpired(sub, context, visited, depth + 1);
            if (res !== null) { return res; }
        }
    }

    return null;
}

export async function isWeakPtrExpired(
    children: readonly DapVariable[],
    variableValue: string | undefined,
    context: ExtractionContext,
    expression?: string
): Promise<boolean> {
    if (variableValue && /\bexpired\b|use count 0\b/i.test(variableValue)) {
        return true;
    }
    const result = await checkRefcountExpired(children, context, new Set<number>(), 0);
    if (result !== null) { return result; }
    if (variableValue && /use count [1-9]/i.test(variableValue)) {
        return false;
    }
    if (expression) {
        const refcountProbes = [
            `(int)((${expression})._M_refcount._M_pi == 0 || (${expression})._M_refcount._M_pi->_M_use_count <= 0)`,
            `(int)((${expression}).__cntrl_ == 0 || (${expression}).__cntrl_->__shared_owners_ < 0)`,
            `(int)((${expression})._Rep == 0 || (${expression})._Rep->_Uses <= 0)`
        ];
        for (const probeExpr of refcountProbes) {
            try {
                const res = await context.dap.evaluate(probeExpr, context.frameId, 'watch');
                const flag = parseIntegerFromString(res.result);
                if (flag === 1) { return true; }
                if (flag === 0) { return false; }
            } catch {
                // Try next STL ABI layout.
            }
        }
    }
    return false;
}

export async function resolveCppDerefExpression(
    expression: string,
    type: string | undefined,
    context: ExtractionContext
): Promise<string | null> {
    const { kind } = unwrapCppPointerType(type);
    if (kind === 'value') { return expression; }
    if (kind === 'rawPtr' || kind === 'sharedPtr' || kind === 'uniquePtr' || kind === 'cvPtr') {
        return `(*(${expression}))`;
    }
    // weak_ptr cannot use operator* in C++; probe pure refcount/pointer fields.
    const expiryProbes: readonly { expiredExpr: string; ptrExpr: string }[] = [
        {
            expiredExpr: `(int)((${expression})._M_refcount._M_pi == 0 || (${expression})._M_refcount._M_pi->_M_use_count <= 0)`,
            ptrExpr: `(${expression})._M_ptr`
        },
        {
            expiredExpr: `(int)((${expression}).__cntrl_ == 0 || (${expression}).__cntrl_->__shared_owners_ < 0)`,
            ptrExpr: `(${expression}).__ptr_`
        },
        {
            expiredExpr: `(int)((${expression})._Rep == 0 || (${expression})._Rep->_Uses <= 0)`,
            ptrExpr: `(${expression})._Ptr`
        }
    ];
    for (const probe of expiryProbes) {
        try {
            const expRes = await context.dap.evaluate(probe.expiredExpr, context.frameId, 'watch');
            const expiredFlag = parseIntegerFromString(expRes.result);
            if (expiredFlag === 1) { return null; }
            if (expiredFlag === 0) {
                const ptrRes = await context.dap.evaluate(`(const void*)(${probe.ptrExpr})`, context.frameId, 'watch');
                const ptr = ptrRes.memoryReference ?? parsePointerFromString(ptrRes.result);
                if (ptr && !isNullPointer(ptr)) {
                    return `(*(${probe.ptrExpr}))`;
                }
                return null;
            }
        } catch {
            // Try next STL ABI layout.
        }
    }
    return null;
}

export async function unwrapCppVariable(
    variablesReference: number | undefined,
    context: ExtractionContext,
    stopPredicate: (children: readonly DapVariable[]) => boolean,
    maxDepth = 10,
    options?: UnwrapCppOptions
): Promise<readonly DapVariable[]> {
    if (!variablesReference) { return []; }
    const visited = new Set<number>([variablesReference]);
    let children = await context.dap.getVariables(variablesReference);

    if (options?.type && unwrapCppPointerType(options.type).kind === 'weakPtr') {
        if (await isWeakPtrExpired(children, options.variableValue, context, options.expression)) {
            return [];
        }
    }

    for (let depth = 0; depth < maxDepth; depth++) {
        if (stopPredicate(children)) { return children; }

        const rawView = children.find(child =>
            child.variablesReference > 0 &&
            !visited.has(child.variablesReference) &&
            /^\[(?:raw view|raw|members)\]$/i.test(child.name.trim())
        );
        if (rawView) {
            visited.add(rawView.variablesReference);
            const rawChildren = await context.dap.getVariables(rawView.variablesReference);
            const rawNames = new Set(rawChildren.map(child => child.name.toLowerCase()));
            children = [
                ...rawChildren,
                ...children.filter(child => child !== rawView && !rawNames.has(child.name.toLowerCase()))
            ];
            continue;
        }

        const unwrapTarget = children.find(child => {
            if (child.variablesReference <= 0 || visited.has(child.variablesReference)) { return false; }
            const name = child.name.trim();
            if (/^(?:data|m_data|points|points_|colors_|data_ptr_)$/i.test(name)) { return false; }
            return BASE_WRAPPER_NAMES.test(name);
        });
        if (!unwrapTarget) { return children; }

        const targetName = unwrapTarget.name.trim();
        if (POINTER_CHILD_NAMES.test(targetName)) {
            const addr = getChildPointer(unwrapTarget);
            if ((addr !== null && isNullPointer(addr)) || /^\s*(?:0x0+|0|nullptr|NULL)\s*$/i.test(unwrapTarget.value ?? '')) {
                return [];
            }
        }
        visited.add(unwrapTarget.variablesReference);
        children = await context.dap.getVariables(unwrapTarget.variablesReference);
    }
    return children;
}

export async function readStdVectorBuffer(
    vectorVar: DapVariable | undefined,
    expression: string | undefined,
    elementBytesHint: number | undefined,
    context: ExtractionContext
): Promise<StdVectorBuffer | null> {
    if (vectorVar?.variablesReference) {
        const parsed = await parseStdVectorChildren(vectorVar.variablesReference, elementBytesHint, context);
        if (parsed) { return parsed; }
    }
    if (expression && context.source === 'scan') {
        const layouts: readonly { start: string; end: string }[] = [
            { start: `(${expression})._M_impl._M_start`, end: `(${expression})._M_impl._M_finish` },
            { start: `(${expression}).__begin_`, end: `(${expression}).__end_` },
            { start: `(${expression})._Mypair._Myval2._Myfirst`, end: `(${expression})._Mypair._Myval2._Mylast` }
        ];
        for (const layout of layouts) {
            try {
                const startRes = await context.dap.evaluate(`(const void*)(${layout.start})`, context.frameId, 'watch');
                const endRes = await context.dap.evaluate(`(const void*)(${layout.end})`, context.frameId, 'watch');
                const startPtr = startRes.memoryReference ?? parsePointerFromString(startRes.result);
                const endPtr = endRes.memoryReference ?? parsePointerFromString(endRes.result);
                const startBig = parsePointerBigInt(startPtr);
                const endBig = parsePointerBigInt(endPtr);
                if (startPtr && startBig !== null && endBig !== null && endBig >= startBig) {
                    const byteSpan = Number(endBig - startBig);
                    const sizeMatch = /length\s+(\d+)/i.exec(vectorVar?.value ?? '');
                    const count = sizeMatch
                        ? Number.parseInt(sizeMatch[1], 10)
                        : (elementBytesHint && elementBytesHint > 0 && byteSpan % elementBytesHint === 0 ? byteSpan / elementBytesHint : 0);
                    if (count > 0) {
                        return { dataPointer: startPtr, count, endPointer: endPtr ?? undefined, byteSpan };
                    }
                    if (byteSpan === 0) { return { dataPointer: '0x0', count: 0 }; }
                }
            } catch {
                // Try next STL ABI layout.
            }
        }
    }
    if (expression && context.source !== 'scan') {
        try {
            const countRes = await context.dap.evaluate(`(long long)((${expression}).size())`, context.frameId, 'watch');
            const count = parseIntegerFromString(countRes.result);
            if (count === null || count < 0) { return null; }
            if (count === 0) { return { dataPointer: '0x0', count: 0 }; }
            const dataRes = await context.dap.evaluate(`(const void*)((${expression}).data())`, context.frameId, 'watch');
            const ptr = dataRes.memoryReference ?? parsePointerFromString(dataRes.result);
            if (ptr && !isNullPointer(ptr)) {
                return { dataPointer: ptr, count };
            }
        } catch {
            return null;
        }
    }
    return null;
}

export async function parseStdVectorFromChildren(
    children: readonly DapVariable[],
    elementBytesHint: number | undefined,
    context: ExtractionContext
): Promise<StdVectorBuffer | null> {
    // 1. Direct libstdc++ (_M_impl -> _M_start / _M_finish)
    const mImpl = children.find(child => child.name === '_M_impl');
    if (mImpl?.variablesReference) {
        const implChildren = await context.dap.getVariables(mImpl.variablesReference, 32);
        const startVar = implChildren.find(child => child.name === '_M_start');
        const finishVar = implChildren.find(child => child.name === '_M_finish');
        const res = computeVectorRange(startVar, finishVar, elementBytesHint, children);
        if (res) { return res; }
    }

    // 2. Direct libc++ (__begin_ / __end_)
    const beginVar = children.find(child => child.name === '__begin_');
    const endVar = children.find(child => child.name === '__end_');
    if (beginVar && endVar) {
        const res = computeVectorRange(beginVar, endVar, elementBytesHint, children);
        if (res) { return res; }
    }

    // 3. MSVC STL (_Mypair -> _Myval2 -> _Myfirst / _Mylast)
    const myPair = children.find(child => child.name === '_Mypair');
    if (myPair?.variablesReference) {
        const pairChildren = await context.dap.getVariables(myPair.variablesReference, 32);
        const myVal2 = pairChildren.find(child => child.name === '_Myval2');
        if (myVal2?.variablesReference) {
            const valChildren = await context.dap.getVariables(myVal2.variablesReference, 32);
            const firstVar = valChildren.find(child => child.name === '_Myfirst');
            const lastVar = valChildren.find(child => child.name === '_Mylast');
            const res = computeVectorRange(firstVar, lastVar, elementBytesHint, children);
            if (res) { return res; }
        }
    }

    // 4. Natvis / pretty-printer [Raw View] fallback
    const rawView = children.find(child => /^\[(?:raw view|raw)\]$/i.test(child.name.trim()));
    if (rawView?.variablesReference) {
        return await parseStdVectorChildren(rawView.variablesReference, elementBytesHint, context);
    }

    // 5. Pretty-printer direct start/finish or [size]/[data]
    const directStart = children.find(child => /^(?:_M_start|__begin_|_Myfirst|data|begin)$/i.test(child.name));
    const directFinish = children.find(child => /^(?:_M_finish|__end_|_Mylast|end)$/i.test(child.name));
    if (directStart && directFinish) {
        return computeVectorRange(directStart, directFinish, elementBytesHint, children);
    }
    const sizeVar = children.find(child => /^(?:\[size\]|size)$/i.test(child.name));
    const sizeVal = parseIntegerFromString(sizeVar?.value);
    if (directStart && sizeVal !== null && sizeVal >= 0) {
        const ptr = directStart.memoryReference ?? parsePointerFromString(directStart.value);
        if (ptr && !isNullPointer(ptr)) {
            return { dataPointer: ptr, count: sizeVal };
        }
    }
    return null;
}

async function parseStdVectorChildren(
    ref: number,
    elementBytesHint: number | undefined,
    context: ExtractionContext
): Promise<StdVectorBuffer | null> {
    const children = await context.dap.getVariables(ref, 64);
    return await parseStdVectorFromChildren(children, elementBytesHint, context);
}

function computeVectorRange(
    startVar: DapVariable | undefined,
    endVar: DapVariable | undefined,
    elementBytesHint: number | undefined,
    containerChildren: readonly DapVariable[]
): StdVectorBuffer | null {
    const startPtr = startVar?.memoryReference ?? parsePointerFromString(startVar?.value);
    const endPtr = endVar?.memoryReference ?? parsePointerFromString(endVar?.value);
    const startBig = parsePointerBigInt(startPtr);
    const endBig = parsePointerBigInt(endPtr);

    if (startPtr && startBig !== null && endBig !== null && endBig >= startBig) {
        const byteSpanBig = endBig - startBig;
        if (byteSpanBig > BigInt(Number.MAX_SAFE_INTEGER)) { return null; }
        const byteSpan = Number(byteSpanBig);
        const sizeVar = containerChildren.find(child => /^(?:\[size\]|size)$/i.test(child.name));
        const hintedSize = parseIntegerFromString(sizeVar?.value);
        if (hintedSize !== null && hintedSize >= 0) {
            return { dataPointer: startPtr, count: hintedSize, endPointer: endPtr ?? undefined, byteSpan };
        }
        if (elementBytesHint && elementBytesHint > 0 && byteSpan % elementBytesHint === 0) {
            return { dataPointer: startPtr, count: byteSpan / elementBytesHint, endPointer: endPtr ?? undefined, byteSpan };
        }
    }
    if (!startPtr && (!endPtr || isNullPointer(endPtr))) {
        return { dataPointer: '0x0', count: 0 };
    }
    return null;
}

export async function fingerprintDirectNativeImageWithHealth(
    dap: DapClient,
    width: number,
    height: number,
    channels: number,
    displayDtype: ScalarType,
    channelOrder: ChannelOrder,
    nativeFormat: NativeScalarFormat,
    dataSource: DapImageDataSource
): Promise<{ fingerprint: string; healthWarning: string } | null> {
    const stepX = Math.max(1, Math.ceil(width / MAX_SAMPLE_COLUMNS));
    const stepY = Math.max(1, Math.ceil(height / MAX_SAMPLE_ROWS));
    const sampleW = Math.ceil(width / stepX);
    const sampleH = Math.ceil(height / stepY);
    const rawSample = await readRawNativeMemoryRegion(
        dap,
        dataSource,
        { x: 0, y: 0, width: sampleW, height: sampleH, stepX, stepY },
        channels,
        displayDtype
    );
    if (!rawSample) { return null; }
    if (displayDtype === 'uint8' && isFloatNativeFormat(nativeFormat)) {
        dataSource.conversion = shouldScaleFloatTo255(rawSample, nativeFormat) ? 'scale-255-uint8' : 'clamp-uint8';
    }
    const healthWarning = formatFloatHealthWarning(rawSample, nativeFormat);
    const displaySample = encodeNativePixelsForDisplay(rawSample, nativeFormat, displayDtype, dataSource.conversion);
    const hash = createHash('sha256');
    hash.update(`${width}x${height}:${channels}:${displayDtype}:${channelOrder}:`);
    hash.update(displaySample);
    return { fingerprint: hash.digest('hex').slice(0, 24), healthWarning };
}

export async function fingerprintDirectNativeImage(
    dap: DapClient,
    width: number,
    height: number,
    channels: number,
    displayDtype: ScalarType,
    channelOrder: ChannelOrder,
    nativeFormat: NativeScalarFormat,
    dataSource: DapImageDataSource
): Promise<string | null> {
    const result = await fingerprintDirectNativeImageWithHealth(
        dap,
        width,
        height,
        channels,
        displayDtype,
        channelOrder,
        nativeFormat,
        dataSource
    );
    return result ? result.fingerprint : null;
}

export async function readStdArrayBuffer(
    target: ExtractionTarget,
    accessExpr: string,
    _count: number,
    context: ExtractionContext
): Promise<string | null> {
    if (target.variablesReference) {
        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => /^(?:_M_elems|__elems_|_Elems|\[0\]|0)$/i.test(v.name.trim())),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (unwrapCppPointerType(target.type).kind !== 'value' && children.length === 0) {
            return null;
        }
        const elems = children.find(v => /^(?:_M_elems|__elems_|_Elems)$/i.test(v.name.trim()));
        if (elems) {
            const direct = getChildPointer(elems);
            if (direct && !isNullPointer(direct)) { return direct; }
            if (elems.variablesReference > 0) {
                const sub = await context.dap.getVariables(elems.variablesReference, 4);
                const first = sub.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
                const firstPtr = first ? getChildPointer(first) : null;
                if (firstPtr && !isNullPointer(firstPtr)) { return firstPtr; }
            }
        }
        const firstDirect = children.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
        const firstDirectPtr = firstDirect ? getChildPointer(firstDirect) : null;
        if (firstDirectPtr && !isNullPointer(firstDirectPtr)) { return firstDirectPtr; }
    }

    const candidates = [
        `(const void*)(&((${accessExpr})._M_elems[0]))`,
        `(const void*)(&((${accessExpr}).__elems_[0]))`,
        `(const void*)(&((${accessExpr})._Elems[0]))`,
        `(const void*)(&((${accessExpr})[0]))`
    ];
    for (const expr of candidates) {
        try {
            const res = await context.dap.evaluate(expr, context.frameId, 'watch');
            const ptr = res.memoryReference ?? parsePointerFromString(res.result);
            if (ptr && !isNullPointer(ptr)) { return ptr; }
        } catch {
            // Try next std::array layout candidate.
        }
    }
    return null;
}

export interface QtArrayBuffer {
    dataPointer: string;
    count: number;
    slotStride: number;
    indirect: boolean;
}

function isExplicitNullValue(value?: string): boolean {
    return Boolean(value && /^\s*(?:0x0+|0|nullptr|NULL)\s*$/i.test(value));
}

export async function readCArrayBuffer(
    target: ExtractionTarget,
    accessExpr: string,
    context: ExtractionContext
): Promise<string | null> {
    const { kind } = unwrapCppPointerType(target.type);

    if (kind === 'rawPtr') {
        const valPtr = parsePointerFromString(target.variable?.value);
        if ((valPtr !== null && isNullPointer(valPtr)) || isExplicitNullValue(target.variable?.value)) {
            return null;
        }
        if (valPtr && !isNullPointer(valPtr)) {
            return valPtr;
        }
        if (target.variablesReference) {
            const children = await context.dap.getVariables(target.variablesReference, 4);
            const first = children.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
            const firstPtr = first ? getChildPointer(first) : null;
            if (firstPtr && !isNullPointer(firstPtr)) { return firstPtr; }
        }
        try {
            const res = await context.dap.evaluate(`(const void*)(${target.expression})`, context.frameId, 'watch');
            const ptr = res.memoryReference ?? parsePointerFromString(res.result);
            if (ptr && !isNullPointer(ptr)) { return ptr; }
        } catch {
            // Fall through.
        }
        return null;
    }

    if (kind === 'value') {
        const directMem = target.variable?.memoryReference;
        if (directMem && !isNullPointer(directMem)) { return directMem; }
        if (target.variablesReference) {
            const children = await context.dap.getVariables(target.variablesReference, 4);
            const first = children.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
            const firstPtr = first ? getChildPointer(first) : null;
            if (firstPtr && !isNullPointer(firstPtr)) { return firstPtr; }
        }
        try {
            const res = await context.dap.evaluate(`(const void*)(&((${accessExpr})[0]))`, context.frameId, 'watch');
            const ptr = res.memoryReference ?? parsePointerFromString(res.result);
            if (ptr && !isNullPointer(ptr)) { return ptr; }
        } catch {
            // Fall through.
        }
        return null;
    }

    // Smart pointer to C array: shared_ptr<T[N]>, unique_ptr<T[N]>, weak_ptr<T[N]>, cv::Ptr<T[N]>
    if (target.variablesReference) {
        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => POINTER_CHILD_NAMES.test(v.name.trim()) || /^\[0\]$|^0$/.test(v.name.trim())),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (children.length === 0) { return null; }
        const ptrChild = children.find(v => POINTER_CHILD_NAMES.test(v.name.trim()));
        if (ptrChild) {
            const addr = parsePointerFromString(ptrChild.value) ?? ptrChild.memoryReference ?? null;
            if ((addr !== null && isNullPointer(addr)) || isExplicitNullValue(ptrChild.value)) {
                return null;
            }
            if (addr && !isNullPointer(addr)) { return addr; }
            if (ptrChild.variablesReference > 0) {
                const sub = await context.dap.getVariables(ptrChild.variablesReference, 4);
                const first = sub.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
                const firstPtr = first ? getChildPointer(first) : null;
                if (firstPtr && !isNullPointer(firstPtr)) { return firstPtr; }
            }
        }
        const firstDirect = children.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
        const firstDirectPtr = firstDirect ? getChildPointer(firstDirect) : null;
        if (firstDirectPtr && !isNullPointer(firstDirectPtr)) { return firstDirectPtr; }
        return null;
    }

    if (kind === 'weakPtr') {
        const deref = await resolveCppDerefExpression(target.expression, target.type, context);
        if (!deref) { return null; }
        try {
            const res = await context.dap.evaluate(`(const void*)(&((${deref})[0]))`, context.frameId, 'watch');
            const ptr = res.memoryReference ?? parsePointerFromString(res.result);
            if (ptr && !isNullPointer(ptr)) { return ptr; }
        } catch {
            // Fall through.
        }
        return null;
    }

    const candidates = [
        `(const void*)((${target.expression})._M_ptr)`,
        `(const void*)((${target.expression}).__ptr_)`,
        `(const void*)((${target.expression})._Ptr)`,
        `(const void*)((${target.expression})._M_t._M_t._M_head_impl)`,
        `(const void*)((${target.expression}).get())`
    ];
    for (const expr of candidates) {
        try {
            const res = await context.dap.evaluate(expr, context.frameId, 'watch');
            const ptr = res.memoryReference ?? parsePointerFromString(res.result);
            if (ptr && !isNullPointer(ptr)) { return ptr; }
        } catch {
            // Try next smart-pointer ABI layout.
        }
    }
    return null;
}

export async function readQtArrayContainer(
    target: ExtractionTarget,
    accessExpr: string,
    elementBytes: number,
    context: ExtractionContext
): Promise<QtArrayBuffer | null> {
    const { kind } = unwrapCppPointerType(target.type);
    if (kind === 'rawPtr') {
        const valPtr = parsePointerFromString(target.variable?.value);
        if ((valPtr !== null && isNullPointer(valPtr)) || isExplicitNullValue(target.variable?.value)) {
            return null;
        }
    }

    let dataPointer: string | null = null;
    let count = 0;
    let slotStride = elementBytes;
    let indirect = false;

    if (target.variablesReference) {
        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'd' || v.name === 'p' || /^(?:\[size\]|size)$/i.test(v.name)),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (children.length === 0) { return null; }

        let dVar = children.find(v => v.name === 'd');
        if (!dVar) {
            const pVar = children.find(v => v.name === 'p');
            if (pVar?.variablesReference) {
                const pChildren = await unwrapCppVariable(
                    pVar.variablesReference,
                    context,
                    vars => vars.some(v => v.name === 'd'),
                    4
                );
                dVar = pChildren.find(v => v.name === 'd');
            }
        }

        if (dVar) {
            const dBasePtr = dVar.memoryReference ?? parsePointerFromString(dVar.value);
            if ((dBasePtr !== null && isNullPointer(dBasePtr)) || isExplicitNullValue(dVar.value)) {
                return null;
            }
            if (dVar.variablesReference > 0) {
                const dChildren = await unwrapCppVariable(
                    dVar.variablesReference,
                    context,
                    vars => vars.some(v => /^(?:size|ptr|offset|begin|end|array)$/i.test(v.name)),
                    4
                );
                const ptrVar = dChildren.find(v => v.name === 'ptr');
                const sizeVar = dChildren.find(v => v.name === 'size');
                const offsetVar = dChildren.find(v => v.name === 'offset');
                const beginVar = dChildren.find(v => v.name === 'begin');
                const endVar = dChildren.find(v => v.name === 'end');
                const arrayVar = dChildren.find(v => v.name === 'array');

                const parsedSize = parseIntegerFromString(sizeVar?.value);
                if (parsedSize !== null && parsedSize > 0) {
                    count = parsedSize;
                }
                // 1. Qt6 QList/QVector/QPolygonF: d.ptr, d.size
                if (ptrVar) {
                    const ptr = ptrVar.memoryReference ?? parsePointerFromString(ptrVar.value);
                    if (ptr && !isNullPointer(ptr)) {
                        dataPointer = ptr;
                        slotStride = elementBytes;
                        indirect = false;
                    }
                }
                // 2. Qt5 QVector/QPolygonF: QTypedArrayData<T>* d -> d + d->offset, d->size
                if (!dataPointer && offsetVar && dBasePtr && !isNullPointer(dBasePtr)) {
                    const offset = parseIntegerFromString(offsetVar.value);
                    const baseBig = parsePointerBigInt(dBasePtr);
                    if (offset !== null && offset >= 0 && baseBig !== null) {
                        dataPointer = `0x${(baseBig + BigInt(offset)).toString(16)}`;
                        slotStride = elementBytes;
                        indirect = false;
                    }
                }
                // 3. Qt5 QList: QListData::Data* (p.d or d) -> array + begin * sizeof(void*), count = end - begin
                if (!dataPointer && beginVar && endVar) {
                    const beginIdx = parseIntegerFromString(beginVar.value);
                    const endIdx = parseIntegerFromString(endVar.value);
                    if (beginIdx !== null && endIdx !== null && beginIdx >= 0 && endIdx > beginIdx) {
                        const ptrBytes = 8;
                        let arrayBasePtr = arrayVar ? getChildPointer(arrayVar) : null;
                        if (!arrayBasePtr && arrayVar?.variablesReference) {
                            const arrChildren = await context.dap.getVariables(arrayVar.variablesReference, 4);
                            const firstElem = arrChildren.find(v => /^\[0\]$|^0$/.test(v.name.trim()));
                            arrayBasePtr = firstElem ? getChildPointer(firstElem) : null;
                        }
                        if (!arrayBasePtr && dBasePtr && !isNullPointer(dBasePtr)) {
                            const baseBig = parsePointerBigInt(dBasePtr);
                            if (baseBig !== null) {
                                arrayBasePtr = `0x${(baseBig + BigInt(16)).toString(16)}`;
                            }
                        }
                        const arrayBaseBig = parsePointerBigInt(arrayBasePtr);
                        if (arrayBaseBig !== null) {
                            dataPointer = `0x${(arrayBaseBig + BigInt(beginIdx * ptrBytes)).toString(16)}`;
                            count = endIdx - beginIdx;
                            slotStride = ptrBytes;
                            indirect = elementBytes > ptrBytes;
                        }
                    }
                }
            }
        }

        // 4. Pretty-printer fallback: [size]/size + [0]/0
        if (!dataPointer) {
            const sizeVar = children.find(v => /^(?:\[size\]|size)$/i.test(v.name));
            const firstVar = children.find(v => /^\[0\]$|^0$/.test(v.name));
            const parsedSize = parseIntegerFromString(sizeVar?.value);
            const firstPtr = firstVar ? getChildPointer(firstVar) : null;
            if (parsedSize && parsedSize > 0 && firstPtr && !isNullPointer(firstPtr)) {
                count = parsedSize;
                dataPointer = firstPtr;
                slotStride = elementBytes;
                indirect = false;
            }
        }
    }

    // 5. Watch fallback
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
                const ptr = res.memoryReference ?? parsePointerFromString(res.result);
                if (ptr && !isNullPointer(ptr)) {
                    dataPointer = ptr;
                    slotStride = elementBytes;
                    indirect = false;
                }
            } catch {
                try {
                    const res = await context.dap.evaluate(`(const void*)((${accessExpr}).p.d->array + (${accessExpr}).p.d->begin)`, context.frameId, 'watch');
                    const ptr = res.memoryReference ?? parsePointerFromString(res.result);
                    if (ptr && !isNullPointer(ptr)) {
                        dataPointer = ptr;
                        slotStride = 8;
                        indirect = elementBytes > 8;
                    }
                } catch {
                    // ignore
                }
            }
        }
    }

    if (!dataPointer || isNullPointer(dataPointer) || count <= 0) {
        return null;
    }
    return { dataPointer, count, slotStride, indirect };
}

function unescapeCString(value: string): string {
    return value
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
}

function extractQuotedString(value?: string): string | null {
    if (!value) { return null; }
    const match = /"((?:[^"\\]|\\.)*)"/.exec(value);
    if (!match) { return null; }
    return unescapeCString(match[1]);
}

async function readStdStringChildren(
    ref: number,
    context: ExtractionContext,
    depth = 0
): Promise<string | null> {
    if (depth > 3) { return null; }
    const children = await context.dap.getVariables(ref, 32);

    // libstdc++: _M_dataplus._M_p + _M_string_length
    const dataplus = children.find(c => c.name === '_M_dataplus');
    const lenVar = children.find(c => c.name === '_M_string_length');
    if (dataplus) {
        const len = parseIntegerFromString(lenVar?.value);
        let ptr: string | null = getChildPointer(dataplus);
        if (dataplus.variablesReference > 0) {
            const dpChildren = await context.dap.getVariables(dataplus.variablesReference, 8);
            const mP = dpChildren.find(c => c.name === '_M_p');
            if (mP) {
                const quoted = extractQuotedString(mP.value);
                if (quoted !== null) { return quoted; }
                ptr = getChildPointer(mP) ?? ptr;
            }
        }
        if (len === 0) { return ''; }
        if (ptr && !isNullPointer(ptr) && len !== null && len > 0 && len <= 4096) {
            const bytes = await readMemoryBytes(context.dap, ptr, len);
            if (bytes && bytes.byteLength >= len) {
                return Buffer.from(bytes.buffer, bytes.byteOffset, len).toString('utf8');
            }
        }
    }

    // MSVC STL: _Mypair._Myval2._Mysize + _Bx._Buf / _Bx._Ptr
    const myPair = children.find(c => c.name === '_Mypair');
    if (myPair?.variablesReference) {
        const pairChildren = await context.dap.getVariables(myPair.variablesReference, 16);
        const val2 = pairChildren.find(c => c.name === '_Myval2');
        if (val2?.variablesReference) {
            const valChildren = await context.dap.getVariables(val2.variablesReference, 16);
            const size = parseIntegerFromString(valChildren.find(c => c.name === '_Mysize')?.value);
            if (size === 0) { return ''; }
            const bx = valChildren.find(c => c.name === '_Bx');
            if (bx?.variablesReference && size !== null && size > 0 && size <= 4096) {
                const bxChildren = await context.dap.getVariables(bx.variablesReference, 8);
                const ptrVar = size > 15 ? bxChildren.find(c => c.name === '_Ptr') : bxChildren.find(c => c.name === '_Buf');
                const quoted = extractQuotedString(ptrVar?.value);
                if (quoted !== null) { return quoted; }
                const ptr = ptrVar ? getChildPointer(ptrVar) : null;
                if (ptr && !isNullPointer(ptr)) {
                    const bytes = await readMemoryBytes(context.dap, ptr, size);
                    if (bytes && bytes.byteLength >= size) {
                        return Buffer.from(bytes.buffer, bytes.byteOffset, size).toString('utf8');
                    }
                }
            }
        }
    }

    const rawView = children.find(c => /^\[(?:raw view|raw)\]$/i.test(c.name.trim()));
    if (rawView?.variablesReference) {
        return await readStdStringChildren(rawView.variablesReference, context, depth + 1);
    }
    return null;
}

export async function readStdStringValue(
    strVar: DapVariable | undefined,
    expression: string | undefined,
    context: ExtractionContext
): Promise<string | null> {
    const direct = extractQuotedString(strVar?.value);
    if (direct !== null) { return direct; }

    if (strVar?.variablesReference) {
        const fromChildren = await readStdStringChildren(strVar.variablesReference, context);
        if (fromChildren !== null) { return fromChildren; }
    }

    if (expression && context.source !== 'scan') {
        try {
            const res = await context.dap.evaluate(`(${expression}).c_str()`, context.frameId, 'watch');
            const quoted = extractQuotedString(res.result);
            if (quoted !== null) { return quoted; }
        } catch {
            return null;
        }
    }
    return null;
}

function decodeFloat16(bits: number): number {
    const sign = (bits & 0x8000) ? -1 : 1;
    const exp = (bits >> 10) & 0x1f;
    const frac = bits & 0x03ff;
    if (exp === 0) {
        return sign * Math.pow(2, -14) * (frac / 1024);
    }
    if (exp === 0x1f) {
        return frac === 0 ? sign * Infinity : Number.NaN;
    }
    return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function decodeBfloat16(bits: number): number {
    const buf = new ArrayBuffer(4);
    const view = new DataView(buf);
    view.setUint32(0, bits << 16, true);
    return view.getFloat32(0, true);
}

export function readScalarFromDataView(
    view: DataView,
    byteOffset: number,
    format: NativeScalarFormat,
    littleEndian = true
): number {
    switch (format) {
        case 'uint8':
        case 'bool':
            return view.getUint8(byteOffset);
        case 'int8':
            return view.getInt8(byteOffset);
        case 'uint16':
            return view.getUint16(byteOffset, littleEndian);
        case 'int16':
            return view.getInt16(byteOffset, littleEndian);
        case 'uint32':
            return view.getUint32(byteOffset, littleEndian);
        case 'int32':
            return view.getInt32(byteOffset, littleEndian);
        case 'uint64':
            return Number(view.getBigUint64(byteOffset, littleEndian));
        case 'int64':
            return Number(view.getBigInt64(byteOffset, littleEndian));
        case 'float16':
            return decodeFloat16(view.getUint16(byteOffset, littleEndian));
        case 'bfloat16':
            return decodeBfloat16(view.getUint16(byteOffset, littleEndian));
        case 'float32':
            return view.getFloat32(byteOffset, littleEndian);
        case 'float64':
            return view.getFloat64(byteOffset, littleEndian);
        default:
            return view.getUint8(byteOffset);
    }
}

export function isBareQtVectorType(type?: string): boolean {
    if (!type) { return false; }
    return /^QVector$/i.test(unwrapCppPointerType(type).innerType);
}

export async function resolveQtVectorInnerType(
    target: ExtractionTarget,
    context: ExtractionContext
): Promise<string | null> {
    if (!target.variablesReference) { return null; }
    const children = await unwrapCppVariable(
        target.variablesReference,
        context,
        vars => vars.some(v => v.name === 'd' || /QListSpecialMethods\s*</i.test(v.name)),
        8,
        { variableValue: target.variable?.value, type: target.type, expression: target.expression }
    );
    if (children.length === 0) { return null; }

    const dChild = children.find(v => v.name === 'd');
    if (dChild?.type) {
        const dpMatch = /QList\s*<([\s\S]+)>\s*::DataPointer/i.exec(dChild.type) ??
            /QArrayDataPointer\s*<([\s\S]+)>/i.exec(dChild.type);
        if (dpMatch?.[1]) {
            return `QList<${dpMatch[1].trim()}>`;
        }
    }

    for (const child of children) {
        const specialMatch = /QListSpecialMethods(?:Base)?\s*<([\s\S]+)>/i.exec(child.name) ??
            /QListSpecialMethods(?:Base)?\s*<([\s\S]+)>/i.exec(child.type ?? '');
        if (specialMatch?.[1]) {
            return `QList<${specialMatch[1].trim()}>`;
        }
    }

    if (dChild?.variablesReference) {
        const dChildren = await context.dap.getVariables(dChild.variablesReference, 16);
        const ptrChild = dChildren.find(v => v.name === 'ptr');
        const ptrTypeMatch = ptrChild?.type ? /^([\s\S]+?)\s*\*$/.exec(ptrChild.type.trim()) : null;
        if (ptrTypeMatch?.[1]) {
            return `QList<${ptrTypeMatch[1].trim()}>`;
        }
    }

    return null;
}
