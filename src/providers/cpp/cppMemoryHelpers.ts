import { createHash } from 'crypto';
import { ChannelOrder, DapImageDataSource, NativeScalarFormat, ScalarType } from '../../core/visualization';
import { DapClient } from '../../debug/dapClient';
import { readRawNativeMemoryRegion } from '../../debug/imageRegion';
import { isFloatNativeFormat, encodeNativePixelsForDisplay, formatFloatHealthWarning, shouldScaleFloatTo255 } from '../../debug/nativeScalar';
import { DapVariable } from '../../debug/types';
import { ExtractionContext } from '../types';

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

export function splitTopLevelTemplateArgs(argString: string): string[] {
    const args: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < argString.length; i++) {
        const ch = argString[i];
        if (ch === '<' || ch === '(' || ch === '[') { depth++; }
        else if (ch === '>' || ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); }
        else if (ch === ',' && depth === 0) {
            const token = argString.slice(start, i).trim();
            if (token) { args.push(token); }
            start = i + 1;
        }
    }
    const last = argString.slice(start).trim();
    if (last) { args.push(last); }
    return args;
}

export async function unwrapCppVariable(
    variablesReference: number | undefined,
    context: ExtractionContext,
    stopPredicate: (children: readonly DapVariable[]) => boolean,
    maxDepth = 4
): Promise<readonly DapVariable[]> {
    if (!variablesReference) { return []; }
    const visited = new Set<number>([variablesReference]);
    let children = await context.dap.getVariables(variablesReference);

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
            return /^(?:\*.*|\[0\]|value|deref|_M_ptr|_Ptr|__ptr_|px|ptr|\[ptr\]|obj|target_)$/i.test(name) ||
                /^(?:Eigen::PlainObjectBase|Eigen::MatrixBase|pcl::PointCloud|open3d::geometry::PointCloud|at::TensorBase)/i.test(name);
        });
        if (!unwrapTarget) { return children; }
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
        try {
            const startRes = await context.dap.evaluate(`(const void*)((${expression})._M_impl._M_start)`, context.frameId, 'watch');
            const endRes = await context.dap.evaluate(`(const void*)((${expression})._M_impl._M_finish)`, context.frameId, 'watch');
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
            // Fall through if not libstdc++ layout.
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

async function parseStdVectorChildren(
    ref: number,
    elementBytesHint: number | undefined,
    context: ExtractionContext
): Promise<StdVectorBuffer | null> {
    const children = await context.dap.getVariables(ref, 64);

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
