import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    DEFAULT_RELAYS, relayURLs, newRoom, parseRoomCode, roomCipher, openMeeting, hostRendezvous, guestRendezvous,
} from '../js/collab/rendezvous.js';

const URLS = ['wss://a/mqtt', 'wss://b/mqtt', 'wss://c/mqtt'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(cond, ms = 3000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error('timed out');
        await sleep(5);
    }
}

// In-memory brokers, one per URL: exact-topic fan-out to every subscriber (the publisher too, as
// real brokers do), delivered on a later task. `log` keeps every published payload; `tamper` may
// rewrite one; URLs in `down` refuse connections.
function fakeBus() {
    const bus = { subs: new Map(), log: [], clients: [], down: new Set(), tamper: null };
    bus.Impl = class {
        constructor(url, { clientId }) {
            this.url = url;
            this.clientId = clientId;
            this.onmessage = this.onclose = null;
            this.closed = false;
            this.topics = new Set();
            this.ready = bus.down.has(url) ? Promise.reject(new Error('down')) : Promise.resolve();
            this.ready.catch(() => {});
            this.closed = bus.down.has(url);
            bus.clients.push(this);
        }
        subscribe(topic) {
            if (this.closed) return;
            const k = this.url + ' ' + topic;
            if (!bus.subs.has(k)) bus.subs.set(k, new Set());
            bus.subs.get(k).add(this);
            this.topics.add(topic);
        }
        publish(topic, payload) {
            if (this.closed) return;
            bus.log.push({ url: this.url, topic, payload: Uint8Array.from(payload) });
            const p = bus.tamper ? bus.tamper(Uint8Array.from(payload)) : Uint8Array.from(payload);
            for (const c of bus.subs.get(this.url + ' ' + topic) || []) {
                setTimeout(() => { if (!c.closed) c.onmessage?.(topic, p); }, 0);
            }
        }
        close() {
            if (this.closed) return;
            this.closed = true;
            for (const t of this.topics) bus.subs.get(this.url + ' ' + t)?.delete(this);
            this.onclose?.();
        }
        drop() { this.close(); }            // the broker side ends the connection
    };
    bus.open = () => bus.clients.filter(c => !c.closed);
    return bus;
}

// Signal functions without WebRTC: blobs are strings, a pc is a closable object, the guest's channel
// resolves when the test says so.
function fakeSignal() {
    const s = { offers: 0, completed: [], answers: [], offerDelay: 0, pcs: [] };
    const pc = () => { const p = { closed: false, close() { this.closed = true; }, createDataChannel() { return dc(); } }; s.pcs.push(p); return p; };
    const dc = () => ({ readyState: 'connecting', close() {} });
    s.offerSession = async () => {
        const n = ++s.offers;
        if (s.offerDelay) await sleep(s.offerDelay);
        return { pc: pc(), dc: dc(), offerBlob: 'offer-' + n };
    };
    s.completeSession = async (p, blob) => { s.completed.push({ pc: p, blob }); };
    s.answerSession = async (blob) => {
        s.answers.push(blob);
        let open;
        const channel = new Promise(r => { open = r; });
        s.openChannel = () => open({ label: 'collab' });
        return { pc: pc(), channel, answerBlob: 'answer-for-' + blob };
    };
    return s;
}

const handles = [];
afterEach(() => {
    vi.useRealTimers();
    for (const h of handles.splice(0)) { try { h.close ? h.close() : h.abort(); } catch { /* closed */ } }
});
const keep = (h) => { handles.push(h); return h; };

