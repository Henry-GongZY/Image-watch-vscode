import { isValidImageSize } from '../../core/imageLayout';
import {
    ChannelOrder,
    DapImageDataSource,
    ImageVisualization,
    NativeScalarFormat,
    ScalarType
} from '../../core/visualization';
import { displayDtypeForNativeFormat } from '../../debug/nativeScalar';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    fingerprintDirectNativeImageWithHealth,
    isNullPointer,
    isWeakPtrExpired,
    parseIntegerFromString,
    parsePointerFromString,
    resolveCppDerefExpression,
    unwrapCppPointerType,
    unwrapCppVariable
} from './cppMemoryHelpers';

interface QImageFormatInfo {
    channels: number;
    channelOrder: ChannelOrder;
    nativeFormat: NativeScalarFormat;
    displayDtype: ScalarType;
    elementBytes: number;
    label: string;
}

function qfmt(
    channels: number,
    channelOrder: ChannelOrder,
    nativeFormat: NativeScalarFormat,
    elementBytes: number,
    label: string
): QImageFormatInfo {
    return {
        channels,
        channelOrder,
        nativeFormat,
        displayDtype: displayDtypeForNativeFormat(nativeFormat),
        elementBytes,
        label
    };
}

// Qt5 / Qt6 QImage::Format enum values
const QIMAGE_FORMAT_BY_ID: ReadonlyMap<number, QImageFormatInfo> = new Map([
    [3, qfmt(1, 'gray', 'uint8', 1, 'Indexed8')],
    [4, qfmt(4, 'bgra', 'uint8', 1, 'RGB32')],
    [5, qfmt(4, 'bgra', 'uint8', 1, 'ARGB32')],
    [6, qfmt(4, 'bgra', 'uint8', 1, 'ARGB32_Premultiplied')],
    [13, qfmt(3, 'rgb', 'uint8', 1, 'RGB888')],
    [16, qfmt(4, 'rgba', 'uint8', 1, 'RGBX8888')],
    [17, qfmt(4, 'rgba', 'uint8', 1, 'RGBA8888')],
    [18, qfmt(4, 'rgba', 'uint8', 1, 'RGBA8888_Premultiplied')],
    [23, qfmt(1, 'gray', 'uint8', 1, 'Alpha8')],
    [24, qfmt(1, 'gray', 'uint8', 1, 'Grayscale8')],
    [25, qfmt(4, 'rgba', 'uint16', 2, 'RGBX64')],
    [26, qfmt(4, 'rgba', 'uint16', 2, 'RGBA64')],
    [27, qfmt(4, 'rgba', 'uint16', 2, 'RGBA64_Premultiplied')],
    [28, qfmt(1, 'gray', 'uint16', 2, 'Grayscale16')],
    [29, qfmt(3, 'bgr', 'uint8', 1, 'BGR888')],
    [32, qfmt(4, 'rgba', 'float32', 4, 'RGBX32FPx4')],
    [33, qfmt(4, 'rgba', 'float32', 4, 'RGBA32FPx4')],
    [34, qfmt(4, 'rgba', 'float32', 4, 'RGBA32FPx4_Premultiplied')]
]);

const QIMAGE_FORMAT_BY_NAME: ReadonlyArray<readonly [RegExp, number]> = [
    [/Format_RGBA32FPx4_Premultiplied\b/i, 34],
    [/Format_RGBA32FPx4\b/i, 33],
    [/Format_RGBX32FPx4\b/i, 32],
    [/Format_BGR888\b/i, 29],
    [/Format_Grayscale16\b/i, 28],
    [/Format_RGBA64_Premultiplied\b/i, 27],
    [/Format_RGBA64\b/i, 26],
    [/Format_RGBX64\b/i, 25],
    [/Format_Grayscale8\b/i, 24],
    [/Format_Alpha8\b/i, 23],
    [/Format_RGBA8888_Premultiplied\b/i, 18],
    [/Format_RGBA8888\b/i, 17],
    [/Format_RGBX8888\b/i, 16],
    [/Format_RGB888\b/i, 13],
    [/Format_ARGB32_Premultiplied\b/i, 6],
    [/Format_ARGB32\b/i, 5],
    [/Format_RGB32\b/i, 4],
    [/Format_Indexed8\b/i, 3]
];

