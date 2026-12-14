// CanvasSession (V2): one owner and several viewers over an in-memory Room, each person a real Device with a
// real layer panel. Messages go through a FIFO queue (JSON round trip, as on the wire) that the tests deliver
// all at once, a few at a time, or up to a chosen message, to make operations concurrent.
//
// The truth is the owner's canonical document: every viewer must end pixel-identical to it, and a recording
// must replay to it.
import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { setupPanel, stroke } from './helpers.js';
import { documentHash, authorOf } from '../js/collab/sync.js';
import { CanvasSession, CanvasRouter } from '../js/collab/canvas.js';
import { ReplayEngine } from '../js/recording/player.js';

const W = 64, H = 48;
const TOOLS = [PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.ERASER, PaintTool.KNIFE];

function prng(seed) {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8); };
}

// ── an in-memory Room ────────────────────────────────────────────────────────

class Net {
  constructor() {
    this.rooms = new Map();
    this.queue = [];
    this.log = [];              // every delivered message: {from, to, msg}
    this.sessions = new Set();
  }

  room(pid) {
    const net = this;
    const room = {
      pid,
      handlers: new Map(),
      send(to, msg) { net.post(pid, to, JSON.parse(JSON.stringify(msg))); },
      sendBinary(to, buffer) { net.post(pid, to, { type: 'canvas-binary', buffer: buffer.slice(0) }); },
      broadcast(msg) { for (const to of net.rooms.keys()) if (to !== pid) room.send(to, msg); },
      on(type, fn) { room.handlers.set(type, fn); },
    };
    this.rooms.set(pid, room);
    return room;
  }

  post(from, to, msg) {
    if (this.rooms.has(to)) this.queue.push({ from, to, msg });
  }

  step() {
    const m = this.queue.shift();
    if (!m) return null;
    this.log.push(m);
    this.rooms.get(m.to).handlers.get(m.msg.type)?.(m.msg, m.from);
    return m;
  }

  /** Delivers messages in order up to and including the first one matching `pred`. */
  deliverUntil(pred) {
    for (let m; (m = this.step());) if (pred(m)) return m;
    throw new Error('no such message');
  }

  /** Delivers everything, including what async work (encodes, loads) sends, until all is quiet. */
  async settle() {
    for (let quiet = 0; quiet < 3;) {
      if (this.queue.length) { while (this.queue.length) this.step(); quiet = 0; continue; }
      const busy = [...this.sessions].flatMap(s => [...s._inflight]);
      if (busy.length) { await Promise.race([Promise.allSettled(busy), new Promise(r => setTimeout(r, 5))]); quiet = 0; continue; }
      await new Promise(r => setTimeout(r, 0));
      quiet++;
    }
  }

  delivered(pred) {
    return this.log.filter(pred);
  }
}

// ── people ───────────────────────────────────────────────────────────────────

function studio() {
  const s = setupPanel(2, W, H);
  s.device.toCanvasCoords = (x, y) => ({ x, y });
  s.device.initPaintTools();
  Object.assign(globalThis.app, { cleanBrushTool: { isDirty() {} }, colorPicker: {} });
  return s;
}

// A person: a device, a room endpoint and their canvas sessions by owner.
function person(net, pid, groundColor) {
  const p = studio();
  p.pid = pid;
  p.room = net.room(pid);
  p.on = {};
  if (groundColor !== undefined) {       // a painting before any session (the owner's starting document)
    p.device.setBrushColor(groundColor);
    p.device.opacity = 100;
    p.doc.setActiveLayer(p.device.layers[0]);
    stroke(p.device, PaintTool.BRUSH, 24, [[0, 10], [W, 30], [10, H]], () => 1);
  }
  p.open = (owner, opts = {}) => {
    const c = new CanvasSession({ owner, room: p.room, device: p.device, ...opts });
    net.sessions.add(c);
    p.on[owner] = c;
    return c;
  };
  return p;
}