describe('room codes and the cipher', () => {
    it('makes and parses invitation codes', () => {
        const r = newRoom();
        expect(r.room).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(r.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(parseRoomCode(r.room + '.' + r.key)).toEqual(r);
        expect(newRoom().room).not.toBe(r.room);
        for (const bad of ['', null, r.room, r.room + '.' + r.key + 'x', r.room + r.key, 'a.b', r.room + '.' + r.key.slice(1) + '!']) {
            expect(parseRoomCode(bad)).toBe(null);
        }
    });

    it('seals and opens, bound to the topic and the key', async () => {
        const { key } = newRoom();
        const a = await roomCipher(key, 'paletta/r/1');
        const sealed = await a.seal({ t: 'knock', n: 1 });
        expect(await a.open(sealed)).toEqual({ t: 'knock', n: 1 });
        await expect((await roomCipher(key, 'paletta/r/2')).open(sealed)).rejects.toThrow();
        await expect((await roomCipher(newRoom().key, 'paletta/r/1')).open(sealed)).rejects.toThrow();
        const tampered = Uint8Array.from(sealed);
        tampered[20] ^= 1;
        await expect(a.open(tampered)).rejects.toThrow();
        expect(Buffer.from(sealed).toString('latin1')).not.toMatch(/knock/);
    });

    it('takes the relays from localStorage when set', () => {
        expect(relayURLs()).toEqual(DEFAULT_RELAYS);
        const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        globalThis.localStorage = { getItem: (k) => (k === 'paletta.collab.relays' ? ' ws://127.0.0.1:4173/mqtt , ,wss://x/mqtt' : null) };
        try {
            expect(relayURLs()).toEqual(['ws://127.0.0.1:4173/mqtt', 'wss://x/mqtt']);
        } finally {
            if (had) Object.defineProperty(globalThis, 'localStorage', had); else delete globalThis.localStorage;
        }
    });
});

describe('openMeeting', () => {
    it('delivers to the others only, once although three brokers carry it, never in plaintext', async () => {
        const bus = fakeBus(), room = newRoom();
        const a = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const b = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const gotA = [], gotB = [];
        a.onmessage = (m) => gotA.push(m);
        b.onmessage = (m) => gotB.push(m);
        await a.send({ t: 'hello', text: 'plain words' });
        await waitFor(() => gotB.length > 0);
        await sleep(20);
        expect(gotB.length).toBe(1);
        expect(gotB[0]).toMatchObject({ t: 'hello', text: 'plain words', from: a.me });
        expect(gotA.length).toBe(0);
        expect(new Set(bus.log.map(e => e.url))).toEqual(new Set(URLS));
        for (const e of bus.log) expect(Buffer.from(e.payload).toString('latin1')).not.toMatch(/hello|plain|"t"/);
        // client ids every MQTT 3.1.1 broker accepts
        for (const c of bus.clients) expect(c.clientId).toMatch(/^[A-Za-z0-9]{1,23}$/);
    });

    it('drops tampered and foreign payloads', async () => {
        const bus = fakeBus(), room = newRoom();
        const a = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const b = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const got = [];
        b.onmessage = (m) => got.push(m.n);
        bus.tamper = (p) => { p[p.length - 1] ^= 0x40; return p; };
        await a.send({ t: 'x', n: 1 });
        bus.tamper = (p) => p.subarray(0, 5);
        await a.send({ t: 'x', n: 2 });
        bus.tamper = null;
        const topic = bus.log[0].topic;
        bus.clients[0].publish(topic, new Uint8Array(64));
        await a.send({ t: 'x', n: 3 });
        await waitFor(() => got.length > 0);
        await sleep(20);
        expect(got).toEqual([3]);
    });

    it('keeps rooms apart on the same brokers', async () => {
        const bus = fakeBus(), r1 = newRoom(), r2 = newRoom();
        const a = keep(await openMeeting({ ...r1, urls: URLS, MqttImpl: bus.Impl }));
        const b = keep(await openMeeting({ ...r2, urls: URLS, MqttImpl: bus.Impl }));
        const c = keep(await openMeeting({ ...r1, urls: URLS, MqttImpl: bus.Impl }));
        const got = { b: 0, c: 0 };
        b.onmessage = () => got.b++;
        c.onmessage = () => got.c++;
        await a.send({ t: 'x' });
        await waitFor(() => got.c === 1);
        await sleep(20);
        expect(got.b).toBe(0);
    });

    it('needs one broker; rejects when none answers', async () => {
        const bus = fakeBus(), room = newRoom();
        bus.down = new Set(URLS.slice(0, 2));
        const a = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const b = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const got = [];
        b.onmessage = (m) => got.push(m);
        await a.send({ t: 'x' });
        await waitFor(() => got.length === 1);

        bus.down = new Set(URLS);
        const before = bus.clients.length;
        await expect(openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl })).rejects.toThrow('Could not reach the relays.');
        await sleep(20);
        expect(bus.clients.length).toBe(before + 3);        // nothing retried once it failed
        await expect(openMeeting({ ...room, urls: [], MqttImpl: bus.Impl })).rejects.toThrow('Could not reach the relays.');
    });

    it('reconnects a broker that dropped, until closed', async () => {
        const bus = fakeBus(), room = newRoom();
        const a = await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl });     // clients 0-2
        const b = keep(await openMeeting({ ...room, urls: [URLS[0]], MqttImpl: bus.Impl }));   // client 3
        const got = [];
        b.onmessage = (m) => got.push(m.n);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        bus.clients[0].drop();
        await vi.advanceTimersByTimeAsync(3000);           // first retry within 2 s +-25 %
        expect(bus.clients.length).toBe(5);
        expect(bus.clients[4].url).toBe(URLS[0]);
        expect(bus.clients[4].topics.size).toBe(1);
        vi.useRealTimers();
        // only the reconnected client can carry a's message to b
        bus.clients[1].closed = bus.clients[2].closed = true;
        await a.send({ n: 7 });
        await waitFor(() => got.length === 1);
        expect(got).toEqual([7]);

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        bus.clients[4].drop();
        a.close();
        await vi.advanceTimersByTimeAsync(120000);
        expect(bus.clients.length).toBe(5);                // closed: no reconnect
    });
});

