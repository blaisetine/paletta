// Minimal browser globals for the modules under test (node environment).
// A 2D context stub: enough for brush creation (disc coverage), image data and present().
// Disc coverage is a pure function of the disc and the read rectangle; every test device draws the
// brush discs for all sizes, so they are computed once per run.
const discCoverage = new Map();

export function fake2DContext() {
  let disc = null;
  return {
    globalCompositeOperation: '', beginPath() {}, closePath() {}, fill() {}, drawImage() {},
    arc(cx, cy, r) { disc = { cx, cy, r }; },
    getImageData(x0, y0, w, h) {
      if (!disc) return { data: new Uint8ClampedArray(w * h * 4) };
      const key = `${disc.cx},${disc.cy},${disc.r},${x0},${y0},${w},${h}`;
      let cached = discCoverage.get(key);
      if (!cached) {
        // 16×16 samples per pixel: with 4×4 a near-straight rim of a large disc crosses a whole sample row
        // (a quarter of the coverage) on a sub-pixel shift, which the spacing bounds would misread
        const S = 16;
        cached = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          let n = 0;
          for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
            const px = x + (sx + 0.5) / S - disc.cx, py = y + (sy + 0.5) / S - disc.cy;
            if (px * px + py * py <= disc.r * disc.r) n++;
          }
          cached[(x + y * w) * 4 + 3] = Math.round((255 * n) / (S * S));
        }
        discCoverage.set(key, cached);
      }
      return { data: new Uint8ClampedArray(cached) };
    },
    createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData() { this.puts = (this.puts || 0) + 1; },
  };
}

export function fakeElement(tag) {
  const e = { tagName: (tag || 'div').toUpperCase(), style: {}, innerHTML: '', className: '', children: [], width: 0, height: 0,
              listeners: {} };
  e.appendChild = (c) => { e.children.push(c); c.parentNode = e; return c; };
  e.removeChild = (c) => { e.children.splice(e.children.indexOf(c), 1); return c; };
  e.contains = (c) => c === e || e.children.some((k) => k.contains && k.contains(c));
  e.getElementsByClassName = (cls) => {
    const out = [];
    (function walk(n) { for (const c of n.children) { if (c.className === cls) out.push(c); walk(c); } })(e);
    return out;
  };
  e.addEventListener = (t, f) => { (e.listeners[t] = e.listeners[t] || []).push(f); };
  e.removeEventListener = (t, f) => { e.listeners[t] = (e.listeners[t] || []).filter((g) => g !== f); };
  e.dispatch = (t, ev) => { for (const f of e.listeners[t] || []) f(ev); };
  const classes = () => e.className.split(/\s+/).filter(Boolean);
  e.classList = {
    contains: (c) => classes().includes(c),
    add: (c) => { if (!classes().includes(c)) e.className = [...classes(), c].join(' '); },
    remove: (c) => { e.className = classes().filter((k) => k !== c).join(' '); },
    toggle: (c, force) => {
      const on = force === undefined ? !classes().includes(c) : !!force;
      if (on) e.classList.add(c); else e.classList.remove(c);
      return on;
    },
  };
  e.setAttribute = (k, v) => { e[k] = v; };
  e.getAttribute = (k) => e[k];
  e.getBoundingClientRect = () => ({ left: 0, top: 0, right: e.width, bottom: e.height, width: e.width, height: e.height });
  let ctx = null;
  e.getContext = () => (ctx = ctx || fake2DContext());
  return e;
}

globalThis.window = globalThis;
globalThis.devicePixelRatio = 1;
globalThis.innerWidth = 1024;
globalThis.innerHeight = 768;
const doc = fakeElement('document');
doc.createElement = fakeElement;
doc.getElementById = () => null;
doc.elementFromPoint = () => null;
doc.documentElement = fakeElement('html');
doc.body = fakeElement('body');
globalThis.document = doc;
if (!globalThis.navigator) globalThis.navigator = {};
