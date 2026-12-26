import { inferImageLayout, isValidImageSize } from '../../core/imageLayout';
import { ChannelOrder, DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { fingerprintDirectNativeImageWithHealth, isNullPointer, splitTopLevelTemplateArgs } from '../cpp/cppMemoryHelpers';
import {
    followNestedPointerField,
    parseRustScalarType,
    readRustIntegerChildren,
    RustScalarDescriptor,
    unwrapRustPointerVar
} from './rustMemoryHelpers';

export function isRustNdarrayType(type?: string): boolean {
    if (!type) { return false; }
    const cleaned = type.trim().replace(/^(?:&(?:\s*mut)?|\*(?:const|mut))\s+/i, '');
    return /\bndarray::(?:[a-zA-Z_]\w*::)*(?:ArrayBase|Array[234D]?|ArrayView[234D]?)\s*</i.test(cleaned);
}

function parseNdarrayScalar(type: string): RustScalarDescriptor | null {
    const ownedMatch = /(?:OwnedRepr|OwnedArcRepr|ViewRepr|RawViewRepr)\s*<([\s\S]*?)>/i.exec(type);
    if (ownedMatch) {
        const inner = ownedMatch[1].replace(/^&(?:'[a-z_]+\s*)?(?:mut\s*)?/i, '').trim();
        const scalar = parseRustScalarType(inner);
        if (scalar) { return scalar; }
    }
    const baseMatch = /Array(?:Base|[234D]?|View[234D]?)\s*<([\s\S]+)>/i.exec(type);
    if (baseMatch) {
        const args = splitTopLevelTemplateArgs(baseMatch[1]);
        for (const arg of args) {
            const scalar = parseRustScalarType(arg.replace(/^&(?:'[a-z_]+\s*)?(?:mut\s*)?/i, '').trim());
            if (scalar) { return scalar; }
        }
    }
    return null;
}

export class RustNdarrayExtractor implements ContainerExtractor {
    public readonly id = 'rust-ndarray';

    public canExtract(target: ExtractionTarget): boolean {
        return isRustNdarrayType(target.type);
    }

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        if (!target.variablesReference || !target.type) { return null; }
        const scalar = parseNdarrayScalar(target.type);
        if (!scalar) { return null; }

        const children = await unwrapRustPointerVar(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'dim' && vars.some(c => c.name === 'ptr' || c.name === 'data'))
        );
        const dimVar = children.find(v => v.name === 'dim');
        const stridesVar = children.find(v => v.name === 'strides');
        const ptrVar = children.find(v => v.name === 'ptr') ?? children.find(v => v.name === 'data');
        if (!dimVar || !ptrVar) { return null; }

        const rawDims = await readRustIntegerChildren(dimVar.variablesReference, context);
        if (!rawDims || rawDims.length < 2 || rawDims.length > 4) { return null; }

        const rawStrides = stridesVar?.variablesReference
            ? await readRustIntegerChildren(stridesVar.variablesReference, context)
            : null;
        const dataPointer = await followNestedPointerField(ptrVar, context);
        if (!dataPointer || isNullPointer(dataPointer)) { return null; }

        const elemBytes = scalar.elementBytes;
        let dims = rawDims;
        let strides = rawStrides;
        let extraByteOffset = 0;
        let sliceLabel = '';
        if (context.sliceIndices && context.sliceIndices.length > 0) {
            const count = context.sliceIndices.length;
            if (rawDims.length - count < 2) { return null; }
            for (let axis = 0; axis < count; axis++) {
                const idx = context.sliceIndices[axis];
                if (!Number.isInteger(idx) || idx < 0 || idx >= rawDims[axis]) { return null; }
                let axisStride = rawStrides?.[axis];
                if (axisStride === undefined) {
                    axisStride = 1;
                    for (let k = axis + 1; k < rawDims.length; k++) { axisStride *= rawDims[k]; }
                }
                extraByteOffset += idx * axisStride * elemBytes;
            }
            dims = rawDims.slice(count);
            strides = rawStrides ? rawStrides.slice(count) : null;
            sliceLabel = `[${context.sliceIndices.join(',')}]`;
        }

        const layout = inferImageLayout(dims);
        if (!layout || !isValidImageSize(layout)) { return null; }

        const ndim = dims.length;
        const isPlanar = layout.transform === 'chw' || layout.transform === 'nchw-first';
        const isColumnMajor = ndim === 2 &&
            strides !== null &&
            strides.length === 2 &&
            strides[0] === 1 &&
            strides[1] >= dims[0] &&
            dims[1] > 1;

        let rowStride: number;
        let planeStride: number | undefined;
        let byteLength: number;

        if (isColumnMajor) {
            rowStride = (strides![1] || layout.height) * elemBytes;
            byteLength = rowStride * layout.width;
        } else if (isPlanar) {
            rowStride = (strides?.[ndim - 2] ?? layout.width) * elemBytes;
            const pElems = strides?.[ndim - 3] ?? (layout.width * layout.height);
            planeStride = pElems * elemBytes;
            byteLength = planeStride * layout.channels;
        } else {
            const innerStride = strides?.[ndim - 1] ?? 1;
            if (innerStride !== 1) { return null; }
            rowStride = (strides?.[ndim === 2 ? 0 : ndim - 3] ?? layout.width * layout.channels) * elemBytes;
            byteLength = rowStride * layout.height;
        }

        const channelOrder: ChannelOrder = layout.channels === 1
            ? 'gray'
            : (layout.channels === 2 ? 'rg' : (layout.channels === 3 ? 'rgb' : 'rgba'));
        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: target.expression,
            frameId: context.frameId,
            byteLength,
            memoryReference: dataPointer,
            byteOffset: extraByteOffset > 0 ? extraByteOffset : undefined,
            rowStride,
            planeStride,
            columnMajor: isColumnMajor ? true : undefined,
            elementBytes: elemBytes,
            nativeFormat: scalar.nativeFormat
        };

        const fp = await fingerprintDirectNativeImageWithHealth(
            context.dap,
            layout.width,
            layout.height,
            layout.channels,
            scalar.displayDtype,
            channelOrder,
            scalar.nativeFormat,
            dataSource
        );
        if (!fp) { return null; }

        const orderLabel = isColumnMajor ? 'F-order' : layout.transform;
        return {
            id: context.createId(this.id, target.expression),
            kind: 'image',
            name: target.expression,
            width: layout.width,
            height: layout.height,
            channels: layout.channels,
            dtype: scalar.displayDtype,
            channelOrder,
            encoding: 'dap',
            dataSource,
            contentFingerprint: fp.fingerprint,
            isFile: false,
            source: context.source,
            typeInfo: `Rust ndarray [${rawDims.join('x')}]${sliceLabel} ${scalar.label} (${orderLabel})${fp.healthWarning}`,
            origin: {
                providerId: 'rust',
                extractorId: this.id,
                runtime: context.dap.session.type
            }
        };
    }
}
