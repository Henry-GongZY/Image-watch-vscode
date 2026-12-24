import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS } from '../../core/pointCloud';
import { PointCloudVisualization } from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    isNullPointer,
    parseIntegerFromString,
    readStdStringValue,
    readStdVectorBuffer,
    resolveCppDerefExpression,
    unwrapCppPointerType,
    unwrapCppVariable
} from './cppMemoryHelpers';

interface RosPointField {
    name: string;
    offset: number;
    datatype: number;
}

const MAX_FIELDS = 64;

export function isExplicitRosPointCloudType(type?: string): boolean {
    if (!type) { return false; }
    const { innerType } = unwrapCppPointerType(type);
    if (!innerType) { return false; }
    if (/\b(?:std::(?:__1::|__cxx11::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*</i.test(innerType)) {
        return false;
    }
    return /^sensor_msgs::msg::PointCloud2(?:_<[\s\S]+>)?$/i.test(innerType);
}

function readFieldValue(view: DataView, baseOffset: number, datatype: number, littleEndian: boolean): number {
    switch (datatype) {
        case 1: return view.getInt8(baseOffset);
        case 2: return view.getUint8(baseOffset);
        case 3: return view.getInt16(baseOffset, littleEndian);
        case 4: return view.getUint16(baseOffset, littleEndian);
        case 5: return view.getInt32(baseOffset, littleEndian);
        case 6: return view.getUint32(baseOffset, littleEndian);
        case 7: return view.getFloat32(baseOffset, littleEndian);
        case 8: return view.getFloat64(baseOffset, littleEndian);
        default: return 0;
    }
}

function fieldByteSize(datatype: number): number {
    switch (datatype) {
        case 1:
        case 2: return 1;
        case 3:
        case 4: return 2;
        case 5:
        case 6:
        case 7: return 4;
        case 8: return 8;
        default: return 0;
    }
}

function colorByteFromField(view: DataView, baseOffset: number, datatype: number, littleEndian: boolean): number {
    const val = readFieldValue(view, baseOffset, datatype, littleEndian);
    if (datatype === 7 || datatype === 8) {
        return Math.max(0, Math.min(255, Math.round(val >= 0 && val <= 1 ? val * 255 : val)));
    }
    return Math.max(0, Math.min(255, Math.round(val)));
}

export class RosPointCloudExtractor implements ContainerExtractor {
    public readonly id = 'ros2-pointcloud2';

    public canExtract(target: ExtractionTarget): boolean {
        return isExplicitRosPointCloudType(target.type);
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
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

        const children = await unwrapCppVariable(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'fields' && vars.some(c => c.name === 'data')),
            10,
            { variableValue: target.variable?.value, type: target.type, expression: target.expression }
        );
        if (target.variablesReference && children.length === 0) {
            return null;
        }

        const field = (name: string) => children.find(v => v.name === name);
        let width = parseIntegerFromString(field('width')?.value) ?? 0;
        let height = parseIntegerFromString(field('height')?.value) ?? 0;
        let pointStep = parseIntegerFromString(field('point_step')?.value) ?? 0;
        let rowStep = parseIntegerFromString(field('row_step')?.value) ?? 0;
        let isBigEndian = parseIntegerFromString(field('is_bigendian')?.value) ?? 0;

        if (context.source !== 'scan') {
            if (width <= 0) { width = await this.evalInt(`(${accessExpr}).width`, context); }
            if (height <= 0) { height = await this.evalInt(`(${accessExpr}).height`, context); }
            if (pointStep <= 0) { pointStep = await this.evalInt(`(${accessExpr}).point_step`, context); }
            if (rowStep <= 0) { rowStep = await this.evalInt(`(${accessExpr}).row_step`, context); }
            if (!field('is_bigendian')) {
                isBigEndian = await this.evalInt(`(int)((${accessExpr}).is_bigendian)`, context);
            }
        }

        const fields = await this.readPointFields(field('fields'), `(${accessExpr}).fields`, context);
        const byName = new Map(fields.map(f => [f.name.toLowerCase(), f]));
        const xField = byName.get('x');
        const yField = byName.get('y');
        const zField = byName.get('z');
        if (!xField || !yField || !zField) { return null; }

        const xSize = fieldByteSize(xField.datatype);
        const ySize = fieldByteSize(yField.datatype);
        const zSize = fieldByteSize(zField.datatype);
        if (xSize === 0 || ySize === 0 || zSize === 0) { return null; }

        const dataBuf = await readStdVectorBuffer(field('data'), `(${accessExpr}).data`, 1, context);
        if (!dataBuf || isNullPointer(dataBuf.dataPointer) || pointStep <= 0 || dataBuf.count < pointStep) {
            return null;
        }

        const declaredCount = width > 0 && height > 0 ? width * height : 0;
        const maxFromBytes = Math.floor(dataBuf.count / pointStep);
        const totalPoints = declaredCount > 0 ? Math.min(declaredCount, maxFromBytes) : maxFromBytes;
        if (totalPoints <= 0) { return null; }

        const effectiveRowStep = rowStep >= width * pointStep && width > 0 ? rowStep : width * pointStep;
        const totalReadBytes = height > 1 && width > 0 && effectiveRowStep > 0
            ? Math.min(dataBuf.count, height * effectiveRowStep)
            : Math.min(dataBuf.count, totalPoints * pointStep);

        const raw = await readMemoryBytes(context.dap, dataBuf.dataPointer, totalReadBytes);
        if (!raw || raw.byteLength < pointStep) { return null; }

        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const littleEndian = isBigEndian === 0;
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);
        const positions = new Float32Array(sampledCount * 3);

        const rgbPacked = byName.get('rgb') ?? byName.get('rgba');
        const rField = byName.get('r');
        const gField = byName.get('g');
        const bField = byName.get('b');
        const hasPackedRgb = Boolean(rgbPacked && rgbPacked.offset + 4 <= pointStep);
        const hasSeparateRgb = Boolean(
            rField && gField && bField &&
            rField.offset + fieldByteSize(rField.datatype) <= pointStep &&
            gField.offset + fieldByteSize(gField.datatype) <= pointStep &&
            bField.offset + fieldByteSize(bField.datatype) <= pointStep
        );
        const colors = (hasPackedRgb || hasSeparateRgb) ? new Uint8Array(sampledCount * 3) : undefined;

        const intField = byName.get('intensity') ?? byName.get('i');
        const hasIntensity = Boolean(intField && fieldByteSize(intField.datatype) > 0 && intField.offset + fieldByteSize(intField.datatype) <= pointStep);
        const intensity = hasIntensity ? new Float32Array(sampledCount) : undefined;

        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            const base = height > 1 && width > 0
                ? Math.floor(i / width) * effectiveRowStep + (i % width) * pointStep
                : i * pointStep;
            if (base + pointStep > raw.byteLength) { break; }

            positions[out * 3] = readFieldValue(view, base + xField.offset, xField.datatype, littleEndian);
            positions[out * 3 + 1] = readFieldValue(view, base + yField.offset, yField.datatype, littleEndian);
            positions[out * 3 + 2] = readFieldValue(view, base + zField.offset, zField.datatype, littleEndian);

            if (colors) {
                if (hasPackedRgb && rgbPacked) {
                    const packed = view.getUint32(base + rgbPacked.offset, littleEndian);
                    colors[out * 3] = (packed >> 16) & 0xff;
                    colors[out * 3 + 1] = (packed >> 8) & 0xff;
                    colors[out * 3 + 2] = packed & 0xff;
                } else if (rField && gField && bField) {
                    colors[out * 3] = colorByteFromField(view, base + rField.offset, rField.datatype, littleEndian);
                    colors[out * 3 + 1] = colorByteFromField(view, base + gField.offset, gField.datatype, littleEndian);
                    colors[out * 3 + 2] = colorByteFromField(view, base + bField.offset, bField.datatype, littleEndian);
                }
            }
            if (intensity && intField) {
                intensity[out] = readFieldValue(view, base + intField.offset, intField.datatype, littleEndian);
            }
            out++;
        }

        if (out === 0) { return null; }
        const finalPositions = out === sampledCount ? positions : positions.subarray(0, out * 3);
        const finalColors = colors ? (out === sampledCount ? colors : colors.subarray(0, out * 3)) : undefined;
        const finalIntensity = intensity ? (out === sampledCount ? intensity : intensity.subarray(0, out)) : undefined;

        return buildPointCloudVisualization({
            id: context.createId(this.id, target.expression),
            name: target.expression,
            source: context.source,
            positions: finalPositions,
            colors: finalColors,
            intensity: finalIntensity,
            totalPointCount: totalPoints,
            typeInfo: `sensor_msgs::msg::PointCloud2 (${totalPoints} pts)`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime: selectCppDialect(context.dap.session).id
            }
        });
    }

    private async readPointFields(
        fieldsVar: DapVariable | undefined,
        fieldsExpr: string,
        context: ExtractionContext
    ): Promise<RosPointField[]> {
        const parsed: RosPointField[] = [];
        if (fieldsVar?.variablesReference) {
            const children = await context.dap.getVariables(fieldsVar.variablesReference, MAX_FIELDS);
            const elementVars = children.filter(c => /^\[\d+\]$|^\d+$/.test(c.name.trim()));
            if (elementVars.length > 0) {
                for (const el of elementVars) {
                    const pf = await this.parsePointFieldVar(el, `${fieldsExpr}${el.name.startsWith('[') ? el.name : `[${el.name}]`}`, context);
                    if (pf) { parsed.push(pf); }
                }
                if (parsed.length > 0) { return parsed; }
            }
        }

        // Raw libstdc++ / libc++ / MSVC fallback via pure pointer arithmetic (no inferior calls).
        const countCandidates = [
            `(long long)((${fieldsExpr})._M_impl._M_finish - (${fieldsExpr})._M_impl._M_start)`,
            `(long long)((${fieldsExpr}).__end_ - (${fieldsExpr}).__begin_)`,
            `(long long)((${fieldsExpr})._Mypair._Myval2._Mylast - (${fieldsExpr})._Mypair._Myval2._Myfirst)`
        ];
        if (context.source !== 'scan') {
            countCandidates.push(`(long long)((${fieldsExpr}).size())`);
        }

        let fieldCount = 0;
        let baseExpr = '';
        for (let i = 0; i < countCandidates.length; i++) {
            try {
                const res = await context.dap.evaluate(countCandidates[i], context.frameId, 'watch');
                const n = parseIntegerFromString(res.result);
                if (n !== null && n > 0 && n <= MAX_FIELDS) {
                    fieldCount = n;
                    baseExpr = i === 0
                        ? `(${fieldsExpr})._M_impl._M_start`
                        : (i === 1 ? `(${fieldsExpr}).__begin_` : (i === 2 ? `(${fieldsExpr})._Mypair._Myval2._Myfirst` : fieldsExpr));
                    break;
                }
            } catch {
                // Try next STL vector layout.
            }
        }

        for (let idx = 0; idx < fieldCount; idx++) {
            const elemExpr = `${baseExpr}[${idx}]`;
            try {
                const evalEl = await context.dap.evaluate(elemExpr, context.frameId, 'watch');
                if (evalEl.variablesReference > 0) {
                    const pf = await this.parsePointFieldVar(
                        { name: `[${idx}]`, value: evalEl.result, variablesReference: evalEl.variablesReference },
                        elemExpr,
                        context
                    );
                    if (pf) { parsed.push(pf); continue; }
                }
            } catch {
                // Fall back to direct member reads below.
            }
            if (context.source !== 'scan') {
                const name = await readStdStringValue(undefined, `(${elemExpr}).name`, context);
                const offset = await this.evalInt(`(${elemExpr}).offset`, context);
                const datatype = await this.evalInt(`(int)((${elemExpr}).datatype)`, context);
                if (name && datatype > 0) {
                    parsed.push({ name, offset, datatype });
                }
            }
        }
        return parsed;
    }

    private async parsePointFieldVar(
        el: DapVariable,
        elemExpr: string,
        context: ExtractionContext
    ): Promise<RosPointField | null> {
        if (!el.variablesReference) { return null; }
        const sub = await context.dap.getVariables(el.variablesReference, 16);
        const nameVar = sub.find(v => v.name === 'name');
        const offsetVar = sub.find(v => v.name === 'offset');
        const datatypeVar = sub.find(v => v.name === 'datatype');
        const name = await readStdStringValue(nameVar, `(${elemExpr}).name`, context);
        const offset = parseIntegerFromString(offsetVar?.value);
        const datatype = parseIntegerFromString(datatypeVar?.value);
        if (!name || offset === null || offset < 0 || datatype === null || datatype <= 0) {
            return null;
        }
        return { name, offset, datatype };
    }

    private async evalInt(expr: string, context: ExtractionContext): Promise<number> {
        try {
            const res = await context.dap.evaluate(expr, context.frameId, 'watch');
            return parseIntegerFromString(res.result) ?? 0;
        } catch {
            return 0;
        }
    }
}
