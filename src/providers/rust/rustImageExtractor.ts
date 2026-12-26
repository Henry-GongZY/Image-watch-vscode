import { isValidImageSize } from '../../core/imageLayout';
import { ChannelOrder, DapImageDataSource, ImageVisualization } from '../../core/visualization';
import { DapVariable } from '../../debug/types';
import { ContainerExtractor, ExtractionContext, ExtractionTarget } from '../types';
import { fingerprintDirectNativeImageWithHealth, parseIntegerFromString, splitTopLevelTemplateArgs } from '../cpp/cppMemoryHelpers';
import { parseRustScalarType, readRustVecBuffer, RustScalarDescriptor, unwrapRustPointerVar } from './rustMemoryHelpers';

interface RustPixelFormat {
    channels: number;
    channelOrder: ChannelOrder;
    scalar: RustScalarDescriptor;
    label: string;
}

const IMAGE_ALIAS_MAP: Readonly<Record<string, RustPixelFormat>> = {
    rgbimage: { channels: 3, channelOrder: 'rgb', scalar: parseRustScalarType('u8')!, label: 'Rgb<u8>' },
    rgbaimage: { channels: 4, channelOrder: 'rgba', scalar: parseRustScalarType('u8')!, label: 'Rgba<u8>' },
    grayimage: { channels: 1, channelOrder: 'gray', scalar: parseRustScalarType('u8')!, label: 'Luma<u8>' },
    grayalphaimage: { channels: 2, channelOrder: 'rg', scalar: parseRustScalarType('u8')!, label: 'LumaA<u8>' },
    rgb32fimage: { channels: 3, channelOrder: 'rgb', scalar: parseRustScalarType('f32')!, label: 'Rgb<f32>' },
    rgba32fimage: { channels: 4, channelOrder: 'rgba', scalar: parseRustScalarType('f32')!, label: 'Rgba<f32>' }
};

const DYNAMIC_VARIANT_MAP: Readonly<Record<string, RustPixelFormat>> = {
    imageluma8: { channels: 1, channelOrder: 'gray', scalar: parseRustScalarType('u8')!, label: 'Luma<u8>' },
    imagelumaa8: { channels: 2, channelOrder: 'rg', scalar: parseRustScalarType('u8')!, label: 'LumaA<u8>' },
    imagergb8: { channels: 3, channelOrder: 'rgb', scalar: parseRustScalarType('u8')!, label: 'Rgb<u8>' },
    imagergba8: { channels: 4, channelOrder: 'rgba', scalar: parseRustScalarType('u8')!, label: 'Rgba<u8>' },
    imageluma16: { channels: 1, channelOrder: 'gray', scalar: parseRustScalarType('u16')!, label: 'Luma<u16>' },
    imagelumaa16: { channels: 2, channelOrder: 'rg', scalar: parseRustScalarType('u16')!, label: 'LumaA<u16>' },
    imagergb16: { channels: 3, channelOrder: 'rgb', scalar: parseRustScalarType('u16')!, label: 'Rgb<u16>' },
    imagergba16: { channels: 4, channelOrder: 'rgba', scalar: parseRustScalarType('u16')!, label: 'Rgba<u16>' },
    imagergb32f: { channels: 3, channelOrder: 'rgb', scalar: parseRustScalarType('f32')!, label: 'Rgb<f32>' },
    imagergba32f: { channels: 4, channelOrder: 'rgba', scalar: parseRustScalarType('f32')!, label: 'Rgba<f32>' }
};

export function isRustImageType(type?: string): boolean {
    if (!type) { return false; }
    const cleaned = type.trim().replace(/^(?:&(?:\s*mut)?|\*(?:const|mut))\s+/i, '');
    return /\bimage::(?:[a-zA-Z_]\w*::)*ImageBuffer\s*</i.test(cleaned) ||
        /\bimage::(?:[a-zA-Z_]\w*::)*DynamicImage\b/i.test(cleaned) ||
        /\b(?:image::(?:[a-zA-Z_]\w*::)*)?(?:RgbImage|RgbaImage|GrayImage|GrayAlphaImage|Rgb32FImage|Rgba32FImage)\b/i.test(cleaned);
}

