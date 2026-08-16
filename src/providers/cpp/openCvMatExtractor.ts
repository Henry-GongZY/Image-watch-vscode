import { DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { isValidImageSize } from '../../core/imageLayout';
import { fingerprintDapImage } from '../../debug/imageFingerprint';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { selectCppDialect } from './cppDialect';

// Native debug reads are exposed lazily. The user normally needs a viewport,
// not a multi-megabyte copy while the C++ thread is stopped.
const MAX_DEBUG_IMAGE_BYTES = 64 * 1024 * 1024;

interface MatMetadata {
    width: number;
    height: number;
    channels: number;
    elementBytes: number;
    rowStride: number;
}

export class OpenCvMatExtractor implements ContainerExtractor {
    public readonly id = 'opencv-mat';

    public canExtract(target: ExtractionTarget): boolean {
        if (!target.type) { return true; }
        const type = target.type.toLowerCase();
        return type.includes('cv::mat') && !type.includes('gpumat');
    }

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        try {
            const children = target.variablesReference
                ? await context.dap.getVariables(target.variablesReference)
                : [];
            const metadata = await this.readMetadata(target.expression, children, context);
            if (!metadata || metadata.elementBytes !== 1 || !isValidImageSize(metadata)) { return null; }

            const byteCount = metadata.width * metadata.height * metadata.channels;
            if (!Number.isSafeInteger(byteCount) || byteCount <= 0 || byteCount > MAX_DEBUG_IMAGE_BYTES) {
                return null;
            }

            const dataChild = this.findDataChild(children);
            let memoryReference = dataChild?.memoryReference ?? target.variable?.memoryReference;
            if (!memoryReference) { memoryReference = this.pointerResult(dataChild?.value); }
            if (!memoryReference && context.source !== 'scan') {
                // Explicit watch expressions may not expose a data child. This
                // scalar pointer evaluation is the bounded fallback for them.
                const pointer = await context.dap.evaluate(`${target.expression}.data`, context.frameId, 'watch');
                memoryReference = pointer.memoryReference ?? this.pointerResult(pointer.result);
            }
            if (!memoryReference || /^0x0+$/i.test(memoryReference)) { return null; }

            const dataSource: DapImageDataSource = {
                kind: 'dap',
                expression: target.expression,
                frameId: context.frameId,
                byteLength: byteCount,
                memoryReference,
                rowStride: metadata.rowStride,
                elementBytes: metadata.elementBytes
            };

            const contentFingerprint = await fingerprintDapImage(
                context.dap,
                {
                    width: metadata.width,
                    height: metadata.height,
                    channels: metadata.channels,
                    dtype: 'uint8',
                    channelOrder: metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr'),
                    dataSource
                }
            );
            if (!contentFingerprint) { return null; }

            return {
                id: context.createId(this.id, target.expression),
                kind: 'image',
                name: target.expression,
                width: metadata.width,
                height: metadata.height,
                channels: metadata.channels,
                dtype: 'uint8',
                channelOrder: metadata.channels === 1 ? 'gray' : (metadata.channels === 4 ? 'bgra' : 'bgr'),
                encoding: 'dap',
                dataSource,
                contentFingerprint,
                isFile: false,
                source: context.source,
                typeInfo: target.type,
                origin: {
                    providerId: 'cpp',
                    extractorId: this.id,
                    runtime: selectCppDialect(context.dap.session).id
                }
            };
        } catch {
            return null;
        }
    }

    private async readMetadata(
        expression: string,
        children: readonly DapVariable[],
        context: ExtractionContext
    ): Promise<MatMetadata | null> {
        let height = this.childInteger(children, ['rows']);
        let width = this.childInteger(children, ['cols']);
        const flags = this.childInteger(children, ['flags']);
        let channels = this.childInteger(children, ['channels', 'channels()']);
        let elementBytes = this.childInteger(children, ['elemsize1()', 'elemSize1']);

        // cv::Mat stores depth and channel count in flags. Reading these fields
        // is substantially cheaper and safer than evaluating methods in a scan.
        if (flags >= 0) {
            if (!channels) { channels = ((flags & 0x0fff) >> 3) + 1; }
            if (!elementBytes) { elementBytes = this.bytesForDepth(flags & 7); }
        }

        if (context.source !== 'scan') {
            height ||= await this.evaluateInteger(`${expression}.rows`, context);
            width ||= await this.evaluateInteger(`${expression}.cols`, context);
            channels ||= await this.evaluateInteger(`${expression}.channels()`, context);
            elementBytes ||= await this.evaluateInteger(`${expression}.elemSize1()`, context);
        }

        if (!width || !height || !channels || !elementBytes) { return null; }
        const rowBytes = width * channels * elementBytes;
        if (!Number.isSafeInteger(rowBytes) || rowBytes <= 0) { return null; }

        let rowStride = await this.readRowStride(children, context);
        if (context.source !== 'scan' && !rowStride) {
            rowStride = await this.evaluateFirstInteger([
                `${expression}.step[0]`,
                `${expression}.step.p[0]`,
                `${expression}.step`
            ], context);
        }
        rowStride ||= rowBytes;
        if (rowStride < rowBytes) { return null; }
        return { width, height, channels, elementBytes, rowStride };
    }

    private async readRowStride(
        children: readonly DapVariable[],
        context: ExtractionContext
    ): Promise<number> {
        const direct = this.childPlainInteger(children, ['step', 'step[0]', 'step.p[0]']);
        if (direct > 0) { return direct; }

        const step = children.find(child => child.name.toLowerCase() === 'step');
        if (!step?.variablesReference) { return 0; }
        const stepChildren = await context.dap.getVariables(step.variablesReference, 16);
        const nestedDirect = this.childPlainInteger(stepChildren, ['[0]', '0', 'step[0]']);
        if (nestedDirect > 0) { return nestedDirect; }

        const buffer = stepChildren.find(child => child.name.toLowerCase() === 'buf');
        if (!buffer?.variablesReference) { return 0; }
        const bufferChildren = await context.dap.getVariables(buffer.variablesReference, 2);
        return this.childPlainInteger(bufferChildren, ['[0]', '0']);
    }

    private findDataChild(children: readonly DapVariable[]): DapVariable | undefined {
        return children.find(child => {
            const name = child.name.toLowerCase();
            return name === 'data' || name === 'data.ptr';
        });
    }

    private childInteger(children: readonly DapVariable[], names: readonly string[]): number {
        for (const child of children) {
            if (!names.includes(child.name.toLowerCase())) { continue; }
            const value = this.parseInteger(child.value);
            if (value !== null) { return value; }
        }
        return 0;
    }

    private childPlainInteger(children: readonly DapVariable[], names: readonly string[]): number {
        for (const child of children) {
            if (!names.includes(child.name.toLowerCase())) { continue; }
            const value = this.parsePlainInteger(child.value);
            if (value !== null) { return value; }
        }
        return 0;
    }

    private async evaluateInteger(expression: string, context: ExtractionContext): Promise<number> {
        try {
            const dialect = selectCppDialect(context.dap.session);
            const result = await context.dap.evaluate(dialect.integer(expression), context.frameId, 'watch');
            return this.parseInteger(result.result) ?? 0;
        } catch {
            return 0;
        }
    }

    private async evaluateFirstInteger(expressions: readonly string[], context: ExtractionContext): Promise<number> {
        for (const expression of expressions) {
            const value = await this.evaluateInteger(expression, context);
            if (value > 0) { return value; }
        }
        return 0;
    }

    private bytesForDepth(depth: number): number {
        switch (depth) {
            case 0:
            case 1:
                return 1;
            case 2:
            case 3:
                return 2;
            case 4:
            case 5:
                return 4;
            case 6:
                return 8;
            default:
                return 0;
        }
    }

    private parseInteger(value: unknown): number | null {
        const text = String(value ?? '').trim();
        const hex = text.match(/0x[0-9a-f]+/i);
        if (hex) { return parseInt(hex[0], 16); }
        const decimal = text.match(/-?\d+/);
        if (!decimal) { return null; }
        const parsed = parseInt(decimal[0], 10);
        return Number.isFinite(parsed) ? parsed : null;
    }

    private parsePlainInteger(value: unknown): number | null {
        const text = String(value ?? '').trim();
        if (/^0x[0-9a-f]+$/i.test(text)) { return parseInt(text, 16); }
        if (!/^-?\d+$/.test(text)) { return null; }
        const parsed = parseInt(text, 10);
        return Number.isFinite(parsed) ? parsed : null;
    }

    private pointerResult(value: unknown): string | undefined {
        const match = String(value ?? '').match(/0x[0-9a-f]+/i);
        return match?.[0];
    }
}