describe('hostRendezvous and guestRendezvous', () => {
    it('meets: knock, offer, answer, onPeer once', async () => {
        const bus = fakeBus(), room = newRoom(), sig = fakeSignal();
        const peers = [];
        keep(await hostRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: sig, onPeer: (p) => peers.push(p) }));
        const guest = keep(guestRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: sig }));
        const conn = await guest.done;
        expect(sig.answers).toEqual(['offer-1']);
        await waitFor(() => peers.length === 1);
        expect(sig.completed.map(c => c.blob)).toEqual(['answer-for-offer-1']);
        expect(peers[0].pc).toBe(sig.completed[0].pc);
        expect(conn.pc).toBe(sig.pcs[1]);
        sig.openChannel();
        expect((await conn.channel).label).toBe('collab');
        await sleep(30);
        expect(peers.length).toBe(1);
        expect(sig.offers).toBe(1);
        for (const e of bus.log) expect(Buffer.from(e.payload).toString('latin1')).not.toMatch(/knock|offer|answer/);
    });

    // a raw meeting stands in for the guest, so the test chooses when it knocks and answers
    it('ignores a second knock while offering, offers again after done, addresses each guest', async () => {
        const bus = fakeBus(), room = newRoom(), sig = fakeSignal();
        sig.offerDelay = 50;
        const peers = [];
        keep(await hostRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: sig, onPeer: (p) => peers.push(p) }));
        const g = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const other = keep(await openMeeting({ ...room, urls: URLS, MqttImpl: bus.Impl }));
        const offers = [], otherOffers = [];
        g.onmessage = (m) => { if (m.t === 'offer') offers.push(m); };
        other.onmessage = (m) => { if (m.t === 'offer') otherOffers.push(m); };
        await g.send({ t: 'knock' });
        await g.send({ t: 'knock' });
        await waitFor(() => offers.length > 0);
        await g.send({ t: 'knock' });
        await sleep(80);
        expect(sig.offers).toBe(1);
        expect(new Set(offers.map(m => m.blob))).toEqual(new Set(['offer-1']));
        expect(offers[0]).toMatchObject({ t: 'offer', to: g.me });
        expect(otherOffers.length).toBe(0);

        await g.send({ t: 'answer', to: offers[0].from, blob: 'a1' });
        await g.send({ t: 'answer', to: offers[0].from, blob: 'a1' });
        await waitFor(() => peers.length === 1);
        await sleep(30);
        expect(peers.length).toBe(1);

        offers.length = 0;
        await g.send({ t: 'knock' });
        await waitFor(() => offers.length > 0);
        expect(sig.offers).toBe(2);
        expect(offers[0].blob).toBe('offer-2');
        expect(sig.pcs[0].closed).toBe(false);             // the first connection is left alone

        await other.send({ t: 'knock' });
        await waitFor(() => otherOffers.length > 0);
        expect(otherOffers[0]).toMatchObject({ to: other.me, blob: 'offer-3' });
    });

    it('tells a guest nobody answered, and leaves the brokers', async () => {
        const bus = fakeBus(), room = newRoom();
        const guest = guestRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, timeout: 150, signal: fakeSignal() });
        await expect(guest.done).rejects.toThrow(/^Nobody answered/);
        expect(bus.open().length).toBe(0);
        const knocks = bus.log.length;
        await sleep(50);
        expect(bus.log.length).toBe(knocks);
    });

    it('aborts: before the brokers answer, and while knocking', async () => {
        const bus = fakeBus(), room = newRoom();
        const a = guestRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: fakeSignal() });
        a.abort();
        await expect(a.done).rejects.toThrow('Cancelled.');
        await sleep(30);
        expect(bus.open().length).toBe(0);

        const b = guestRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: fakeSignal() });
        await waitFor(() => bus.log.length > 0);
        b.abort();
        await expect(b.done).rejects.toThrow('Cancelled.');
        expect(bus.open().length).toBe(0);
    });

    it('leaves the brokers once connected, and the host can close', async () => {
        const bus = fakeBus(), room = newRoom(), sig = fakeSignal();
        const host = await hostRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: sig, onPeer: () => {} });
        const guest = guestRendezvous({ ...room, urls: URLS, MqttImpl: bus.Impl, signal: sig });
        await guest.done;
        sig.openChannel();
        await waitFor(() => bus.open().length === 3, 3000);   // the guest left after a second
        host.close();
        expect(bus.open().length).toBe(0);
    });

    it('keeps two rooms apart', async () => {
        const bus = fakeBus(), r1 = newRoom(), r2 = newRoom(), s1 = fakeSignal(), s2 = fakeSignal();
        const peers1 = [], peers2 = [];
        keep(await hostRendezvous({ ...r1, urls: URLS, MqttImpl: bus.Impl, signal: s1, onPeer: (p) => peers1.push(p) }));
        keep(await hostRendezvous({ ...r2, urls: URLS, MqttImpl: bus.Impl, signal: s2, onPeer: (p) => peers2.push(p) }));
        const guest = keep(guestRendezvous({ ...r1, urls: URLS, MqttImpl: bus.Impl, signal: s1 }));
        await guest.done;
        await waitFor(() => peers1.length === 1);
        await sleep(30);
        expect(s2.offers).toBe(0);
        expect(peers2.length).toBe(0);
    });
});
