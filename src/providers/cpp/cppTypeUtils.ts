export type CppPointerKind = 'value' | 'rawPtr' | 'sharedPtr' | 'uniquePtr' | 'weakPtr' | 'cvPtr';

const NON_POINTER_CONTAINER = /^(?:std::(?:__1::|__cxx11::)?|boost::)(?:vector|list|deque|map|unordered_map|set|unordered_set|array|pair|tuple|variant|optional)\s*</i;
const SMART_PTR_TEMPLATE = /^(?:std::(?:__1::|__cxx11::)?|boost::)(shared_ptr|unique_ptr|weak_ptr)\s*<([\s\S]+)>$/i;
const SMART_PTR_ELEMENT_TYPE = /^(?:std::(?:__1::|__cxx11::)?|boost::)(?:__)?(?:shared_ptr|unique_ptr|weak_ptr|shared_ptr_access)\s*<([\s\S]+)>\s*::element_type$/i;
const CV_PTR_TEMPLATE = /^cv::Ptr\s*<([\s\S]+)>$/i;
const PTR_ALIAS_SUFFIX = /::(ConstSharedPtr|SharedPtr|UniquePtr|ConstWeakPtr|WeakPtr|ConstPtr|Ptr)$/i;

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

function cleanOuterQualifiers(type: string): string {
    let normalized = type.trim();
    let previous = '';
    while (normalized !== previous) {
        previous = normalized;
        normalized = normalized
            .replace(/^(?:const|volatile|struct|class)\s+/i, '')
            .replace(/\s+(?:const|volatile)\s*$/i, '')
            .replace(/\s*&\s*$/i, '')
            .trim();
    }
    return normalized;
}

export function unwrapCppPointerType(type?: string): { innerType: string; kind: CppPointerKind } {
    if (!type) { return { innerType: '', kind: 'value' }; }
    let current = cleanOuterQualifiers(type);
    let outerKind: CppPointerKind = 'value';

    for (let hop = 0; hop < 4; hop++) {
        current = cleanOuterQualifiers(current);
        if (!current) {
            break;
        }
        const refArrMatch = /^([\s\S]+?)\s*\(\s*&\s*\)\s*(\[\s*\d+\s*\])$/.exec(current);
        if (refArrMatch) {
            current = `${refArrMatch[1].trim()} ${refArrMatch[2].trim()}`;
            continue;
        }
        const ptrArrMatch = /^([\s\S]+?)\s*\(\s*\*\s*(?:const|volatile)?\s*\)\s*(\[\s*\d+\s*\])$/.exec(current);
        if (ptrArrMatch) {
            if (outerKind === 'value') { outerKind = 'rawPtr'; }
            current = `${ptrArrMatch[1].trim()} ${ptrArrMatch[2].trim()}`;
            continue;
        }
        if (/\*\s*(?:const|volatile)?\s*$/.test(current)) {
            if (outerKind === 'value') { outerKind = 'rawPtr'; }
            current = current.replace(/\s*\*\s*(?:const|volatile)?\s*$/, '').trim();
            continue;
        }
        if (NON_POINTER_CONTAINER.test(current)) {
            break;
        }
        const elemTypeMatch = SMART_PTR_ELEMENT_TYPE.exec(current);
        if (elemTypeMatch) {
            const args = splitTopLevelTemplateArgs(elemTypeMatch[1]);
            current = args[0] ? args[0].trim() : current;
            continue;
        }
        const smartMatch = SMART_PTR_TEMPLATE.exec(current);
        if (smartMatch) {
            const kindToken = smartMatch[1].toLowerCase();
            const smartKind: CppPointerKind = kindToken === 'shared_ptr'
                ? 'sharedPtr'
                : (kindToken === 'unique_ptr' ? 'uniquePtr' : 'weakPtr');
            if (outerKind === 'value' || smartKind === 'weakPtr') { outerKind = smartKind; }
            const args = splitTopLevelTemplateArgs(smartMatch[2]);
            current = args[0] ? args[0].trim() : current;
            continue;
        }
        const cvPtrMatch = CV_PTR_TEMPLATE.exec(current);
        if (cvPtrMatch) {
            if (outerKind === 'value') { outerKind = 'cvPtr'; }
            const args = splitTopLevelTemplateArgs(cvPtrMatch[1]);
            current = args[0] ? args[0].trim() : current;
            continue;
        }
        const aliasMatch = PTR_ALIAS_SUFFIX.exec(current);
        if (aliasMatch) {
            const suffix = aliasMatch[1].toLowerCase();
            const aliasKind: CppPointerKind = suffix.includes('weak')
                ? 'weakPtr'
                : (suffix.includes('unique') ? 'uniquePtr' : (suffix.includes('shared') ? 'sharedPtr' : 'cvPtr'));
            if (outerKind === 'value' || aliasKind === 'weakPtr') { outerKind = aliasKind; }
            current = current.slice(0, -aliasMatch[0].length).trim();
            continue;
        }
        break;
    }

    return { innerType: cleanOuterQualifiers(current), kind: outerKind };
}
