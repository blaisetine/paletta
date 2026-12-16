import { describe, it, expect, afterEach } from 'vitest';
import { track } from '../js/analytics.js';

describe('usage counts', () => {
  afterEach(() => { delete globalThis.goatcounter; });

  it('counts an event by its name and title', () => {
    const sent = [];
    globalThis.goatcounter = { count: (v) => sent.push(v), filter: () => false };
    track('painting-new', 'New painting');
    track('help');
    expect(sent).toEqual([{ path: 'painting-new', title: 'New painting', event: true }, { path: 'help', title: 'help', event: true }]);
  });

  it('does nothing without GoatCounter (blocked, offline, not loaded yet), and nothing where it would not count', () => {
    expect(() => track('painting-new')).not.toThrow();
    globalThis.goatcounter = {};
    expect(() => track('painting-new')).not.toThrow();
    const sent = [];
    globalThis.goatcounter = { count: (v) => sent.push(v), filter: () => 'localhost' };
    track('painting-new');
    expect(sent).toEqual([]);
  });
});