export function isExplicitQImageType(type?: string): boolean {
    if (!type) { return false; }
    const { innerType } = unwrapCppPointerType(type);
    if (!innerType) { return false; }
    if (/\b(?:std::(?:__1::|__cxx11::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant)|QVector|QList)\s*</i.test(innerType)) {
        return false;
    }
    return /^(?:qt\d*::)?QImage$/i.test(innerType);
}

function parseQImageFormat(raw: string | undefined): QImageFormatInfo | null {
    if (!raw) { return null; }
    for (const [pattern, id] of QIMAGE_FORMAT_BY_NAME) {
        if (pattern.test(raw)) {
            return QIMAGE_FORMAT_BY_ID.get(id) ?? null;
        }
    }
    const id = parseIntegerFromString(raw);
    if (id !== null && QIMAGE_FORMAT_BY_ID.has(id)) {
        return QIMAGE_FORMAT_BY_ID.get(id) ?? null;
    }
    return null;
}

export class QImageExtractor implements ContainerExtractor {
    public readonly id = 'qt-qimage';

    public canExtract(target: ExtractionTarget): boolean {
        return isExplicitQImageType(target.type);
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<ImageVisualization | null> {
        const ptrInfo = unwrapCppPointerType(target.type);
        if (ptrInfo.kind === 'rawPtr') {
            const valPtr = parsePointerFromString(target.variable?.value);
            if ((valPtr !== null && isNullPointer(valPtr)) || /^\s*(?:0x0+|0|nullptr|NULL)\s*$/i.test(target.variable?.value ?? '')) {
                return null;
            }
        }
        let accessExpr = ptrInfo.kind === 'value' ? target.expression : `(*(${target.expression}))`;
        if (ptrInfo.kind === 'weakPtr') {
            if (target.variablesReference) {
                const topChildren = await context.dap.getVariables(target.variablesReference, 16);
                if (await isWeakPtrExpired(topChildren, target.variable?.value, context, target.expression)) {
                    return null;
                }
            }
            const resolved = await resolveCppDerefExpression(target.expression, target.type, context);
            if (resolved) {
                accessExpr = resolved;
            } else if (context.source !== 'scan') {
                return null;
            } else {
                accessExpr = target.expression;
            }
        }

        const meta = await this.readMetadata(target, accessExpr, ptrInfo.kind, context);
        if (!meta) { return null; }

        const { width, height, bytesPerLine, dataPointer, format } = meta;
        if (!isValidImageSize({ width, height, channels: format.channels }) || isNullPointer(dataPointer)) {
            return null;
        }
        const minRowBytes = width * format.channels * format.elementBytes;
        const rowStride = bytesPerLine >= minRowBytes ? bytesPerLine : minRowBytes;
        const byteLength = rowStride * height;
        if (!Number.isSafeInteger(byteLength) || byteLength <= 0) { return null; }

        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: accessExpr,
            frameId: context.frameId,
            byteLength,
            memoryReference: dataPointer,
            rowStride,
            elementBytes: format.elementBytes,
            nativeFormat: format.nativeFormat
        };

        const fp = await fingerprintDirectNativeImageWithHealth(
            context.dap,
            width,
            height,
            format.channels,
            format.displayDtype,
            format.channelOrder,
            format.nativeFormat,
            dataSource
        );
        if (!fp) { return null; }

        return {
            id: context.createId(this.id, target.expression),
            kind: 'image',
            name: target.expression,
            width,
            height,
            channels: format.channels,
            dtype: format.displayDtype,
            channelOrder: format.channelOrder,
            encoding: 'dap',
            dataSource,
            contentFingerprint: fp.fingerprint,
            isFile: false,
            source: context.source,
            typeInfo: `QImage (${format.label})${fp.healthWarning}`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime: selectCppDialect(context.dap.session).id
            }
        };
    }

    private async readMetadata(
        target: ExtractionTarget,
        accessExpr: string,
        ptrKind: string,
        context: ExtractionContext
    ): Promise<{ width: number; height: number; bytesPerLine: number; dataPointer: string; format: QImageFormatInfo } | null> {
        let width = 0;
        let height = 0;
        let bytesPerLine = 0;
        let dataPointer: string | null = null;
        let format: QImageFormatInfo | null = null;
        let isIncompleteOrOpaque = false;
        let resolvedObjPtr: string | null = null;

        if (target.variablesReference) {
            if (ptrKind !== 'value') {
                const topChildren = await context.dap.getVariables(target.variablesReference, 16);
                const ptrChild = topChildren.find(v => /^(?:get\(\)|_M_ptr|_Ptr|__ptr_|_M_head_impl|px|ptr)$/i.test(v.name.trim()));
                if (ptrChild) {
                    const ptrVal = ptrChild.memoryReference ?? parsePointerFromString(ptrChild.value);
                    if ((ptrVal !== null && isNullPointer(ptrVal)) || /^\s*(?:0x0+|0|nullptr|NULL)\s*$/i.test(ptrChild.value ?? '')) {
                        return null;
                    }
                    if (ptrVal && !isNullPointer(ptrVal)) {
                        resolvedObjPtr = ptrVal;
                    }
                }
            }

            const children = await unwrapCppVariable(
                target.variablesReference,
                context,
                vars => vars.some(v => v.name === 'd' || (v.name === 'width' && vars.some(c => c.name === 'height'))),
                10,
                { variableValue: target.variable?.value, type: target.type, expression: target.expression }
            );
            if (children.length === 0) {
                isIncompleteOrOpaque = true;
            } else {
                const dChild = children.find(v => v.name === 'd');
                let fieldVars: readonly DapVariable[] = children;
                if (dChild) {
                    const dPtr = dChild.memoryReference ?? parsePointerFromString(dChild.value);
                    if ((dPtr !== null && isNullPointer(dPtr)) || (isNullPointer(dPtr) && !dChild.variablesReference)) { return null; }
                    if (dChild.variablesReference > 0) {
                        fieldVars = await unwrapCppVariable(
                            dChild.variablesReference,
                            context,
                            vars => vars.some(v => /^(?:width|bytes_per_line|data)$/i.test(v.name)),
                            4
                        );
                    }
                }
                const getField = (names: readonly string[]) =>
                    fieldVars.find(v => names.includes(v.name.toLowerCase()));
                width = parseIntegerFromString(getField(['width', 'w'])?.value) ?? 0;
                height = parseIntegerFromString(getField(['height', 'h'])?.value) ?? 0;
                bytesPerLine = parseIntegerFromString(getField(['bytes_per_line', 'bytesperline'])?.value) ?? 0;
                const dataVar = getField(['data', 'bits']);
                if (dataVar) {
                    dataPointer = dataVar.memoryReference ?? parsePointerFromString(dataVar.value);
                }
                format = parseQImageFormat(getField(['format'])?.value);
                if (width <= 0 || height <= 0 || isNullPointer(dataPointer)) {
                    isIncompleteOrOpaque = true;
                }
            }
        }

        const missingAny = width <= 0 || height <= 0 || !format || isNullPointer(dataPointer);
        if (missingAny && (context.source !== 'scan' || isIncompleteOrOpaque)) {
            const useItaniumMangled = selectCppDialect(context.dap.session).id !== 'cppvsdbg';
            let qimagePtrExpr: string | null = resolvedObjPtr;
            if (!qimagePtrExpr) {
                if (ptrKind === 'value') {
                    qimagePtrExpr = target.variable?.memoryReference ?? `&(${accessExpr})`;
                } else if (ptrKind === 'rawPtr') {
                    qimagePtrExpr = parsePointerFromString(target.variable?.value) ?? `(${target.expression})`;
                } else {
                    for (const ptrProbe of [
                        `(const void*)((${target.expression})._M_ptr)`,
                        `(const void*)((${target.expression}).get())`,
                        `(const void*)(&(${accessExpr}))`
                    ]) {
                        try {
                            const res = await context.dap.evaluate(ptrProbe, context.frameId, 'watch');
                            const ptr = res.memoryReference ?? parsePointerFromString(res.result);
                            if (ptr && !isNullPointer(ptr)) { qimagePtrExpr = ptr; break; }
                        } catch {
                            // Try next pointer resolution probe.
                        }
                    }
                }
            }

            const buildCandidates = (mangled: string, normal: readonly string[]): string[] => {
                if (!useItaniumMangled || !qimagePtrExpr) { return [...normal]; }
                const call = `(${mangled})((const void*)(${qimagePtrExpr}))`;
                return isIncompleteOrOpaque ? [call, ...normal] : [...normal, call];
            };

            if (width <= 0) {
                width = await this.evalInt(
                    buildCandidates('(int(*)(const void*))&_ZNK6QImage5widthEv', [`(${accessExpr}).d->width`, `(int)((${accessExpr}).width())`]),
                    context
                );
                if (width <= 0) { return null; }
            }
            if (height <= 0) {
                height = await this.evalInt(
                    buildCandidates('(int(*)(const void*))&_ZNK6QImage6heightEv', [`(${accessExpr}).d->height`, `(int)((${accessExpr}).height())`]),
                    context
                );
            }
            if (bytesPerLine <= 0) {
                bytesPerLine = await this.evalInt(
                    buildCandidates('(long(*)(const void*))&_ZNK6QImage12bytesPerLineEv', [`(${accessExpr}).d->bytes_per_line`, `(int)((${accessExpr}).bytesPerLine())`]),
                    context
                );
            }
            if (!format) {
                for (const expr of buildCandidates('(int(*)(const void*))&_ZNK6QImage6formatEv', [`(int)((${accessExpr}).d->format)`, `(int)((${accessExpr}).format())`])) {
                    try {
                        const res = await context.dap.evaluate(expr, context.frameId, 'watch');
                        const parsed = parseQImageFormat(res.result);
                        if (parsed) { format = parsed; break; }
                    } catch {
                        // Try next fallback expression.
                    }
                }
            }
            if (isNullPointer(dataPointer)) {
                for (const expr of buildCandidates('(const void*(*)(const void*))&_ZNK6QImage9constBitsEv', [`(const void*)((${accessExpr}).d->data)`, `(const void*)((${accessExpr}).constBits())`])) {
                    try {
                        const res = await context.dap.evaluate(expr, context.frameId, 'watch');
                        const ptr = res.memoryReference ?? parsePointerFromString(res.result);
                        if (ptr && !isNullPointer(ptr)) { dataPointer = ptr; break; }
                    } catch {
                        // Try next fallback expression.
                    }
                }
            }
        }

        if (width <= 0 || height <= 0 || !format || isNullPointer(dataPointer)) {
            return null;
        }
        return { width, height, bytesPerLine, dataPointer: dataPointer!, format };
    }

    private async evalInt(expressions: readonly string[], context: ExtractionContext): Promise<number> {
        for (const expr of expressions) {
            try {
                const res = await context.dap.evaluate(expr, context.frameId, 'watch');
                const parsed = parseIntegerFromString(res.result);
                if (parsed !== null && parsed > 0) { return parsed; }
            } catch {
                // Try next expression candidate.
            }
        }
        return 0;
    }
}
