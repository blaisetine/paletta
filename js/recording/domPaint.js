// Paints page elements into a 2D canvas, from their layout and computed style: the toolbar and the panels
// for a recording's video (player.js), which a video of the canvas would not show otherwise. The page cannot
// be drawn into a canvas as it is (an SVG <foreignObject> image taints the canvas in WebKit, and the video
// is recorded from it), so this covers what the toolbar and the panels use:
//   boxes: background colour, linear gradients and images (size, position, repeat), borders, rounded
//   corners, outer and spread shadows, outlines; text; <canvas> and <img> children; range and text fields,
//   checkboxes and radio buttons;
//   ::before and ::after placed absolutely; transforms, opacity, visibility, overflow clips; a
//   linear-gradient mask.
// Anything else is painted as its box. An image not loaded yet is left out and loaded: onLoad() is called
// when it is ready, so that the owner paints again.

const px = (v) => parseFloat(v) || 0;
const IDENTITY = [1, 0, 0, 1];
const APPLE = typeof navigator !== 'undefined' && /Apple/.test(navigator.vendor || '');      // WebKit: Safari's fields
// a checkbox's tick, over the box as 1 × 1: the short arm, the inner corner, the long arm, the point; WebKit's
// long arm reaches the box's edge
const TICK = APPLE ? [[0.175, 0.4625], [0.3375, 0.3375], [0.5375, 0.5125], [0.9875, 0.0875], [1, 0.0875], [1, 0.35], [0.5375, 0.8125]]
                   : [[0.165, 0.6], [0.27, 0.495], [0.415, 0.62], [0.725, 0.185], [0.84, 0.29], [0.41, 0.835]];

/** Splits `s` at the commas (or `sep`) outside parentheses. */
function splitTop(s, sep = ',') {
    const out = [];
    let depth = 0, start = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '(') depth++;
        else if (c === ')') depth--;
        else if (depth === 0 && (sep === ' ' ? /\s/.test(c) : c === sep)) {
            if (i > start) out.push(s.slice(start, i).trim());
            start = i + 1;
        }
    }
    if (start < s.length && s.slice(start).trim()) out.push(s.slice(start).trim());
    return out.filter(Boolean);
}

/** A length in px along `len`: N%, Npx or calc(N% ± Mpx). */
function lengthOn(v, len) {
    const calc = /^calc\(\s*([\d.-]+)%\s*([+-])\s*([\d.]+)px\s*\)$/.exec(v);
    if (calc) return len * parseFloat(calc[1]) / 100 + (calc[2] === '-' ? -1 : 1) * parseFloat(calc[3]);
    if (v.endsWith('%')) return len * parseFloat(v) / 100;
    return px(v);
}

