// The other person's camera: a small round view that can be dragged, minimised and dismissed.
// It never sits on the toolbar or the start button. Nothing is ever recorded.

const SIZE = 120;
const DOT = 36;
const MARGIN = 8;
const DRAG_SLOP = 5;
const AVOID = ['toolbar', 'startButton'];

const CSS = `
.collab-video {
    position: fixed; z-index: 50; left: 0; top: 0; width: ${SIZE}px; height: ${SIZE}px;
    touch-action: none; user-select: none; -webkit-user-select: none; cursor: grab;
}
.collab-video[hidden] { display: none; }
.collab-video.dragging { cursor: grabbing; }
.collab-video video {
    width: 100%; height: 100%; object-fit: cover; border-radius: 50%; display: block;
    background: #222; box-shadow: 0 2px 8px rgba(0,0,0,.45); border: 2px solid rgba(255,255,255,.85);
    box-sizing: border-box; pointer-events: none;
}
.collab-video button {
    position: absolute; top: -4px; width: 26px; height: 26px; padding: 0; border-radius: 50%;
    border: none; background: rgba(0,0,0,.65); color: #fff; font: 16px/26px sans-serif; cursor: pointer;
}
.collab-video .cv-min { left: -4px; }
.collab-video .cv-close { right: -4px; }
.collab-video.minimised { width: ${DOT}px; height: ${DOT}px; }
.collab-video.minimised video, .collab-video.minimised button { display: none; }
.collab-video .cv-dot {
    display: none; width: 100%; height: 100%; border-radius: 50%; background: rgba(0,0,0,.7);
    color: #fff; font: 18px/${DOT}px sans-serif; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,.45);
}
.collab-video.minimised .cv-dot { display: block; }
`;

function injectStyle() {
    if (document.getElementById('collab-video-style')) return;
    const style = document.createElement('style');
    style.id = 'collab-video-style';
    style.textContent = CSS;
    document.head.appendChild(style);
}

function obstacles() {
    const rects = [];
    for (const id of AVOID) {
        const el = document.getElementById(id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) rects.push(r);
    }
    return rects;
}

function overlaps(x, y, s, r) {
    return x < r.right + MARGIN && x + s > r.left - MARGIN && y < r.bottom + MARGIN && y + s > r.top - MARGIN;
}

// Nearest position to (x, y) for a square of side s inside the window and clear of the toolbar
export function placeClear(x, y, s, rects, W, H) {
    const clamp = (px, py) => [
        Math.min(Math.max(px, MARGIN), Math.max(MARGIN, W - s - MARGIN)),
        Math.min(Math.max(py, MARGIN), Math.max(MARGIN, H - s - MARGIN)),
    ];
    const clear = (px, py) => rects.every(r => !overlaps(px, py, s, r));
    const [cx, cy] = clamp(x, y);
    if (clear(cx, cy)) return { x: cx, y: cy };

    const candidates = [];
    for (const r of rects) {
        candidates.push(clamp(r.left - MARGIN - s, cy), clamp(r.right + MARGIN, cy),
            clamp(cx, r.top - MARGIN - s), clamp(cx, r.bottom + MARGIN));
    }
    candidates.push(clamp(W, H), clamp(0, H), clamp(W, 0), clamp(0, 0));
    let best = null, bestD = Infinity;
    for (const [px, py] of candidates) {
        if (!clear(px, py)) continue;
        const d = (px - cx) ** 2 + (py - cy) ** 2;
        if (d < bestD) { best = { x: px, y: py }; bestD = d; }
    }
    return best || { x: cx, y: cy };
}

