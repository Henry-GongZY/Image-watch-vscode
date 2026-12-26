import { buildPlotVisualization, MAX_PLOT_POINTS } from '../../core/plot';
import { buildPointCloudVisualization, MAX_POINT_CLOUD_POINTS, parsePointCloudWatchExpression } from '../../core/pointCloud';
import { inferImageLayout, isValidImageSize } from '../../core/imageLayout';
import {
    DapImageDataSource,
    ImageVisualization,
    NativeScalarFormat,
    PlotVisualization,
    PointCloudVisualization,
    ScalarType
} from '../../core/visualization';
import { readMemoryBytes } from '../../debug/memory';
import { displayDtypeForNativeFormat } from '../../debug/nativeScalar';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';
import {
    fingerprintDirectNativeImageWithHealth,
    isNullPointer,
    parseIntegerFromString,
    parsePointerFromString,
    readScalarFromDataView,
    resolveCppDerefExpression,
    splitTopLevelTemplateArgs,
    unwrapCppPointerType,
    unwrapCppVariable
} from './cppMemoryHelpers';

interface EigenScalarDescriptor {
    nativeFormat: NativeScalarFormat;
    displayDtype: ScalarType;
    elementBytes: number;
    label: string;
}

export interface EigenTypeDescriptor {
    scalar: EigenScalarDescriptor;
    compileRows: number; // -1 for Dynamic
    compileCols: number; // -1 for Dynamic
    rowMajor: boolean;
    isMap: boolean;
}

const MAX_EIGEN_PLOT_READ_BYTES = 32 * 1024 * 1024;
const EIGEN_EXCLUDED = /\b(?:aligned_allocator|DenseStorage|Quaternion|Transform|AngleAxis|SparseMatrix|SparseVector|Block|Cwise\w*|Transpose|Inverse|Product|DiagonalWrapper|TriangularView|SelfAdjointView|JacobiSVD|FullPivLU|PartialPivLU|LLT|LDLT|Ref)\b/i;

function es(nativeFormat: NativeScalarFormat, elementBytes: number, label: string): EigenScalarDescriptor {
    return { nativeFormat, displayDtype: displayDtypeForNativeFormat(nativeFormat), elementBytes, label };
}

const EIGEN_SCALAR_MAP: Readonly<Record<string, EigenScalarDescriptor>> = {
    float: es('float32', 4, 'float'),
    double: es('float64', 8, 'double'),
    'unsigned char': es('uint8', 1, 'uchar'),
    uint8_t: es('uint8', 1, 'uint8_t'),
    'std::uint8_t': es('uint8', 1, 'uint8_t'),
    uchar: es('uint8', 1, 'uint8_t'),
    'signed char': es('int8', 1, 'int8_t'),
    int8_t: es('int8', 1, 'int8_t'),
    'std::int8_t': es('int8', 1, 'int8_t'),
    char: es('int8', 1, 'char'),
    bool: es('bool', 1, 'bool'),
    'unsigned short': es('uint16', 2, 'uint16_t'),
    'unsigned short int': es('uint16', 2, 'uint16_t'),
    uint16_t: es('uint16', 2, 'uint16_t'),
    'std::uint16_t': es('uint16', 2, 'uint16_t'),
    short: es('int16', 2, 'int16_t'),
    'short int': es('int16', 2, 'int16_t'),
    int16_t: es('int16', 2, 'int16_t'),
    'std::int16_t': es('int16', 2, 'int16_t'),
    int: es('int32', 4, 'int32_t'),
    int32_t: es('int32', 4, 'int32_t'),
    'std::int32_t': es('int32', 4, 'int32_t'),
    'unsigned int': es('uint32', 4, 'uint32_t'),
    uint32_t: es('uint32', 4, 'uint32_t'),
    'std::uint32_t': es('uint32', 4, 'uint32_t'),
    long: es('int64', 8, 'long'),
    'long int': es('int64', 8, 'long'),
    'long long': es('int64', 8, 'int64_t'),
    'long long int': es('int64', 8, 'int64_t'),
    int64_t: es('int64', 8, 'int64_t'),
    'std::int64_t': es('int64', 8, 'int64_t'),
    'unsigned long': es('uint64', 8, 'unsigned long'),
    'unsigned long int': es('uint64', 8, 'unsigned long'),
    'unsigned long long': es('uint64', 8, 'uint64_t'),
    'unsigned long long int': es('uint64', 8, 'uint64_t'),
    uint64_t: es('uint64', 8, 'uint64_t'),
    'std::uint64_t': es('uint64', 8, 'uint64_t')
};

