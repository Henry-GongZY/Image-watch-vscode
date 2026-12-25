export interface WebviewHtmlOptions {
    scriptUri?: string;
    styleUri?: string;
    cspSource?: string;
    nonce?: string;
}

function escapeAttr(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function getBody(): string {
    return /* html */`
<!-- Toolbar -->
<div class="topbar">
  <button class="btn" id="btnLoad" type="button" title="Load an image, scientific file (.npy/.pfm/.pgm/.ppm/.tiff), camera RAW, or point cloud (.ply/.pcd)">Load</button>
  <button class="btn" id="btnScan" type="button" title="Scan current debug frame for image or point cloud variables">Scan</button>
  <button class="btn sec" id="btnRefresh" type="button" title="Refresh all watch expressions">Refresh</button>
  <button class="btn sec" id="btnClear" type="button" title="Clear all items">Clear</button>
  <span class="spacer"></span>
  <span id="statusTxt" class="status-txt"></span>
</div>

<!-- Split layout -->
<div class="split">

  <!-- Left: list sidebar -->
  <div class="sidebar" id="sidebar">
    <div class="tab-bar">
      <button class="tab active" id="tabLocals" type="button">Locals</button>
      <button class="tab" id="tabWatch" type="button">Watch</button>
    </div>

    <div class="watch-input-area" id="watchInputArea" hidden>
      <div class="watch-row">
        <input class="watch-inp" id="watchInp" type="text" list="watchSuggestions"
               placeholder="Variable, @mem(...), @diff(a,b), @pc(expr)...">
        <button class="watch-add" id="watchAddBtn" type="button">+ Add</button>
      </div>
      <datalist id="watchSuggestions">
        <option value="@mem(ptr, float32, 1, width, height)"></option>
        <option value="@diff(a, b)"></option>
        <option value="@absdiff(a, b)"></option>
        <option value="@band(img, 0)"></option>
        <option value="@norm(img)"></option>
        <option value="@clamp(img, 0, 255)"></option>
        <option value="@thresh(img, 128)"></option>
        <option value="@flip(img, h)"></option>
        <option value="@rot90(img)"></option>
        <option value="@rot180(img)"></option>
        <option value="@rot270(img)"></option>
        <option value="@crop(img, x, y, w, h)"></option>
        <option value="@overlay(img, mask, 0.5)"></option>
        <option value="@slice(tensor, 0)"></option>
        <option value="@grid(tensor, 4, 16)"></option>
        <option value="@pc(points)"></option>
      </datalist>
    </div>

    <div class="sidebar-filter">
      <input id="sidebarFilter" type="text" placeholder="Filter by name or type...">
    </div>

    <div class="img-list" id="imgList">
      <div class="list-empty">No images yet.<br>Load a file, drop one, or click Scan.</div>
    </div>

    <div class="resize-handle" id="resizeHandle"></div>
  </div>

  <!-- Right: large preview -->
  <div class="preview-pane" id="previewPane">
    <div class="preview-empty" id="previewEmpty">
      <div class="preview-empty-icon">&#128301;</div>
      <span>Select an image or point cloud from the list, or drop a file here</span>
    </div>
    <div class="img-tools-bar" id="imgToolsBar" hidden aria-label="Image display and measurement tools">
      <select id="imgChannelMode" title="Channel mode">
        <option value="all">All</option>
        <option value="r">R</option>
        <option value="g">G</option>
        <option value="b">B</option>
        <option value="a">A</option>
        <option value="luma">Luma</option>
        <option value="flow">Flow HSV</option>
      </select>
      <select id="imgColormap" title="Colormap">
        <option value="none">Gray</option>
        <option value="jet">Jet</option>
        <option value="turbo">Turbo</option>
        <option value="viridis">Viridis</option>
        <option value="magma">Magma</option>
        <option value="inferno">Inferno</option>
        <option value="label">Label</option>
      </select>
      <select id="imgRangeMode" title="Dynamic range">
        <option value="auto">Range: Auto</option>
        <option value="p1-99">P1-P99</option>
        <option value="manual">Manual</option>
      </select>
      <input id="imgRangeMin" type="number" step="any" placeholder="Min" title="Manual range minimum" hidden>
      <input id="imgRangeMax" type="number" step="any" placeholder="Max" title="Manual range maximum" hidden>
      <select id="imgToneCurve" title="Tone curve">
        <option value="linear">Linear</option>
        <option value="log">Log</option>
        <option value="gamma">Gamma</option>
      </select>
      <input id="imgGamma" type="number" min="0.1" max="5" step="0.1" value="1.0" title="Gamma value" hidden>
      <button id="btnAutoContrast" type="button" title="Toggle auto contrast stretch">Auto</button>
      <button id="btnClipHighlight" type="button" title="Highlight underflow (0, blue) and saturation (max, red)">Clip</button>
      <button id="btnNanHighlight" type="button" class="active" title="Highlight NaN (magenta) and Inf (cyan) pixels">NaN</button>
      <button id="btnHistogram" type="button" title="Toggle RGB / grayscale histogram">Hist</button>
      <select id="imgOrderOverride" title="Channel order override">
        <option value="auto">Order: Auto</option>
        <option value="bgr">BGR</option>
        <option value="rgb">RGB</option>
      </select>
      <select id="imgValueFmt" title="Pixel value format">
        <option value="dec">Dec</option>
        <option value="hex">Hex</option>
        <option value="norm">0..1</option>
      </select>
      <select id="imgMeasureTool" title="Pointer tool">
        <option value="pan">Pan</option>
        <option value="roi">ROI</option>
        <option value="ruler">Ruler</option>
      </select>
      <button id="btnResetDisplay" type="button" title="Reset display options for this image">Reset</button>
      <button id="btnActualSize" type="button" title="1:1 Actual size (1)">1:1</button>
      <button id="btnFit" type="button" title="Fit to view (F)">Fit</button>
      <button id="btnPin" type="button" title="Pin frozen snapshot">Pin</button>
      <button id="btnCopyImage" type="button" title="Copy rendered PNG to clipboard">Copy</button>
      <button id="btnExport" type="button" title="Export PNG or NPY">Export</button>
    </div>
    <div class="raw-mode-switch" id="rawModeSwitch" hidden role="group" aria-label="DNG display mode">
      <button class="raw-mode-btn active" id="modeSrgb" type="button" data-mode="srgb">sRGB</button>
      <button class="raw-mode-btn" id="modeRaw" type="button" data-mode="raw">RAW</button>
    </div>
    <div class="canvas-wrap" id="canvasWrap" hidden>
      <canvas class="preview-cv" id="previewCv"></canvas>
    </div>
    <canvas class="viewport-cv" id="viewportCv" hidden></canvas>
    <canvas class="measure-overlay-cv" id="measureOverlayCv" hidden></canvas>
    <canvas class="pc-cv" id="pcCv" hidden></canvas>
    <canvas class="pc-overlay-cv" id="pcOverlayCv" hidden></canvas>
    <div class="pc-controls" id="pcControls" hidden aria-label="Point cloud controls">
      <select id="pcColorMode" title="Color mode">
        <option value="auto">Auto</option>
        <option value="rgb">RGB</option>
        <option value="height">Height (Z)</option>
        <option value="intensity">Intensity</option>
        <option value="solid">Solid</option>
      </select>
      <input id="pcPointSize" type="range" min="1" max="8" step="0.5" value="2.5" title="Point size">
      <button id="pcViewXY" type="button" title="Top view (XY)">XY</button>
      <button id="pcViewXZ" type="button" title="Front view (XZ)">XZ</button>
      <button id="pcViewYZ" type="button" title="Side view (YZ)">YZ</button>
      <button id="pcGridBtn" type="button" class="active" title="Toggle XY ground grid">Grid</button>
      <button id="pcOrthoBtn" type="button" title="Toggle orthographic projection">Ortho</button>
      <button id="pcBboxBtn" type="button" title="Toggle bounding box">Box</button>
      <button id="pcRulerBtn" type="button" title="2-point 3D distance ruler">3D Ruler</button>
      <button id="pcResetBtn" type="button" title="Reset camera">Reset</button>
      <button id="pcPinBtn" type="button" title="Pin point cloud snapshot">Pin</button>
      <button id="pcExportBtn" type="button" title="Export PLY">Export</button>
    </div>
    <canvas class="plot-cv" id="plotCv" hidden></canvas>
    <div class="plot-controls" id="plotControls" hidden aria-label="Plot controls">
      <button id="plotStyleBtn" type="button" title="Cycle plot style (Line / Line+Pts / Points)">Line</button>
      <button id="plotResetBtn" type="button" title="Reset plot axes">Reset</button>
      <button id="plotPinBtn" type="button" title="Pin plot snapshot">Pin</button>
      <button id="plotExportBtn" type="button" title="Export CSV">Export</button>
    </div>
    <canvas class="pixel-overlay-cv" id="pixelOverlayCv" hidden></canvas>
    <div class="zoom-lbl" id="zoomLbl" hidden></div>
    <div class="hist-panel" id="histPanel" hidden>
      <div class="hist-header">
        <span class="hist-title">Histogram</span>
        <span class="hist-total" id="histTotal"></span>
        <div class="hist-scale" aria-label="Histogram scale">
          <button class="hist-scale-btn active" id="histLinear" type="button" aria-pressed="true">Linear</button>
          <button class="hist-scale-btn" id="histLog" type="button" aria-pressed="false">Log</button>
        </div>
      </div>
      <canvas class="hist-cv" id="histCv"></canvas>
      <div class="hist-readout" id="histReadout"></div>
    </div>
    <div class="roi-stats-box" id="roiStatsBox" hidden>
      <div class="roi-stats-header">
        <span id="roiStatsTitle">ROI</span>
        <button id="roiCopyBtn" type="button">Copy</button>
      </div>
      <div class="roi-stats-body" id="roiStatsBody"></div>
      <canvas class="profile-cv" id="profileCv" hidden></canvas>
    </div>
    <div class="pixel-bar" id="pixelBar" hidden></div>
  </div>
</div>

<div id="contextMenu" class="ctx-menu">
  <div id="ctxLinkView" class="ctx-item" title="Same-resolution images share zoom and pan">
    <span class="check">&#10003;</span><span>LinkView</span>
  </div>
  <div id="ctxHistogram" class="ctx-item" hidden title="Show/hide histogram for single-channel image">
    <span class="check">&#10003;</span><span>Histogram</span>
  </div>
  <div id="ctxHeatmap" class="ctx-item" hidden title="Toggle between grayscale and heatmap (jet colormap)">
    <span class="check">&#10003;</span><span>Heatmap</span>
  </div>
  <div id="ctxPin" class="ctx-item" title="Pin a frozen snapshot to Locals">
    <span class="check"></span><span>Pin Snapshot</span>
  </div>
  <div id="ctxCopyImage" class="ctx-item" title="Copy rendered view as PNG to clipboard">
    <span class="check"></span><span>Copy Rendered Image</span>
  </div>
  <div id="ctxExportRendered" class="ctx-item" title="Save rendered view (with colormap/window/overlays) as PNG">
    <span class="check"></span><span>Export Rendered PNG...</span>
  </div>
  <div id="ctxExport" class="ctx-item" title="Export image (PNG/NPY) or point cloud (PLY)">
    <span class="check"></span><span>Export...</span>
  </div>
</div>
<div id="tooltip"></div>
`;
}

export function getWebviewHtml(options: WebviewHtmlOptions = {}): string {
    const cspSource = options.cspSource ?? 'vscode-resource:';
    const nonce = options.nonce ?? '';
    const styleUri = options.styleUri ?? 'media/webview.css';
    const scriptUri = options.scriptUri ?? 'media/webview.js';
    const scriptSrc = nonce ? `'nonce-${escapeAttr(nonce)}'` : escapeAttr(cspSource);
    const csp = `default-src 'none'; img-src ${escapeAttr(cspSource)} data: blob:; style-src ${escapeAttr(cspSource)}; script-src ${scriptSrc};`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Image Watch</title>
<link rel="stylesheet" href="${escapeAttr(styleUri)}">
</head>
<body>
${getBody()}
<script${nonce ? ` nonce="${escapeAttr(nonce)}"` : ''} src="${escapeAttr(scriptUri)}"></script>
</body>
</html>`;
}
