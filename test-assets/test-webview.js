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
