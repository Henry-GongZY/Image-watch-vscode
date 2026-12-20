import { EncodedImageLoader } from './encodedImageLoader';
import { LibRawLoader } from './libRawLoader';
import { PointCloudLoader } from './pointCloudLoader';
import { ScientificImageLoader } from './scientificImageLoader';
import { FileLoadInput, FileLoadResult, VisualizationFileLoader } from './types';

export class FileLoaderRegistry {
    private readonly loaders: readonly VisualizationFileLoader[];

    public constructor(loaders: readonly VisualizationFileLoader[] = [
        new LibRawLoader(),
        new ScientificImageLoader(),
        new PointCloudLoader(),
        new EncodedImageLoader()
    ]) {
        this.loaders = loaders;
    }

    public extensions(): string[] {
        return Array.from(new Set(this.loaders.flatMap(loader => loader.extensions))).sort();
    }

    public async load(input: FileLoadInput): Promise<FileLoadResult> {
        const extension = normalizeExtension(input.extension);
        const loader = this.loaders.find(candidate => candidate.extensions.includes(extension));
        if (!loader) { throw new Error(`Unsupported visualization format: .${extension}`); }
        return loader.load({ ...input, extension });
    }
}

export function normalizeExtension(extension: string): string {
    return extension.trim().toLowerCase().replace(/^\./, '');
}
