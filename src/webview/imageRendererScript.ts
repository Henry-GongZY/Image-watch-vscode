export function getImageRendererHelpersScript(): string {
    return /* js */`
function binaryPixels(message) {
  return message.pixelData instanceof ArrayBuffer ? new Uint8Array(message.pixelData) : null;
}

function prepareHiDpiCanvas(canvas, width, height) {
  const displayWidth = Math.max(1, Math.round(width));
  const displayHeight = Math.max(1, Math.round(height));
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const backingWidth = Math.max(1, Math.round(displayWidth * dpr));
  const backingHeight = Math.max(1, Math.round(displayHeight * dpr));

  if (canvas.style.width !== displayWidth + 'px') canvas.style.width = displayWidth + 'px';
  if (canvas.style.height !== displayHeight + 'px') canvas.style.height = displayHeight + 'px';
  if (canvas.width !== backingWidth) canvas.width = backingWidth;
  if (canvas.height !== backingHeight) canvas.height = backingHeight;

  const context = canvas.getContext('2d');
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { context, dpr, width: displayWidth, height: displayHeight };
}

function pixelChannelValues(img, r, g, b, a) {
  const channels = img && !img.isFile ? img.channels : 3;
  if (channels === 1) return [r];
  if (channels === 2) return [r, g];
  const order = img && img.channelOrder ? img.channelOrder : 'bgr';
  const isRgbOrder = order === 'rgb' || order === 'rgba';
  if (channels === 4) return isRgbOrder ? [r, g, b, a] : [b, g, r, a];
  return isRgbOrder ? [r, g, b] : [b, g, r];
}

function sampleValue(raw, index, dtype) {
  if (dtype !== 'uint16') return raw[index];
  const byteIndex = index * 2;
  return raw[byteIndex] | (raw[byteIndex + 1] << 8);
}

function sampleToDisplayByte(raw, index, dtype) {
  const value = sampleValue(raw, index, dtype);
  return dtype === 'uint16' ? Math.round(value / 257) : value;
}

function rawChannelValues(img, raw, pixelIndex) {
  if (!img || img.isFile || !img.channels || !raw) return null;
  const values = [];
  const base = pixelIndex * img.channels;
  for (let channel = 0; channel < img.channels; channel++) {
    values.push(sampleValue(raw, base + channel, img.dtype));
  }
  return values;
}

function fillRgba(px, raw, ch, channelOrder, dtype) {
  const n = px.length >>> 2;
  const isRgbOrder = channelOrder === 'rgb' || channelOrder === 'rgba';
  for (let i = 0; i < n; i++) {
    const sampleIndex = i * ch;
    if (ch === 1) {
      const value = sampleToDisplayByte(raw, sampleIndex, dtype);
      px[i*4]=px[i*4+1]=px[i*4+2]=value; px[i*4+3]=255;
    }
    else if (ch === 2) {
      px[i*4]=sampleToDisplayByte(raw, sampleIndex, dtype);
      px[i*4+1]=sampleToDisplayByte(raw, sampleIndex + 1, dtype);
      px[i*4+2]=0; px[i*4+3]=255;
    }
    else if (ch === 3) {
      if (isRgbOrder) {
        px[i*4]=sampleToDisplayByte(raw, sampleIndex, dtype);
        px[i*4+1]=sampleToDisplayByte(raw, sampleIndex + 1, dtype);
        px[i*4+2]=sampleToDisplayByte(raw, sampleIndex + 2, dtype);
      } else {
        px[i*4]=sampleToDisplayByte(raw, sampleIndex + 2, dtype);
        px[i*4+1]=sampleToDisplayByte(raw, sampleIndex + 1, dtype);
        px[i*4+2]=sampleToDisplayByte(raw, sampleIndex, dtype);
      }
      px[i*4+3]=255;
    }
    else if (ch === 4) {
      if (isRgbOrder) {
        px[i*4]=sampleToDisplayByte(raw, sampleIndex, dtype);
        px[i*4+1]=sampleToDisplayByte(raw, sampleIndex + 1, dtype);
        px[i*4+2]=sampleToDisplayByte(raw, sampleIndex + 2, dtype);
      } else {
        px[i*4]=sampleToDisplayByte(raw, sampleIndex + 2, dtype);
        px[i*4+1]=sampleToDisplayByte(raw, sampleIndex + 1, dtype);
        px[i*4+2]=sampleToDisplayByte(raw, sampleIndex, dtype);
      }
      px[i*4+3]=sampleToDisplayByte(raw, sampleIndex + 3, dtype);
    }
  }
}
`;
}
