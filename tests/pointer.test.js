// Collaborative painting S7: pointer packets, throttling, and the Point tool's input interception.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PointerChannel, PointMode, encodePointer, decodePointer } from '../js/collab/pointer.js';

function fakePeer() {
  const peer = { sent: [], onlive: null, sendLive(buf) { this.sent.push(buf); } };
  return peer;
}

const kinds = (peer) => peer.sent.map((b) => decodePointer(b).kind);

describe('pointer packets', () => {
  it('round-trips dot, ring and clear', () => {
    const dot = decodePointer(encodePointer('dot', 7, 12.5, 300.25, 0));
    expect(dot).toEqual({ kind: 'dot', seq: 7, x: 12.5, y: 300.25, size: 0 });
    const ring = decodePointer(encodePointer('ring', 65535, -4, 1e4, 37.4));
    expect(ring).toEqual({ kind: 'ring', seq: 65535, x: -4, y: 1e4, size: 37 });
    expect(decodePointer(encodePointer('clear', 3))).toEqual({ kind: 'clear', seq: 3, x: 0, y: 0, size: 0 });
    expect(encodePointer('dot', 1, 0, 0, 0).byteLength).toBe(13);
    expect(encodePointer('clear', 1).byteLength).toBe(3);
  });

  it('clamps size and accepts typed-array views', () => {
    const buf = encodePointer('ring', 1, 1, 2, 1e9);
    expect(decodePointer(buf).size).toBe(65535);
    const padded = new Uint8Array(20);
    padded.set(new Uint8Array(buf), 4);
    expect(decodePointer(padded.subarray(4, 17))).toMatchObject({ kind: 'ring', x: 1, y: 2 });
  });

  it('rejects malformed packets', () => {
    expect(decodePointer(new ArrayBuffer(0))).toBeNull();
    expect(decodePointer(new ArrayBuffer(12))).toBeNull();                  // kind 0
    const bad = new Uint8Array(13); bad[0] = 9;
    expect(decodePointer(bad.buffer)).toBeNull();                           // unknown kind
    const short = new Uint8Array(encodePointer('dot', 1, 1, 1, 0)).slice(0, 12);
    expect(decodePointer(short.buffer)).toBeNull();                         // truncated dot
    const long = new Uint8Array(5); long[0] = 3;
    expect(decodePointer(long.buffer)).toBeNull();                          // clear with a tail
    const nan = encodePointer('dot', 1, 0, 0, 0); new DataView(nan).setFloat32(3, NaN, true);
    expect(decodePointer(nan)).toBeNull();
    expect(decodePointer('dot')).toBeNull();
    expect(decodePointer(null)).toBeNull();
  });
});

describe('PointerChannel', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it('throttles dots and rings to 30 Hz, sending the latest position', () => {
    const peer = fakePeer();
    const ch = new PointerChannel(peer);
    ch.sendDot(1, 1);                       // first: immediate
    ch.sendDot(2, 2);
    ch.sendDot(3, 3);
    expect(peer.sent.length).toBe(1);
    vi.advanceTimersByTime(34);
    expect(peer.sent.length).toBe(2);
    expect(decodePointer(peer.sent[1])).toMatchObject({ kind: 'dot', x: 3, y: 3 });
    // a 1 kHz stream for one second stays within 30 packets (+1 for the leading edge)
    peer.sent.length = 0;
    for (let i = 0; i < 1000; i++) { ch.sendRing(i, i, 5); vi.advanceTimersByTime(1); }
    vi.advanceTimersByTime(100);
    expect(peer.sent.length).toBeLessThanOrEqual(31);
    expect(peer.sent.length).toBeGreaterThanOrEqual(28);
    expect(decodePointer(peer.sent.at(-1))).toMatchObject({ kind: 'ring', x: 999, size: 5 });
    ch.destroy();
  });

  it('sends clear at once, drops the pending dot, and repeats the clear', () => {
    const peer = fakePeer();
    const ch = new PointerChannel(peer);
    ch.sendDot(1, 1);
    ch.sendDot(2, 2);                       // pending
    ch.sendClear();
    expect(kinds(peer)).toEqual(['dot', 'clear']);
    vi.advanceTimersByTime(200);
    expect(kinds(peer)).toEqual(['dot', 'clear', 'clear']);
    expect(peer.sent[2]).toBe(peer.sent[1]);  // the same packet, same seq
    // a new dot cancels a pending repeat
    peer.sent.length = 0;
    ch.sendClear();
    vi.advanceTimersByTime(50);
    ch.sendDot(5, 5);
    vi.advanceTimersByTime(500);
    expect(kinds(peer)).toEqual(['clear', 'dot']);
    ch.destroy();
    expect(peer.onlive).toBeNull();
  });

  it('decodes into onremote and drops stale, duplicate and malformed packets', () => {
    const peer = fakePeer();
    const ch = new PointerChannel(peer);
    const got = [];
    ch.onremote = (m) => got.push(m);
    peer.onlive(encodePointer('dot', 10, 4, 5, 0));
    peer.onlive(encodePointer('clear', 12));
    peer.onlive(encodePointer('dot', 11, 6, 7, 0));        // arrived after the clear: stale
    peer.onlive(encodePointer('clear', 12));               // the repeat
    peer.onlive(new ArrayBuffer(7));                       // malformed
    peer.onlive(encodePointer('ring', 13, 8, 9, 20));
    expect(got).toEqual([
      { kind: 'dot', x: 4, y: 5, size: 0 },
      { kind: 'clear', x: 0, y: 0, size: 0 },
      { kind: 'ring', x: 8, y: 9, size: 20 },
    ]);
    // seq wraps around
    peer.onlive(encodePointer('dot', 65535, 1, 1, 0));
    expect(got.length).toBe(3);                             // 65535 is "before" 13
    vi.advanceTimersByTime(2500);                           // a silence: the sender may have restarted
    peer.onlive(encodePointer('dot', 65535, 1, 1, 0));
    peer.onlive(encodePointer('dot', 0, 2, 2, 0));
    expect(got.slice(3).map((m) => m.x)).toEqual([1, 2]);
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
});
