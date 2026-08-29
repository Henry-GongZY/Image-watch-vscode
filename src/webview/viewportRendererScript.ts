export function getViewportRendererScript(): string {
    return /* js */`
function alignedTileDestination(tile, scale, ox, oy, dpr) {
  const ratio = Math.max(1, dpr || 1);
  const x = Math.round((ox + tile.left * scale) * ratio) / ratio;
  const y = Math.round((oy + tile.top * scale) * ratio) / ratio;
  const right = Math.round((ox + (tile.left + tile.width) * scale) * ratio) / ratio;
  const bottom = Math.round((oy + (tile.top + tile.height) * scale) * ratio) / ratio;
  return { x, y, right, bottom, width: right - x, height: bottom - y };
}

function createViewportRenderer(options) {
  const pane = options.pane;
  const canvas = options.canvas;
  const pixelBar = options.pixelBar;
  const tooltip = options.tooltip;
  const state = {
    image: null,
    raw: null,
    overview: null,
    loaded: false,
    scale: 1,
    ox: 0,
    oy: 0,
    dragging: false,
    lx: 0,
    ly: 0,
    frame: 0,
    tiles: new Map(),
    pending: new Map(),
    overviewPending: false,
    hoverPendingKey: '',
    hoverKey: '',
    hoverX: 0,
    hoverY: 0,
    heatmap: false,
    histogramBins: null
  };
  const TILE_SIZE = 256;
  const MAX_TILES = 64;
  const MAX_PENDING_TILES = 4;
  const MIN_VISIBLE_PX = 48;

  function isActive(image) {
    return !!image && !!state.image && image.id === state.image.id &&
      (!image.isFile || image.displayMode === 'raw');
  }

  function size() {
    return { width: pane.clientWidth || 400, height: pane.clientHeight || 300 };
  }

  function resizeCanvas() {
    const viewport = size();
    const prepared = prepareHiDpiCanvas(canvas, viewport.width, viewport.height);
    return { width: viewport.width, height: viewport.height, context: prepared.context, dpr: prepared.dpr };
  }

  function drawTile(ctx, tile, dpr) {
    const destination = alignedTileDestination(tile, state.scale, state.ox, state.oy, dpr);
    ctx.drawImage(tile.canvas, destination.x, destination.y, destination.width, destination.height);
  }

  function clampPan() {
    if (!state.image) return;
    const viewport = size();
    const imageWidth = state.image.width * state.scale;
    const imageHeight = state.image.height * state.scale;
    const visibleWidth = Math.min(MIN_VISIBLE_PX, imageWidth);
    const visibleHeight = Math.min(MIN_VISIBLE_PX, imageHeight);
    state.ox = Math.min(viewport.width - visibleWidth, Math.max(visibleWidth - imageWidth, state.ox));
    state.oy = Math.min(viewport.height - visibleHeight, Math.max(visibleHeight - imageHeight, state.oy));
  }

  function getViewState() {
    if (!state.image || !state.loaded) return null;
    return { scale: state.scale, ox: state.ox, oy: state.oy };
  }

  function notifyViewChange() {
    const view = getViewState();
    if (!view) return;
    options.onZoom?.(view.scale);
    options.onViewChange?.({
      imageId: state.image.id,
      width: state.image.width,
      height: state.image.height,
      scale: view.scale,
      ox: view.ox,
      oy: view.oy
    });
  }

  function setViewState(view) {
    if (!state.image || !view || !Number.isFinite(view.scale) || view.scale <= 0 ||
        !Number.isFinite(view.ox) || !Number.isFinite(view.oy)) return false;
    state.scale = Math.min(128, view.scale);
    state.ox = view.ox; state.oy = view.oy;
    clampPan(); notifyViewChange(); scheduleDraw();
    return true;
  }

  function fit() {
    if (!state.image) return;
    const viewport = size();
    state.scale = Math.min(viewport.width / state.image.width, viewport.height / state.image.height);
    state.ox = (viewport.width - state.image.width * state.scale) / 2;
    state.oy = (viewport.height - state.image.height * state.scale) / 2;
    clampPan();
    notifyViewChange(); scheduleDraw();
  }

  function b64ToBytes(base64Data) {
    const binary = atob(base64Data || '');
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  function pixelCount(image) { return image.channels; }

  function readPackedSample(raw, image, pixelIndex, channel) {
    return sampleValue(raw, pixelIndex * pixelCount(image) + channel, image.dtype);
  }

  function canvasFromPacked(raw, width, height) {
    const output = document.createElement('canvas');
    output.width = width; output.height = height;
    const ctx = output.getContext('2d');
    const pixels = ctx.createImageData(width, height);
    fillRgba(pixels.data, raw, state.image.channels, state.image.channelOrder, state.image.dtype);
    if (state.heatmap && state.image.channels === 1) {
      for (let index = 0; index < pixels.data.length; index += 4) {
        const lutIndex = pixels.data[index] * 3;
        pixels.data[index] = JET[lutIndex];
        pixels.data[index + 1] = JET[lutIndex + 1];
        pixels.data[index + 2] = JET[lutIndex + 2];
      }
    }
    ctx.putImageData(pixels, 0, 0);
    return output;
  }

  function histogramFromPacked(raw, width, height) {
    if (!state.image || state.image.channels !== 1) return null;
    const bins = new Uint32Array(256);
    const count = width * height;
    for (let index = 0; index < count; index++) {
      bins[sampleToDisplayByte(raw, index, state.image.dtype)]++;
    }
    return bins;
  }

  function requestRegion(region, callback, purpose) {
    if (!state.image || !options.requestRegion) return;
    const requestId = options.requestRegion(state.image, region);
    if (requestId) state.pending.set(requestId, { imageId: state.image.id, callback, purpose });
  }

  function requestOverview() {
    if (!state.image || state.raw || state.overview || state.overviewPending) return;
    const step = Math.max(1, Math.ceil(Math.max(state.image.width, state.image.height) / 1024));
    const width = Math.ceil(state.image.width / step);
    const height = Math.ceil(state.image.height / step);
    state.overviewPending = true;
    requestRegion({ x: 0, y: 0, width, height, stepX: step, stepY: step }, (raw, message) => {
      state.overviewPending = false;
      state.overview = canvasFromPacked(raw, message.width, message.height);
      state.histogramBins = histogramFromPacked(raw, message.width, message.height);
      scheduleDraw();
      options.onDataChange?.();
    }, 'overview');
  }

  function tileKey(tileX, tileY) { return tileX + ':' + tileY; }

  function cacheTile(tileX, tileY, raw, width, height) {
    const key = tileKey(tileX, tileY);
    const tile = {
      canvas: canvasFromPacked(raw, width, height),
      raw, left: tileX * TILE_SIZE, top: tileY * TILE_SIZE,
      width, height, usedAt: Date.now()
    };
    state.tiles.set(key, tile);
    if (state.tiles.size > MAX_TILES) {
      let oldestKey = null, oldestTime = Infinity;
      for (const [candidateKey, candidate] of state.tiles) {
        if (candidate.usedAt < oldestTime) { oldestKey = candidateKey; oldestTime = candidate.usedAt; }
      }
      if (oldestKey) state.tiles.delete(oldestKey);
    }
    return tile;
  }

  function makeRawTile(tileX, tileY) {
    const left = tileX * TILE_SIZE;
    const top = tileY * TILE_SIZE;
    const width = Math.min(TILE_SIZE, state.image.width - left);
    const height = Math.min(TILE_SIZE, state.image.height - top);
    const raw = new Uint8Array(width * height * state.image.channels * (state.image.dtype === 'uint16' ? 2 : 1));
    const bytesPerSample = state.image.dtype === 'uint16' ? 2 : 1;
    for (let y = 0; y < height; y++) {
      const sourceStart = ((top + y) * state.image.width + left) * state.image.channels * bytesPerSample;
      const targetStart = y * width * state.image.channels * bytesPerSample;
      const rowBytes = width * state.image.channels * bytesPerSample;
      raw.set(state.raw.subarray(sourceStart, sourceStart + rowBytes), targetStart);
    }
    return cacheTile(tileX, tileY, raw, width, height);
  }

  function requestTile(tileX, tileY) {
    if (!state.image) return;
    const key = tileKey(tileX, tileY);
    if (state.tiles.has(key) || Array.from(state.pending.values()).some(item => item.tileKey === key)) return;
    const pendingTiles = Array.from(state.pending.values()).filter(item => item.tileKey).length;
    if (pendingTiles >= MAX_PENDING_TILES) return;
    const left = tileX * TILE_SIZE;
    const top = tileY * TILE_SIZE;
    if (left >= state.image.width || top >= state.image.height) return;
    const width = Math.min(TILE_SIZE, state.image.width - left);
    const height = Math.min(TILE_SIZE, state.image.height - top);
    const requestId = options.requestRegion(state.image, { x: left, y: top, width, height });
    if (requestId) state.pending.set(requestId, { imageId: state.image.id, tileKey: key, callback: (raw, message) => {
      cacheTile(tileX, tileY, raw, message.width, message.height);
      scheduleDraw();
    }});
  }

  function readSample(x, y, channel) {
    if (state.raw) return sampleValue(state.raw, (y * state.image.width + x) * state.image.channels + channel, state.image.dtype);
    const tile = state.tiles.get(tileKey(Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE)));
    if (!tile || x < tile.left || y < tile.top || x >= tile.left + tile.width || y >= tile.top + tile.height) return null;
    const pixelIndex = (y - tile.top) * tile.width + (x - tile.left);
    return readPackedSample(tile.raw, state.image, pixelIndex, channel);
  }

  function displaySample(value) {
    return state.image.dtype === 'uint16' ? Math.round(value / 257) : value;
  }

  function makeOverviewFromRaw() {
    const ratio = Math.min(1, 1024 / Math.max(state.image.width, state.image.height));
    const width = Math.max(1, Math.round(state.image.width * ratio));
    const height = Math.max(1, Math.round(state.image.height * ratio));
    const output = document.createElement('canvas');
    output.width = width; output.height = height;
    const ctx = output.getContext('2d');
    const pixels = ctx.createImageData(width, height);
    for (let y = 0; y < height; y++) {
      const sourceY = Math.min(state.image.height - 1, Math.floor((y + 0.5) / ratio));
      for (let x = 0; x < width; x++) {
        const sourceX = Math.min(state.image.width - 1, Math.floor((x + 0.5) / ratio));
        const target = (y * width + x) * 4;
        const values = [];
        for (let channel = 0; channel < state.image.channels; channel++) values.push(readSample(sourceX, sourceY, channel));
        const order = state.image.channelOrder || 'rgb';
        const write = value => displaySample(value);
        if (state.image.channels === 1) pixels.data[target] = pixels.data[target + 1] = pixels.data[target + 2] = write(values[0]);
        else if (order === 'rgb' || order === 'rgba') {
          pixels.data[target] = write(values[0]); pixels.data[target + 1] = write(values[1]); pixels.data[target + 2] = write(values[2]);
        } else {
          pixels.data[target] = write(values[2]); pixels.data[target + 1] = write(values[1]); pixels.data[target + 2] = write(values[0]);
        }
        pixels.data[target + 3] = state.image.channels === 4 ? write(values[3]) : 255;
      }
    }
    ctx.putImageData(pixels, 0, 0);
    state.histogramBins = histogramFromPacked(state.raw, state.image.width, state.image.height);
    if (state.heatmap && state.image.channels === 1) {
      const colored = ctx.getImageData(0, 0, width, height);
      for (let index = 0; index < colored.data.length; index += 4) {
        const lutIndex = colored.data[index] * 3;
        colored.data[index] = JET[lutIndex];
        colored.data[index + 1] = JET[lutIndex + 1];
        colored.data[index + 2] = JET[lutIndex + 2];
      }
      ctx.putImageData(colored, 0, 0);
    }
    return output;
  }

  function visibleRect() {
    const viewport = size();
    return {
      x0: Math.max(0, Math.floor(-state.ox / state.scale)),
      y0: Math.max(0, Math.floor(-state.oy / state.scale)),
      x1: Math.min(state.image.width, Math.ceil((viewport.width - state.ox) / state.scale)),
      y1: Math.min(state.image.height, Math.ceil((viewport.height - state.oy) / state.scale))
    };
  }

  function drawGrid(ctx, rect) {
    if (state.scale < 10) return;
    ctx.beginPath();
    for (let x = rect.x0; x <= rect.x1; x++) {
      const screenX = Math.round(state.ox + x * state.scale) + 0.5;
      ctx.moveTo(screenX, state.oy + rect.y0 * state.scale);
      ctx.lineTo(screenX, state.oy + rect.y1 * state.scale);
    }
    for (let y = rect.y0; y <= rect.y1; y++) {
      const screenY = Math.round(state.oy + y * state.scale) + 0.5;
      ctx.moveTo(state.ox + rect.x0 * state.scale, screenY);
      ctx.lineTo(state.ox + rect.x1 * state.scale, screenY);
    }
    ctx.strokeStyle = 'rgba(232,232,232,0.58)'; ctx.lineWidth = 1; ctx.stroke();

    const fontSize = Math.max(9, Math.min(12, Math.floor(state.scale / 5)));
    const lineHeight = fontSize + 1;
    const valueCount = state.image.channels === 1 ? 1 : (state.image.channels === 4 ? 4 : 3);
    const labelHeight = valueCount * lineHeight + 4;
    if (state.scale < Math.max(42, labelHeight + 6)) return;
    ctx.font = fontSize + 'px Consolas, "Courier New", monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const labelWidth = Math.ceil(ctx.measureText(state.image.dtype === 'uint16' ? '65535' : '255').width) + 8;
    for (let y = rect.y0; y < rect.y1; y++) {
      for (let x = rect.x0; x < rect.x1; x++) {
        const values = [];
        let complete = true;
        for (let channel = 0; channel < state.image.channels; channel++) {
          const value = readSample(x, y, channel);
          if (value === null) complete = false;
          values.push(value);
        }
        if (!complete) continue;
        const sx = Math.round(state.ox + x * state.scale), sy = Math.round(state.oy + y * state.scale);
        const sw = Math.round(state.ox + (x + 1) * state.scale) - sx;
        const sh = Math.round(state.oy + (y + 1) * state.scale) - sy;
        if (labelWidth + 6 > sw || labelHeight + 6 > sh) continue;
        const labelX = Math.round(sx + (sw - labelWidth) / 2), labelY = Math.round(sy + (sh - labelHeight) / 2);
        ctx.fillStyle = 'rgba(238,238,238,0.72)'; ctx.fillRect(labelX, labelY, labelWidth, labelHeight);
        ctx.strokeStyle = 'rgba(20,20,20,0.32)'; ctx.strokeRect(labelX + 0.5, labelY + 0.5, labelWidth - 1, labelHeight - 1);
        ctx.fillStyle = 'rgba(12,12,12,0.96)';
        for (let index = 0; index < values.length; index++) ctx.fillText(String(values[index]), labelX + labelWidth / 2, labelY + 2 + lineHeight * (index + 0.5));
      }
    }
  }

  function draw() {
    state.frame = 0;
    if (!state.image || !state.loaded) return;
    const viewport = resizeCanvas();
    const ctx = viewport.context;
    ctx.clearRect(0, 0, viewport.width, viewport.height);
    if (state.scale < 1) {
      if (!state.overview) { requestOverview(); return; }
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(state.overview, state.ox, state.oy, state.image.width * state.scale, state.image.height * state.scale);
      return;
    }
    const rect = visibleRect();
    const tx0 = Math.floor(rect.x0 / TILE_SIZE), ty0 = Math.floor(rect.y0 / TILE_SIZE);
    const tx1 = Math.floor(Math.max(rect.x0, rect.x1 - 1) / TILE_SIZE), ty1 = Math.floor(Math.max(rect.y0, rect.y1 - 1) / TILE_SIZE);
    ctx.imageSmoothingEnabled = false;
    for (let tileY = ty0; tileY <= ty1; tileY++) {
      for (let tileX = tx0; tileX <= tx1; tileX++) {
        const key = tileKey(tileX, tileY);
        const tile = state.tiles.get(key);
        if (tile) {
          tile.usedAt = Date.now();
          drawTile(ctx, tile, viewport.dpr);
        } else if (state.raw) {
          const rawTile = makeRawTile(tileX, tileY);
          drawTile(ctx, rawTile, viewport.dpr);
        } else {
          requestTile(tileX, tileY);
        }
      }
    }
    drawGrid(ctx, rect);
  }

  function scheduleDraw() {
    if (!state.frame) state.frame = requestAnimationFrame(draw);
  }

  function formatPixel(x, y, values) {
    const order = state.image.channelOrder || 'rgb';
    let info = '(' + x + ', ' + y + ')   ';
    if (state.image.channels === 1) info += 'val = ' + values[0];
    else if (order === 'rgb' || order === 'rgba') info += 'R:' + values[0] + '  G:' + values[1] + '  B:' + values[2];
    else info += 'B:' + values[0] + '  G:' + values[1] + '  R:' + values[2];
    if (state.image.channels === 4) info += '  A:' + values[3];
    return info;
  }

  function showHover(x, y, values, event) {
    const info = formatPixel(x, y, values);
    pixelBar.textContent = info; tooltip.textContent = info; tooltip.style.display = 'block';
    tooltip.style.left = (event.clientX + 14) + 'px'; tooltip.style.top = (event.clientY - 28) + 'px';
  }

  function setImage(image, initialView) {
    clear();
    state.image = image;
    state.raw = image.base64Data ? getRawData(image) : null;
    state.overview = state.raw ? makeOverviewFromRaw() : null;
    state.loaded = true;
    if (!setViewState(initialView)) fit();
    if (!state.raw) requestOverview();
    options.onDataChange?.();
  }

  function setHeatmap(enabled) {
    const next = !!enabled;
    if (state.heatmap === next) return;
    state.heatmap = next;
    state.tiles.clear();
    state.overview = state.raw ? makeOverviewFromRaw() : null;
    if (!state.raw) {
      state.overviewPending = false;
      requestOverview();
    }
    scheduleDraw();
  }

  function getHistogramBins() {
    return state.histogramBins;
  }

  function clear() {
    if (state.frame) cancelAnimationFrame(state.frame);
    state.frame = 0; state.image = null; state.raw = null; state.overview = null; state.loaded = false;
    state.histogramBins = null;
    state.tiles.clear(); state.pending.clear(); state.dragging = false; state.hoverKey = '';
    state.overviewPending = false; state.hoverPendingKey = '';
    pixelBar.textContent = ''; tooltip.style.display = 'none';
  }

  function handleRegionMessage(message) {
    const pending = state.pending.get(message.requestId);
    if (!pending || !state.image || pending.imageId !== state.image.id || message.imageId !== state.image.id) return;
    state.pending.delete(message.requestId);
    if (message.type === 'imageRegionError' || !message.base64Data) {
      if (pending.purpose === 'overview') state.overviewPending = false;
      if (pending.purpose === 'hover') state.hoverPendingKey = '';
      if (pending.tileKey) pixelBar.textContent = message.message || 'Failed to load image data.';
      return;
    }
    const raw = b64ToBytes(message.base64Data);
    pending.callback(raw, message);
  }

  function point(event) {
    const rect = pane.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function handleWheel(event) {
    if (!state.loaded) return false;
    event.preventDefault();
    const p = point(event);
    const ix = (p.x - state.ox) / state.scale, iy = (p.y - state.oy) / state.scale;
    state.scale = Math.max(0.01, Math.min(128, state.scale * (event.deltaY < 0 ? 1.18 : 1 / 1.18)));
    state.ox = p.x - ix * state.scale; state.oy = p.y - iy * state.scale;
    clampPan(); notifyViewChange(); scheduleDraw();
    return true;
  }

  function handleMouseDown(event) {
    if (event.button !== 0 || !state.loaded) return false;
    state.dragging = true; state.lx = event.clientX; state.ly = event.clientY; event.preventDefault();
    return true;
  }

  function handlePan(event) {
    if (!state.dragging) return false;
    state.ox += event.clientX - state.lx; state.oy += event.clientY - state.ly;
    state.lx = event.clientX; state.ly = event.clientY;
    clampPan(); notifyViewChange(); scheduleDraw();
    return true;
  }

  function handleMouseUp() { state.dragging = false; }

  function handleHover(event) {
    if (!state.loaded) return false;
    const p = point(event);
    const x = Math.floor((p.x - state.ox) / state.scale), y = Math.floor((p.y - state.oy) / state.scale);
    if (x < 0 || y < 0 || x >= state.image.width || y >= state.image.height) {
      pixelBar.textContent = ''; tooltip.style.display = 'none'; state.hoverKey = ''; return true;
    }
    const key = state.image.id + ':' + x + ':' + y;
    state.hoverKey = key; state.hoverX = event.clientX; state.hoverY = event.clientY;
    const values = [];
    for (let channel = 0; channel < state.image.channels; channel++) {
      const value = readSample(x, y, channel);
      if (value === null) {
        pixelBar.textContent = 'Loading (' + x + ', ' + y + ')...';
        if (state.hoverPendingKey === key) return true;
        state.hoverPendingKey = key;
        requestRegion({ x, y, width: 1, height: 1 }, (raw, message) => {
          state.hoverPendingKey = '';
          if (state.hoverKey !== key) return;
          const loadedValues = [];
          for (let index = 0; index < state.image.channels; index++) loadedValues.push(sampleValue(raw, index, state.image.dtype));
          showHover(x, y, loadedValues, { clientX: state.hoverX, clientY: state.hoverY });
        }, 'hover');
        return true;
      }
      values.push(value);
    }
    showHover(x, y, values, event);
    return true;
  }

  return {
    isActive,
    isDragging: () => state.dragging,
    getViewState,
    setViewState,
    setImage,
    clear,
    fit,
    handleWheel,
    handleMouseDown,
    handlePan,
    handleMouseUp,
    handleHover,
    handleRegionMessage,
    setHeatmap,
    getHistogramBins
  };
}

function drawRawThumbnail(canvas, image) {
  if (!image.base64Data) {
    canvas.width = 64; canvas.height = 48;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#555'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    return;
  }
  const raw = getRawData(image);
  const ratio = Math.min(1, 64 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * ratio));
  const height = Math.max(1, Math.round(image.height * ratio));
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  const pixels = ctx.createImageData(width, height);
  const bytesPerSample = image.dtype === 'uint16' ? 2 : 1;
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(image.height - 1, Math.floor((y + 0.5) / ratio));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(image.width - 1, Math.floor((x + 0.5) / ratio));
      const sourceIndex = (sourceY * image.width + sourceX) * image.channels;
      const targetIndex = (y * width + x) * 4;
      const values = [];
      for (let channel = 0; channel < image.channels; channel++) values.push(sampleValue(raw, sourceIndex + channel, image.dtype));
      const display = value => image.dtype === 'uint16' ? Math.round(value / 257) : value;
      const order = image.channelOrder || 'rgb';
      if (image.channels === 1) pixels.data[targetIndex] = pixels.data[targetIndex + 1] = pixels.data[targetIndex + 2] = display(values[0]);
      else if (order === 'rgb' || order === 'rgba') {
        pixels.data[targetIndex] = display(values[0]); pixels.data[targetIndex + 1] = display(values[1]); pixels.data[targetIndex + 2] = display(values[2]);
      } else {
        pixels.data[targetIndex] = display(values[2]); pixels.data[targetIndex + 1] = display(values[1]); pixels.data[targetIndex + 2] = display(values[0]);
      }
      pixels.data[targetIndex + 3] = image.channels === 4 ? display(values[3]) : 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
}
`;
}
