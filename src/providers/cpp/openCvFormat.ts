import { NativeScalarFormat, ScalarType } from '../../core/visualization';

export type OpenCvMajorVersion = 4 | 5;

export interface OpenCvDepthDescriptor {
    readonly depth: number;
    readonly name: string;
    readonly elementBytes: number;
    readonly scalarFormat: NativeScalarFormat;
    readonly displayDtype: ScalarType;
    readonly openCv5Only: boolean;
    readonly supportsCpuResize: boolean;
    readonly supportsGpuResize: boolean;
}

export interface OpenCvFlagsDecodeHints {
    majorVersion?: OpenCvMajorVersion;
    hasDummyField?: boolean;
    knownChannels?: number;
    knownElementBytes?: number;
    width?: number;
    rowStride?: number;
}

export interface DecodedOpenCvFlags {
    channels: number;
    depth: number;
    elementBytes: number;
    channelShift: 3 | 5;
    typeCode: number;
    descriptor: OpenCvDepthDescriptor;
}

const IMAGE_CHANNELS = new Set([1, 3, 4]);

// Exact depth enum values from OpenCV 4.x and OpenCV 5.x (opencv2/core/hal/interface.h).
const DEPTH_DESCRIPTORS: ReadonlyMap<number, OpenCvDepthDescriptor> = new Map([
    [0, { depth: 0, name: 'CV_8U', elementBytes: 1, scalarFormat: 'uint8', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: true, supportsGpuResize: true }],
    [1, { depth: 1, name: 'CV_8S', elementBytes: 1, scalarFormat: 'int8', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: false, supportsGpuResize: false }],
    [2, { depth: 2, name: 'CV_16U', elementBytes: 2, scalarFormat: 'uint16', displayDtype: 'uint16', openCv5Only: false, supportsCpuResize: true, supportsGpuResize: true }],
    [3, { depth: 3, name: 'CV_16S', elementBytes: 2, scalarFormat: 'int16', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: true, supportsGpuResize: false }],
    [4, { depth: 4, name: 'CV_32S', elementBytes: 4, scalarFormat: 'int32', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: false, supportsGpuResize: false }],
    [5, { depth: 5, name: 'CV_32F', elementBytes: 4, scalarFormat: 'float32', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: true, supportsGpuResize: true }],
    [6, { depth: 6, name: 'CV_64F', elementBytes: 8, scalarFormat: 'float64', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: true, supportsGpuResize: false }],
    [7, { depth: 7, name: 'CV_16F', elementBytes: 2, scalarFormat: 'float16', displayDtype: 'uint8', openCv5Only: false, supportsCpuResize: false, supportsGpuResize: false }],
    [8, { depth: 8, name: 'CV_16BF', elementBytes: 2, scalarFormat: 'bfloat16', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [9, { depth: 9, name: 'CV_Bool', elementBytes: 1, scalarFormat: 'bool', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [10, { depth: 10, name: 'CV_64U', elementBytes: 8, scalarFormat: 'uint64', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [11, { depth: 11, name: 'CV_64S', elementBytes: 8, scalarFormat: 'int64', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [12, { depth: 12, name: 'CV_32U', elementBytes: 4, scalarFormat: 'uint32', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [13, { depth: 13, name: 'CV_8F_E4M3FN', elementBytes: 1, scalarFormat: 'float8_e4m3fn', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [14, { depth: 14, name: 'CV_8F_E4M3FNUZ', elementBytes: 1, scalarFormat: 'float8_e4m3fnuz', displayDtype: 'uint8', openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }]
]);

export function getOpenCvDepthDescriptor(depth: number): OpenCvDepthDescriptor | undefined {
    return DEPTH_DESCRIPTORS.get(depth);
}

export function isSupportedOpenCvChannels(channels: number): boolean {
    return IMAGE_CHANNELS.has(channels);
}

export function isExplicitOpenCvMatType(type?: string): boolean {
    if (!type) { return false; }
    if (/\b(?:UMat|SparseMat|MatExpr|MatSize|MatStep|MatAllocator|MatConstIterator|MatIterator|Matx\w*)\b/i.test(type)) {
        return false;
    }
    return /GpuMat|cv::.*Mat\b|cv::.*Mat_|cv::Mat[1-4][bswifd]\b/i.test(type);
}

export function isOpenCvMatType(type?: string): boolean {
    if (!type) { return true; }
    return isExplicitOpenCvMatType(type);
}

export function isAmbiguousOpenCvFlags(flags: number): boolean {
    const typeBits = flags & 0x0fff;
    return typeBits >= 8 && typeBits <= 14;
}

export function detectOpenCvMajorVersionFromModules(modules: readonly string[]): OpenCvMajorVersion | undefined {
    for (const rawModuleName of modules) {
        const moduleName = rawModuleName.trim().split(/[\\/]/).pop() ?? rawModuleName.trim();
        // Windows / MinGW: opencv_world4140d.dll, opencv_core500.dll, libopencv_world500.dll
        const winMatch = moduleName.match(/^(?:lib)?opencv_[a-z0-9_]+?(4|5)\d{2,3}d?\.(?:dll|so|dylib)$/i);
        if (winMatch) { return winMatch[1] === '5' ? 5 : 4; }
        // Linux: libopencv_core.so.4.10.0, libopencv_core.so.409, libopencv_core.so.500, libopencv_core.so.5.0
        const linuxMatch = moduleName.match(/^libopencv_[a-z0-9_]+\.so\.(4|5)(?:\d{2,3}|\.\d+)*d?$/i);
        if (linuxMatch) { return linuxMatch[1] === '5' ? 5 : 4; }
        // macOS: libopencv_core.409.dylib, libopencv_core.4.10.0.dylib, libopencv_core.5.0.dylib, libopencv_core.500.dylib
        const macMatch = moduleName.match(/^libopencv_[a-z0-9_]+\.(4|5)(?:\d{2,3}|\.\d+)*d?\.dylib$/i);
        if (macMatch) { return macMatch[1] === '5' ? 5 : 4; }
    }
    return undefined;
}

export function decodeOpenCvFlags(
    flags: number,
    hints: OpenCvFlagsDecodeHints = {}
): DecodedOpenCvFlags | null {
    const typeBits = flags & 0x0fff;
    const explicitMajor: OpenCvMajorVersion | undefined = hints.hasDummyField ? 5 : hints.majorVersion;

    // Type bits 8..14 collide between OpenCV 4 2-channel matrices (CV_8UC2..CV_64FC2,
    // which are unsupported) and OpenCV 5 1-channel new depths (CV_16BF..CV_8F_E4M3FNUZ).
    // Without OpenCV 5 evidence (dummy field, loaded module version, or knownChannels === 1),
    // do not misinterpret OpenCV 4 2-channel matrices as OpenCV 5 single-channel depths.
    if (explicitMajor === undefined && typeBits >= 8 && typeBits <= 14 && hints.knownChannels !== 1) {
        return null;
    }

    const layouts: ReadonlyArray<{ channelShift: 3 | 5; depthMask: number; maxDepth: number; cnMask: number }> =
        explicitMajor === 5
            ? [{ channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }]
            : explicitMajor === 4
                ? [{ channelShift: 3, depthMask: 0x07, maxDepth: 7, cnMask: 0x1ff }]
                : [
                    { channelShift: 3, depthMask: 0x07, maxDepth: 7, cnMask: 0x1ff },
                    { channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }
                ];

    for (const layout of layouts) {
        const channels = ((typeBits >> layout.channelShift) & layout.cnMask) + 1;
        const depth = typeBits & layout.depthMask;
        if (!IMAGE_CHANNELS.has(channels) || depth > layout.maxDepth) { continue; }
        const descriptor = DEPTH_DESCRIPTORS.get(depth);
        if (!descriptor) { continue; }
        if (layout.channelShift === 3 && descriptor.openCv5Only) { continue; }
        if (hints.knownChannels && hints.knownChannels !== channels) { continue; }
        if (hints.knownElementBytes && hints.knownElementBytes !== descriptor.elementBytes) { continue; }
        if (hints.width && hints.width > 0 && hints.rowStride && hints.rowStride > 0 &&
            hints.rowStride < hints.width * channels * descriptor.elementBytes) {
            continue;
        }
        return {
            channels,
            depth,
            elementBytes: descriptor.elementBytes,
            channelShift: layout.channelShift,
            typeCode: ((channels - 1) << layout.channelShift) | depth,
            descriptor
        };
    }
    return null;
}

export function formatOpenCvTypeLabel(baseType: string | undefined, descriptor: OpenCvDepthDescriptor, channels: number): string {
    const matLabel = `${descriptor.name}C${channels}`;
    return baseType ? `${baseType} (${matLabel})` : matLabel;
}
