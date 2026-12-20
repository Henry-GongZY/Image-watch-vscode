import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const args = new Set(process.argv.slice(2));
const minify = args.has('--minify');
const watch = args.has('--watch');

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');

fs.mkdirSync(distDir, { recursive: true });

const extensionOptions = {
    entryPoints: [path.join(rootDir, 'src', 'extension.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['node20'],
    outfile: path.join(distDir, 'extension.js'),
    external: ['vscode', 'libraw-wasm', 'web-worker'],
    sourcemap: !minify,
    minify,
    logLevel: 'info'
};

if (watch) {
    const context = await esbuild.context(extensionOptions);
    await context.watch();
    console.log('[build-extension] Watching Extension Host TypeScript...');
} else {
    await esbuild.build(extensionOptions);
}
