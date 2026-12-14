/* Copyright 2014, Blaise Tine. */

// Participant avatars: a flat animal face in a circle, or the initials of the name. The faces are
// inline SVG (viewBox 0 0 64 64, no ids, no external references), so they scale cleanly, add no
// image files and pass the page's security policy. The crossed-out circle only appears in the picker.

export const AVATARS = [
    { id: '', label: 'No animal' },
    { id: 'cat', label: 'Cat' },
    { id: 'duck', label: 'Duck' },
    { id: 'frog', label: 'Frog' },
    { id: 'panda', label: 'Panda' },
    { id: 'rabbit', label: 'Rabbit' },
    { id: 'fox', label: 'Fox' },
    { id: 'penguin', label: 'Penguin' },
];

/** True for an id of the fixed list; '' (no animal) is a valid choice. */
export function isAvatar(id) {
    return typeof id === 'string' && AVATARS.some((a) => a.id === id);
}

/** `id` when it is in the list, else '' (no animal): for ids that come from storage or the network. */
export function cleanAvatar(id) {
    return isAvatar(id) ? id : '';
}

/** Up to two initials: "Ana" → "A", "Ana Lee" → "AL". */
export function initials(name) {
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    return words.slice(0, 2).map((w) => Array.from(w)[0].toUpperCase()).join('');
}

const INK = '#2d2a32';
const CHEEK = '#ff9db0';

const svg = (body) => `<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false">${body}</svg>`;
const disc = (fill) => `<circle cx="32" cy="32" r="32" fill="${fill}"/>`;
// a dark eye with a small highlight, which keeps the faces lively at 44 px
const eye = (x, y, r = 3.8) =>
    `<circle cx="${x}" cy="${y}" r="${r}" fill="${INK}"/>` +
    `<circle cx="${x + r * 0.38}" cy="${y - r * 0.38}" r="${(r * 0.36).toFixed(2)}" fill="#ffffff"/>`;
const cheeks = (y, dx = 15, r = 3.2) =>
    `<circle cx="${32 - dx}" cy="${y}" r="${r}" fill="${CHEEK}" opacity="0.7"/>` +
    `<circle cx="${32 + dx}" cy="${y}" r="${r}" fill="${CHEEK}" opacity="0.7"/>`;

