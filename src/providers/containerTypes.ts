export function splitTopLevelTemplateArgs(argString: string): string[] {
    const args: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < argString.length; i++) {
        const ch = argString[i];
        if (ch === '<' || ch === '(' || ch === '[') { depth++; }
        else if (ch === '>' || ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); }
        else if (ch === ',' && depth === 0) {
            const token = argString.slice(start, i).trim();
            if (token) { args.push(token); }
            start = i + 1;
        }
    }
    const last = argString.slice(start).trim();
    if (last) { args.push(last); }
    return args;
}

const EIGEN_EXCLUDED = /\b(?:aligned_allocator|DenseStorage|Quaternion|Transform|AngleAxis|SparseMatrix|SparseVector|Block|Cwise\w*|Transpose|Inverse|Product|DiagonalWrapper|TriangularView|SelfAdjointView|JacobiSVD|FullPivLU|PartialPivLU|LLT|LDLT|Ref)\b/i;

function stripCppTypeDecorators(type: string): string {
    return type
        .replace(/^(?:(?:const|volatile|class|struct)\s+)+/i, '')
        .replace(/\s*(?:const|volatile)?\s*[&*]+\s*$/i, '')
        .replace(/\b(?:const|volatile)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function unwrapSmartPointerInnerType(type: string): string {
    const cleaned = stripCppTypeDecorators(type);
    const smart = /^(?:std::(?:__1::)?|boost::)(?:shared_ptr|unique_ptr|weak_ptr)\s*<([\s\S]+)>$/i.exec(cleaned);
    if (!smart) { return cleaned; }
    const args = splitTopLevelTemplateArgs(smart[1]);
    return args[0] ? stripCppTypeDecorators(args[0]) : cleaned;
}

export function isExplicitEigenType(type?: string): boolean {
    if (!type) { return false; }
    let inner = unwrapSmartPointerInnerType(type);
    if (!inner || EIGEN_EXCLUDED.test(inner)) { return false; }
    if (/\b(?:std::(?:__1::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*</i.test(inner)) {
        return false;
    }
    const mapMatch = /^(?:const\s+)?Eigen::Map\s*<([\s\S]+)>$/i.exec(inner);
    if (mapMatch) {
        const mapArgs = splitTopLevelTemplateArgs(mapMatch[1]);
        if (!mapArgs[0]) { return false; }
        inner = stripCppTypeDecorators(mapArgs[0]);
    }
    return /^Eigen::(?:Matrix|Array)\s*</i.test(inner) ||
        /^Eigen::(?:Matrix|Array)([234X]|Dynamic)([234X]|Dynamic)?[fdsiucb]$/.test(inner) ||
        /^Eigen::(?:Row)?Vector([234X]|Dynamic)[fdsiucb]$/.test(inner);
}

export function isExplicitLibTorchTensorType(type?: string): boolean {
    if (!type) { return false; }
    if (/\b(?:TensorOptions|TensorIterator|TensorImpl|TensorGeometry|TensorList|TensorRef)\b/i.test(type)) {
        return false;
    }
    if (/\b(?:std::(?:__1::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*</i.test(type)) {
        return false;
    }
    const cleaned = type
        .replace(/^(?:(?:const|volatile|class|struct)\s+)+/i, '')
        .replace(/\s*(?:const|volatile)?\s*[&*]+\s*$/i, '')
        .trim();
    if (/^(?:std::(?:__1::)?|boost::)(?:shared_ptr|unique_ptr|weak_ptr)\s*<\s*(?:const\s+)?(?:at|torch)::Tensor(?:Base)?\s*>$/i.test(cleaned)) {
        return true;
    }
    return /^(?:at|torch)::Tensor(?:Base)?$/i.test(cleaned);
}

export function isExplicitCppPointCloudType(type?: string): boolean {
    if (!type) { return false; }
    if (/\b(?:std::(?:__1::)?(?:vector|list|deque|map|unordered_map|set|array|pair|tuple|optional|variant))\s*<\s*(?:const\s+)?(?:pcl::|open3d::)/i.test(type)) {
        return false;
    }
    return /\bpcl::PointCloud\s*</i.test(type) || /\bopen3d::geometry::PointCloud\b/i.test(type);
}

export function isRustImageType(type?: string): boolean {
    if (!type) { return false; }
    const cleaned = type.trim().replace(/^(?:&(?:\s*mut)?|\*(?:const|mut))\s+/i, '');
    return /\bimage::(?:[a-zA-Z_]\w*::)*ImageBuffer\s*</i.test(cleaned) ||
        /\bimage::(?:[a-zA-Z_]\w*::)*DynamicImage\b/i.test(cleaned) ||
        /\b(?:image::(?:[a-zA-Z_]\w*::)*)?(?:RgbImage|RgbaImage|GrayImage|GrayAlphaImage|Rgb32FImage|Rgba32FImage)\b/i.test(cleaned);
}

export function isRustNdarrayType(type?: string): boolean {
    if (!type) { return false; }
    const cleaned = type.trim().replace(/^(?:&(?:\s*mut)?|\*(?:const|mut))\s+/i, '');
    return /\bndarray::(?:[a-zA-Z_]\w*::)*(?:ArrayBase|Array[234D]?|ArrayView[234D]?)\s*</i.test(cleaned);
}

export function isRustPointCloudType(type?: string): boolean {
    if (!type) { return false; }
    const cleaned = type.trim().replace(/^(?:&(?:\s*mut)?|\*(?:const|mut))\s+/i, '');
    return /^(?:alloc::vec::)?Vec<\s*(?:(?:[a-zA-Z_]\w*::)*(?:nalgebra::.*Point<|glam::.*(?:Vec3|DVec3)|mint::.*Point3<)|\[(?:f32|f64);\s*3\]|.*Point3(?:f|d)?\b)/i.test(cleaned);
}
