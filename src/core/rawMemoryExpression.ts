import { ChannelOrder, NativeScalarFormat } from './visualization';

export interface RawMemoryFormatSpec {
    nativeFormat: NativeScalarFormat;
    elementBytes: number;
    displayDtype: 'uint8' | 'uint16';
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

const FORMAT_TABLE: Readonly<Record<string, RawMemoryFormatSpec>> = {
    uint8: { nativeFormat: 'uint8', elementBytes: 1, displayDtype: 'uint8', label: 'uint8' },
    u8: { nativeFormat: 'uint8', elementBytes: 1, displayDtype: 'uint8', label: 'uint8' },
    '8u': { nativeFormat: 'uint8', elementBytes: 1, displayDtype: 'uint8', label: 'uint8' },
    uchar: { nativeFormat: 'uint8', elementBytes: 1, displayDtype: 'uint8', label: 'uint8' },
    int8: { nativeFormat: 'int8', elementBytes: 1, displayDtype: 'uint8', label: 'int8' },
    i8: { nativeFormat: 'int8', elementBytes: 1, displayDtype: 'uint8', label: 'int8' },
    s8: { nativeFormat: 'int8', elementBytes: 1, displayDtype: 'uint8', label: 'int8' },
    '8s': { nativeFormat: 'int8', elementBytes: 1, displayDtype: 'uint8', label: 'int8' },
    bool: { nativeFormat: 'bool', elementBytes: 1, displayDtype: 'uint8', label: 'bool' },
    uint16: { nativeFormat: 'uint16', elementBytes: 2, displayDtype: 'uint16', label: 'uint16' },
    u16: { nativeFormat: 'uint16', elementBytes: 2, displayDtype: 'uint16', label: 'uint16' },
    '16u': { nativeFormat: 'uint16', elementBytes: 2, displayDtype: 'uint16', label: 'uint16' },
    ushort: { nativeFormat: 'uint16', elementBytes: 2, displayDtype: 'uint16', label: 'uint16' },
    int16: { nativeFormat: 'int16', elementBytes: 2, displayDtype: 'uint8', label: 'int16' },
    i16: { nativeFormat: 'int16', elementBytes: 2, displayDtype: 'uint8', label: 'int16' },
    s16: { nativeFormat: 'int16', elementBytes: 2, displayDtype: 'uint8', label: 'int16' },
    '16s': { nativeFormat: 'int16', elementBytes: 2, displayDtype: 'uint8', label: 'int16' },
    int32: { nativeFormat: 'int32', elementBytes: 4, displayDtype: 'uint8', label: 'int32' },
    i32: { nativeFormat: 'int32', elementBytes: 4, displayDtype: 'uint8', label: 'int32' },
    s32: { nativeFormat: 'int32', elementBytes: 4, displayDtype: 'uint8', label: 'int32' },
    '32s': { nativeFormat: 'int32', elementBytes: 4, displayDtype: 'uint8', label: 'int32' },
    uint32: { nativeFormat: 'uint32', elementBytes: 4, displayDtype: 'uint8', label: 'uint32' },
    u32: { nativeFormat: 'uint32', elementBytes: 4, displayDtype: 'uint8', label: 'uint32' },
    '32u': { nativeFormat: 'uint32', elementBytes: 4, displayDtype: 'uint8', label: 'uint32' },
    int64: { nativeFormat: 'int64', elementBytes: 8, displayDtype: 'uint8', label: 'int64' },
    i64: { nativeFormat: 'int64', elementBytes: 8, displayDtype: 'uint8', label: 'int64' },
    uint64: { nativeFormat: 'uint64', elementBytes: 8, displayDtype: 'uint8', label: 'uint64' },
    u64: { nativeFormat: 'uint64', elementBytes: 8, displayDtype: 'uint8', label: 'uint64' },
    float16: { nativeFormat: 'float16', elementBytes: 2, displayDtype: 'uint8', label: 'float16' },
    f16: { nativeFormat: 'float16', elementBytes: 2, displayDtype: 'uint8', label: 'float16' },
    half: { nativeFormat: 'float16', elementBytes: 2, displayDtype: 'uint8', label: 'float16' },
    bfloat16: { nativeFormat: 'bfloat16', elementBytes: 2, displayDtype: 'uint8', label: 'bfloat16' },
    bf16: { nativeFormat: 'bfloat16', elementBytes: 2, displayDtype: 'uint8', label: 'bfloat16' },
    float32: { nativeFormat: 'float32', elementBytes: 4, displayDtype: 'uint8', label: 'float32' },
    f32: { nativeFormat: 'float32', elementBytes: 4, displayDtype: 'uint8', label: 'float32' },
    float: { nativeFormat: 'float32', elementBytes: 4, displayDtype: 'uint8', label: 'float32' },
    float64: { nativeFormat: 'float64', elementBytes: 8, displayDtype: 'uint8', label: 'float64' },
    f64: { nativeFormat: 'float64', elementBytes: 8, displayDtype: 'uint8', label: 'float64' },
    double: { nativeFormat: 'float64', elementBytes: 8, displayDtype: 'uint8', label: 'float64' }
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
