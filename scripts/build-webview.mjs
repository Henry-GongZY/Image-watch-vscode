import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const args = new Set(process.argv.slice(2));
const minify = args.has('--minify');
const watch = args.has('--watch');

const rootDir = process.cwd();
const mediaDir = path.join(rootDir, 'media');
const outWebviewDir = path.join(rootDir, 'out', 'webview');

fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(outWebviewDir, { recursive: true });

const browserJsOptions = {
    entryPoints: [path.join(rootDir, 'webview', 'src', 'main.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2020'],
    outfile: path.join(mediaDir, 'webview.js'),
    sourcemap: !minify,
    minify,
    logLevel: 'info'
};

const browserCssOptions = {
    entryPoints: [path.join(rootDir, 'webview', 'styles', 'main.css')],
    bundle: true,
    outfile: path.join(mediaDir, 'webview.css'),
    minify,
    logLevel: 'info'
};

const testModulesOptions = {
    entryPoints: [
        path.join(rootDir, 'webview', 'src', 'imageRenderer.ts'),
        path.join(rootDir, 'webview', 'src', 'viewportRenderer.ts'),
        path.join(rootDir, 'webview', 'src', 'pointCloudRenderer.ts'),
        path.join(rootDir, 'webview', 'src', 'plotRenderer.ts'),
        path.join(rootDir, 'webview', 'src', 'histogram.ts'),
        path.join(rootDir, 'webview', 'src', 'measureOverlay.ts'),
        path.join(rootDir, 'webview', 'src', 'thumbnailLoader.ts')
    ],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['node20'],
    outdir: outWebviewDir,
    sourcemap: false,
    minify: false,
    logLevel: 'info'
};

if (watch) {
    const contexts = await Promise.all([
        esbuild.context(browserJsOptions),
        esbuild.context(browserCssOptions),
        esbuild.context(testModulesOptions)
    ]);
    await Promise.all(contexts.map(ctx => ctx.watch()));
    console.log('[build-webview] Watching Webview TypeScript and CSS...');
} else {
    await Promise.all([
        esbuild.build(browserJsOptions),
        esbuild.build(browserCssOptions),
        esbuild.build(testModulesOptions)
    ]);
}
