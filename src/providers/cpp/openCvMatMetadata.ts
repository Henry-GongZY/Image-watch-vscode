import { inferImageLayout } from '../../core/imageLayout';
import { readMemoryBytes } from '../../debug/memory';
import { DapVariable } from '../../debug/types';
import { ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import { isNullPointer, isWeakPtrExpired, unwrapCppPointerType } from './cppMemoryHelpers';
import {
    decodeOpenCvFlags,
    getOpenCvDepthDescriptor,
    isAmbiguousOpenCvFlags,
    isExcludedOpenCvHelperType,
    isExplicitOpenCvMatType,
    isSmartPointerType,
    isSupportedOpenCvChannels,
    OpenCvDepthDescriptor,
    OpenCvMajorVersion
} from './openCvFormat';

export interface MatMetadata {
    width: number;
    height: number;
    channels: number;
    elementBytes: number;
    rowStride: number;
    planeStride?: number;
    extraByteOffset?: number;
    dims?: number;
    shapeLabel?: string;
    depth: number;
    channelShift: 3 | 5;
    typeCode: number;
    descriptor: OpenCvDepthDescriptor;
}

export interface MatMetadataHooks {
    getSessionMajorVersion: (sessionId: string) => OpenCvMajorVersion | undefined;
    cacheSessionMajorVersion: (sessionId: string, majorVersion: OpenCvMajorVersion) => void;
    ensureSessionLoadedModules: (context: ExtractionContext) => Promise<{
        loadedModules: string[];
        majorVersion?: OpenCvMajorVersion;
    }>;
}

export function isGpuMatType(type?: string): boolean {
    return /GpuMat/i.test(type ?? '');
}

export function valueExpression(expression: string, type?: string): string {
    if (type && (/\*\s*(?:const|volatile)?\s*$/.test(type.trim()) || isSmartPointerType(type))) {
        return `(*(${expression}))`;
    }
    return expression;
}

export function findDataChild(children: readonly DapVariable[]): DapVariable | undefined {
    return children.find(child => {
        const name = child.name.toLowerCase();
        return name === 'data' || name === 'data.ptr' || name === '[data]';
    });
}

export function parseInteger(value: unknown): number | null {
    const text = String(value ?? '').trim();
    const hex = text.match(/0x[0-9a-f]+/i);
    if (hex) { return parseInt(hex[0], 16); }
    const decimal = text.match(/-?\d+/);
    if (!decimal) { return null; }
    const parsed = parseInt(decimal[0], 10);
    return Number.isFinite(parsed) ? parsed : null;
}

export function parsePlainInteger(value: unknown): number | null {
    const text = String(value ?? '').trim();
    if (/^0x[0-9a-f]+$/i.test(text)) { return parseInt(text, 16); }
    if (!/^-?\d+$/.test(text)) { return null; }
    const parsed = parseInt(text, 10);
    return Number.isFinite(parsed) ? parsed : null;
}

export function pointerResult(value: unknown): string | undefined {
    const match = String(value ?? '').match(/0x[0-9a-f]+/i);
    return match?.[0];
}

export function pointerFromEvaluate(value: { result?: unknown; memoryReference?: string }): string | undefined {
    const pointer = pointerResult(value.result);
    if (pointer) { return pointer; }
    const decimal = String(value.result ?? '').trim().match(/^\d+$/);
    if (decimal) {
        const parsed = Number(decimal[0]);
        if (Number.isSafeInteger(parsed) && parsed > 0) { return `0x${parsed.toString(16)}`; }
    }
    const reference = value.memoryReference?.trim();
    return pointerResult(reference);
}

export function findChildInteger(children: readonly DapVariable[], names: readonly string[]): number | null {
    for (const child of children) {
        if (names.includes(child.name.toLowerCase())) {
            const value = parseInteger(child.value);
            if (value !== null) { return value; }
        }
    }
    return null;
}

export function childInteger(children: readonly DapVariable[], names: readonly string[]): number {
    return findChildInteger(children, names) ?? 0;
}

export function childPlainInteger(children: readonly DapVariable[], names: readonly string[]): number {
    for (const child of children) {
        if (names.includes(child.name.toLowerCase())) {
            const value = parsePlainInteger(child.value);
            if (value !== null) { return value; }
        }
    }
    return 0;
}

export async function evaluateOptionalInteger(expression: string, context: ExtractionContext): Promise<number | null> {
    try {
        const dialect = selectCppDialect(context.dap.session);
        const result = await context.dap.evaluate(dialect.integer(expression), context.frameId, 'watch');
        return parseInteger(result.result);
    } catch {
        return null;
    }
}

export async function evaluateInteger(expression: string, context: ExtractionContext): Promise<number> {
    return (await evaluateOptionalInteger(expression, context)) ?? 0;
}

export async function evaluateFirstInteger(expressions: readonly string[], context: ExtractionContext): Promise<number> {
    for (const expression of expressions) {
        const value = await evaluateInteger(expression, context);
        if (value > 0) { return value; }
    }
    return 0;
}

export async function resolveOptionalAccessExpression(
    expression: string,
    context: ExtractionContext
): Promise<{ expression: string; flags: number } | null> {
    const candidates = [
        `(${expression})._M_payload._M_payload._M_value`,
        `(${expression}).__val_`,
        `(${expression})._Value`,
        `(*(${expression}))`
    ];
    for (const candidate of candidates) {
        const evaluatedFlags = await evaluateOptionalInteger(`${candidate}.flags`, context);
        if (evaluatedFlags !== null && evaluatedFlags >= 0) {
            return { expression: candidate, flags: evaluatedFlags };
        }
    }
    return null;
}

export async function loadMatChildren(target: ExtractionTarget, context: ExtractionContext): Promise<readonly DapVariable[]> {
    if (!target.variablesReference) { return []; }
    const visited = new Set<number>([target.variablesReference]);
    let children = await context.dap.getVariables(target.variablesReference);

    if (target.type && unwrapCppPointerType(target.type).kind === 'weakPtr') {
        if (await isWeakPtrExpired(children, target.variable?.value, context, target.expression)) {
            return [];
        }
    }

    // Subclasses such as cv::Mat_<T> expose cv::Mat as a base-class child,
    // Natvis/pretty-printers fold raw fields under [Raw View]/[raw]/[members],
    // and pointers/smart pointers wrap the inner object (GDB 15.1 DAP names
    // dereferenced pointer children "value" and smart-pointer children "get()").
    // Unwrap up to 10 hops with cycle protection without ever expanding raw pixel data.
    for (let depth = 0; depth < 10; depth++) {
        const hasFlags = children.some(child => child.name.toLowerCase() === 'flags');
        if (hasFlags && findDataChild(children)) {
            return children;
        }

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

        const hasMatFields = children.some(child => {
            const name = child.name.toLowerCase();
            return name === 'rows' || name === 'cols' || name === 'flags';
        });
        if (hasMatFields) { return children; }

        const unwrapTarget = children.find(child => {
            if (child.variablesReference <= 0 || visited.has(child.variablesReference)) { return false; }
            const name = child.name.trim();
            if (/^data(?:\.ptr)?$/i.test(name) || /^\[data\]$/i.test(name)) { return false; }
            if (/^(?:(?:class|struct)\s+)?(?:cv::)?Mat$/i.test(name)) { return true; }
            if (child.type && isExplicitOpenCvMatType(child.type) &&
                (/^(?:\*.*|\[0\]|value|deref)$/i.test(name) || /^(?:(?:class|struct)\s+)?(?:cv::)?Mat$/i.test(child.type.trim()))) {
                return true;
            }
            if (/^(?:get\(\)|_M_ptr|_Ptr|__ptr_|__value_|px|ptr|\[ptr\]|obj|_M_t|_M_head_impl|_Myval2|_Mypair|std::shared_ptr\b|std::weak_ptr\b|std::unique_ptr\b|std::__shared_ptr\b|std::__weak_ptr\b|std::_Ptr_base\b|std::__uniq_ptr_data\b|std::__uniq_ptr_impl\b|std::_Tuple_impl\b|std::_Head_base\b|std::__compressed_pair\b|std::_Compressed_pair\b)/i.test(name)) {
                const childType = child.type?.trim() ?? '';
                return !isExcludedOpenCvHelperType(childType) && !/(?:char|void)\s*\*/i.test(childType);
            }
            return false;
        });
        if (!unwrapTarget) { return children; }
        const targetName = unwrapTarget.name.trim();
        if (/^(?:get\(\)|_M_ptr|_Ptr|__ptr_|_M_head_impl|px|ptr|\[ptr\])$/i.test(targetName)) {
            const addr = unwrapTarget.memoryReference ?? pointerResult(unwrapTarget.value);
            if ((addr !== null && isNullPointer(addr)) || /^\s*(?:0x0+|0|nullptr|NULL)\s*$/i.test(unwrapTarget.value ?? '')) {
                return [];
            }
        }
        visited.add(unwrapTarget.variablesReference);
        children = await context.dap.getVariables(unwrapTarget.variablesReference);
    }
    return children;
}

export async function readRowStride(children: readonly DapVariable[], context: ExtractionContext): Promise<number> {
    const direct = childPlainInteger(children, ['step', 'step[0]', 'step.p[0]']);
    if (direct > 0) { return direct; }
    const step = children.find(child => child.name.toLowerCase() === 'step');
    if (!step?.variablesReference) { return 0; }
    const stepChildren = await context.dap.getVariables(step.variablesReference, 16);
    const nestedDirect = childPlainInteger(stepChildren, ['[0]', '0', 'step[0]']);
    if (nestedDirect > 0) { return nestedDirect; }
    const buffer = stepChildren.find(child => child.name.toLowerCase() === 'buf');
    if (!buffer?.variablesReference) { return 0; }
    const bufferChildren = await context.dap.getVariables(buffer.variablesReference, 2);
    return childPlainInteger(bufferChildren, ['[0]', '0']);
}

export async function readIntArrayFromMember(
    children: readonly DapVariable[],
    memberName: string,
    evalPrefix: string,
    count: number,
    context: ExtractionContext
): Promise<number[] | null> {
    const container = children.find(child => child.name.toLowerCase() === memberName);
    if (container?.variablesReference) {
        const sub = await context.dap.getVariables(container.variablesReference, 8);
        const pChild = sub.find(child => child.name.toLowerCase() === 'p');
        const pRef = pChild?.memoryReference ?? pointerResult(pChild?.value);
        if (pRef && !/^0x0+$/i.test(pRef)) {
            const raw = await readMemoryBytes(context.dap, pRef, count * 4);
            if (raw && raw.length >= count * 4) {
                const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                return Array.from({ length: count }, (_, i) => view.getInt32(i * 4, true));
            }
        }
    }
    if (context.source === 'scan') { return null; }
    const values: number[] = [];
    for (let i = 0; i < count; i++) {
        const v = await evaluateOptionalInteger(`${evalPrefix}[${i}]`, context);
        if (v === null) { return null; }
        values.push(v);
    }
    return values;
}

export async function readSizeTArrayFromMember(
    children: readonly DapVariable[],
    memberName: string,
    evalPrefix: string,
    count: number,
    context: ExtractionContext
): Promise<number[] | null> {
    const container = children.find(child => child.name.toLowerCase() === memberName);
    if (container?.variablesReference) {
        const sub = await context.dap.getVariables(container.variablesReference, 8);
        const pChild = sub.find(child => child.name.toLowerCase() === 'p');
        const pRef = pChild?.memoryReference ?? pointerResult(pChild?.value);
        if (pRef && !/^0x0+$/i.test(pRef)) {
            const raw = await readMemoryBytes(context.dap, pRef, count * 8);
            if (raw && raw.length >= count * 8) {
                const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                return Array.from({ length: count }, (_, i) => Number(view.getBigUint64(i * 8, true)));
            }
        }
    }
    if (context.source === 'scan') { return null; }
    const values: number[] = [];
    for (let i = 0; i < count; i++) {
        const v = await evaluateOptionalInteger(`${evalPrefix}[${i}]`, context);
        if (v === null) { return null; }
        values.push(v);
    }
    return values;
}

export async function readMultiDimShape(
    expression: string,
    children: readonly DapVariable[],
    dims: number,
    rawChannels: number,
    elementBytes: number,
    context: ExtractionContext
): Promise<{
    width: number;
    height: number;
    channels: number;
    rowStride: number;
    planeStride?: number;
    extraByteOffset?: number;
    shapeLabel: string;
} | null> {
    const shape = await readIntArrayFromMember(children, 'size', `${expression}.size.p`, dims, context);
    if (!shape || shape.some(d => !Number.isInteger(d) || d <= 0)) { return null; }
    const steps = await readSizeTArrayFromMember(children, 'step', `${expression}.step.p`, dims, context);

    let sliceOffset = 0;
    let effectiveShape = shape;
    let effectiveSteps = steps;
    const appliedSlices: number[] = [];
    if (context.sliceIndices && context.sliceIndices.length > 0) {
        const count = context.sliceIndices.length;
        if (dims - count < 2) { return null; }
        for (let axis = 0; axis < count; axis++) {
            const idx = context.sliceIndices[axis];
            if (!Number.isInteger(idx) || idx < 0 || idx >= shape[axis]) { return null; }
            let axisStride = steps?.[axis];
            if (!axisStride || axisStride <= 0) {
                axisStride = rawChannels * elementBytes;
                for (let k = axis + 1; k < dims; k++) {
                    axisStride *= shape[k];
                }
            }
            sliceOffset += idx * axisStride;
            appliedSlices.push(idx);
        }
        effectiveShape = shape.slice(count);
        effectiveSteps = steps ? steps.slice(count) : null;
    }
    const effDims = effectiveShape.length;
    const sliceTag = appliedSlices.length > 0 ? `[${appliedSlices.join(',')}]` : undefined;

    if (rawChannels === 1) {
        const layout = inferImageLayout(effectiveShape);
        if (!layout) { return null; }
        const isPlanar = layout.transform === 'nchw-first' || layout.transform === 'chw';
        if (isPlanar) {
            const rowStride = effectiveSteps?.[effDims - 2] || (layout.width * elementBytes);
            const planeStride = effectiveSteps?.[effDims - 3] || (rowStride * layout.height);
            return {
                width: layout.width,
                height: layout.height,
                channels: layout.channels,
                rowStride,
                planeStride,
                extraByteOffset: sliceOffset > 0 ? sliceOffset : undefined,
                shapeLabel: sliceTag
                    ? `${shape.join('x')} ${sliceTag}`
                    : `${shape.join('x')} ${effDims === 4 ? 'NCHW[0]' : 'CHW'}`
            };
        }
        const rowStride = effectiveSteps?.[effDims - 2] || (layout.width * layout.channels * elementBytes);
        return {
            width: layout.width,
            height: layout.height,
            channels: layout.channels,
            rowStride,
            extraByteOffset: sliceOffset > 0 ? sliceOffset : undefined,
            shapeLabel: sliceTag
                ? `${shape.join('x')} ${sliceTag}`
                : `${shape.join('x')} ${effDims === 4 ? 'NHWC[0]' : 'HWC'}`
        };
    }

    const height = effectiveShape[effDims - 2];
    const width = effectiveShape[effDims - 1];
    const rowStride = effectiveSteps?.[effDims - 2] || (width * rawChannels * elementBytes);
    return {
        width,
        height,
        channels: rawChannels,
        rowStride,
        extraByteOffset: sliceOffset > 0 ? sliceOffset : undefined,
        shapeLabel: sliceTag ? `${shape.join('x')} ${sliceTag}` : `${shape.join('x')} [0]`
    };
}

export async function resolveUMatMemory(
    expression: string,
    children: readonly DapVariable[],
    context: ExtractionContext
): Promise<{ memoryReference: string; byteOffset: number } | null> {
    let offset = Math.max(0, childInteger(children, ['offset']));
    const uChild = children.find(child => child.name.toLowerCase() === 'u');
    if (uChild?.variablesReference) {
        const uChildren = await context.dap.getVariables(uChild.variablesReference, 32);
        const uData = findDataChild(uChildren);
        const ptr = uData?.memoryReference ?? pointerResult(uData?.value);
        if (ptr && !/^0x0+$/i.test(ptr)) {
            return { memoryReference: ptr, byteOffset: offset };
        }
    }
    try {
        // 0 == cv::ACCESS_READ; materialize host buffer only when opted in via imageWatch.enableOpenCvUMat.
        await context.dap.evaluate(`(${expression}).getMat(0)`, context.frameId, 'watch');
        const ptrRes = await context.dap.evaluate(`(${expression}).u->data`, context.frameId, 'watch');
        const ptr = ptrRes.memoryReference ?? pointerResult(ptrRes.result);
        if (!ptr || /^0x0+$/i.test(ptr)) { return null; }
        offset = Math.max(0, await evaluateInteger(`(${expression}).offset`, context));
        return { memoryReference: ptr, byteOffset: offset };
    } catch {
        return null;
    }
}

export async function readMatMetadata(
    expression: string,
    children: readonly DapVariable[],
    context: ExtractionContext,
    hooks: MatMetadataHooks,
    targetType?: string,
    preEvaluatedFlags: number | null = null,
    hasDataChild = false
): Promise<MatMetadata | null> {
    let height = childInteger(children, ['rows']);
    let width = childInteger(children, ['cols']);
    let flags = findChildInteger(children, ['flags']) ?? preEvaluatedFlags;
    let channels = childInteger(children, ['channels', 'channels()']);
    let elementBytes = childInteger(children, ['elemsize1()', 'elemsize1']);
    let rowStride = await readRowStride(children, context);

    const sessionId = context.dap.session.id;
    const hasDummyField = children.some(child => child.name.toLowerCase() === 'dummy');
    if (hasDummyField) {
        hooks.cacheSessionMajorVersion(sessionId, 5);
    }
    let majorVersion = hasDummyField ? 5 : hooks.getSessionMajorVersion(sessionId);
    if (majorVersion === undefined && flags !== null && isAmbiguousOpenCvFlags(flags)) {
        majorVersion = (await hooks.ensureSessionLoadedModules(context)).majorVersion;
    }
    let decoded = flags !== null
        ? decodeOpenCvFlags(flags, {
            majorVersion,
            hasDummyField,
            knownChannels: channels || undefined,
            knownElementBytes: elementBytes || undefined,
            width,
            rowStride
        })
        : null;

    let channelShift: 3 | 5 = decoded?.channelShift ?? (hasDummyField || majorVersion === 5 ? 5 : 3);
    let typeCode: number | undefined = decoded?.typeCode;
    let descriptor: OpenCvDepthDescriptor | undefined = decoded?.descriptor;
    if (decoded) {
        if (!channels) { channels = decoded.channels; }
        if (!elementBytes) { elementBytes = decoded.elementBytes; }
        const typeBits = flags !== null ? (flags & 0x0fff) : decoded.typeCode;
        if (typeBits >= 64 || decoded.descriptor.openCv5Only) {
            hooks.cacheSessionMajorVersion(sessionId, 5);
            majorVersion = 5;
        } else if (typeBits >= 16 && typeBits <= 31) {
            hooks.cacheSessionMajorVersion(sessionId, 4);
            majorVersion = 4;
        }
    }

    const applyDecodedFlags = (rawFlags: number, nextDecoded: NonNullable<ReturnType<typeof decodeOpenCvFlags>>) => {
        decoded = nextDecoded;
        channelShift = nextDecoded.channelShift;
        typeCode = nextDecoded.typeCode;
        descriptor = nextDecoded.descriptor;
        if (!channels) { channels = nextDecoded.channels; }
        if (!elementBytes) { elementBytes = nextDecoded.elementBytes; }
        const typeBits = rawFlags & 0x0fff;
        if (typeBits >= 64 || nextDecoded.descriptor.openCv5Only) {
            hooks.cacheSessionMajorVersion(sessionId, 5);
            majorVersion = 5;
        } else if (typeBits >= 15 && typeBits <= 31) {
            hooks.cacheSessionMajorVersion(sessionId, 4);
            majorVersion = 4;
        }
    };

    // When a GDB/LLDB pretty-printer hides raw flags/step/data during scan,
    // read ONLY pure side-effect-free struct fields (never inline methods).
    const looksLikePrettyPrintedMat = !hasDataChild &&
        width > 0 &&
        height > 0 &&
        children.some(child => child.name.toLowerCase() === 'rows') &&
        children.some(child => child.name.toLowerCase() === 'cols');
    const isPrettyPrintedMatInScan = context.source === 'scan' &&
        flags === null &&
        !hasDataChild &&
        width > 0 &&
        height > 0 &&
        (isExplicitOpenCvMatType(targetType) || looksLikePrettyPrintedMat);
    if (isPrettyPrintedMatInScan) {
        const evaluatedFlags = await evaluateOptionalInteger(`${expression}.flags`, context);
        if (evaluatedFlags !== null && evaluatedFlags >= 0) {
            flags = evaluatedFlags;
            if (majorVersion === undefined && isAmbiguousOpenCvFlags(evaluatedFlags)) {
                majorVersion = (await hooks.ensureSessionLoadedModules(context)).majorVersion;
            }
            const nextDecoded = decodeOpenCvFlags(evaluatedFlags, {
                majorVersion,
                hasDummyField,
                knownChannels: channels || undefined,
                knownElementBytes: elementBytes || undefined,
                width,
                rowStride
            });
            if (nextDecoded) { applyDecodedFlags(evaluatedFlags, nextDecoded); }
        }
        if (!rowStride && decoded) {
            rowStride = await evaluateFirstInteger([
                `${expression}.step.buf[0]`,
                `${expression}.step.p[0]`
            ], context);
        }
    }

    if (context.source !== 'scan') {
        if (height <= 0) { height = await evaluateInteger(`${expression}.rows`, context); }
        if (width <= 0) { width = await evaluateInteger(`${expression}.cols`, context); }
        if (flags === null && !decoded) {
            const evaluatedFlags = await evaluateOptionalInteger(`${expression}.flags`, context);
            if (evaluatedFlags !== null && evaluatedFlags >= 0) {
                flags = evaluatedFlags;
                if (majorVersion === undefined && isAmbiguousOpenCvFlags(evaluatedFlags)) {
                    majorVersion = (await hooks.ensureSessionLoadedModules(context)).majorVersion;
                }
                const nextDecoded = decodeOpenCvFlags(evaluatedFlags, {
                    majorVersion,
                    hasDummyField,
                    knownChannels: channels || undefined,
                    knownElementBytes: elementBytes || undefined,
                    width,
                    rowStride
                });
                if (nextDecoded) { applyDecodedFlags(evaluatedFlags, nextDecoded); }
            }
        }
        if (!decoded && flags !== null) {
            channels ||= await evaluateInteger(`${expression}.channels()`, context);
            if (channels > 0) {
                const nextDecoded = decodeOpenCvFlags(flags, {
                    majorVersion,
                    hasDummyField,
                    knownChannels: channels,
                    knownElementBytes: elementBytes || undefined,
                    width,
                    rowStride
                });
                if (nextDecoded) {
                    decoded = nextDecoded;
                    channelShift = nextDecoded.channelShift;
                    typeCode = nextDecoded.typeCode;
                    descriptor = nextDecoded.descriptor;
                    if (!elementBytes) { elementBytes = nextDecoded.elementBytes; }
                    if (nextDecoded.descriptor.openCv5Only || nextDecoded.typeCode >= 64) {
                        hooks.cacheSessionMajorVersion(sessionId, 5);
                        majorVersion = 5;
                    }
                }
            }
        }
        if (!decoded) {
            const evaluatedType = await evaluateOptionalInteger(`${expression}.type()`, context);
            if (evaluatedType !== null && evaluatedType >= 0) {
                if (majorVersion === undefined && isAmbiguousOpenCvFlags(evaluatedType)) {
                    majorVersion = (await hooks.ensureSessionLoadedModules(context)).majorVersion;
                }
                if (!channels && isAmbiguousOpenCvFlags(evaluatedType) && majorVersion === undefined) {
                    channels = await evaluateInteger(`${expression}.channels()`, context);
                }
                const nextDecoded = decodeOpenCvFlags(evaluatedType, {
                    majorVersion,
                    hasDummyField,
                    knownChannels: channels || undefined,
                    knownElementBytes: elementBytes || undefined,
                    width,
                    rowStride
                });
                if (nextDecoded) { applyDecodedFlags(evaluatedType, nextDecoded); }
            }
        }
        channels ||= await evaluateInteger(`${expression}.channels()`, context);
        if (!descriptor) {
            const evaluatedDepth = await evaluateOptionalInteger(`${expression}.depth()`, context);
            if (evaluatedDepth !== null) {
                descriptor = getOpenCvDepthDescriptor(evaluatedDepth);
                if (descriptor && !elementBytes) { elementBytes = descriptor.elementBytes; }
                if (descriptor?.openCv5Only) {
                    hooks.cacheSessionMajorVersion(sessionId, 5);
                    majorVersion = 5;
                    channelShift = 5;
                }
            }
        }
        elementBytes ||= await evaluateInteger(`${expression}.elemSize1()`, context);
        if (!descriptor && elementBytes === 1) {
            descriptor = getOpenCvDepthDescriptor(0);
        }
        if (!rowStride) {
            rowStride = await evaluateFirstInteger([
                `${expression}.step.buf[0]`,
                `${expression}.step.p[0]`,
                `${expression}.step[0]`,
                `${expression}.step`
            ], context);
        }
        if (typeCode === undefined && channels > 1 && majorVersion === undefined) {
            majorVersion = (await hooks.ensureSessionLoadedModules(context)).majorVersion;
            if (majorVersion === 5) { channelShift = 5; }
        }
    }

    // Handle multi-dimensional OpenCV matrices (dims > 2, e.g. 3D/4D DNN blobs)
    // where rows == -1 and cols == -1 and the true extents live in size.p[0..dims-1].
    let dims = childInteger(children, ['dims']);
    if (dims <= 0 && context.source !== 'scan' && (width <= 0 || height <= 0)) {
        dims = await evaluateInteger(`${expression}.dims`, context);
    }
    let planeStride: number | undefined;
    let extraByteOffset: number | undefined;
    let shapeLabel: string | undefined;
    if (dims > 2 && dims <= 4 && (width <= 0 || height <= 0) && descriptor && elementBytes) {
        const multiDim = await readMultiDimShape(expression, children, dims, channels, elementBytes, context);
        if (multiDim) {
            width = multiDim.width;
            height = multiDim.height;
            channels = multiDim.channels;
            rowStride = multiDim.rowStride;
            planeStride = multiDim.planeStride;
            extraByteOffset = multiDim.extraByteOffset;
            shapeLabel = multiDim.shapeLabel;
        }
    }

    // Some Natvis views omit flags/elemSize1 during passive scans while
    // still exposing rows, cols, channels, and an exact 8-bit row stride.
    if (!descriptor && !elementBytes && context.source === 'scan' &&
        width > 0 && channels > 0 && rowStride === width * channels) {
        elementBytes = 1;
        descriptor = getOpenCvDepthDescriptor(0);
    }
    if (width <= 0 || height <= 0 || !isSupportedOpenCvChannels(channels) || !descriptor || !elementBytes) {
        return null;
    }

    const rowBytes = planeStride ? (width * elementBytes) : (width * channels * elementBytes);
    if (!Number.isSafeInteger(rowBytes) || rowBytes <= 0) { return null; }
    rowStride ||= rowBytes;
    if (rowStride < rowBytes) { return null; }
    const resolvedTypeCode = typeCode ?? (((channels - 1) << channelShift) | descriptor.depth);
    return {
        width,
        height,
        channels,
        elementBytes,
        rowStride,
        planeStride,
        extraByteOffset,
        dims: dims > 2 ? dims : undefined,
        shapeLabel,
        depth: descriptor.depth,
        channelShift,
        typeCode: resolvedTypeCode,
        descriptor
    };
}
