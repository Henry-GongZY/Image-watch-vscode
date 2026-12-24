import { NativeScalarFormat, ScalarType } from '../../core/visualization';
import { displayDtypeForNativeFormat } from '../../debug/nativeScalar';
import { unwrapCppPointerType } from './cppTypeUtils';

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

const IMAGE_CHANNELS = new Set([1, 2, 3, 4]);

// Exact depth enum values from OpenCV 4.x and OpenCV 5.x (opencv2/core/hal/interface.h).
const DEPTH_DESCRIPTORS: ReadonlyMap<number, OpenCvDepthDescriptor> = new Map([
    [0, { depth: 0, name: 'CV_8U', elementBytes: 1, scalarFormat: 'uint8', displayDtype: displayDtypeForNativeFormat('uint8'), openCv5Only: false, supportsCpuResize: true, supportsGpuResize: true }],
    [1, { depth: 1, name: 'CV_8S', elementBytes: 1, scalarFormat: 'int8', displayDtype: displayDtypeForNativeFormat('int8'), openCv5Only: false, supportsCpuResize: false, supportsGpuResize: false }],
    [2, { depth: 2, name: 'CV_16U', elementBytes: 2, scalarFormat: 'uint16', displayDtype: displayDtypeForNativeFormat('uint16'), openCv5Only: false, supportsCpuResize: true, supportsGpuResize: true }],
    [3, { depth: 3, name: 'CV_16S', elementBytes: 2, scalarFormat: 'int16', displayDtype: displayDtypeForNativeFormat('int16'), openCv5Only: false, supportsCpuResize: true, supportsGpuResize: false }],
    [4, { depth: 4, name: 'CV_32S', elementBytes: 4, scalarFormat: 'int32', displayDtype: displayDtypeForNativeFormat('int32'), openCv5Only: false, supportsCpuResize: false, supportsGpuResize: false }],
    [5, { depth: 5, name: 'CV_32F', elementBytes: 4, scalarFormat: 'float32', displayDtype: displayDtypeForNativeFormat('float32'), openCv5Only: false, supportsCpuResize: true, supportsGpuResize: true }],
    [6, { depth: 6, name: 'CV_64F', elementBytes: 8, scalarFormat: 'float64', displayDtype: displayDtypeForNativeFormat('float64'), openCv5Only: false, supportsCpuResize: true, supportsGpuResize: false }],
    [7, { depth: 7, name: 'CV_16F', elementBytes: 2, scalarFormat: 'float16', displayDtype: displayDtypeForNativeFormat('float16'), openCv5Only: false, supportsCpuResize: false, supportsGpuResize: false }],
    [8, { depth: 8, name: 'CV_16BF', elementBytes: 2, scalarFormat: 'bfloat16', displayDtype: displayDtypeForNativeFormat('bfloat16'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [9, { depth: 9, name: 'CV_Bool', elementBytes: 1, scalarFormat: 'bool', displayDtype: displayDtypeForNativeFormat('bool'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [10, { depth: 10, name: 'CV_64U', elementBytes: 8, scalarFormat: 'uint64', displayDtype: displayDtypeForNativeFormat('uint64'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [11, { depth: 11, name: 'CV_64S', elementBytes: 8, scalarFormat: 'int64', displayDtype: displayDtypeForNativeFormat('int64'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [12, { depth: 12, name: 'CV_32U', elementBytes: 4, scalarFormat: 'uint32', displayDtype: displayDtypeForNativeFormat('uint32'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [13, { depth: 13, name: 'CV_8F_E4M3FN', elementBytes: 1, scalarFormat: 'float8_e4m3fn', displayDtype: displayDtypeForNativeFormat('float8_e4m3fn'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }],
    [14, { depth: 14, name: 'CV_8F_E4M3FNUZ', elementBytes: 1, scalarFormat: 'float8_e4m3fnuz', displayDtype: displayDtypeForNativeFormat('float8_e4m3fnuz'), openCv5Only: true, supportsCpuResize: false, supportsGpuResize: false }]
]);

export function getOpenCvDepthDescriptor(depth: number): OpenCvDepthDescriptor | undefined {
    return DEPTH_DESCRIPTORS.get(depth);
}

export function isSupportedOpenCvChannels(channels: number): boolean {
    return IMAGE_CHANNELS.has(channels);
}

const EXCLUDED_OPENCV_HELPER_TYPE = /\b(?:UMat|SparseMat|MatExpr|MatSize|MatStep|MatAllocator|MatConstIterator|MatIterator|Matx\w*)\b/i;
const OPENCV_UMAT_TYPE = /^(?:(?:const|volatile|struct|class)\s+)*(?:cv::)?UMat(?:\s*(?:const|volatile|\*|&)+)*$/i;
const SMART_POINTER_TYPE = /^(?:(?:const|volatile)\s+)*(?:(?:std::(?:__1::|__cxx11::)?|boost::)(?:shared_ptr|unique_ptr|weak_ptr)|cv::Ptr)\s*</i;
const OPTIONAL_TYPE = /^(?:(?:const|volatile)\s+)*std::(?:__1::)?optional\s*</i;
const PRIMITIVE_CPP_TYPE = /^(?:(?:const|volatile|unsigned|signed|long|short)\s+)*(?:bool|char|wchar_t|char(?:8|16|32)_t|short|int|long|float|double|void|size_t|ptrdiff_t|u?int(?:8|16|32|64)_t|std::(?:__1::)?(?:basic_string|string|wstring|string_view)\b)/i;
const STL_CONTAINER_TYPE = /^(?:(?:const|volatile)\s+)*(?:std::(?:__1::)?(?:vector|map|unordered_map|set|unordered_set|list|deque|array|pair|tuple|variant|optional|shared_ptr|unique_ptr|weak_ptr|function|thread|mutex|atomic)|cv::Ptr)\s*</i;

function stripCppTypeQualifiers(type: string): string {
    let normalized = type.trim();
    let previous = '';
    while (normalized !== previous) {
        previous = normalized;
        normalized = normalized
            .replace(/^(?:const|volatile|struct|class)\s+/i, '')
            .replace(/(?:\s*(?:const|volatile|\*|&)+)+$/i, '')
            .trim();
    }
    return normalized;
}

export function isExcludedOpenCvHelperType(type?: string): boolean {
    return Boolean(type && EXCLUDED_OPENCV_HELPER_TYPE.test(type));
}

export function isOpenCvUMatType(type?: string): boolean {
    return Boolean(type && OPENCV_UMAT_TYPE.test(type.trim()));
}

export function isSmartPointerType(type?: string): boolean {
    return Boolean(type && SMART_POINTER_TYPE.test(type.trim()));
}

export function isOptionalType(type?: string): boolean {
    return Boolean(type && OPTIONAL_TYPE.test(type.trim()));
}

export function isPrimitiveCppType(type?: string): boolean {
    return Boolean(type && PRIMITIVE_CPP_TYPE.test(type.trim()));
}

export function isStlContainerType(type?: string): boolean {
    return Boolean(type && STL_CONTAINER_TYPE.test(type.trim()));
}

export function isExplicitOpenCvMatType(type?: string): boolean {
    if (!type) { return false; }
    const { innerType } = unwrapCppPointerType(type);
    const normalized = stripCppTypeQualifiers(innerType);
    if (!normalized || isExcludedOpenCvHelperType(normalized)) {
        return false;
    }
    return /^(?:cv::(?:[a-zA-Z_]\w*::)*)?(?:GpuMat|Mat|Mat_\s*<.*>|Mat[1-4][bswifd])$/i.test(normalized);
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
    const isUnambiguousCv4 = typeBits >= 15 && typeBits <= 31;
    const isCv5TwoChannel = typeBits >= 32 && typeBits <= 46;
    const isUnambiguousCv5 = (typeBits >= 64 && typeBits <= 78) || (typeBits >= 96 && typeBits <= 110);

    // Prefer per-Mat layout signals over the session-cached majorVersion so
    // processes that mix OpenCV 4 and OpenCV 5 modules decode each Mat accurately.
    let layouts: ReadonlyArray<{ channelShift: 3 | 5; depthMask: number; maxDepth: number; cnMask: number }>;
    if (hints.hasDummyField) {
        layouts = [{ channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }];
    } else if (isUnambiguousCv4) {
        layouts = [{ channelShift: 3, depthMask: 0x07, maxDepth: 7, cnMask: 0x1ff }];
    } else if (isUnambiguousCv5 || (isCv5TwoChannel && hints.majorVersion !== 4)) {
        layouts = [{ channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }];
    } else if (isCv5TwoChannel && hints.majorVersion === 4) {
        return null;
    } else if (typeBits >= 8 && typeBits <= 14) {
        // Type bits 8..14 collide between OpenCV 4 2-channel matrices (CV_8UC2..CV_64FC2)
        // and OpenCV 5 1-channel new depths (CV_16BF..CV_8F_E4M3FNUZ).
        if (hints.majorVersion === 5 || (hints.majorVersion === undefined && hints.knownChannels === 1)) {
            layouts = [{ channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }];
        } else if (hints.majorVersion === 4 || (hints.majorVersion === undefined && hints.knownChannels === 2)) {
            layouts = [{ channelShift: 3, depthMask: 0x07, maxDepth: 7, cnMask: 0x1ff }];
        } else {
            return null;
        }
    } else if (hints.majorVersion === 5) {
        layouts = [{ channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }];
    } else {
        layouts = [
            { channelShift: 3, depthMask: 0x07, maxDepth: 7, cnMask: 0x1ff },
            { channelShift: 5, depthMask: 0x1f, maxDepth: 14, cnMask: 0x7f }
        ];
    }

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
