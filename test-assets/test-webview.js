const { getWebviewHtml } = require('../out/webviewTemplate');

const html = getWebviewHtml();
const scriptStart = html.indexOf('<script>') + '<script>'.length;
const scriptEnd = html.lastIndexOf('</script>');

if (scriptStart < '<script>'.length || scriptEnd <= scriptStart) {
    throw new Error('Generated Webview HTML does not contain an inline script.');
}

new Function(html.slice(scriptStart, scriptEnd));
console.log('\n[Webview] generated script syntax');
console.log('  PASS: generated Webview script parses successfully');

if (!html.includes('viewportRenderer.setHeatmap') ||
    !html.includes('viewportRenderer.getHistogramBins') ||
    !html.includes('state.histogramBins = histogramFromPacked') ||
    !html.includes("m.type === 'switchTab' && m.tab === 'watch'")) {
    throw new Error('Viewport grayscale visualization hooks are missing.');
}
console.log('  PASS: grayscale heatmap and histogram are wired to the lazy viewport renderer');
if (!html.includes("switchTab('watch')")) {
    throw new Error('Watch tab switch hook is missing.');
}
console.log('  PASS: external watch additions switch the Image Watch panel to Watch');
