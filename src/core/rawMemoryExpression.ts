import { ChannelOrder, NativeScalarFormat, ScalarType } from './visualization';
import { displayDtypeForNativeFormat } from '../debug/nativeScalar';

export interface RawMemoryFormatSpec {
    nativeFormat: NativeScalarFormat;
    elementBytes: number;
    displayDtype: ScalarType;
    label: string;
}

export interface ParsedRawMemoryExpression {
    addrExpr: string;
    format: RawMemoryFormatSpec;
    channels: number;
    channelOrder: ChannelOrder;
    widthExpr: string;
    heightExpr: string;
    strideExpr?: string;
}

function fmt(nativeFormat: NativeScalarFormat, elementBytes: number, label: string): RawMemoryFormatSpec {
    return { nativeFormat, elementBytes, displayDtype: displayDtypeForNativeFormat(nativeFormat), label };
}

const FORMAT_TABLE: Readonly<Record<string, RawMemoryFormatSpec>> = {
    uint8: fmt('uint8', 1, 'uint8'),
    u8: fmt('uint8', 1, 'uint8'),
    '8u': fmt('uint8', 1, 'uint8'),
    uchar: fmt('uint8', 1, 'uint8'),
    int8: fmt('int8', 1, 'int8'),
    i8: fmt('int8', 1, 'int8'),
    s8: fmt('int8', 1, 'int8'),
    '8s': fmt('int8', 1, 'int8'),
    bool: fmt('bool', 1, 'bool'),
    uint16: fmt('uint16', 2, 'uint16'),
    u16: fmt('uint16', 2, 'uint16'),
    '16u': fmt('uint16', 2, 'uint16'),
    ushort: fmt('uint16', 2, 'uint16'),
    int16: fmt('int16', 2, 'int16'),
    i16: fmt('int16', 2, 'int16'),
    s16: fmt('int16', 2, 'int16'),
    '16s': fmt('int16', 2, 'int16'),
    int32: fmt('int32', 4, 'int32'),
    i32: fmt('int32', 4, 'int32'),
    s32: fmt('int32', 4, 'int32'),
    '32s': fmt('int32', 4, 'int32'),
    uint32: fmt('uint32', 4, 'uint32'),
    u32: fmt('uint32', 4, 'uint32'),
    '32u': fmt('uint32', 4, 'uint32'),
    int64: fmt('int64', 8, 'int64'),
    i64: fmt('int64', 8, 'int64'),
    uint64: fmt('uint64', 8, 'uint64'),
    u64: fmt('uint64', 8, 'uint64'),
    float16: fmt('float16', 2, 'float16'),
    f16: fmt('float16', 2, 'float16'),
    half: fmt('float16', 2, 'float16'),
    bfloat16: fmt('bfloat16', 2, 'bfloat16'),
    bf16: fmt('bfloat16', 2, 'bfloat16'),
    float32: fmt('float32', 4, 'float32'),
    f32: fmt('float32', 4, 'float32'),
    float: fmt('float32', 4, 'float32'),
    float64: fmt('float64', 8, 'float64'),
    f64: fmt('float64', 8, 'float64'),
    double: fmt('float64', 8, 'float64')
};

const CHANNEL_TABLE: Readonly<Record<string, { channels: number; channelOrder: ChannelOrder }>> = {
    '1': { channels: 1, channelOrder: 'gray' },
    gray: { channels: 1, channelOrder: 'gray' },
    g: { channels: 1, channelOrder: 'gray' },
    '2': { channels: 2, channelOrder: 'rg' },
    rg: { channels: 2, channelOrder: 'rg' },
    '3': { channels: 3, channelOrder: 'bgr' },
    bgr: { channels: 3, channelOrder: 'bgr' },
    rgb: { channels: 3, channelOrder: 'rgb' },
    '4': { channels: 4, channelOrder: 'bgra' },
    bgra: { channels: 4, channelOrder: 'bgra' },
    rgba: { channels: 4, channelOrder: 'rgba' }
};

export function splitTopLevelArgs(args: string): string[] {
    const result: string[] = [];
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    let start = 0;

    for (let i = 0; i < args.length; i++) {
        const ch = args[i];
        if (quote) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '(') { paren++; }
        else if (ch === ')') { paren = Math.max(0, paren - 1); }
        else if (ch === '[') { bracket++; }
        else if (ch === ']') { bracket = Math.max(0, bracket - 1); }
        else if (ch === '{') { brace++; }
        else if (ch === '}') { brace = Math.max(0, brace - 1); }
        else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
            result.push(args.slice(start, i).trim());
            start = i + 1;
        }
    }
    const tail = args.slice(start).trim();
    if (tail.length > 0 || result.length > 0) {
        result.push(tail);
    }
    return result;
}

function hasBalancedDelimiters(text: string): boolean {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; }
        else if (ch === '(') { paren++; }
        else if (ch === ')') {
            paren--;
            if (paren < 0) { return false; }
        } else if (ch === '[') { bracket++; }
        else if (ch === ']') {
            bracket--;
            if (bracket < 0) { return false; }
        } else if (ch === '{') { brace++; }
        else if (ch === '}') {
            brace--;
            if (brace < 0) { return false; }
        }
    }
    return quote === null && paren === 0 && bracket === 0 && brace === 0;
}

export function isRawMemoryExpression(expr: string): boolean {
    return /^@mem\s*\([\s\S]*\)$/i.test(expr.trim());
}

export function parseRawMemoryExpression(expr: string): ParsedRawMemoryExpression | null {
    const trimmed = expr.trim();
    const match = /^@mem\s*\(([\s\S]*)\)$/i.exec(trimmed);
    if (!match) { return null; }
    const inner = match[1].trim();
    if (!inner || !hasBalancedDelimiters(inner)) { return null; }

    const args = splitTopLevelArgs(inner);
    if (args.length < 5 || args.length > 6) { return null; }
    if (args.some(arg => !arg)) { return null; }

    const [addrExpr, formatToken, channelToken, widthExpr, heightExpr, strideExpr] = args;
    const format = FORMAT_TABLE[formatToken.toLowerCase()];
    if (!format) { return null; }

    const channelSpec = CHANNEL_TABLE[channelToken.toLowerCase()];
    if (!channelSpec) { return null; }

    return {
        addrExpr,
        format,
        channels: channelSpec.channels,
        channelOrder: channelSpec.channelOrder,
        widthExpr,
        heightExpr,
        strideExpr
    };
}
