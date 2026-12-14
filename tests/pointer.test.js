// Collaborative painting: pointer packets (with the canvas shown), throttling, per-sender ordering,
// isolation by canvas, and the Point tool's input interception (forced on a read-only canvas).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PointerHub, PointMode, encodePointer, decodePointer } from '../js/collab/pointer.js';

function fakeRoom() {
  return { sent: [], sendAll(buf) { this.sent.push(buf); } };
}

const kinds = (room) => room.sent.map((b) => decodePointer(b).kind);

describe('pointer packets', () => {
  it('round-trips dot, ring and clear with the canvas byte', () => {
    const dot = decodePointer(encodePointer('dot', 7, 2, 12.5, 300.25, 0));
    expect(dot).toEqual({ kind: 'dot', seq: 7, cv: 2, x: 12.5, y: 300.25, size: 0 });
    const ring = decodePointer(encodePointer('ring', 65535, 0, -4, 1e4, 37.4));
    expect(ring).toEqual({ kind: 'ring', seq: 65535, cv: 0, x: -4, y: 1e4, size: 37 });
    expect(decodePointer(encodePointer('clear', 3, 5))).toEqual({ kind: 'clear', seq: 3, cv: 5, x: 0, y: 0, size: 0 });
    expect(encodePointer('dot', 1, 0, 0, 0, 0).byteLength).toBe(14);
    expect(encodePointer('clear', 1, 0).byteLength).toBe(4);
  });

  it('clamps size and accepts typed-array views', () => {
    const buf = encodePointer('ring', 1, 0, 1, 2, 1e9);
    expect(decodePointer(buf).size).toBe(65535);
    const padded = new Uint8Array(20);
    padded.set(new Uint8Array(buf), 4);
    expect(decodePointer(padded.subarray(4, 18))).toMatchObject({ kind: 'ring', x: 1, y: 2 });
  });

  it('rejects malformed packets', () => {
    expect(decodePointer(new ArrayBuffer(0))).toBeNull();
    expect(decodePointer(new ArrayBuffer(14))).toBeNull();                  // kind 0
    const bad = new Uint8Array(14); bad[0] = 9;
    expect(decodePointer(bad.buffer)).toBeNull();                           // unknown kind
    const short = new Uint8Array(encodePointer('dot', 1, 0, 1, 1, 0)).slice(0, 13);
    expect(decodePointer(short.buffer)).toBeNull();                         // truncated dot
    const long = new Uint8Array(6); long[0] = 3;
    expect(decodePointer(long.buffer)).toBeNull();                          // clear with a tail
    const nan = encodePointer('dot', 1, 0, 0, 0, 0); new DataView(nan).setFloat32(4, NaN, true);
    expect(decodePointer(nan)).toBeNull();
    expect(decodePointer('dot')).toBeNull();
    expect(decodePointer(null)).toBeNull();
  });
});

