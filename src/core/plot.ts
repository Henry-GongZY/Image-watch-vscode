import { createHash } from 'crypto';
import { exactArrayBuffer } from './binary';
import {
    PlotMode,
    PlotStats,
    PlotVisualization,
    VisualizationOrigin,
    VisualizationSource
} from './visualization';

export const MAX_PLOT_POINTS = 50_000;

export interface BuildPlotInput {
    id: string;
    name: string;
    source: VisualizationSource;
    plotMode: PlotMode;
    y: ArrayLike<number>;
    x?: ArrayLike<number>;
    totalPointCount?: number;
    xLabel?: string;
    yLabel?: string;
    typeInfo?: string;
    origin?: VisualizationOrigin;
    isFile?: boolean;
}

export function buildPlotVisualization(input: BuildPlotInput): PlotVisualization | null {
    const rawCount = input.y.length;
    if (!Number.isInteger(rawCount) || rawCount <= 0) {
        return null;
    }
    if (input.x && input.x.length < rawCount) {
        return null;
    }

    let xMin = Infinity;
    let xMax = -Infinity;
    let yMin = Infinity;
    let yMax = -Infinity;
    let ySum = 0;
    let finiteYCount = 0;
    let finiteXCount = 0;
    let nanCount = 0;
    let infCount = 0;

    for (let i = 0; i < rawCount; i++) {
        const yv = Number(input.y[i]);
        const xv = input.x ? Number(input.x[i]) : i;
        if (Number.isNaN(yv)) {
            nanCount++;
        } else if (!Number.isFinite(yv)) {
            infCount++;
        } else {
            finiteYCount++;
            ySum += yv;
            if (yv < yMin) { yMin = yv; }
            if (yv > yMax) { yMax = yv; }
        }
        if (Number.isFinite(xv) && Number.isFinite(yv)) {
            finiteXCount++;
            if (xv < xMin) { xMin = xv; }
            if (xv > xMax) { xMax = xv; }
        }
    }

    const yMean = finiteYCount > 0 ? ySum / finiteYCount : 0;
    let yVarSum = 0;
    if (finiteYCount > 0) {
        for (let i = 0; i < rawCount; i++) {
            const yv = Number(input.y[i]);
            if (Number.isFinite(yv)) {
                const d = yv - yMean;
                yVarSum += d * d;
            }
        }
    }
    const yStd = finiteYCount > 0 ? Math.sqrt(yVarSum / finiteYCount) : 0;

    if (finiteXCount === 0) {
        xMin = 0;
        xMax = Math.max(1, rawCount - 1);
    }
    if (finiteYCount === 0) {
        yMin = 0;
        yMax = 1;
    }

    const totalCount = input.totalPointCount && input.totalPointCount >= rawCount
        ? input.totalPointCount
        : rawCount;
    const step = rawCount > MAX_PLOT_POINTS ? Math.ceil(rawCount / MAX_PLOT_POINTS) : 1;
    const sampledCount = Math.ceil(rawCount / step);
    const includeX = Boolean(input.x) || step > 1 || input.plotMode === 'scatter';

    const yArr = new Float64Array(sampledCount);
    const xArr = includeX ? new Float64Array(sampledCount) : undefined;
    let outIdx = 0;
    for (let i = 0; i < rawCount; i += step) {
        yArr[outIdx] = Number(input.y[i]);
        if (xArr) {
            xArr[outIdx] = input.x ? Number(input.x[i]) : i;
        }
        outIdx++;
    }

    const yBytes = new Uint8Array(yArr.buffer, yArr.byteOffset, yArr.byteLength);
    const xBytes = xArr ? new Uint8Array(xArr.buffer, xArr.byteOffset, xArr.byteLength) : undefined;

    const hash = createHash('sha256');
    hash.update(`${input.plotMode}:${sampledCount}:${totalCount}:`);
    hash.update(yBytes);
    if (xBytes) {
        hash.update(xBytes);
    }

    const stats: PlotStats = {
        count: rawCount,
        totalCount,
        xMin,
        xMax,
        yMin,
        yMax,
        yMean,
        yStd,
        nanCount,
        infCount
    };

    const warnParts: string[] = [];
    if (nanCount > 0) { warnParts.push(`NaN:${nanCount}`); }
    if (infCount > 0) { warnParts.push(`Inf:${infCount}`); }
    const suffix = warnParts.length > 0 ? ` [${warnParts.join(' ')}]` : '';
    const typeInfo = input.typeInfo ? `${input.typeInfo}${suffix}` : (warnParts.length > 0 ? warnParts.join(' ') : undefined);

    return {
        id: input.id,
        kind: 'plot',
        name: input.name,
        source: input.source,
        plotMode: input.plotMode,
        pointCount: sampledCount,
        totalPointCount: totalCount,
        xData: xBytes ? exactArrayBuffer(xBytes) : undefined,
        yData: exactArrayBuffer(yBytes),
        xLabel: input.xLabel,
        yLabel: input.yLabel,
        stats,
        contentFingerprint: hash.digest('hex').slice(0, 24),
        isFile: input.isFile,
        typeInfo,
        origin: input.origin
    };
}