const hashOf = (p) => {
  const layers = p.device.layers;
  return documentHash(layers.map(l => ({ ...l, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
};

// Paints on the canvas shown; returns the session's op id for the stroke.
function paint(p, s) {
  const d = p.device;
  if (s.color >= 0) d.setBrushColor(s.color);
  if (s.clean) d.cleanBrush();
  d.setMixing(s.light ? 'light' : 'paint');
  d.opacity = s.opacity || 100;
  p.doc.setActiveLayer(d.layers[(s.layer || 0) % d.layers.length]);
  const pressure = s.ramp ? (i) => Math.min(1, s.p0 + i * 0.07) : () => s.p0 || 1;
  if (s.cancel) {
    d.setPaintTool(s.tool); d.setBrushSize(s.tool, s.size);
    d.beginStroke(s.pts[0][0], s.pts[0][1], pressure(0), 'pen');
    s.pts.slice(1).forEach(([x, y], i) => d.moveStroke(x, y, pressure(i + 1)));
    d.cancelStroke();
  } else {
    stroke(d, s.tool || PaintTool.BRUSH, s.size || 10, s.pts, pressure);
  }
}

const line = (y, color, x0 = 0, layer = 0) => ({ tool: PaintTool.BRUSH, size: 10, color, clean: true, layer,
                                                pts: [[x0, y], [x0 + 50, y + 4]], p0: 1 });

function randomStroke(rnd) {
  const pts = [];
  let x = rnd() % (W + 20) - 10, y = rnd() % (H + 20) - 10;
  for (let i = 0, m = 1 + rnd() % 5; i < m; i++) {
    pts.push([x + (rnd() % 100) / 100, y + (rnd() % 100) / 100]);
    x += rnd() % 21 - 10; y += rnd() % 21 - 10;
  }
  return { tool: TOOLS[rnd() % 4], size: 1 + rnd() % 24, opacity: rnd() % 3 ? 100 : 1 + rnd() % 100,
           color: rnd() % 3 === 0 ? rnd() % 0x1000000 : -1, layer: rnd() % 3 === 0 ? 1 : 0,
           clean: rnd() % 6 === 0, cancel: rnd() % 9 === 0, light: rnd() % 5 === 0, pts, p0: (1 + rnd() % 100) / 100, ramp: rnd() % 2 };
}

const lastId = (p, owner) => {
  const sync = p.on[owner].sync;
  return sync.pending.length ? sync.pending[sync.pending.length - 1].id : sync.log[sync.log.length - 1].op.id;
};

// The host 'h' owns a canvas at `access`; g1 and g2 view it.
async function trio(access = 'rw') {
  const net = new Net();
  const h = person(net, 'h', 0x2080c0), g1 = person(net, 'g1', 0x00ff00), g2 = person(net, 'g2', 0xff00ff);
  const H0 = h.open('h', { access, name: 'Demo' });
  await H0.show();
  g1.open('h'); g2.open('h');
  await net.settle();
  const shown = await Promise.all([g1.on.h.show(), g2.on.h.show(), net.settle()]);
  expect(shown.slice(0, 2)).toEqual([true, true]);
  return { net, h, g1, g2 };
}

const allEqual = (...ps) => ps.every(p => hashOf(p) === hashOf(ps[0]));

// ── convergence ──────────────────────────────────────────────────────────────

describe('three people on one canvas', () => {
  it('converge on random concurrent strokes, numbered by the owner (12 seeded runs)', async () => {
    let redraws = 0;
    for (let run = 0; run < 12; run++) {
      const rnd = prng(500 + run * 13);
      const { net, h, g1, g2 } = await trio();
      expect(hashOf(g1)).toBe(hashOf(h));
      const people = [h, g1, g2];
      for (let k = 0; k < 8; k++) {
        for (const p of people) paint(p, randomStroke(prng(rnd())));
        if (rnd() % 4 === 0) people[rnd() % 3].on.h.undo();
        for (let n = rnd() % (net.queue.length + 1); n > 0; n--) net.step();
      }
      await net.settle();
      expect(allEqual(h, g1, g2), `run ${run}`).toBe(true);
      for (const p of people) expect(p.on.h.sync.clean).toBe(true);
      redraws += g1.on.h.sync.redraws + g2.on.h.sync.redraws;
    }
    expect(redraws).toBeGreaterThan(0);
  });

  it('per-person undo and redo across three people (from under the others), replayed against a recording', async () => {
    const { net, h, g1, g2 } = await trio();
    const ops = [];
    const project = await h.on.h.startRecording((op) => ops.push(op));
    paint(h, line(10, 0xff0000)); await net.settle();
    paint(g1, line(12, 0x0000ff, 4)); await net.settle();
    const b1 = g1.on.h.sync.log[g1.on.h.sync.log.length - 1].op.id;
    paint(g2, line(14, 0xffff00, 8)); await net.settle();
    paint(h, line(30, 0x00ffff)); await net.settle();
    const before = hashOf(h);
    expect(g1.on.h.canUndo).toBe(true);
    g1.on.h.undo(); await net.settle();
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(hashOf(h)).not.toBe(before);
    // the same document without g1's stroke, from the recording
    const ref = studio();
    const engine = new ReplayEngine(ref.device, { header: { duration: 0 }, project: await project,
      ops: ops.filter(o => o.id !== b1 && o.kind !== 'undo').map(op => ({ t: 0, op })) });
    await engine.load(); engine.advance(0);
    expect(hashOf(ref)).toBe(hashOf(h));
    // h's undo removes h's own last stroke, never g1's or g2's
    h.on.h.undo(); await net.settle();
    expect(allEqual(h, g1, g2)).toBe(true);
    const ownIds = h.on.h.sync.log.filter(e => e.undone).map(e => authorOf(e.op.id)).sort();
    expect(ownIds).toEqual(['g1', 'h']);
    g1.on.h.redo(); h.on.h.redo(); await net.settle();
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(hashOf(h)).toBe(before);
  });

  it('a new viewer\'s snapshot comes after a numbered mark: every log is empty', async () => {
    const net = new Net();
    const h = person(net, 'h', 0x2080c0), g1 = person(net, 'g1'), g2 = person(net, 'g2');
    await h.open('h', { access: 'rw' }).show();
    g1.open('h'); g2.open('h');
    await Promise.all([g1.on.h.show(), net.settle()]);
    paint(h, line(10, 0xff0000)); paint(g1, line(20, 0x0000ff)); await net.settle();
    expect(h.on.h.sync.log.length).toBeGreaterThan(0);
    expect(g1.on.h.sync.log.length).toBeGreaterThan(0);
    expect(g1.on.h.canUndo).toBe(true);
    await Promise.all([g2.on.h.show(), net.settle()]);
    for (const p of [h, g1, g2]) expect(p.on.h.sync.log.length).toBe(0);
    expect(g1.on.h.canUndo).toBe(false);
    expect(allEqual(h, g1, g2)).toBe(true);
    const marks = net.delivered(m => m.to === 'g1' && m.msg.type === 'op' && m.msg.op.kind === 'mark');
    const snap = net.delivered(m => m.to === 'g2' && m.msg.type === 'snapshot');
    expect(marks.map(m => m.msg.op.seq)).toEqual([snap[0].msg.seq]);    // g2's arrival (g1's own is in its snapshot)
  });
});

// ── the owner away ───────────────────────────────────────────────────────────

describe('owner away', () => {
  it('viewers keep painting while the owner is hidden; show() is pixel-identical and undo still works', async () => {
    const { net, h, g1, g2 } = await trio();
    paint(h, line(5, 0xff0000)); paint(g1, line(9, 0x0000ff, 3)); await net.settle();
    expect(g1.on.h.canUndo).toBe(true);
    await h.on.h.hide();
    expect(h.on.h.shown).toBe(false);
    expect(h.device.strokeSink).toBe(null);
    await net.settle();
    expect(g1.on.h.canUndo).toBe(false);            // the hide's mark: the owner's log restarts at show()
    g1.on.h.undo();
    const rnd = prng(77);
    for (let k = 0; k < 6; k++) { paint(g1, randomStroke(prng(rnd()))); paint(g2, randomStroke(prng(rnd()))); net.step(); }
    g2.on.h.undo();
    await net.settle();
    expect(allEqual(g1, g2)).toBe(true);
    expect(h.on.h._tail.length).toBeGreaterThan(10);
    const hidden = hashOf(h);
    expect(hidden).not.toBe(hashOf(g1));            // h draws nothing while away
    await h.on.h.show();
    expect(allEqual(h, g1, g2)).toBe(true);
    // undo works again, for the owner and for a viewer's stroke made while the owner was away
    const back = hashOf(h);
    paint(h, line(40, 0x00ffff)); await net.settle();
    expect(hashOf(h)).not.toBe(back);
    h.on.h.undo(); await net.settle();
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(hashOf(h)).toBe(back);
    expect(g1.on.h.canUndo).toBe(true);
    g1.on.h.undo(); await net.settle();
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(hashOf(h)).not.toBe(back);
  });

  it('a viewer joining while the owner is away gets blob + tail and converges', async () => {
    const net = new Net();
    const h = person(net, 'h', 0x2080c0), g1 = person(net, 'g1'), g2 = person(net, 'g2');
    await h.open('h', { access: 'rw' }).show();
    g1.open('h'); g2.open('h');
    await Promise.all([g1.on.h.show(), net.settle()]);
    paint(g1, line(8, 0x0000ff)); await net.settle();
    await h.on.h.hide();
    paint(g1, line(20, 0xff0000)); paint(g1, line(24, 0x00ff00, 6)); await net.settle();
    await Promise.all([g2.on.h.show(), net.settle()]);
    const snap = net.delivered(m => m.to === 'g2' && m.msg.type === 'snapshot');
    expect(snap.length).toBe(1);
    expect(snap[0].msg.tail.filter(op => op.kind === 'stroke').length).toBe(2);
    expect(allEqual(g1, g2)).toBe(true);
    paint(g2, line(30, 0xffff00)); paint(g1, line(32, 0x00ffff, 3)); await net.settle();
    expect(allEqual(g1, g2)).toBe(true);
    await h.on.h.show();
    expect(allEqual(h, g1, g2)).toBe(true);
    g2.on.h.undo(); await net.settle();
    expect(allEqual(h, g1, g2)).toBe(true);
  });
});

// ── access ───────────────────────────────────────────────────────────────────

describe('access', () => {
  it('read-only: a stroke sent before the change is rejected and disappears from its author\'s screen', async () => {
    const { net, h, g1, g2 } = await trio('rw');
    const before = hashOf(h);
    const accessSeen = [];
    g1.on.h.onAccess = (level) => accessSeen.push(level);
    paint(g1, line(16, 0xff0000));
    expect(hashOf(g1)).not.toBe(before);            // drawn at once, tentatively
    h.on.h.setAccess('ro');                         // numbered before g1's op-send arrives
    await net.settle();
    expect(net.delivered(m => m.to === 'g1' && m.msg.type === 'reject').length).toBe(1);
    expect(hashOf(g1)).toBe(before);
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(g1.on.h.sync.clean).toBe(true);
    expect(accessSeen).toEqual(['ro']);
    expect(g1.on.h.readOnly).toBe(true);
    expect(g1.on.h.canUndo).toBe(false);
    // known read-only: blocked on the author's device, nothing is sent
    const sent = net.delivered(m => m.from === 'g1' && m.msg.type === 'op-send').length;
    paint(g1, line(30, 0x0000ff));
    await net.settle();
    expect(net.delivered(m => m.from === 'g1' && m.msg.type === 'op-send').length).toBe(sent);
    expect(hashOf(g1)).toBe(before);
    expect(g1.room.handlers.size).toBeGreaterThan(0);
    expect(CanvasRouter.for(g1.room).canvases.get('h')).toEqual({ access: 'ro', name: 'Demo' });
  });

  it('an access change numbered between two in-flight strokes keeps the earlier and rejects the later', async () => {
    const { net, h, g1, g2 } = await trio('rw');
    paint(g1, line(10, 0xff0000));
    const s1 = lastId(g1, 'h');
    paint(g1, line(30, 0x0000ff, 4));
    const s2 = lastId(g1, 'h');
    net.deliverUntil(m => m.msg.type === 'op-send' && m.msg.op.id === s1);
    h.on.h.setAccess('ro');
    await net.settle();
    const ids = h.on.h.sync.log.map(e => e.op.id);
    expect(ids).toContain(s1);
    expect(ids).not.toContain(s2);
    expect(h.on.h.sync.log[ids.indexOf(s1) + 1].op.kind).toBe('access');
    const rejects = net.delivered(m => m.msg.type === 'reject');
    expect(rejects.map(m => [m.to, m.msg.id])).toEqual([['g1', s2]]);
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(g1.on.h.sync.clean).toBe(true);
  });

  it('private: viewers get canvas-closed, no further op reaches them, and sub is refused', async () => {
    const { net, h, g1, g2 } = await trio('ro');
    const closed = [];
    g1.on.h.onClosed = (reason) => closed.push(reason);
    h.on.h.setAccess('private');
    await net.settle();
    expect(closed).toEqual(['private']);
    expect(g1.on.h.shown).toBe(false);
    expect(h.on.h.viewers.size).toBe(0);
    expect(g1.device.strokeSink).toBe(null);
    const mark = net.log.length;
    paint(h, line(20, 0xff0000)); paint(h, line(30, 0x00ff00)); await net.settle();
    const later = net.log.slice(mark).filter(m => m.to !== 'h' && m.msg.canvas === 'h' && m.msg.type !== 'canvas-info');
    expect(later).toEqual([]);
    const again = await Promise.all([g1.on.h.show(), net.settle()]);
    expect(again[0]).toBe(false);
    expect(g1.on.h.shown).toBe(false);
    const refused = net.log.slice(mark).filter(m => m.to === 'g1' && m.msg.type === 'canvas-closed');
    expect(refused.map(m => m.msg.reason)).toEqual(['private']);
    expect(net.log.slice(mark).filter(m => m.to === 'g1' && (m.msg.type === 'snapshot' || m.msg.type === 'canvas-binary'))).toEqual([]);
    expect(CanvasRouter.for(g2.room).canvases.get('h').access).toBe('private');
  });
});

// ── recording ────────────────────────────────────────────────────────────────

describe('canvas-owned recording', () => {
  it('started while hidden: tail first, remote edits in, nothing from another canvas; replays to the owner\'s document', async () => {
    const net = new Net();
    const h = person(net, 'h', 0x2080c0), g1 = person(net, 'g1', 0x408000), g2 = person(net, 'g2');
    const mine = h.open('h', { access: 'rw' });
    await mine.show();
    const g1Own = g1.open('g1', { access: 'rw' });
    await g1Own.show();
    g2.open('h');
    await Promise.all([g2.on.h.show(), net.settle()]);
    // h goes to g1's canvas: its own is away
    h.open('g1');
    await Promise.all([h.on.g1.show(), net.settle()]);
    expect(mine.shown).toBe(false);
    expect(h.on.g1.ready).toBe(true);
    paint(g2, line(10, 0xff0000)); paint(g2, line(14, 0x0000ff, 5)); await net.settle();
    expect(mine._tail.filter(op => op.kind === 'stroke').length).toBe(2);

    const ops = [];
    const project = await mine.startRecording((op, t) => ops.push({ op, t }));
    expect(ops.map(e => [e.op.kind, authorOf(e.op.id), e.t])).toEqual([['stroke', 'g2', 0], ['stroke', 'g2', 0], ['mark', 'h', 0]]);

    const rnd = prng(9);
    for (let k = 0; k < 4; k++) {
      paint(g2, randomStroke(prng(rnd())));              // remote edits on h's canvas
      paint(h, randomStroke(prng(rnd())));               // h paints on g1's canvas
      paint(g1, randomStroke(prng(rnd())));              // g1 on its own
      net.step();
    }
    g2.on.h.undo();
    await net.settle();
    // h comes back and keeps painting, still recording
    await mine.show();
    expect(h.on.g1.shown).toBe(false);
    paint(h, line(40, 0x00ffff)); paint(g2, line(42, 0xffff00, 7)); await net.settle();
    const final = hashOf(h);
    expect(hashOf(g2)).toBe(final);
    mine.stopRecording();
    const n = ops.length;
    paint(h, line(20, 0x101010)); await net.settle();
    expect(ops.length).toBe(n);

    // nothing from g1's canvas: fingerprints of every op numbered there
    const other = new Set(net.delivered(m => m.msg.type === 'op' && m.msg.canvas === 'g1' && m.msg.op.events)
                                 .map(m => JSON.stringify(m.msg.op.events)));
    expect(other.size).toBeGreaterThan(4);
    expect(ops.filter(e => e.op.events && other.has(JSON.stringify(e.op.events)))).toEqual([]);
    expect(ops.filter(e => e.op.kind === 'stroke' && authorOf(e.op.id) === 'g2').length).toBeGreaterThanOrEqual(7);

    const p = studio();
    const engine = new ReplayEngine(p.device, { header: { duration: 0 }, project, ops });
    await engine.load();
    engine.advance(1e12);
    expect(hashOf(p)).toBe(final);
  });
});

// ── viewers and new links ────────────────────────────────────────────────────

describe('viewers and new links', () => {
  it('onViewer tells the owner who subscribes and who stops: unsub, private, a person leaving', async () => {
    const net = new Net();
    const h = person(net, 'h', 0x2080c0), g1 = person(net, 'g1'), g2 = person(net, 'g2');
    const H0 = h.open('h', { access: 'ro' });
    const seen = [];
    H0.onViewer = (pid, here) => seen.push([pid, here]);
    await H0.show();
    g1.open('h'); g2.open('h');
    await Promise.all([g1.on.h.show(), g2.on.h.show(), net.settle()]);
    expect(seen).toEqual([['g1', true], ['g2', true]]);
    await Promise.all([g1.on.h.hide(), net.settle()]);
    expect(seen.slice(2)).toEqual([['g1', false]]);
    await Promise.all([g1.on.h.show(), net.settle()]);
    CanvasRouter.for(h.room).peerLeft('g2', 'left');
    expect(seen.slice(3)).toEqual([['g1', true], ['g2', false]]);
    H0.setAccess('private');
    await net.settle();
    expect(seen.slice(5)).toEqual([['g1', false]]);
  });

  it('resubscribe after a lost link: a stroke painted meanwhile is numbered once and everyone converges', async () => {
    const { net, h, g1, g2 } = await trio('rw');
    const send = g1.room.send;
    g1.room.send = (to, msg) => { if (to !== 'h') send(to, msg); };    // the link to the owner is down
    paint(g1, line(20, 0xff0000));
    paint(h, line(30, 0x0000ff, 6));
    await net.settle();
    const id = g1.on.h.sync.pending[0].id;
    expect(g1.on.h.ready).toBe(true);                // painting goes on, tentatively
    g1.room.send = send;                             // a new link
    let ready = 0;
    g1.on.h.onReady = () => ready++;
    g1.on.h.resubscribe();
    expect(g1.on.h.ready).toBe(false);
    await net.settle();
    expect(ready).toBe(1);
    expect(g1.on.h.ready).toBe(true);
    expect(h.on.h.sync.log.filter(e => e.op.id === id).length).toBe(1);
    expect(g1.on.h.sync.clean).toBe(true);
    expect(allEqual(h, g1, g2)).toBe(true);
    expect(g1.on.h.seq).toBe(h.on.h.seq);
  });

  it('resubscribe after a lost confirmation: a stroke the owner already numbered is not numbered again', async () => {
    const { net, h, g1, g2 } = await trio('rw');
    const send = h.room.send;
    h.room.send = (to, msg) => { if (!(to === 'g1' && msg.type === 'op')) send(to, msg); };   // the numbered op never reaches g1
    paint(g1, line(20, 0xff0000));
    await net.settle();
    const id = g1.on.h.sync.pending[0].id;
    const numbered = () => net.delivered(m => m.to === 'g2' && m.msg.type === 'op' && m.msg.op.id === id).length;
    expect(numbered()).toBe(1);
    h.room.send = send;                              // a new link; g1 still holds the stroke as pending
    g1.on.h.resubscribe();
    await net.settle();
    expect(numbered()).toBe(1);                      // the resend was recognised (a mark empties the logs here)
    expect(g1.on.h.sync.clean).toBe(true);
    expect(allEqual(h, g1, g2)).toBe(true);
  });

  it('a new session for the same person (a reloaded tab) numbers ids that cannot collide with the old ones', async () => {
    const { net, h, g1 } = await trio('rw');
    paint(g1, line(20, 0xff0000));
    await net.settle();
    const fromG1 = () => net.delivered(m => m.to === 'g2' && m.msg.type === 'op' && authorOf(m.msg.op.id) === 'g1')
                            .map(m => m.msg.op.id);
    const before = fromG1();
    expect(before.length).toBe(1);
    await Promise.all([g1.on.h.hide(), net.settle()]);
    g1.on.h.destroy();
    await new Promise(r => setTimeout(r, 2));
    const again = g1.open('h');                      // what a reload makes: a fresh session, the same pid
    await Promise.all([again.show(), net.settle()]);
    paint(g1, line(30, 0x00ff00));
    await net.settle();
    const after = fromG1();
    expect(after.length).toBe(2);                    // the new stroke was numbered, not taken for a duplicate
    expect(after[1]).not.toBe(after[0]);
    expect(allEqual(h, g1)).toBe(true);
  });
});

describe('the owner\'s autosave and hashes', () => {
  // A gallery whose saves take a while, as encoding every layer does: records each save's start and end.
  function slowGallery(ms) {
    const g = { current: null, saves: [], running: 0, most: 0 };
    g.saveSession = async () => {
      const save = { start: Date.now(), end: 0 };
      g.saves.push(save);
      g.most = Math.max(g.most, ++g.running);
      await new Promise(r => setTimeout(r, ms));
      g.running--;
      save.end = Date.now();
    };
    return g;
  }

  it('saves run one at a time, at most once per interval, and a save still wanted happens once painting stops', async () => {
    const net = new Net();
    const h = person(net, 'h', 0x2080c0);
    const gallery = slowGallery(40);
    globalThis.app.gallery = gallery;
    try {
      const H0 = h.open('h', { access: 'private', autosaveMs: 150 });
      await H0.show();
      const t0 = Date.now();
      for (let i = 0; i < 200; i++) {                // far more than one autosave's worth, as fast as possible
        paint(h, line(i % H, 0x101010 * (i % 15)));
        if (i % 20 === 0) await new Promise(r => setTimeout(r, 10));
      }
      const painted = Date.now();
      await new Promise(r => setTimeout(r, 400));
      expect(gallery.most).toBe(1);                  // never two saves at once
      const starts = gallery.saves.map(s => s.start);
      // the interval runs from each save's decision; the gallery sees it after the strokes painted in the same task
      for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(120);
      expect(starts.length).toBeLessThanOrEqual(Math.ceil((painted - t0) / 150) + 1);
      expect(starts[starts.length - 1]).toBeGreaterThanOrEqual(painted - 150);   // the last strokes were saved after the end
      H0.destroy();
    } finally {
      delete globalThis.app.gallery;
    }
  });

  it('an owner alone hashes nothing; with a viewer, every few operations', async () => {
    const net = new Net();
    const h = person(net, 'h', 0x2080c0);
    const H0 = h.open('h', { access: 'rw' });
    await H0.show();
    let hashes = 0;
    const hash = H0._hash.bind(H0);
    H0._hash = () => { hashes++; return hash(); };
    for (let i = 0; i < 40; i++) paint(h, line(i % H, 0x303030));
    expect(hashes).toBe(0);
    const g1 = person(net, 'g1', 0x00ff00);
    g1.open('h');
    await Promise.all([g1.on.h.show(), net.settle()]);
    for (let i = 0; i < 40; i++) paint(h, line(i % H, 0x505050));
    await net.settle();
    expect(hashes).toBeGreaterThanOrEqual(2);
    expect(allEqual(h, g1)).toBe(true);
  });
});