function parsePixelFormatFromType(type: string): RustPixelFormat | null {
    const aliasMatch = /\b(RgbImage|RgbaImage|GrayImage|GrayAlphaImage|Rgb32FImage|Rgba32FImage)\b/i.exec(type);
    if (aliasMatch) {
        return IMAGE_ALIAS_MAP[aliasMatch[1].toLowerCase()] ?? null;
    }
    const ibMatch = /ImageBuffer\s*<([\s\S]+)>/i.exec(type);
    if (ibMatch) {
        const args = splitTopLevelTemplateArgs(ibMatch[1]);
        const pixelType = args[0] ?? '';
        const pxMatch = /\b(LumaA|Luma|Rgba|Rgb|Bgra|Bgr)\s*<\s*([a-z0-9_]+)\s*>/i.exec(pixelType);
        if (pxMatch) {
            const scalar = parseRustScalarType(pxMatch[2]);
            if (!scalar) { return null; }
            const kind = pxMatch[1].toLowerCase();
            if (kind === 'luma') { return { channels: 1, channelOrder: 'gray', scalar, label: `Luma<${scalar.label}>` }; }
            if (kind === 'lumaa') { return { channels: 2, channelOrder: 'rg', scalar, label: `LumaA<${scalar.label}>` }; }
            if (kind === 'rgb') { return { channels: 3, channelOrder: 'rgb', scalar, label: `Rgb<${scalar.label}>` }; }
            if (kind === 'bgr') { return { channels: 3, channelOrder: 'bgr', scalar, label: `Bgr<${scalar.label}>` }; }
            if (kind === 'rgba') { return { channels: 4, channelOrder: 'rgba', scalar, label: `Rgba<${scalar.label}>` }; }
            if (kind === 'bgra') { return { channels: 4, channelOrder: 'bgra', scalar, label: `Bgra<${scalar.label}>` }; }
        }
    }
    return null;
}

export class RustImageExtractor implements ContainerExtractor {
    public readonly id = 'rust-image';

    public canExtract(target: ExtractionTarget): boolean {
        return isRustImageType(target.type);
    }

    public async extract(target: ExtractionTarget, context: ExtractionContext): Promise<ImageVisualization | null> {
        if (!target.variablesReference || !target.type) { return null; }
        let format = parsePixelFormatFromType(target.type);
        let children: readonly DapVariable[] = await unwrapRustPointerVar(
            target.variablesReference,
            context,
            vars => vars.some(v => v.name === 'width' || v.name === 'data') ||
                vars.some(v => DYNAMIC_VARIANT_MAP[v.name.trim().toLowerCase().replace(/^.*::/, '')] !== undefined)
        );

        // Unwrap DynamicImage enum variant
        if (!format || /\bDynamicImage\b/i.test(target.type)) {
            const variant = children.find(v =>
                v.variablesReference > 0 &&
                DYNAMIC_VARIANT_MAP[v.name.trim().toLowerCase().replace(/^.*::/, '')] !== undefined
            );
            if (variant) {
                format = DYNAMIC_VARIANT_MAP[variant.name.trim().toLowerCase().replace(/^.*::/, '')];
                children = await unwrapRustPointerVar(
                    variant.variablesReference,
                    context,
                    vars => vars.some(v => v.name === 'width' && vars.some(c => c.name === 'data'))
                );
            } else {
                const variantText = (target.variable?.value ?? '').toLowerCase();
                for (const [k, fmt] of Object.entries(DYNAMIC_VARIANT_MAP)) {
                    if (variantText.includes(k)) { format = fmt; break; }
                }
            }
        }

        if (!format) { return null; }
        const width = parseIntegerFromString(children.find(v => v.name === 'width')?.value) ?? 0;
        const height = parseIntegerFromString(children.find(v => v.name === 'height')?.value) ?? 0;
        if (width <= 0 || height <= 0 || !isValidImageSize({ width, height, channels: format.channels })) {
            return null;
        }

        const dataVar = children.find(v => v.name === 'data');
        const vec = await readRustVecBuffer(dataVar, context);
        const requiredSamples = width * height * format.channels;
        if (!vec || vec.length < requiredSamples) { return null; }

        const elemBytes = format.scalar.elementBytes;
        const rowStride = width * format.channels * elemBytes;
        const byteLength = requiredSamples * elemBytes;
        const dataSource: DapImageDataSource = {
            kind: 'dap',
            expression: target.expression,
            frameId: context.frameId,
            byteLength,
            memoryReference: vec.dataPointer,
            rowStride,
            elementBytes: elemBytes,
            nativeFormat: format.scalar.nativeFormat
        };

        const fp = await fingerprintDirectNativeImageWithHealth(
            context.dap,
            width,
            height,
            format.channels,
            format.scalar.displayDtype,
            format.channelOrder,
            format.scalar.nativeFormat,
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
            dtype: format.scalar.displayDtype,
            channelOrder: format.channelOrder,
            encoding: 'dap',
            dataSource,
            contentFingerprint: fp.fingerprint,
            isFile: false,
            source: context.source,
            typeInfo: `Rust ImageBuffer<${format.label}>${fp.healthWarning}`,
            origin: {
                providerId: 'rust',
                extractorId: this.id,
                runtime: context.dap.session.type
            }
        };
    }
}
