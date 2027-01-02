// @ts-check
// A painting's model without a page: the document, its layers, its history and the device that paints them,
// for a worker (prerollWorker.js) to replay a recording on. The panels and tools expect a page: a minimal
// stand-in is installed where there is none (they build their elements, none is shown), before the modules
// that use it are loaded (studio() loads them).

/** @param {string} [tag] */
function element(tag) {
    /** @type {any} */
    const e = { tagName: (tag || 'div').toUpperCase(), style: {}, dataset: {}, children: [], width: 0, height: 0,
                className: '', textContent: '', innerHTML: '', hidden: false };
    e.appendChild = (/** @type {any} */ c) => { e.children.push(c); c.parentNode = e; return c; };
    e.insertBefore = e.appendChild;
    e.removeChild = (/** @type {any} */ c) => { e.children.splice(e.children.indexOf(c), 1); c.parentNode = null; return c; };
    e.remove = () => { if (e.parentNode) e.parentNode.removeChild(e); };
    e.contains = (/** @type {any} */ c) => c === e;
    e.addEventListener = e.removeEventListener = e.setAttribute = e.removeAttribute = e.focus = e.blur = () => {};
    e.getAttribute = () => null;
    // any element asked for exists (the panels fill in theirs), none is shown
    e.querySelector = () => element();
    e.querySelectorAll = e.getElementsByClassName = e.getElementsByTagName = () => [element()];
    e.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
    e.classList = { add() {}, remove() {}, contains: () => false, toggle: () => false };
    // a 2D context that draws nothing: the replay reads the layers' buffers, never the canvas
    e.getContext = () => ({
        createImageData: (/** @type {number} */ w, /** @type {number} */ h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        getImageData: (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ w, /** @type {number} */ h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData() {}, drawImage() {}, fillRect() {}, clearRect() {}, setTransform() {}, save() {}, restore() {},
    });
    return e;
}

/** Installs the stand-in page where there is none. @param {number} dpr  the page's devicePixelRatio (brush sizes depend on it) */
export function installPage(dpr) {
    const g = /** @type {any} */ (globalThis);
    if (typeof g.document !== 'undefined') return;
    const doc = element('document');
    doc.createElement = element;
    doc.createElementNS = (/** @type {string} */ _ns, /** @type {string} */ tag) => element(tag);
    doc.getElementById = () => element();
    doc.elementFromPoint = () => null;
    doc.documentElement = element('html');
    doc.body = element('body');
    g.document = doc;
    g.window = g;
    g.devicePixelRatio = dpr || 1;
    g.innerWidth = 1024;
    g.innerHeight = 768;
    g.screen = g.screen || { orientation: { angle: 0 } };
    g.matchMedia = g.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    g.requestAnimationFrame = g.requestAnimationFrame || ((/** @type {any} */ f) => setTimeout(f, 16));
    g.cancelAnimationFrame = g.cancelAnimationFrame || clearTimeout;
}

/**
 * A device with its document, layer panel and history, as the app makes them (the panels unseen).
 * @returns {Promise<any>} the device
 */
export async function studio() {
    const [{ Device }, { LayerPanel }, { History }, { PaintDocument }] = await Promise.all([
        import('../device.js'), import('../ui/layers.js'), import('../history.js'), import('../document.js')]);
    const noop = () => {};
    const doc = new PaintDocument();
    const lp = /** @type {any} */ (new LayerPanel());
    lp.blendOps.init();
    lp.pageSlider = { addItem: noop, removeItem: noop, moveItem: noop, reset: noop, positionChanged: noop };
    lp.__renderLayerPreview = noop;
    const history = new History();
    const device = /** @type {any} */ (new Device());
    const g = /** @type {any} */ (globalThis);
    g.app = { historyPrev: { enable: noop }, historyNext: { enable: noop }, layerPanel: lp, document: doc,
              device, history, cleanBrushTool: { isDirty: noop }, colorPicker: {} };
    history.layerPanel = lp;
    Object.assign(device, { history, layerPanel: lp, canvas: element('canvas') });
    device.context = device.canvas.getContext('2d');
    device.updateTransform = noop;
    lp.device = device;
    lp.history = history;
    history.attachDocument(doc);
    device.attachDocument(doc);
    lp.attachDocument(doc);
    device.setDisplayLighting(false);        // nothing is shown: the paper's relief is display only
    device.reset(8, 8, 0xffffffff, { surface: 'smooth', texture: 0 });     // until a project is loaded
    device.initPaintTools();
    return device;
}