const FACES = {
    cat: svg(
        disc('#e9e3f7') +
        '<path d="M11 32 L14 8 L31 19 Z M53 32 L50 8 L33 19 Z" fill="#a3abb8" stroke="#a3abb8" stroke-width="4" stroke-linejoin="round"/>' +
        '<path d="M16 22 L17.5 13 L25 18 Z M48 22 L46.5 13 L39 18 Z" fill="#f4b3c2" stroke="#f4b3c2" stroke-width="2" stroke-linejoin="round"/>' +
        '<ellipse cx="32" cy="38" rx="23" ry="19" fill="#a3abb8"/>' +
        '<path d="M32 20 V26 M26 21 L27.2 26 M38 21 L36.8 26" stroke="#7d8696" stroke-width="2.6" stroke-linecap="round"/>' +
        '<ellipse cx="32" cy="45" rx="9" ry="6.5" fill="#eef0f4"/>' +
        eye(23.5, 36) + eye(40.5, 36) +
        '<path d="M29.5 41.5 H34.5 L32 44.5 Z" fill="#f08aa2" stroke="#f08aa2" stroke-width="1.5" stroke-linejoin="round"/>' +
        '<path d="M32 44.5 Q30 48 27.5 46.5 M32 44.5 Q34 48 36.5 46.5" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-linecap="round"/>' +
        '<path d="M14 42 L4 40 M14 46 L5 48 M50 42 L60 40 M50 46 L59 48" stroke="#7d8696" stroke-width="1.4" stroke-linecap="round"/>'
    ),
    duck: svg(
        disc('#d6eafb') +
        '<path d="M31 14 Q27 5 21 8 Q27 9 28 14 Z M33 14 Q36 4 42 6 Q36 9 35 14 Z" fill="#ffc61a"/>' +
        '<circle cx="32" cy="35" r="22" fill="#ffd43b"/>' +
        eye(23.5, 31) + eye(40.5, 31) +
        cheeks(39, 16) +
        '<ellipse cx="32" cy="44" rx="12.5" ry="6.5" fill="#ff8c1a"/>' +
        '<path d="M20.5 43.5 Q32 47.5 43.5 43.5" fill="none" stroke="#d96a0c" stroke-width="1.8" stroke-linecap="round"/>' +
        '<circle cx="28.5" cy="40.5" r="1" fill="#d96a0c"/><circle cx="35.5" cy="40.5" r="1" fill="#d96a0c"/>'
    ),
    frog: svg(
        disc('#fbf0c6') +
        '<circle cx="19.5" cy="23" r="10" fill="#76c254"/><circle cx="44.5" cy="23" r="10" fill="#76c254"/>' +
        '<ellipse cx="32" cy="39" rx="25" ry="17" fill="#76c254"/>' +
        '<circle cx="19.5" cy="23" r="6.8" fill="#ffffff"/><circle cx="44.5" cy="23" r="6.8" fill="#ffffff"/>' +
        eye(20.5, 24, 4) + eye(43.5, 24, 4) +
        '<path d="M17 39 Q32 51 47 39" fill="none" stroke="#3d7f29" stroke-width="3" stroke-linecap="round"/>' +
        '<circle cx="29" cy="34" r="1.1" fill="#3d7f29"/><circle cx="35" cy="34" r="1.1" fill="#3d7f29"/>' +
        cheeks(42, 19)
    ),
    panda: svg(
        disc('#d8efd1') +
        '<circle cx="14.5" cy="18" r="8.5" fill="' + INK + '"/><circle cx="49.5" cy="18" r="8.5" fill="' + INK + '"/>' +
        '<ellipse cx="32" cy="37" rx="24" ry="20.5" fill="#ffffff"/>' +
        '<ellipse cx="22.5" cy="36" rx="6" ry="8.5" transform="rotate(35 22.5 36)" fill="' + INK + '"/>' +
        '<ellipse cx="41.5" cy="36" rx="6" ry="8.5" transform="rotate(-35 41.5 36)" fill="' + INK + '"/>' +
        '<circle cx="23.5" cy="34.5" r="2.6" fill="#ffffff"/><circle cx="40.5" cy="34.5" r="2.6" fill="#ffffff"/>' +
        '<circle cx="24" cy="34.5" r="1.4" fill="' + INK + '"/><circle cx="40" cy="34.5" r="1.4" fill="' + INK + '"/>' +
        '<ellipse cx="32" cy="44" rx="4" ry="2.8" fill="' + INK + '"/>' +
        '<path d="M32 46.5 V48.5 M32 48.5 Q30 50.5 28 49.5 M32 48.5 Q34 50.5 36 49.5" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-linecap="round"/>' +
        cheeks(46, 16, 3)
    ),
    rabbit: svg(
        disc('#fcd5e0') +
        '<ellipse cx="23" cy="17" rx="6.5" ry="15" transform="rotate(-10 23 17)" fill="#fbf9f7"/>' +
        '<ellipse cx="41" cy="17" rx="6.5" ry="15" transform="rotate(10 41 17)" fill="#fbf9f7"/>' +
        '<ellipse cx="23" cy="18" rx="3.2" ry="11" transform="rotate(-10 23 18)" fill="#f7a8bb"/>' +
        '<ellipse cx="41" cy="18" rx="3.2" ry="11" transform="rotate(10 41 18)" fill="#f7a8bb"/>' +
        '<ellipse cx="32" cy="42" rx="21.5" ry="18.5" fill="#fbf9f7"/>' +
        eye(24, 40) + eye(40, 40) +
        cheeks(47, 14, 3) +
        '<path d="M29.5 45 H34.5 L32 47.5 Z" fill="#f08aa2" stroke="#f08aa2" stroke-width="1.5" stroke-linejoin="round"/>' +
        '<path d="M32 47.5 Q30 51 27.5 49.5 M32 47.5 Q34 51 36.5 49.5" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-linecap="round"/>'
    ),
    fox: svg(
        disc('#d3efea') +
        '<path d="M8 33 L13 6 L30 18 Z M56 33 L51 6 L34 18 Z" fill="#f28a35" stroke="#f28a35" stroke-width="4" stroke-linejoin="round"/>' +
        '<path d="M13.5 22 L15.5 11 L24 17 Z M50.5 22 L48.5 11 L40 17 Z" fill="#5b3a2c" stroke="#5b3a2c" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M6 32 Q8 18 32 18 Q56 18 58 32 Q56 44 32 56 Q8 44 6 32 Z" fill="#f28a35"/>' +
        '<path d="M6.5 33 Q20 34 32 46 Q44 34 57.5 33 Q54 45 32 56 Q10 45 6.5 33 Z" fill="#fff6ec"/>' +
        eye(22.5, 31.5) + eye(41.5, 31.5) +
        '<ellipse cx="32" cy="50" rx="4" ry="3" fill="' + INK + '"/>'
    ),
    penguin: svg(
        disc('#fde5d1') +
        '<circle cx="32" cy="34" r="24" fill="#33405a"/>' +
        '<path d="M32 26 Q26 19 19 22 Q11 26 13 37 Q16 52 32 54 Q48 52 51 37 Q53 26 45 22 Q38 19 32 26 Z" fill="#ffffff"/>' +
        eye(24, 34) + eye(40, 34) +
        cheeks(42, 13, 3) +
        '<path d="M26.5 40 Q32 37.5 37.5 40 Q34.5 46.5 32 46.5 Q29.5 46.5 26.5 40 Z" fill="#ff9a1f"/>'
    ),
};

