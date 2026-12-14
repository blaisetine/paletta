import { describe, it, expect } from 'vitest';
import {
    AVATARS, isAvatar, cleanAvatar, initials, avatarSvg, NO_AVATAR_SVG, renderAvatar,
} from '../js/collab/avatars.js';

const ANIMALS = ['cat', 'duck', 'frog', 'panda', 'rabbit', 'fox', 'penguin'];

// Enough of a span for renderAvatar: dataset, classList, style, innerHTML/textContent.
function fakeSpan() {
    const classes = new Set(['collab-avatar']);
    const props = {};
    const el = {
        dataset: {}, title: '', writes: 0,
        classList: {
            toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
        },
        style: { background: '', setProperty(k, v) { props[k] = v; }, getPropertyValue: (k) => props[k] || '' },
        set textContent(t) { this.innerHTML = t; },
        get textContent() { return this.innerHTML; },
    };
    let html = '';
    Object.defineProperty(el, 'innerHTML', {
        get: () => html,
        set(v) { html = v; el.writes++; },
    });
    return el;
}

describe('avatars', () => {
    it('lists no animal first, then the seven animals, each labelled', () => {
        expect(AVATARS.map((a) => a.id)).toEqual(['', ...ANIMALS]);
        expect(AVATARS[0].label).toBe('No animal');
        for (const a of AVATARS) expect(a.label).toMatch(/^[A-Z][a-z]+( [a-z]+)?$/);
    });

    it('accepts only ids of the list', () => {
        for (const id of ['', ...ANIMALS]) expect(isAvatar(id)).toBe(true);
        for (const id of ['dog', 'Cat', ' cat', 'toString', '__proto__', null, undefined, 3, {}]) {
            expect(isAvatar(id)).toBe(false);
            expect(cleanAvatar(id)).toBe('');
        }
        expect(cleanAvatar('fox')).toBe('fox');
    });

    it('makes up to two initials', () => {
        expect(initials('Ana')).toBe('A');
        expect(initials('Ana Lee')).toBe('AL');
        expect(initials('  ana   lee  smith ')).toBe('AL');
        expect(initials('élodie')).toBe('É');
        expect(initials('😀 Bo')).toBe('😀B');
        expect(initials('')).toBe('');
        expect(initials(null)).toBe('');
    });

    it('draws seven distinct, self-contained SVG faces', () => {
        const all = [...ANIMALS.map(avatarSvg), NO_AVATAR_SVG];
        expect(new Set(all).size).toBe(all.length);
        for (const s of all) {
            expect(s.startsWith('<svg viewBox="0 0 64 64"')).toBe(true);
            expect(s.endsWith('</svg>')).toBe(true);
            expect(s.match(/<svg/g)).toHaveLength(1);
            expect(s).not.toMatch(/http|href|url\(|script|\bon\w+=|<text|\bid=|style=/i);
            // every element is self-closed, except the root
            const open = s.match(/<(\w+)[^>]*[^/]>/g).map((t) => t.match(/<(\w+)/)[1]);
            expect(open).toEqual(['svg']);
        }
        expect(NO_AVATAR_SVG).toContain('currentColor');
        expect(avatarSvg('')).toBe('');
        expect(avatarSvg('dog')).toBe('');
        expect(avatarSvg('toString')).toBe('');
    });

    it('renders the animal with a colour ring, or the initials on a colour disc', () => {
        const el = fakeSpan();
        renderAvatar(el, { name: 'Ana Lee', color: '#e0703a', avatar: 'fox' });
        expect(el.innerHTML).toBe(avatarSvg('fox'));
        expect(el.classList.contains('has-animal')).toBe(true);
        expect(el.style.getPropertyValue('--avatar-color')).toBe('#e0703a');
        expect(el.style.background).toBe('');
        expect(el.title).toBe('Ana Lee');
        expect(el.dataset.avatar).toBe('fox');
        expect(el.classList.contains('is-away')).toBe(false);

        renderAvatar(el, { name: 'Ana Lee', color: '#3a8de0', avatar: '' }, { away: true });
        expect(el.textContent).toBe('AL');
        expect(el.classList.contains('has-animal')).toBe(false);
        expect(el.style.background).toBe('#3a8de0');
        expect(el.dataset.avatar).toBe('');
        expect(el.classList.contains('is-away')).toBe(true);

        // unknown ids fall back to the initials
        renderAvatar(el, { name: 'Sam', color: '#3a8de0', avatar: 'dog' });
        expect(el.textContent).toBe('S');
        expect(el.dataset.avatar).toBe('');
    });

    it('is idempotent and does not rewrite unchanged content', () => {
        const el = fakeSpan();
        const p = { name: 'Sam', color: '#3a8de0', avatar: 'panda' };
        renderAvatar(el, p);
        const html = el.innerHTML, writes = el.writes;
        renderAvatar(el, p);
        renderAvatar(el, p, { away: false });
        expect(el.innerHTML).toBe(html);
        expect(el.writes).toBe(writes);
        renderAvatar(el, null);
        expect(el.textContent).toBe('');
        expect(el.style.background).toBe('#808080');
    });
});
