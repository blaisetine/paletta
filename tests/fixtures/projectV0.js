// The v0 project encoder as it shipped until Phase 2 (Device.createStorageData), frozen so the
// v0 reader is always tested against bytes the old app really wrote. The thumbnail is passed in.
export function encodeProjectV0({ name, width, height, bgColor, layers }, thumbBlob, date = new Date()) {
  const canvasSize = width * height;
  const layerSize = 4 * 4 + canvasSize * 4;
  const layersData = new ArrayBuffer(layers.length * layerSize);
  const view = new DataView(layersData);
  for (let i = 0, l = 0; l < layers.length; ++l) {
    const layer = layers[l];
    view.setUint32(i, layer.visible ? 1 : 0); i += 4;
    view.setUint32(i, layer.locked ? 1 : 0); i += 4;
    view.setUint32(i, layer.opacity); i += 4;
    view.setUint32(i, layer.blendMode); i += 4;
    for (let j = 0; j < canvasSize; ++j, i += 4) view.setUint32(i, layer.colorBuffer[j]);
  }
  const nameBlob = new Blob([name], { type: 'text/plain' });
  const layersBlob = new Blob([layersData], { type: 'application/octet-stream' });
  const dateNum = date.getDate() | (date.getMonth() << 8) | (date.getFullYear() << 16);
  const header = new Uint32Array(10);
  header[0] = 0;
  header[1] = width;
  header[2] = height;
  header[3] = bgColor;
  header[4] = layers.length;
  header[5] = dateNum;
  header[6] = 10 * 4 + nameBlob.size;
  header[7] = header[6] + thumbBlob.size;
  header[8] = header[7] + layersBlob.size;
  header[9] = header[8] + 10 * 4;
  return new Blob([new Blob([header]), nameBlob, thumbBlob, layersBlob]);
}