/** The crossed-out circle: the picker's "no animal" choice. Drawn in currentColor. */
export const NO_AVATAR_SVG = svg(
    '<circle cx="32" cy="32" r="20" fill="none" stroke="currentColor" stroke-width="5"/>' +
    '<path d="M17.9 46.1 L46.1 17.9" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>'
);

/** The SVG markup of an animal face; '' for no animal or an unknown id. */
export function avatarSvg(id) {
    return (id && Object.prototype.hasOwnProperty.call(FACES, id)) ? FACES[id] : '';
}

/**
 * Fills `el` (a span.collab-avatar) for `person` ({name, color, avatar}): the animal on its light disc
 * with `color` as the ring, else the initials on a `color` disc. Calling it again with the same
 * arguments changes nothing.
 */
export function renderAvatar(el, person, { away = false } = {}) {
    const p = person || {};
    const id = avatarSvg(p.avatar) ? p.avatar : '';
    const color = p.color || '#808080';
    const name = p.name || '';
    const key = id ? 'a:' + id : 't:' + initials(name);
    if (el.dataset.avatarKey !== key) {
        el.dataset.avatarKey = key;
        if (id) el.innerHTML = avatarSvg(id);
        else el.textContent = initials(name);
    }
    el.dataset.avatar = id;
    el.classList.toggle('has-animal', !!id);
    el.classList.toggle('is-away', !!away);
    el.style.setProperty('--avatar-color', color);
    el.style.background = id ? '' : color;
    el.title = name;
}

/**
 * The avatar choice: a radiogroup of 8 round buttons, the crossed-out "no animal" first.
 * Arrow keys move and select, as with native radio buttons; `onChange(id)` runs on user changes only.
 */
export class AvatarPicker {
    constructor(container, { value = '', onChange = null, label = 'Animal' } = {}) {
        this.onChange = onChange;
        this.root = document.createElement('div');
        this.root.className = 'avatar-picker';
        this.group = document.createElement('div');
        this.group.className = 'avatar-picker-group';
        this.group.setAttribute('role', 'radiogroup');
        this.group.setAttribute('aria-label', label);
        this.buttons = AVATARS.map(({ id, label: name }) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'avatar-choice';
            b.setAttribute('role', 'radio');
            b.setAttribute('aria-label', name);
            b.title = name;
            b.dataset.avatar = id;
            b.innerHTML = id ? avatarSvg(id) : NO_AVATAR_SVG;
            b.addEventListener('click', () => this._choose(id, false));
            this.group.appendChild(b);
            return b;
        });
        this.group.addEventListener('keydown', (e) => this._onKey(e));
        this.root.appendChild(this.group);
        container.appendChild(this.root);
        this._value = null;
        this.value = value;
    }

    get value() {
        return this._value;
    }

    set value(id) {
        this._value = cleanAvatar(id);
        for (const b of this.buttons) {
            const on = b.dataset.avatar === this._value;
            b.setAttribute('aria-checked', on ? 'true' : 'false');
            b.tabIndex = on ? 0 : -1;
        }
    }

    _choose(id, focus) {
        const changed = id !== this._value;
        this.value = id;
        if (focus) this.buttons.find((b) => b.dataset.avatar === id).focus();
        if (changed && this.onChange) this.onChange(this._value);
    }

    _onKey(e) {
        const i = this.buttons.indexOf(document.activeElement);
        if (i < 0) return;
        const n = this.buttons.length;
        let j;
        switch (e.key) {
            case 'ArrowRight': case 'ArrowDown': j = (i + 1) % n; break;
            case 'ArrowLeft': case 'ArrowUp': j = (i + n - 1) % n; break;
            case 'Home': j = 0; break;
            case 'End': j = n - 1; break;
            default: return;
        }
        e.preventDefault();
        this._choose(this.buttons[j].dataset.avatar, true);
    }
}