const EIGEN_SUFFIX_SCALAR: Readonly<Record<string, EigenScalarDescriptor>> = {
    f: EIGEN_SCALAR_MAP.float,
    d: EIGEN_SCALAR_MAP.double,
    i: EIGEN_SCALAR_MAP.int,
    s: EIGEN_SCALAR_MAP.short,
    u: EIGEN_SCALAR_MAP['unsigned short'],
    c: EIGEN_SCALAR_MAP['signed char'],
    b: EIGEN_SCALAR_MAP.bool
};

function stripTypeDecorators(type: string): string {
    return type
        .replace(/^(?:(?:const|volatile|class|struct)\s+)+/i, '')
        .replace(/\s*(?:const|volatile)?\s*[&*]+\s*$/i, '')
        .replace(/\b(?:const|volatile)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function unwrapSmartPointerInnerType(type: string): string {
    return stripTypeDecorators(unwrapCppPointerType(type).innerType);
}

function parseEigenDimToken(token: string | undefined): number {
    if (!token) { return -1; }
    const trimmed = token.trim();
    if (/^(?:-1|Eigen::Dynamic|Dynamic)$/i.test(trimmed)) { return -1; }
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : -1;
}

export function isExplicitEigenType(type?: string): boolean {
    if (!type) { return false; }
    const inner = unwrapSmartPointerInnerType(type);
    if (!inner || EIGEN_EXCLUDED.test(inner)) { return false; }
    if (/\b(?:std::(?:__1::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*</i.test(inner)) {
        return false;
    }
    return parseEigenTypeDescriptor(inner) !== null;
}

export function parseEigenTypeDescriptor(type?: string): EigenTypeDescriptor | null {
    if (!type) { return null; }
    let inner = unwrapSmartPointerInnerType(type);
    if (!inner || EIGEN_EXCLUDED.test(inner)) { return null; }

    let isMap = false;
    const mapMatch = /^(?:const\s+)?Eigen::Map\s*<([\s\S]+)>$/i.exec(inner);
    if (mapMatch) {
        isMap = true;
        const mapArgs = splitTopLevelTemplateArgs(mapMatch[1]);
        if (!mapArgs[0]) { return null; }
        inner = stripTypeDecorators(mapArgs[0]);
    }

    const tmplMatch = /^Eigen::(?:Matrix|Array)\s*<([\s\S]+)>$/i.exec(inner);
    if (tmplMatch) {
        const args = splitTopLevelTemplateArgs(tmplMatch[1]);
        const scalarKey = (args[0] ?? '').replace(/\s+/g, ' ').trim();
        const scalar = EIGEN_SCALAR_MAP[scalarKey];
        if (!scalar) { return null; }
        const compileRows = parseEigenDimToken(args[1]);
        const compileCols = parseEigenDimToken(args[2]);
        const rawOptions = args[3] ? Number.parseInt(args[3], 10) : 0;
        const rowMajor = Boolean(args[3] && /RowMajor/i.test(args[3])) ||
            (Number.isInteger(rawOptions) && (rawOptions & 1) === 1);
        return { scalar, compileRows, compileCols, rowMajor, isMap };
    }

    const matAlias = /^Eigen::Matrix([234X]|Dynamic)([234X]|Dynamic)?([fdsiucb])$/.exec(inner);
    if (matAlias) {
        const scalar = EIGEN_SUFFIX_SCALAR[matAlias[3]];
        if (!scalar) { return null; }
        const dim1 = matAlias[1] === 'X' || matAlias[1] === 'Dynamic' ? -1 : Number.parseInt(matAlias[1], 10);
        const dim2 = !matAlias[2]
            ? dim1
            : (matAlias[2] === 'X' || matAlias[2] === 'Dynamic' ? -1 : Number.parseInt(matAlias[2], 10));
        return { scalar, compileRows: dim1, compileCols: dim2, rowMajor: false, isMap };
    }

    const arrAlias = /^Eigen::Array([234X]|Dynamic)([234X]|Dynamic)?([fdsiucb])$/.exec(inner);
    if (arrAlias) {
        const scalar = EIGEN_SUFFIX_SCALAR[arrAlias[3]];
        if (!scalar) { return null; }
        const dim1 = arrAlias[1] === 'X' || arrAlias[1] === 'Dynamic' ? -1 : Number.parseInt(arrAlias[1], 10);
        const dim2 = !arrAlias[2]
            ? 1
            : (arrAlias[2] === 'X' || arrAlias[2] === 'Dynamic' ? -1 : Number.parseInt(arrAlias[2], 10));
        return { scalar, compileRows: dim1, compileCols: dim2, rowMajor: false, isMap };
    }

    const vecAlias = /^Eigen::(Row)?Vector([234X]|Dynamic)([fdsiucb])$/.exec(inner);
    if (vecAlias) {
        const scalar = EIGEN_SUFFIX_SCALAR[vecAlias[3]];
        if (!scalar) { return null; }
        const len = vecAlias[2] === 'X' || vecAlias[2] === 'Dynamic' ? -1 : Number.parseInt(vecAlias[2], 10);
        return {
            scalar,
            compileRows: vecAlias[1] ? 1 : len,
            compileCols: vecAlias[1] ? len : 1,
            rowMajor: false,
            isMap
        };
    }

    const vecXTmpl = /^Eigen::(Row)?VectorX\s*<([\s\S]+)>$/i.exec(inner);
    if (vecXTmpl) {
        const args = splitTopLevelTemplateArgs(vecXTmpl[2]);
        const scalarKey = (args[0] ?? '').replace(/\s+/g, ' ').trim();
        const scalar = EIGEN_SCALAR_MAP[scalarKey];
        if (!scalar) { return null; }
        return {
            scalar,
            compileRows: vecXTmpl[1] ? 1 : -1,
            compileCols: vecXTmpl[1] ? -1 : 1,
            rowMajor: false,
            isMap
        };
    }

    const vecTmpl = /^Eigen::(Row)?Vector\s*<([\s\S]+)>$/i.exec(inner);
    if (vecTmpl) {
        const args = splitTopLevelTemplateArgs(vecTmpl[2]);
        const scalarKey = (args[0] ?? '').replace(/\s+/g, ' ').trim();
        const scalar = EIGEN_SCALAR_MAP[scalarKey];
        if (!scalar) { return null; }
        const len = parseEigenDimToken(args[1]);
        return {
            scalar,
            compileRows: vecTmpl[1] ? 1 : len,
            compileCols: vecTmpl[1] ? len : 1,
            rowMajor: false,
            isMap
        };
    }

    return null;
}

export class EigenMatrixExtractor implements ContainerExtractor {
    public readonly id = 'eigen-matrix';

    public canExtract(target: ExtractionTarget, context?: ExtractionContext): boolean {
        const parsed = parsePointCloudWatchExpression(target.expression);
        if (parsed.explicit && context?.source !== 'scan') {
            return !target.type || isExplicitEigenType(target.type);
        }
        return isExplicitEigenType(target.type);
    }

    public async extract(
        target: ExtractionTarget,
        context: ExtractionContext
    ): Promise<ImageVisualization | PointCloudVisualization | PlotVisualization | null> {
        const parsedExpr = parsePointCloudWatchExpression(target.expression);
        const expr = parsedExpr.innerExpression;
        const descriptor = parseEigenTypeDescriptor(target.type);
        if (!descriptor) { return null; }

        const ptrInfo = unwrapCppPointerType(target.type);
        let accessExpr = ptrInfo.kind === 'value' ? expr : `(*(${expr}))`;
        if (ptrInfo.kind === 'weakPtr') {
            const resolved = await resolveCppDerefExpression(expr, target.type, context);
            if (resolved) {
                accessExpr = resolved;
            } else if (context.source !== 'scan') {
                return null;
            } else {
                accessExpr = expr;
            }
        }

        const meta = await this.readEigenMetadata(target, accessExpr, descriptor, context);
        if (!meta) { return null; }

        const { rows, cols, dataPointer } = meta;
        if (rows <= 0 || cols <= 0 || isNullPointer(dataPointer)) { return null; }

        const elementBytes = descriptor.scalar.elementBytes;
        const runtime = selectCppDialect(context.dap.session).id;

        if (parsedExpr.explicit && (cols === 3 || rows === 3) &&
            (descriptor.scalar.nativeFormat === 'float32' || descriptor.scalar.nativeFormat === 'float64')) {
            return await this.extractPointCloud(target.expression, rows, cols, dataPointer, descriptor, runtime, context);
        }

        // Eigen runtime routing rules:
        // - cols == 1 || rows == 1 -> 1D line plot
        // - cols == 2 (and rows > 1) -> 2D scatter plot (col 0 = X, col 1 = Y)
        // - rows > 1 && cols > 2 -> single-channel grayscale image with auto-normalization enabled
        if (cols === 1 || rows === 1) {
            return await this.extractLinePlot(target.expression, rows, cols, dataPointer, descriptor, runtime, context);
        }
        if (cols === 2 && rows > 1) {
            return await this.extractScatterPlot(target.expression, rows, cols, dataPointer, descriptor, runtime, context);
        }

        if (!isValidImageSize({ width: cols, height: rows, channels: 1 })) {
            return null;
        }

        const layout = inferImageLayout([rows, cols]);
        if (!layout) { return null; }

        const columnMajor = !descriptor.rowMajor;
        const rowStride = (columnMajor ? rows : cols) * elementBytes;
        const byteLength = rows * cols * elementBytes;
        if (!Number.isSafeInteger(byteLength) || byteLength <= 0) { return null; }

        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: accessExpr,
            frameId: context.frameId,
            byteLength,
            memoryReference: dataPointer,
            rowStride,
            columnMajor: columnMajor ? true : undefined,
            elementBytes,
            nativeFormat: descriptor.scalar.nativeFormat
        };

        const fp = await fingerprintDirectNativeImageWithHealth(
            context.dap,
            cols,
            rows,
            1,
            descriptor.scalar.displayDtype,
            'gray',
            descriptor.scalar.nativeFormat,
            dataSource
        );
        if (!fp) { return null; }

        const orderLabel = columnMajor ? 'ColMajor' : 'RowMajor';
        return {
            id: context.createId(this.id, target.expression),
            kind: 'image',
            name: target.expression,
            width: cols,
            height: rows,
            channels: 1,
            dtype: descriptor.scalar.displayDtype,
            channelOrder: 'gray',
            encoding: 'dap',
            dataSource,
            contentFingerprint: fp.fingerprint,
            defaultAutoContrast: true,
            isFile: false,
            source: context.source,
            typeInfo: `Eigen ${rows}x${cols} ${descriptor.scalar.label} (${orderLabel})${fp.healthWarning}`,
            origin: {
                providerId: 'cpp',
                extractorId: this.id,
                runtime
            }
        };
    }

    private async extractLinePlot(
        name: string,
        rows: number,
        cols: number,
        dataPointer: string,
        descriptor: EigenTypeDescriptor,
        runtime: string,
        context: ExtractionContext
    ): Promise<PlotVisualization | null> {
        const count = Math.max(rows, cols);
        const minCount = context.source === 'scan' ? 2 : 1;
        if (count < minCount) { return null; }
        const elemBytes = descriptor.scalar.elementBytes;
        const totalBytes = count * elemBytes;
        const step = count > MAX_PLOT_POINTS ? Math.ceil(count / MAX_PLOT_POINTS) : 1;
        const sampledCount = Math.ceil(count / step);
        const y = new Float64Array(sampledCount);
        const x = step > 1 ? new Float64Array(sampledCount) : undefined;

        if (totalBytes <= MAX_EIGEN_PLOT_READ_BYTES) {
            const raw = await readMemoryBytes(context.dap, dataPointer, totalBytes);
            if (!raw || raw.byteLength < totalBytes) { return null; }
            const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                y[i] = readScalarFromDataView(view, idx * elemBytes, descriptor.scalar.nativeFormat, true);
                if (x) { x[i] = idx; }
            }
        } else {
            for (let i = 0; i < sampledCount; i++) {
                const idx = i * step;
                const raw = await readMemoryBytes(context.dap, dataPointer, elemBytes, undefined, idx * elemBytes);
                if (!raw || raw.byteLength < elemBytes) { return null; }
                const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                y[i] = readScalarFromDataView(view, 0, descriptor.scalar.nativeFormat, true);
                if (x) { x[i] = idx; }
            }
        }

        return buildPlotVisualization({
            id: context.createId('eigen-line', name),
            name,
            source: context.source,
            plotMode: 'line',
            x,
            y,
            totalPointCount: count,
            xLabel: 'Index',
            yLabel: name,
            typeInfo: `Eigen ${rows}x${cols} ${descriptor.scalar.label} (1D line)`,
            origin: {
                providerId: 'cpp',
                extractorId: 'eigen-plot-line',
                runtime
            }
        });
    }

    private async extractScatterPlot(
        name: string,
        rows: number,
        cols: number,
        dataPointer: string,
        descriptor: EigenTypeDescriptor,
        runtime: string,
        context: ExtractionContext
    ): Promise<PlotVisualization | null> {
        if (rows < 2) { return null; }
        const elemBytes = descriptor.scalar.elementBytes;
        const totalBytes = rows * cols * elemBytes;
        const step = rows > MAX_PLOT_POINTS ? Math.ceil(rows / MAX_PLOT_POINTS) : 1;
        const sampledCount = Math.ceil(rows / step);
        const x = new Float64Array(sampledCount);
        const y = new Float64Array(sampledCount);
        const orderLabel = descriptor.rowMajor ? 'RowMajor' : 'ColMajor';

        if (totalBytes <= MAX_EIGEN_PLOT_READ_BYTES) {
            const raw = await readMemoryBytes(context.dap, dataPointer, totalBytes);
            if (!raw || raw.byteLength < totalBytes) { return null; }
            const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
            for (let i = 0; i < sampledCount; i++) {
                const r = i * step;
                const xIdx = descriptor.rowMajor ? (r * 2) : r;
                const yIdx = descriptor.rowMajor ? (r * 2 + 1) : (rows + r);
                x[i] = readScalarFromDataView(view, xIdx * elemBytes, descriptor.scalar.nativeFormat, true);
                y[i] = readScalarFromDataView(view, yIdx * elemBytes, descriptor.scalar.nativeFormat, true);
            }
        } else {
            for (let i = 0; i < sampledCount; i++) {
                const r = i * step;
                const xOff = (descriptor.rowMajor ? (r * 2) : r) * elemBytes;
                const yOff = (descriptor.rowMajor ? (r * 2 + 1) : (rows + r)) * elemBytes;
                const xRaw = await readMemoryBytes(context.dap, dataPointer, elemBytes, undefined, xOff);
                const yRaw = await readMemoryBytes(context.dap, dataPointer, elemBytes, undefined, yOff);
                if (!xRaw || xRaw.byteLength < elemBytes || !yRaw || yRaw.byteLength < elemBytes) { return null; }
                x[i] = readScalarFromDataView(new DataView(xRaw.buffer, xRaw.byteOffset, xRaw.byteLength), 0, descriptor.scalar.nativeFormat, true);
                y[i] = readScalarFromDataView(new DataView(yRaw.buffer, yRaw.byteOffset, yRaw.byteLength), 0, descriptor.scalar.nativeFormat, true);
            }
        }

        return buildPlotVisualization({
            id: context.createId('eigen-scatter', name),
            name,
            source: context.source,
            plotMode: 'scatter',
            x,
            y,
            totalPointCount: rows,
            xLabel: 'Col 0 (X)',
            yLabel: 'Col 1 (Y)',
            typeInfo: `Eigen ${rows}x${cols} ${descriptor.scalar.label} (2D scatter, ${orderLabel})`,
            origin: {
                providerId: 'cpp',
                extractorId: 'eigen-plot-scatter',
                runtime
            }
        });
    }

    private async extractPointCloud(
        name: string,
        rows: number,
        cols: number,
        dataPointer: string,
        descriptor: EigenTypeDescriptor,
        runtime: string,
        context: ExtractionContext
    ): Promise<PointCloudVisualization | null> {
        const isNx3 = cols === 3;
        const totalPoints = isNx3 ? rows : cols;
        if (totalPoints <= 0) { return null; }
        const step = Math.max(1, Math.ceil(totalPoints / MAX_POINT_CLOUD_POINTS));
        const sampledCount = Math.ceil(totalPoints / step);
        const elemBytes = descriptor.scalar.elementBytes;
        const isF64 = descriptor.scalar.nativeFormat === 'float64';

        const totalBytes = rows * cols * elemBytes;
        const raw = await readMemoryBytes(context.dap, dataPointer, totalBytes);
        if (!raw || raw.byteLength < totalBytes) { return null; }

        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const readVal = (r: number, c: number): number => {
            const idx = descriptor.rowMajor ? (r * cols + c) : (c * rows + r);
            return isF64 ? view.getFloat64(idx * 8, true) : view.getFloat32(idx * 4, true);
        };

        const positions = new Float32Array(sampledCount * 3);
        let out = 0;
        for (let i = 0; i < totalPoints; i += step) {
            positions[out * 3] = isNx3 ? readVal(i, 0) : readVal(0, i);
            positions[out * 3 + 1] = isNx3 ? readVal(i, 1) : readVal(1, i);
            positions[out * 3 + 2] = isNx3 ? readVal(i, 2) : readVal(2, i);
            out++;
        }

        return buildPointCloudVisualization({
            id: context.createId('eigen-pc', name),
            name,
            source: context.source,
            positions,
            totalPointCount: totalPoints,
            typeInfo: `Eigen PointCloud (${rows}x${cols} ${descriptor.scalar.label})`,
            origin: {
                providerId: 'cpp',
                extractorId: 'eigen-pointcloud',
                runtime
            }
        });
    }

    private async readEigenMetadata(
        target: ExtractionTarget,
        accessExpr: string,
        descriptor: EigenTypeDescriptor,
        context: ExtractionContext
    ): Promise<{ rows: number; cols: number; dataPointer: string } | null> {
        let rows = descriptor.compileRows > 0 ? descriptor.compileRows : 0;
        let cols = descriptor.compileCols > 0 ? descriptor.compileCols : 0;
        let dataPointer: string | null = null;

        if (target.variablesReference) {
            const children = await unwrapCppVariable(
                target.variablesReference,
                context,
                vars => vars.some(v => v.name === 'm_storage' || v.name === 'm_data'),
                10,
                { variableValue: target.variable?.value, type: target.type, expression: target.expression }
            );
            if (children.length === 0) { return null; }
            const mStorage = children.find(v => v.name === 'm_storage');
            if (mStorage?.variablesReference) {
                const storageChildren = await context.dap.getVariables(mStorage.variablesReference, 32);
                const mRows = storageChildren.find(v => v.name === 'm_rows');
                const mCols = storageChildren.find(v => v.name === 'm_cols');
                if (rows <= 0) { rows = await this.readEigenDimVar(mRows, context); }
                if (cols <= 0) { cols = await this.readEigenDimVar(mCols, context); }
                const mData = storageChildren.find(v => v.name === 'm_data');
                dataPointer = await this.resolveEigenDataVar(mData, context);
            } else {
                const mRows = children.find(v => v.name === 'm_rows');
                const mCols = children.find(v => v.name === 'm_cols');
                if (rows <= 0) { rows = await this.readEigenDimVar(mRows, context); }
                if (cols <= 0) { cols = await this.readEigenDimVar(mCols, context); }
                const mData = children.find(v => v.name === 'm_data');
                dataPointer = await this.resolveEigenDataVar(mData, context);
            }
        }

        if (isNullPointer(dataPointer) && descriptor.compileRows > 0 && descriptor.compileCols > 0) {
            dataPointer = await this.evalPtr([
                `(const void*)(&((${accessExpr}).m_storage.m_data.array[0]))`
            ], context);
        }

        if (context.source !== 'scan') {
            if (rows <= 0) {
                rows = await this.evalInt([`(${accessExpr}).m_storage.m_rows`, `(${accessExpr}).m_rows`, `(int)((${accessExpr}).rows())`], context);
            }
            if (cols <= 0) {
                cols = await this.evalInt([`(${accessExpr}).m_storage.m_cols`, `(${accessExpr}).m_cols`, `(int)((${accessExpr}).cols())`], context);
            }
            if (isNullPointer(dataPointer)) {
                dataPointer = await this.evalPtr([
                    `(const void*)((${accessExpr}).m_storage.m_data)`,
                    `(const void*)(&((${accessExpr}).m_storage.m_data.array[0]))`,
                    `(const void*)((${accessExpr}).m_data)`,
                    `(const void*)((${accessExpr}).data())`
                ], context);
            }
        }

        if (rows <= 0 || cols <= 0 || isNullPointer(dataPointer)) { return null; }
        return { rows, cols, dataPointer: dataPointer! };
    }

    private async readEigenDimVar(
        v: DapVariable | undefined,
        context: ExtractionContext
    ): Promise<number> {
        if (!v) { return 0; }
        const direct = parseIntegerFromString(v.value);
        if (direct !== null) { return direct; }
        if (v.variablesReference) {
            const sub = await context.dap.getVariables(v.variablesReference, 8);
            const mVal = sub.find(c => c.name === 'm_value');
            if (mVal) {
                const parsed = parseIntegerFromString(mVal.value);
                if (parsed !== null) { return parsed; }
            }
            if (sub.length === 1) {
                const parsed = parseIntegerFromString(sub[0].value);
                if (parsed !== null) { return parsed; }
            }
        }
        return 0;
    }

    private async resolveEigenDataVar(
        mData: DapVariable | undefined,
        context: ExtractionContext
    ): Promise<string | null> {
        if (!mData) { return null; }
        const directPtr = mData.memoryReference ?? parsePointerFromString(mData.value);
        if (directPtr && !isNullPointer(directPtr) && !mData.type?.includes('plain_array')) {
            return directPtr;
        }
        if (mData.variablesReference) {
            const sub = await context.dap.getVariables(mData.variablesReference, 16);
            const arr = sub.find(v => v.name === 'array');
            if (arr) {
                const arrPtr = arr.memoryReference ?? parsePointerFromString(arr.value);
                if (arrPtr && !isNullPointer(arrPtr)) { return arrPtr; }
                if (arr.variablesReference) {
                    const elemVars = await context.dap.getVariables(arr.variablesReference, 4);
                    const first = elemVars.find(v => v.name === '[0]' || v.name === '0');
                    const firstPtr = first?.memoryReference ?? parsePointerFromString(first?.value);
                    if (firstPtr && !isNullPointer(firstPtr)) { return firstPtr; }
                }
            }
        }
        return directPtr && !isNullPointer(directPtr) ? directPtr : null;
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

    private async evalPtr(expressions: readonly string[], context: ExtractionContext): Promise<string | null> {
        for (const expr of expressions) {
            try {
                const res = await context.dap.evaluate(expr, context.frameId, 'watch');
                const ptr = res.memoryReference ?? parsePointerFromString(res.result);
                if (ptr && !isNullPointer(ptr)) { return ptr; }
            } catch {
                // Try next expression candidate.
            }
        }
        return null;
    }
}
