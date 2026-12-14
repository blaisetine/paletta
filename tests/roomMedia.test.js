// Room-wide voice (js/collab/roomMedia.js): who sends to whom and who hears whom, in group audio and
// in private calls, over fake links. A link pair shares sender→receiver tracks: what A's sender on the
// A↔B link carries is what B receives from A.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

class FakeTrack extends EventTarget {
    constructor(kind, label) { super(); this.kind = kind; this.label = label; this.enabled = true; this.readyState = 'live'; this.muted = false; }
    stop() { this.readyState = 'ended'; }
}

class FakeStream {
    constructor(tracks = []) { this._t = [...tracks]; }
    addTrack(t) { if (!this._t.includes(t)) this._t.push(t); }
    removeTrack(t) { this._t = this._t.filter(x => x !== t); }
    getTracks() { return [...this._t]; }
    getAudioTracks() { return this._t.filter(t => t.kind === 'audio'); }
    addEventListener() {}
    removeEventListener() {}
}

let RoomMedia;
const people = new Map();       // name → {media, sent: [], mic}

beforeAll(async () => {
    globalThis.MediaStream = FakeStream;
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
        const el = create(tag);
        if (tag === 'audio') { el.play = () => Promise.resolve(); el.pause = () => {}; el.dataset = el.dataset || {}; }
        return el;
    });
    globalThis.navigator = globalThis.navigator || {};
    ({ RoomMedia } = await import('../js/collab/roomMedia.js'));
});

// A remote "receiver track" per (sender pid → receiver pid, kind), live only while the sender carries a track.
function makePerson(name) {
    const p = { name, sent: [], links: new Map() };
    const room = {
        send: (to, msg) => { p.sent.push({ to, msg }); queueMicrotask(() => people.get(to)?.media.handle(msg, name)); },
        broadcast: (msg) => { for (const other of p.links.keys()) room.send(other, msg); },
    };
    p.media = new RoomMedia(room);
    p.mic = new FakeTrack('audio', name + '-mic');
    people.set(name, p);
    return p;
}

function link(a, b) {
    const mk = (self, other) => {
        const pc = new EventTarget();
        pc.signalingState = 'stable';
        pc.getReceivers = () => [];
        const senders = [];
        const peer = {
            pc,
            addTrack(track) {
                const sender = {
                    track,
                    replaceTrack: async (t) => { sender.track = t; },
                    setStreams() {},
                };
                senders.push(sender);
                // the other side gets a receiver track for it
                const remote = new FakeTrack(track.kind, self.name + '→' + other.name);
                sender.remote = remote;
                queueMicrotask(() => other.links.get(self.name).pc.dispatchEvent(Object.assign(new Event('track'), { track: remote, streams: [] })));
                return sender;
            },
        };
        self.links.set(other.name, { pc, peer, senders });
        return peer;
    };
    const pa = mk(a, b), pb = mk(b, a);
    a.media.addLink(b.name, pa);
    b.media.addLink(a.name, pb);
}

const flush = () => new Promise(r => setTimeout(r, 0));

// What `from` currently transmits to `to` (the track on its audio sender, or null).
function sends(from, to) {
    const s = from.links.get(to.name).senders.find(x => x.remote.kind === 'audio');
    return s && s.track ? s.track.label : null;
}

// Who `who` hears now, by sender name.
function hears(who) {
    return [...new Set(who.media.audibleTracks.map(t => t.label.split('→')[0]))].sort();
}

async function micOn(p) {
    navigator.mediaDevices = { getUserMedia: async () => new FakeStream([p.mic]) };
    await p.media.micOn();
}

let A, B, C;

beforeEach(async () => {
    people.clear();
    A = makePerson('h'); B = makePerson('g1'); C = makePerson('g2');
    link(A, B); link(A, C); link(B, C);
    for (const p of [A, B, C]) await micOn(p);
    await flush();
});

