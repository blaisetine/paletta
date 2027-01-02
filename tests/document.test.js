import { describe, it, expect } from 'vitest';
import { PaintDocument } from '../js/document.js';

const L = (id) => ({ ID: id });
const SMOOTH = { surface: 'smooth', texture: 0 };

describe('PaintDocument', () => {
  it('emits an event for every mutation, in order', () => {
    const doc = new PaintDocument(), seen = [];
    for (const t of ['reset', 'layers', 'active', 'layer']) doc.on(t, (e) => seen.push(e.type + (e.what ? ':' + e.what : '')));
    doc.reset(10, 20, 0xff000000, SMOOTH);
    const a = L(0), b = L(1);
    doc.insertLayer(0, a); doc.insertLayer(1, b);
    doc.setActiveLayer(b); doc.setActiveLayer(b);           // second call is a no-op
    doc.moveLayer(1, 0);
    doc.layerChanged(a, 'opacity');
    expect(seen).toEqual(['reset', 'layers', 'layers', 'active', 'layers', 'layer:opacity']);
    expect(doc.layers).toEqual([b, a]);
    expect(doc.activeIndex).toBe(0);
  });

  it('removing the active layer selects the one below it (or the new bottom)', () => {
    const doc = new PaintDocument();
    doc.reset(1, 1, 0, SMOOTH);
    const [a, b, c] = [L(0), L(1), L(2)];
    doc.insertLayer(0, a); doc.insertLayer(1, b); doc.insertLayer(2, c);
    doc.setActiveLayer(b);
    doc.removeLayer(1);
    expect(doc.activeLayer).toBe(a);
    doc.removeLayer(0);
    expect(doc.activeLayer).toBe(c);
    doc.removeLayer(0);
    expect(doc.activeLayer).toBe(null);
    expect(doc.activeIndex).toBe(-1);
  });

  it('removing a non-active layer keeps the selection', () => {
    const doc = new PaintDocument();
    doc.reset(1, 1, 0, SMOOTH);
    const [a, b] = [L(0), L(1)];
    doc.insertLayer(0, a); doc.insertLayer(1, b);
    doc.setActiveLayer(a);
    doc.removeLayer(1);
    expect(doc.activeLayer).toBe(a);
  });

  it('unsubscribe stops delivery', () => {
    const doc = new PaintDocument(); let n = 0;
    const off = doc.on('reset', () => n++);
    doc.reset(1, 1, 0, SMOOTH); off(); doc.reset(1, 1, 0, SMOOTH);
    expect(n).toBe(1);
  });
});