const isColor = (t) => /^(rgba?|hsla?)\(|^#|^[a-z]+$/i.test(t) && !/^(inset|to|top|bottom|left|right|deg)$/.test(t);

/** A CanvasGradient for CSS linear-gradient(…) arguments over the box (x, y, w, h). */
function linearGradient(ctx, args, x, y, w, h) {
    const parts = splitTop(args);
    let angle = Math.PI;                                // to bottom
    const first = parts[0];
    if (/deg$|rad$|turn$/.test(first)) {
        angle = first.endsWith('rad') ? parseFloat(first) : first.endsWith('turn') ? parseFloat(first) * 2 * Math.PI
              : parseFloat(first) * Math.PI / 180;
        parts.shift();
    } else if (first.startsWith('to ')) {
        const side = first.slice(3).split(/\s+/);
        const dx = side.includes('right') ? 1 : side.includes('left') ? -1 : 0;
        const dy = side.includes('bottom') ? 1 : side.includes('top') ? -1 : 0;
        angle = Math.atan2(dx * h, -dy * w);            // a corner: the line that meets the far corner
        if (!dy) angle = dx > 0 ? Math.PI / 2 : -Math.PI / 2;
        if (!dx) angle = dy > 0 ? Math.PI : 0;
        parts.shift();
    }
    const sx = Math.sin(angle), sy = -Math.cos(angle);
    const len = Math.abs(w * sx) + Math.abs(h * sy);
    const cx = x + w / 2, cy = y + h / 2;
    const g = ctx.createLinearGradient(cx - sx * len / 2, cy - sy * len / 2, cx + sx * len / 2, cy + sy * len / 2);
    // stops: a colour and none, one or two positions
    const stops = [];
    for (const p of parts) {
        const tokens = splitTop(p, ' ');
        const ci = tokens.findIndex(isColor);
        const color = ci >= 0 ? tokens[ci] : 'transparent';
        const at = tokens.filter((t, i) => i !== ci).map(t => lengthOn(t, len) / (len || 1));
        if (!at.length) stops.push({ color, at: null });
        for (const a of at) stops.push({ color, at: a });
    }
    if (!stops.length) return g;
    if (stops[0].at === null) stops[0].at = 0;
    if (stops[stops.length - 1].at === null) stops[stops.length - 1].at = 1;
    for (let i = 1, last = stops[0].at; i < stops.length; i++) {       // positions never go back; gaps are spread
        if (stops[i].at === null) {
            let j = i;
            while (stops[j].at === null) j++;
            for (let k = i; k < j; k++) stops[k].at = last + (stops[j].at - last) * (k - i + 1) / (j - i + 1);
        }
        stops[i].at = Math.max(stops[i].at, last);
        last = stops[i].at;
    }
    for (const s of stops) g.addColorStop(Math.min(1, Math.max(0, s.at)), s.color === 'transparent' ? 'rgba(0,0,0,0)' : s.color);
    return g;
}

/** The first radius of a border-*-radius value, in px of `w`. */
const radius = (v, w) => lengthOn(String(v).split(' ')[0] || '0', w);

function roundRect(ctx, x, y, w, h, r) {
    const [tl, tr, br, bl] = r.map(v => Math.max(0, Math.min(v, w / 2, h / 2)));
    ctx.moveTo(x + tl, y);
    ctx.lineTo(x + w - tr, y);
    if (tr) ctx.arcTo(x + w, y, x + w, y + tr, tr);
    ctx.lineTo(x + w, y + h - br);
    if (br) ctx.arcTo(x + w, y + h, x + w - br, y + h, br);
    ctx.lineTo(x + bl, y + h);
    if (bl) ctx.arcTo(x, y + h, x, y + h - bl, bl);
    ctx.lineTo(x, y + tl);
    if (tl) ctx.arcTo(x, y, x + tl, y, tl);
    ctx.closePath();
}

/** The parts of a box-shadow list. */
function shadows(v) {
    if (!v || v === 'none') return [];
    return splitTop(v).map((s) => {
        const tokens = splitTop(s, ' ');
        const inset = tokens.includes('inset');
        const color = tokens.find(t => t !== 'inset' && isColor(t) && !/^[\d.-]/.test(t)) || 'rgba(0,0,0,1)';
        const n = tokens.filter(t => /^[\d.-]/.test(t)).map(px);
        return { inset, color, x: n[0] || 0, y: n[1] || 0, blur: n[2] || 0, spread: n[3] || 0 };
    });
}

export class DomPainter {
    /** @param {() => void} [onLoad] an image was loaded: what was painted without it can be painted again */
    constructor(onLoad) {
        this.onLoad = onLoad || null;
        this.images = new Map();        // url → {img, ok}
        this.range = document.createRange();
        this.metrics = new Map();       // font → [ascent, descent]
        this.scaled = new Map();        // url w h → the image drawn at that size in device px, once
        this.masks = new WeakMap();     // element → its offscreen canvas (_masked)
        this.pseudos = null;            // the selectors with a ::before or ::after rule (_pseudoSelectors)
        this.withPseudo = null;         // the elements they match, in the paint under way
        this.bounds = null;             // what the paints since resetBounds() covered, in CSS px (about: a margin for shadows)
        this.root = null;               // the element being painted (paint)
        this.cull = null;               // the part to paint, in CSS px: elements clear of it are left out (paint)
    }

    /** The loaded image at `url`, or null (it loads, then onLoad()). */
    image(url) {
        let e = this.images.get(url);
        if (!e) {
            const img = new Image();
            e = { img, ok: false };
            this.images.set(url, e);
            img.onload = () => { e.ok = true; this.onLoad?.(); };
            img.src = url;
        }
        return e.ok ? e.img : null;
    }

    /** `img` at w × h CSS px, drawn once at the device scale: a large icon is not scaled down again each time. */
    _sized(url, img, w, h, scale) {
        const key = url + ' ' + w + ' ' + h + ' ' + scale;
        let c = this.scaled.get(key);
        if (!c) {
            c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(w * scale));
            c.height = Math.max(1, Math.round(h * scale));
            c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
            this.scaled.set(key, c);
        }
        return c;
    }

    /** A linear-gradient tile of tw × th CSS px at the device scale, kept. */
    _gradientTile(grad, tw, th, scale) {
        const key = grad + ' ' + tw + ' ' + th + ' ' + scale;
        let c = this.scaled.get(key);
        if (!c) {
            c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(tw * scale));
            c.height = Math.max(1, Math.round(th * scale));
            const t = c.getContext('2d');
            t.scale(c.width / tw, c.height / th);
            t.fillStyle = linearGradient(t, grad, 0, 0, tw, th);
            t.fillRect(0, 0, tw, th);
            this.scaled.set(key, c);
        }
        return c;
    }

    /** The selectors of the page's ::before and ::after rules, without the pseudo-element (read once). */
    _pseudoSelectors() {
        if (this.pseudos) return this.pseudos;
        const found = { '::before': [], '::after': [] };
        const visit = (rules) => {
            for (const r of rules) {
                if (r.cssRules && !r.selectorText) visit(r.cssRules);      // @media and the like
                if (!r.selectorText) continue;
                for (const sel of splitTop(r.selectorText)) {
                    const m = /::?(before|after)\s*$/.exec(sel);
                    if (m) found['::' + m[1]].push(sel.slice(0, m.index) || '*');
                }
            }
        };
        for (const sheet of document.styleSheets) {
            try {
                visit(sheet.cssRules);
            } catch {
                // a sheet from another origin: not the app's
            }
        }
        this.pseudos = { '::before': found['::before'].join(',') || null, '::after': found['::after'].join(',') || null };
        return this.pseudos;
    }

    /** Loads the images `roots` and their descendants use (backgrounds, ::before, ::after). */
    async preload(roots) {
        const urls = new Set();
        const add = (cs) => {
            for (const m of (cs.backgroundImage || '').matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) urls.add(m[1]);
        };
        for (const root of roots) {
            if (!root) continue;
            for (const el of [root, ...root.querySelectorAll('*')]) {
                add(getComputedStyle(el));
                add(getComputedStyle(el, '::before'));
                add(getComputedStyle(el, '::after'));
            }
        }
        await Promise.all([...urls].map((url) => {
            this.image(url);
            const e = this.images.get(url);
            return e.ok ? null : e.img.decode().then(() => { e.ok = true; }, () => {});
        }));
    }

    /**
     * Paints `el` and what it holds into `ctx`, page CSS px mapped by `base` ({s, x, y}: a device x is
     * x·s + base.x). @param {CanvasRenderingContext2D} ctx @param {Element} el
     */
    resetBounds() {
        this.bounds = null;
    }

    /**
     * Paints `el` and what it contains. With `cull` ({l, t, r, b}, CSS px), only what lies within it is painted,
     * the descendants clear of it (by more than a shadow's margin) left out: the caller clips to it.
     */
    paint(ctx, el, base, cull = null) {
        // the elements with a ::before or ::after rule, found once for the paint
        const sel = this._pseudoSelectors(), has = (s) => new Set(s ? [...(el.matches(s) ? [el] : []), ...el.querySelectorAll(s)] : []);
        this.withPseudo = { '::before': has(sel['::before']), '::after': has(sel['::after']) };
        this.root = el;
        this.cull = cull;
        ctx.save();
        this._element(ctx, el, base, IDENTITY, 1);
        ctx.restore();
        this.cull = null;
    }

    /**
     * Whether `el` and what it holds lie clear of the cull box: its box does, and it has no children, or clips
     * them (children placed outside their parent's box, or an element with none, display: contents, still count).
     */
    _culled(el) {
        const c = this.cull;
        if (!c || el === this.root) return false;
        const r = el.getBoundingClientRect(), M = 24;
        if ((r.width <= 0 && r.height <= 0) || !(r.right + M < c.l || r.left - M > c.r || r.bottom + M < c.t || r.top - M > c.b)) return false;
        if (!el.firstElementChild) return true;
        const cs = getComputedStyle(el);
        return cs.overflowX !== 'visible' && cs.overflowY !== 'visible';
    }

    _element(ctx, el, base, parentL, alpha, unmasked = false) {
        if (this._culled(el)) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none') return;
        if (cs.display === 'contents') {
            this._children(ctx, el, cs, base, parentL, alpha, false);
            return;
        }
        const mask = cs.maskImage && cs.maskImage !== 'none' ? cs.maskImage : cs.webkitMaskImage;
        if (!unmasked && mask && mask !== 'none' && mask.startsWith('linear-gradient(')) {
            this._masked(ctx, el, base, parentL, alpha, mask);
            return;
        }
        let L = parentL;
        if (cs.transform && cs.transform !== 'none') {
            const m = new DOMMatrix(cs.transform);
            const p = parentL;
            L = [p[0] * m.a + p[2] * m.b, p[1] * m.a + p[3] * m.b, p[0] * m.c + p[2] * m.d, p[1] * m.c + p[3] * m.d];
        }
        const a = alpha * px(cs.opacity === '' ? '1' : cs.opacity);
        if (a <= 0) return;
        const rect = el.getBoundingClientRect();
        if (rect.width || rect.height) {
            const M = 24, b = this.bounds;
            const l = rect.left - M, t = rect.top - M, r = rect.right + M, btm = rect.bottom + M;
            this.bounds = b ? { l: Math.min(b.l, l), t: Math.min(b.t, t), r: Math.max(b.r, r), b: Math.max(b.b, btm) } : { l, t, r, b: btm };
        }
        const plain = Math.abs(L[0] - 1) < 1e-6 && Math.abs(L[3] - 1) < 1e-6 && Math.abs(L[1]) < 1e-6 && Math.abs(L[2]) < 1e-6;
        const w = plain ? rect.width : (el.offsetWidth ?? rect.width);
        const h = plain ? rect.height : (el.offsetHeight ?? rect.height);
        // the element's own frame: its border box from (0, 0)
        const frame = () => {
            ctx.setTransform(base.s, 0, 0, base.s, base.x, base.y);
            if (plain) {
                ctx.translate(rect.left, rect.top);
            } else {
                ctx.translate(rect.left + rect.width / 2, rect.top + rect.height / 2);
                ctx.transform(L[0], L[1], L[2], L[3], 0, 0);
                ctx.translate(-w / 2, -h / 2);
            }
        };
        ctx.globalAlpha = a;
        const visible = cs.visibility === 'visible';
        if (visible) {
            frame();
            // a range field or a box drawn by the browser itself: its own look (_content), not its CSS box
            const native = el.tagName === 'INPUT' && /^(range|checkbox|radio)$/.test(el.type) && cs.appearance !== 'none';
            if (!native) this._box(ctx, cs, w, h, base.s);
            this._content(ctx, el, cs, w, h);
            this._pseudo(ctx, el, cs, '::before', w, h, base, frame);
        }
        const clips = cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
        ctx.save();
        if (clips) {
            frame();
            const bl = px(cs.borderLeftWidth), bt = px(cs.borderTopWidth), br = px(cs.borderRightWidth), bb = px(cs.borderBottomWidth);
            ctx.beginPath();
            roundRect(ctx, bl, bt, w - bl - br, h - bt - bb, this._radii(cs, w).map((r, i) => Math.max(0, r - [bl, br, br, bl][i])));
            ctx.clip();
        }
        this._children(ctx, el, cs, base, L, a, visible);
        ctx.restore();
        if (visible) {
            ctx.globalAlpha = a;
            this._pseudo(ctx, el, cs, '::after', w, h, base, frame);
        }
    }

    _children(ctx, el, cs, base, L, alpha, visible) {
        for (const node of el.childNodes) {
            if (node.nodeType === 1) {
                if (node.tagName !== 'svg' && node.tagName !== 'SCRIPT' && node.tagName !== 'STYLE') this._element(ctx, node, base, L, alpha);
            } else if (node.nodeType === 3 && visible && /\S/.test(node.data) && el.tagName !== 'TEXTAREA') {
                ctx.globalAlpha = alpha;
                this._text(ctx, node, cs, base);
            }
        }
    }

    /** `el` painted on its own, then cut by its linear-gradient mask. */
    _masked(ctx, el, base, parentL, alpha, mask) {
        const r = el.getBoundingClientRect();
        const s = base.s, W = Math.ceil(r.width * s), H = Math.ceil(r.height * s);
        if (W <= 0 || H <= 0) return;
        let off = this.masks.get(el);
        if (!off) {
            off = document.createElement('canvas');
            this.masks.set(el, off);
        }
        if (off.width !== W || off.height !== H) {
            off.width = W;
            off.height = H;
        }
        const octx = off.getContext('2d');
        octx.setTransform(1, 0, 0, 1, 0, 0);
        octx.globalCompositeOperation = 'source-over';
        octx.clearRect(0, 0, W, H);
        this._element(octx, el, { s, x: -r.left * s, y: -r.top * s }, parentL, 1, true);
        octx.setTransform(s, 0, 0, s, 0, 0);
        octx.globalAlpha = 1;
        octx.globalCompositeOperation = 'destination-in';
        octx.fillStyle = linearGradient(octx, mask.slice('linear-gradient('.length, -1), 0, 0, r.width, r.height);
        octx.fillRect(0, 0, r.width, r.height);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = alpha;
        ctx.drawImage(off, r.left * s + base.x, r.top * s + base.y);
        ctx.restore();
    }

    _radii(cs, w) {
        return [radius(cs.borderTopLeftRadius, w), radius(cs.borderTopRightRadius, w),
                radius(cs.borderBottomRightRadius, w), radius(cs.borderBottomLeftRadius, w)];
    }

    /** The box of `cs` in the current frame, (0, 0, w, h): shadows, background, border, outline. */
    _box(ctx, cs, w, h, scale) {
        const r = this._radii(cs, w);
        const path = (d) => {
            ctx.beginPath();
            roundRect(ctx, -d, -d, w + 2 * d, h + 2 * d, r.map(v => (v ? Math.max(0, v + d) : 0)));
        };
        const list = shadows(cs.boxShadow);
        for (const sh of list.filter(x => !x.inset).reverse()) {
            ctx.save();
            const BIG = 100000;             // the shape far away, its shadow here
            ctx.translate(-BIG, 0);
            path(sh.spread);
            ctx.shadowColor = sh.color;
            ctx.shadowBlur = sh.blur * scale;
            ctx.shadowOffsetX = (BIG + sh.x) * scale;
            ctx.shadowOffsetY = sh.y * scale;
            ctx.fillStyle = '#000';
            ctx.fill();
            ctx.restore();
        }
        const bg = cs.backgroundColor;
        if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
            path(0);
            ctx.fillStyle = bg;
            ctx.fill();
        }
        if (cs.backgroundImage && cs.backgroundImage !== 'none') this._backgrounds(ctx, cs, w, h, r, scale);
        for (const sh of list.filter(x => x.inset && !x.blur && x.spread > 0)) {
            ctx.save();
            path(0);
            ctx.clip();
            ctx.beginPath();
            roundRect(ctx, 0, 0, w, h, r);
            roundRect(ctx, sh.spread + sh.x, sh.spread + sh.y, w - 2 * sh.spread, h - 2 * sh.spread, r.map(v => Math.max(0, v - sh.spread)));
            ctx.fillStyle = sh.color;
            ctx.fill('evenodd');
            ctx.restore();
        }
        this._border(ctx, cs, w, h, r);
        const ow = px(cs.outlineWidth);
        if (ow > 0 && cs.outlineStyle !== 'none') {
            const d = px(cs.outlineOffset) + ow / 2;
            path(d);
            ctx.lineWidth = ow;
            ctx.strokeStyle = cs.outlineColor;
            ctx.stroke();
        }
    }

    _border(ctx, cs, w, h, r) {
        const side = (s) => {
            const style = cs['border' + s + 'Style'];
            return { w: style === 'none' || style === 'hidden' ? 0 : px(cs['border' + s + 'Width']), c: cs['border' + s + 'Color'] };
        };
        const t = side('Top'), rt = side('Right'), b = side('Bottom'), l = side('Left');
        if (!(t.w || rt.w || b.w || l.w)) return;
        if (t.w === rt.w && t.w === b.w && t.w === l.w && t.c === rt.c && t.c === b.c && t.c === l.c) {
            const d = t.w / 2;
            ctx.beginPath();
            roundRect(ctx, d, d, w - t.w, h - t.w, r.map(v => Math.max(0, v - d)));
            ctx.lineWidth = t.w;
            ctx.strokeStyle = t.c;
            ctx.stroke();
            return;
        }
        const fill = (c, x, y, ww, hh) => { if (ww > 0 && hh > 0) { ctx.fillStyle = c; ctx.fillRect(x, y, ww, hh); } };
        fill(t.c, 0, 0, w, t.w);
        fill(b.c, 0, h - b.w, w, b.w);
        fill(l.c, 0, t.w, l.w, h - t.w - b.w);
        fill(rt.c, w - rt.w, t.w, rt.w, h - t.w - b.w);
    }

    _backgrounds(ctx, cs, w, h, r, scale) {
        const layers = splitTop(cs.backgroundImage);
        const sizes = splitTop(cs.backgroundSize), positions = splitTop(cs.backgroundPosition), repeats = splitTop(cs.backgroundRepeat);
        const bl = px(cs.borderLeftWidth), bt = px(cs.borderTopWidth);
        const ow = w - bl - px(cs.borderRightWidth), oh = h - bt - px(cs.borderBottomWidth);       // the padding box
        ctx.save();
        ctx.beginPath();
        roundRect(ctx, 0, 0, w, h, r);
        ctx.clip();
        for (let i = layers.length - 1; i >= 0; i--) {
            const layer = layers[i];
            let img = null, grad = null, iw = 0, ih = 0;
            const url = /^url\(\s*["']?([^"')]+)["']?\s*\)$/.exec(layer);
            if (url) {
                img = this.image(url[1]);
                if (!img) continue;
                iw = img.naturalWidth || img.width;
                ih = img.naturalHeight || img.height;
            } else if (layer.startsWith('linear-gradient(')) {
                grad = layer.slice('linear-gradient('.length, -1);
            } else {
                continue;
            }
            // the tile's size
            const size = (sizes[i % sizes.length] || 'auto').trim();
            let tw, th;
            if (size === 'cover' || size === 'contain') {
                const k = size === 'cover' ? Math.max(ow / iw, oh / ih) : Math.min(ow / iw, oh / ih);
                tw = img ? iw * k : ow;
                th = img ? ih * k : oh;
            } else {
                const [sw, sh = 'auto'] = size.split(/\s+/);
                tw = sw === 'auto' ? null : lengthOn(sw, ow);
                th = sh === 'auto' ? null : lengthOn(sh, oh);
                if (img) {
                    if (tw === null && th === null) { tw = iw; th = ih; }
                    else if (tw === null) tw = iw * th / ih;
                    else if (th === null) th = ih * tw / iw;
                } else {
                    tw = tw ?? ow;
                    th = th ?? oh;
                }
            }
            if (!(tw > 0 && th > 0)) continue;
            const [pxs = '0%', pys = '0%'] = (positions[i % positions.length] || '0% 0%').split(/\s+/);
            const x0 = bl + (pxs.endsWith('%') ? (ow - tw) * parseFloat(pxs) / 100 : lengthOn(pxs, ow));
            const y0 = bt + (pys.endsWith('%') ? (oh - th) * parseFloat(pys) / 100 : lengthOn(pys, oh));
            const rep = (repeats[i % repeats.length] || 'repeat').split(/\s+/);
            const rx = rep[0] === 'repeat' || rep[0] === 'repeat-x' || rep[0] === 'round' || rep[0] === 'space';
            const ry = rep.length > 1 ? (rep[1] !== 'no-repeat') : (rep[0] === 'repeat' || rep[0] === 'repeat-y' || rep[0] === 'round' || rep[0] === 'space');
            const once = (!rx || (x0 <= bl && x0 + tw >= bl + ow)) && (!ry || (y0 <= bt && y0 + th >= bt + oh));     // one tile fills it
            if (once) {
                if (img) {
                    ctx.drawImage(this._sized(url[1], img, tw, th, scale), x0, y0, tw, th);
                } else {
                    ctx.fillStyle = linearGradient(ctx, grad, x0, y0, tw, th);
                    ctx.fillRect(x0, y0, tw, th);
                }
                continue;
            }
            // a repeated tile: drawn once at the device scale (and kept), then as a pattern
            const tile = img ? this._sized(url[1], img, tw, th, scale) : this._gradientTile(grad, tw, th, scale);
            const pattern = ctx.createPattern(tile, rx && ry ? 'repeat' : rx ? 'repeat-x' : 'repeat-y');
            pattern.setTransform(new DOMMatrix([tw / tile.width, 0, 0, th / tile.height, x0, y0]));
            ctx.fillStyle = pattern;
            ctx.fillRect(0, 0, w, h);
        }
        ctx.restore();
    }

    /** What an element shows inside its box: a canvas, an image, a field's value. */
    _content(ctx, el, cs, w, h) {
        const tag = el.tagName;
        if (tag !== 'CANVAS' && tag !== 'IMG' && tag !== 'INPUT') return;
        const l = px(cs.borderLeftWidth) + px(cs.paddingLeft), t = px(cs.borderTopWidth) + px(cs.paddingTop);
        const cw = w - l - px(cs.borderRightWidth) - px(cs.paddingRight), ch = h - t - px(cs.borderBottomWidth) - px(cs.paddingBottom);
        if (cw <= 0 || ch <= 0) return;
        if (tag === 'CANVAS') {
            if (el.width && el.height) ctx.drawImage(el, l, t, cw, ch);
        } else if (tag === 'IMG') {
            if (el.complete && el.naturalWidth) ctx.drawImage(el, l, t, cw, ch);
        } else if (el.type === 'range') {
            this._range(ctx, el, cs, l, t, cw, ch);
        } else if ((el.type === 'checkbox' || el.type === 'radio') && cs.appearance !== 'none') {
            this._check(ctx, el, cs, l, t, cw, ch);
        } else if (!/^(checkbox|radio|button|submit|reset|color|file|hidden)$/.test(el.type)) {
            const value = el.value;
            if (!value) return;
            ctx.font = this._font(cs);
            ctx.fillStyle = cs.color;
            ctx.textBaseline = 'alphabetic';
            const m = ctx.measureText(value), [asc, desc] = this._ascent(ctx.font);
            const align = cs.textAlign;
            const x = align === 'center' ? l + (cw - m.width) / 2 : (align === 'right' || align === 'end') ? l + cw - m.width : l;
            ctx.fillText(value, x, t + (ch - asc - desc) / 2 + asc);
        }
    }

    /**
     * A range field, as the browser draws one: a track filled up to the value and a round thumb, WebKit's
     * (Safari) or Chromium's look.
     */
    _range(ctx, el, cs, l, t, cw, ch) {
        const min = el.min === '' ? 0 : Number(el.min), max = el.max === '' ? 100 : Number(el.max);
        const f = max > min ? Math.min(1, Math.max(0, (Number(el.value) - min) / (max - min))) : 0;
        const look = APPLE ? { R: 9, track: 6, ground: 'rgba(0, 0, 0, 0.16)', edge: null, fill: '#3484e4', thumb: '#ffffff' }
                           : { R: 8, track: 4, ground: '#efefef', edge: '#b2b2b2', fill: '#0075ff', thumb: null };
        const accent = cs.accentColor && cs.accentColor !== 'auto' ? cs.accentColor : look.fill;
        const R = look.R, y = t + ch / 2, x0 = l + R, x1 = l + cw - R, xt = x0 + (x1 - x0) * f, th = look.track;
        ctx.beginPath();
        roundRect(ctx, l, y - th / 2, cw, th, [th / 2, th / 2, th / 2, th / 2]);
        ctx.fillStyle = look.ground;
        ctx.fill();
        if (look.edge) {
            ctx.lineWidth = 1;
            ctx.strokeStyle = look.edge;
            ctx.stroke();
        }
        ctx.beginPath();
        roundRect(ctx, l, y - th / 2, xt - l, th, [th / 2, 0, 0, th / 2]);
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.save();
        ctx.beginPath();
        ctx.arc(xt, y, R, 0, 2 * Math.PI);
        if (look.thumb) {
            ctx.shadowColor = 'rgba(0, 0, 0, 0.3)';
            ctx.shadowBlur = 2 * ctx.getTransform().a;
        }
        ctx.fillStyle = look.thumb || accent;
        ctx.fill();
        ctx.restore();
    }

    /** A checkbox or a radio button, as the browser draws one: a box or a circle, filled with a tick or a dot when checked. */
    _check(ctx, el, cs, l, t, cw, ch) {
        const look = APPLE ? { fill: '#3484e4', edge: 'rgba(0, 0, 0, 0.3)', r: 0.22 } : { fill: '#0075ff', edge: '#767676', r: 0.1 };
        const accent = cs.accentColor && cs.accentColor !== 'auto' ? cs.accentColor : look.fill;
        const d = Math.min(cw, ch), x = l + (cw - d) / 2, y = t + (ch - d) / 2, on = el.checked;
        const lw = Math.max(1, d / 13);
        ctx.save();
        ctx.beginPath();
        if (el.type === 'radio') ctx.arc(x + d / 2, y + d / 2, d / 2 - lw / 2, 0, 2 * Math.PI);
        else roundRect(ctx, x + lw / 2, y + lw / 2, d - lw, d - lw, Array(4).fill(Math.max(0, d * look.r - lw / 2)));
        ctx.fillStyle = (on && el.type === 'checkbox') ? accent : '#ffffff';
        ctx.fill();
        ctx.lineWidth = lw;
        ctx.strokeStyle = on ? accent : look.edge;
        ctx.stroke();
        if (on && el.type === 'checkbox') {
            ctx.beginPath();
            for (const [u, v] of TICK) ctx.lineTo(x + d * u, y + d * v);
            ctx.closePath();
            ctx.fillStyle = '#ffffff';
            ctx.fill();
        } else if (on) {
            ctx.beginPath();
            ctx.arc(x + d / 2, y + d / 2, d * 0.27, 0, 2 * Math.PI);
            ctx.fillStyle = accent;
            ctx.fill();
        }
        ctx.restore();
    }

    _font(cs) {
        return (cs.fontStyle !== 'normal' ? cs.fontStyle + ' ' : '') + (cs.fontVariant === 'small-caps' ? 'small-caps ' : '') +
               cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    }

    _ascent(font) {
        let m = this.metrics.get(font);
        if (!m) {
            const c = document.createElement('canvas').getContext('2d');
            c.font = font;
            const t = c.measureText('Hg');
            const size = px(/([\d.]+)px/.exec(font)?.[1] || '16');
            m = [t.fontBoundingBoxAscent ?? size * 0.8, t.fontBoundingBoxDescent ?? size * 0.2];
            this.metrics.set(font, m);
        }
        return m;
    }

    /** A text node, line by line where the page put it. */
    _text(ctx, node, cs, base) {
        const range = this.range;
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        if (!rects.length) return;
        const tt = cs.textTransform;
        const shape = (s) => (tt === 'uppercase' ? s.toUpperCase() : tt === 'lowercase' ? s.toLowerCase() : s);
        ctx.setTransform(base.s, 0, 0, base.s, base.x, base.y);
        ctx.font = this._font(cs);
        ctx.fillStyle = cs.color;
        ctx.textBaseline = 'alphabetic';
        const [asc, desc] = this._ascent(ctx.font);
        const draw = (s, r) => ctx.fillText(shape(s), r.left, r.top + (r.height - asc - desc) / 2 + asc);
        const pre = /^pre/.test(cs.whiteSpace);
        if (rects.length === 1) {
            draw(pre ? node.data : node.data.replace(/\s+/g, ' ').trim(), rects[0]);
            return;
        }
        // wrapped: the words grouped by the line they are on
        const lines = [];
        for (const m of node.data.matchAll(/\S+/g)) {
            range.setStart(node, m.index);
            range.setEnd(node, m.index + m[0].length);
            const r = range.getBoundingClientRect();
            if (!r.width) continue;
            const line = lines.find(x => Math.abs(x.r.top - r.top) < 2);
            if (line) line.words.push(m[0]);
            else lines.push({ r, words: [m[0]] });
        }
        for (const line of lines) draw(line.words.join(' '), line.r);
    }

    /**
     * An element's ::before or ::after, when placed absolutely (what the panels use): from its containing
     * block, the element when it is positioned (in its frame), else the nearest positioned ancestor.
     */
    _pseudo(ctx, el, cs, which, w, h, base, frame) {
        if (!this.withPseudo[which].has(el)) return;
        const ps = getComputedStyle(el, which);
        const content = ps.content;
        if (!content || content === 'none' || content === 'normal' || ps.display === 'none') return;
        if (ps.position !== 'absolute' && ps.position !== 'fixed') return;
        const own = cs.position !== 'static';
        const cb = own ? el : (el.offsetParent || el), cbs = own ? cs : getComputedStyle(cb);
        const cr = own ? null : cb.getBoundingClientRect();
        const cbw = own ? w : cr.width, cbh = own ? h : cr.height;
        const bl = px(cbs.borderLeftWidth), bt = px(cbs.borderTopWidth);
        const pw = cbw - bl - px(cbs.borderRightWidth), ph = cbh - bt - px(cbs.borderBottomWidth);
        const text = /^["'](.*)["']$/.exec(content)?.[1] || '';
        ctx.font = this._font(ps);
        const [asc, desc] = this._ascent(ctx.font);
        const auto = (v) => v === 'auto' || v === '';
        let width = auto(ps.width) ? null : px(ps.width), height = auto(ps.height) ? null : px(ps.height);
        const left = auto(ps.left) ? null : px(ps.left), right = auto(ps.right) ? null : px(ps.right);
        const top = auto(ps.top) ? null : px(ps.top), bottom = auto(ps.bottom) ? null : px(ps.bottom);
        if (width === null) width = left !== null && right !== null ? pw - left - right : ctx.measureText(text).width;
        if (height === null) height = top !== null && bottom !== null ? ph - top - bottom : asc + desc;
        // the margin box's place (a browser that leaves an unset offset 'auto': the static place, about)
        const x = (left !== null ? left : right !== null ? pw - right - width : px(cs.paddingLeft)) + px(ps.marginLeft);
        const y = (top !== null ? top : bottom !== null ? ph - bottom - height : px(cs.paddingTop)) + px(ps.marginTop);
        if (own) {
            frame();
        } else {
            ctx.setTransform(base.s, 0, 0, base.s, base.x, base.y);
            ctx.translate(cr.left, cr.top);
        }
        ctx.translate(bl + x, bt + y);
        if (ps.transform && ps.transform !== 'none') {
            const m = new DOMMatrix(ps.transform);
            const [ox, oy] = (ps.transformOrigin || '0 0').split(/\s+/).map((v, i) => lengthOn(v, i ? height : width));
            ctx.translate(ox, oy);
            ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
            ctx.translate(-ox, -oy);
        }
        const a = ctx.globalAlpha;
        ctx.globalAlpha = a * px(ps.opacity === '' ? '1' : ps.opacity);
        this._box(ctx, ps, width, height, base.s);
        if (text) {
            ctx.font = this._font(ps);
            ctx.fillStyle = ps.color;
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(text, 0, (height - asc - desc) / 2 + asc);
        }
        ctx.globalAlpha = a;
    }
}