describe('group audio', () => {
    it('my microphone goes to every link, and I hear everyone', () => {
        expect(sends(A, B)).toBe('h-mic');
        expect(sends(A, C)).toBe('h-mic');
        expect(sends(C, B)).toBe('g2-mic');
        expect(hears(A)).toEqual(['g1', 'g2']);
        expect(A.media.micState).toBe('live');
    });

    it('mute keeps the track on the links but silences it', () => {
        A.media.setMuted(true);
        expect(A.media.micState).toBe('muted');
        expect(A.mic.enabled).toBe(false);
        expect(sends(A, B)).toBe('h-mic');
    });
});

describe('tracks by person', () => {
    it('tracksOf(pid) gives the tracks arriving from pid only, and nothing for an unknown pid', () => {
        expect(A.media.tracksOf('g1').map(t => t.label)).toEqual(['g1→h']);
        expect(A.media.tracksOf('g2').map(t => t.label)).toEqual(['g2→h']);
        expect(A.media.tracksOf('g9')).toEqual([]);
        A.media.removeLink('g2');
        expect(A.media.tracksOf('g2')).toEqual([]);
    });
});

describe('private calls', () => {
    async function call(from, to) {
        const asked = vi.fn();
        to.media.onCallAsk = asked;
        expect(from.media.startCall(to.name)).toBe(true);
        await flush();
        expect(asked).toHaveBeenCalledWith(from.name);
        to.media.acceptCall();
        await flush();
    }

    it('A and B send only to each other and hear only each other; C hears neither', async () => {
        await call(A, B);
        expect(A.media.call).toEqual({ mode: 'call', with: 'g1', state: 'on' });
        expect(B.media.call).toEqual({ mode: 'call', with: 'h', state: 'on' });
        expect(sends(A, B)).toBe('h-mic');
        expect(sends(A, C)).toBe(null);
        expect(sends(B, C)).toBe(null);
        expect(sends(C, A)).toBe('g2-mic');       // C still talks to the group; A and B do not hear it
        expect(hears(A)).toEqual(['g1']);
        expect(hears(B)).toEqual(['h']);
        expect(C.media.audienceOf('h')).toEqual({ mode: 'call', with: 'g1' });
        expect(C.media.groupAudioTracks).toEqual([]);   // nobody left in group audio but C
        expect(A.media.groupAudioTracks).toEqual([]);   // a recording hears nothing during the call
    });

    it('either side ends it: both return to group audio with their mute states kept', async () => {
        B.media.setMuted(true);
        await call(A, B);
        B.media.endCall();
        await flush();
        expect(A.media.call).toEqual({ mode: 'group' });
        expect(B.media.call).toEqual({ mode: 'group' });
        expect(sends(A, C)).toBe('h-mic');
        expect(sends(B, C)).toBe('g1-mic');
        expect(B.media.micState).toBe('muted');
        expect(A.media.micState).toBe('live');
        expect(C.media.audienceOf('h')).toEqual({ mode: 'group' });
        expect(hears(C)).toEqual(['g1', 'h']);
    });

    it('decline tells the caller and changes nothing', async () => {
        const events = vi.fn();
        A.media.onCallEvent = events;
        A.media.startCall('g1');
        await flush();
        B.media.declineCall();
        await flush();
        expect(events).toHaveBeenCalledWith('declined', 'g1');
        expect(A.media.call).toEqual({ mode: 'group' });
        expect(sends(A, C)).toBe('h-mic');
    });

    it('someone already in a call answers busy', async () => {
        await call(A, B);
        const events = vi.fn();
        C.media.onCallEvent = events;
        C.media.startCall('h');
        await flush();
        expect(events).toHaveBeenCalledWith('busy', 'h');
        expect(A.media.call.with).toBe('g1');
    });

    it('the other person leaving ends the call', async () => {
        await call(A, B);
        A.media.removeLink('g1');
        expect(A.media.call).toEqual({ mode: 'group' });
        expect(sends(A, C)).toBe('h-mic');
    });

    it('a microphone turned on during a call goes only to the call', async () => {
        A.media.micOff();
        await call(A, B);
        expect(sends(A, B)).toBe(null);
        await micOn(A);
        expect(sends(A, B)).toBe('h-mic');
        expect(sends(A, C)).toBe(null);
    });
});