export class VideoOverlay {
    constructor() {
        injectStyle();
        const root = document.createElement('div');
        root.className = 'collab-video';
        root.hidden = true;
        root.innerHTML = '<video autoplay playsinline muted></video>'
            + '<button type="button" class="cv-min" aria-label="Minimise video" title="Minimise">&minus;</button>'
            + '<button type="button" class="cv-close" aria-label="Hide video" title="Hide">&times;</button>'
            + '<div class="cv-dot" role="button" aria-label="Show video" title="Show video">&#9679;</div>';
        document.body.appendChild(root);
        this._root = root;
        this._video = root.querySelector('video');
        this._video.muted = true;   // audio plays through roomMedia.js; muted video may autoplay on iOS
        this._x = null;
        this._y = null;
        this._minimised = false;

        root.querySelector('.cv-min').addEventListener('click', e => { e.stopPropagation(); this._setMinimised(true); });
        root.querySelector('.cv-close').addEventListener('click', e => { e.stopPropagation(); this._dismiss(); });
        for (const b of root.querySelectorAll('button')) b.addEventListener('pointerdown', e => e.stopPropagation());
        root.addEventListener('pointerdown', e => this._down(e));

        this._onResize = () => { if (!root.hidden) this._moveTo(this._x, this._y); };
        window.addEventListener('resize', this._onResize);
    }

    show(stream) {
        if (!this._root) return;
        if (this._video.srcObject !== stream) this._video.srcObject = stream;
        const wasHidden = this._root.hidden;
        this._root.hidden = false;
        if (wasHidden) {
            if (this._x === null) this._moveTo(window.innerWidth, window.innerHeight);   // bottom-right corner
            else this._moveTo(this._x, this._y);
        }
        const p = this._video.play();
        if (p && p.catch) p.catch(() => {});
    }

    hide() {
        if (!this._root) return;
        this._root.hidden = true;
        this._video.srcObject = null;
    }

    destroy() {
        if (!this._root) return;
        this.hide();
        window.removeEventListener('resize', this._onResize);
        this._endDrag?.();
        this._root.remove();
        this._root = null;
    }

    get _size() {
        return this._minimised ? DOT : SIZE;
    }

    _moveTo(x, y) {
        const p = placeClear(x, y, this._size, obstacles(), window.innerWidth, window.innerHeight);
        this._x = p.x;
        this._y = p.y;
        this._root.style.transform = `translate(${p.x}px, ${p.y}px)`;
    }

    _setMinimised(on) {
        if (this._minimised === on) return;
        // keep the corner nearest the window edge in place so the view does not jump
        const right = this._x + this._size / 2 > window.innerWidth / 2;
        const bottom = this._y + this._size / 2 > window.innerHeight / 2;
        const delta = on ? SIZE - DOT : DOT - SIZE;
        this._minimised = on;
        this._root.classList.toggle('minimised', on);
        this._moveTo(this._x + (right ? delta : 0), this._y + (bottom ? delta : 0));
    }

    // hidden until the next show(); minimised state is not kept
    _dismiss() {
        this.hide();
        if (this._minimised) this._setMinimised(false);
    }

    _down(e) {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        const root = this._root;
        const startX = e.clientX, startY = e.clientY, ox = this._x, oy = this._y;
        let moved = false;
        try { root.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }

        const move = ev => {
            if (ev.pointerId !== e.pointerId) return;
            const dx = ev.clientX - startX, dy = ev.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
            moved = true;
            root.classList.add('dragging');
            // free movement while dragging (inside the window); the toolbar is avoided on drop
            const s = this._size;
            this._x = Math.min(Math.max(ox + dx, 0), window.innerWidth - s);
            this._y = Math.min(Math.max(oy + dy, 0), window.innerHeight - s);
            root.style.transform = `translate(${this._x}px, ${this._y}px)`;
        };
        const up = ev => {
            if (ev.pointerId !== e.pointerId) return;
            this._endDrag();
            if (moved) this._moveTo(this._x, this._y);
            else if (this._minimised && ev.type === 'pointerup') this._setMinimised(false);
        };
        this._endDrag = () => {
            root.removeEventListener('pointermove', move);
            root.removeEventListener('pointerup', up);
            root.removeEventListener('pointercancel', up);
            root.classList.remove('dragging');
            this._endDrag = null;
        };
        root.addEventListener('pointermove', move);
        root.addEventListener('pointerup', up);
        root.addEventListener('pointercancel', up);
    }
}