describe('PointerHub', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it('throttles dots and rings to 30 Hz, sending the latest position, tagged with my canvas', () => {
    const room = fakeRoom();
    const hub = new PointerHub((b) => room.sendAll(b));
    hub.sendDot(1, 1);                      // no canvas shown: nothing is sent
    expect(room.sent.length).toBe(0);
    hub.setCanvas(3);
    hub.sendDot(1, 1);                      // first: immediate
    hub.sendDot(2, 2);
    hub.sendDot(3, 3);
    expect(room.sent.length).toBe(1);
    vi.advanceTimersByTime(34);
    expect(room.sent.length).toBe(2);
    expect(decodePointer(room.sent[1])).toMatchObject({ kind: 'dot', cv: 3, x: 3, y: 3 });
    room.sent.length = 0;
    for (let i = 0; i < 1000; i++) { hub.sendRing(i, i, 5); vi.advanceTimersByTime(1); }
    vi.advanceTimersByTime(100);
    expect(room.sent.length).toBeLessThanOrEqual(31);
    expect(room.sent.length).toBeGreaterThanOrEqual(28);
    expect(decodePointer(room.sent.at(-1))).toMatchObject({ kind: 'ring', x: 999, size: 5 });
    hub.destroy();
  });

  it('sends clear at once, drops the pending dot, repeats the clear, and clears when leaving a canvas', () => {
    const room = fakeRoom();
    const hub = new PointerHub((b) => room.sendAll(b));
    hub.setCanvas(0);
    hub.sendDot(1, 1);
    hub.sendDot(2, 2);                      // pending
    hub.sendClear();
    expect(kinds(room)).toEqual(['dot', 'clear']);
    vi.advanceTimersByTime(200);
    expect(kinds(room)).toEqual(['dot', 'clear', 'clear']);
    expect(room.sent[2]).toBe(room.sent[1]);
    room.sent.length = 0;
    hub.sendDot(5, 5);
    hub.setCanvas(1);                       // moving to another canvas clears my dot on the old one
    expect(room.sent.map(decodePointer).map((m) => [m.kind, m.cv])).toEqual([['dot', 0], ['clear', 0]]);
    hub.destroy();
  });

  it('reports only packets for the canvas I show, per sender, dropping stale ones', () => {
    const hub = new PointerHub(() => {});
    const got = [];
    hub.onremote = (m) => got.push(m);
    hub.setCanvas(0);
    hub.receive('g1', encodePointer('dot', 10, 0, 4, 5, 0));
    hub.receive('g2', encodePointer('dot', 3, 1, 9, 9, 0));            // another canvas: not shown
    hub.receive('g1', encodePointer('clear', 12, 0));
    hub.receive('g1', encodePointer('dot', 11, 0, 6, 7, 0));           // arrived after the clear: stale
    hub.receive('g2', encodePointer('dot', 4, 0, 1, 2, 0));            // g2's own sequence
    hub.receive('g1', new ArrayBuffer(7));
    expect(got).toEqual([
      { pid: 'g1', kind: 'dot', x: 4, y: 5, size: 0 },
      { pid: 'g1', kind: 'clear', x: 0, y: 0, size: 0 },
      { pid: 'g2', kind: 'dot', x: 1, y: 2, size: 0 },
    ]);
    got.length = 0;
    hub.receive('g2', encodePointer('dot', 5, 1, 1, 2, 0));            // g2 moved to canvas 1: cleared here
    expect(got).toEqual([{ pid: 'g2', kind: 'clear', x: 0, y: 0, size: 0 }]);
    // seq wraps around; a silence resets
    got.length = 0;
    hub.receive('g1', encodePointer('dot', 65535, 0, 1, 1, 0));
    expect(got.length).toBe(0);                                         // 65535 is "before" 12
    vi.advanceTimersByTime(2500);
    hub.receive('g1', encodePointer('dot', 65535, 0, 1, 1, 0));
    hub.receive('g1', encodePointer('dot', 0, 0, 2, 2, 0));
    expect(got.map((m) => m.x)).toEqual([1, 2]);
  });
});

