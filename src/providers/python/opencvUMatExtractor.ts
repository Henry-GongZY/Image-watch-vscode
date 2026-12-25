import { ExtractionTarget } from '../types';
import { PythonImageExtractor } from './pythonImageExtractor';

export class OpenCvUMatExtractor extends PythonImageExtractor {
    public readonly id = 'opencv-umat';
    protected readonly channelOrder = 'bgr' as const;

    public canExtract(target: ExtractionTarget): boolean {
        if (!target.type) { return true; }
        return /\b(?:cv2\.)?UMat\b/i.test(target.type);
    }

    protected metadataExpression(expression: string): string {
        return `(lambda v: __import__('json').dumps((lambda a: {'shape': list(a.shape), 'dtype': str(a.dtype)})(v.get())) ` +
            `if (hasattr(v, 'get') and 'umat' in type(v).__name__.lower()) else 'null')(${expression})`;
    }

    protected arrayExpression(expression: string): string {
        return `(${expression}).get()`;
    }
}
