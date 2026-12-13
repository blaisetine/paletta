export class PointerChannel {
  constructor(peer, myPid) {
    this._peer = peer;
    this._myPid = myPid;
    this._onpointer = null;
    this._onclear = null;
    peer.onlive = (buf) => this._onLive(buf);
  }

  set onpointer(fn) { this._onpointer = fn; }
  set onclear(fn) { this._onclear = fn; }

  sendPointer(x, y) {
    const buf = new ArrayBuffer(9);
    const dv = new DataView(buf);
    dv.setUint8(0, 1);
    dv.setFloat32(1, x, false);
    dv.setFloat32(5, y, false);
    this._peer.sendLive(buf);
  }

  clearPointer() {
    const buf = new ArrayBuffer(9);
    const dv = new DataView(buf);
    dv.setUint8(0, 2);
    dv.setFloat32(1, 0, false);
    dv.setFloat32(5, 0, false);
    this._peer.sendLive(buf);
  }

  _onLive(buf) {
    const dv = new DataView(buf);
    const type = dv.getUint8(0);
    const remotePid = this._myPid === 'h' ? 'g' : 'h';
    if (type === 1) {
      const x = dv.getFloat32(1, false);
      const y = dv.getFloat32(5, false);
      this._onpointer?.({ pid: remotePid, x, y });
    } else if (type === 2) {
      this._onclear?.({ pid: remotePid });
    }
  }

  destroy() {
    this._peer.onlive = null;
  }
}

export class PointerOverlay {
  constructor(canvasEl) {
    this._canvas = canvasEl;
    this._pointers = new Map();

    const overlay = document.createElement('canvas');
    overlay.id = 'pointer-overlay-canvas';
    overlay.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;z-index:10';
    canvasEl.parentNode.insertBefore(overlay, canvasEl.nextSibling);
    this._overlay = overlay;
    this._ctx = overlay.getContext('2d');

    const resize = () => {
      overlay.width = canvasEl.offsetWidth;
      overlay.height = canvasEl.offsetHeight;
      this._draw();
    };
    this._ro = new ResizeObserver(resize);
    this._ro.observe(canvasEl);
    resize();
  }

  update(pid, x, y, color, name) {
    this._pointers.set(pid, { x, y, color, name });
    this._draw();
  }

  clear(pid) {
    this._pointers.delete(pid);
    this._draw();
  }

  clearAll() {
    this._pointers.clear();
    this._draw();
  }

  _draw() {
    const ctx = this._ctx;
    const w = this._overlay.width;
    const h = this._overlay.height;
    ctx.clearRect(0, 0, w, h);
    for (const { x, y, color, name } of this._pointers.values()) {
      const px = x * w;
      const py = y * h;
      ctx.beginPath();
      ctx.arc(px, py, 12, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.font = '11px sans-serif';
      ctx.fillStyle = color;
      ctx.fillText(name, px + 14, py + 16);
    }
  }

  destroy() {
    this._ro.disconnect();
    this._overlay.remove();
  }
}