describe('PointMode', () => {
  let savedWindow;
  beforeEach(() => {
    vi.useFakeTimers();
    savedWindow = globalThis.window;
    globalThis.window = new EventTarget();
  });
  afterEach(() => {
    globalThis.window = savedWindow;
    vi.useRealTimers();
  });

  function setup() {
    const node = (name) => ({ name, nodeType: 1, style: {}, contains(t) { return t === this; } });
    const canvas = node('canvas'), stage = node('stage'), toolbar = node('toolbar');
    const device = {
      canvas, stage, canvasWidth: 100, canvasHeight: 80, paintTool: 0, brushWidth: 12,
      toCanvasCoords: (x, y) => ({ x: x / 2, y: y / 2 }),
    };
    const calls = [];
    const ch = {
      sendDot: (x, y) => calls.push(['dot', x, y]),
      sendRing: (x, y, s) => calls.push(['ring', x, y, s]),
      sendClear: () => calls.push(['clear']),
    };
    return { device, ch, calls, canvas, stage, toolbar };
  }

  function fire(type, target, props) {
    const e = new Event(type, { cancelable: true });
    Object.defineProperty(e, 'target', { value: target });
    Object.assign(e, { pointerId: 1, pointerType: 'touch', pageX: 0, pageY: 0, buttons: 1 }, props);
    e.stopped = false;
    e.stopPropagation = () => { e.stopped = true; };
    window.dispatchEvent(e);
    return e;
  }

  it('blocks presses on the painting and sends dots, then clear', () => {
    const { device, ch, calls, canvas, stage } = setup();
    const pm = new PointMode(device, ch);
    pm.enabled = true;
    const down = fire('pointerdown', canvas, { pageX: 20, pageY: 40 });
    expect(down.stopped && down.defaultPrevented).toBe(true);
    const move = fire('pointermove', stage, { pageX: 30, pageY: 50 });   // still the same press
    expect(move.stopped).toBe(true);
    vi.advanceTimersByTime(1000);                                        // heartbeat while held
    const up = fire('pointerup', canvas, { pageX: 30, pageY: 50, buttons: 0 });
    expect(up.stopped).toBe(true);
    expect(calls).toEqual([['dot', 10, 20], ['dot', 15, 25], ['dot', 15, 25], ['clear']]);
    pm.destroy();
  });

  it('leaves the toolbar and a disabled tool alone', () => {
    const { device, ch, calls, canvas, toolbar } = setup();
    const pm = new PointMode(device, ch);
    pm.enabled = true;
    expect(fire('pointerdown', toolbar).stopped).toBe(false);
    pm.enabled = false;
    expect(fire('pointerdown', canvas, { pointerId: 2 }).stopped).toBe(false);
    expect(calls).toEqual([]);
    pm.destroy();
  });

  it('sends a hover ring for a mouse, without intercepting, even when off', () => {
    const { device, ch, calls, canvas, toolbar } = setup();
    const pm = new PointMode(device, ch);
    const e = fire('pointermove', canvas, { pointerType: 'mouse', buttons: 0, pageX: 40, pageY: 60 });
    expect(e.stopped || e.defaultPrevented).toBe(false);
    fire('pointermove', toolbar, { pointerType: 'mouse', buttons: 0 });     // left the painting
    fire('pointermove', toolbar, { pointerType: 'mouse', buttons: 0 });
    fire('pointermove', canvas, { pointerType: 'touch', buttons: 0, pageX: 40, pageY: 60 });
    expect(calls).toEqual([['ring', 20, 30, 12], ['clear']]);
    pm.destroy();
    calls.length = 0;
    fire('pointermove', canvas, { pointerType: 'mouse', buttons: 0, pageX: 40, pageY: 60 });
    expect(calls).toEqual([]);
  });

  it('turning off mid-press clears, and the rest of the press stays blocked', () => {
    const { device, ch, calls, canvas } = setup();
    const pm = new PointMode(device, ch);
    pm.enabled = true;
    fire('pointerdown', canvas, { pageX: 2, pageY: 2 });
    pm.enabled = false;
    expect(fire('pointermove', canvas, { pageX: 4, pageY: 4 }).stopped).toBe(true);
    expect(fire('pointerup', canvas, { buttons: 0 }).stopped).toBe(true);
    expect(calls).toEqual([['dot', 1, 1], ['clear']]);
    pm.destroy();
  });
  it('forced (a read-only canvas) keeps Point on; the user\'s setting returns afterwards', () => {
    const { device, ch, canvas } = setup();
    const pm = new PointMode(device, ch);
    pm.forced = true;
    pm.enabled = false;
    expect(pm.enabled).toBe(true);
    expect(fire('pointerdown', canvas, { pointerId: 7 }).stopped).toBe(true);
    fire('pointerup', canvas, { pointerId: 7, buttons: 0 });
    pm.forced = false;
    expect(pm.enabled).toBe(false);
    expect(fire('pointerdown', canvas, { pointerId: 8 }).stopped).toBe(false);
    pm.destroy();
  });
});
