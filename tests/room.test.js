import { describe, it, expect, vi, afterEach } from 'vitest';
import { Room, MAX_PEOPLE, PARTICIPANT_COLORS } from '../js/collab/room.js';
import { Peer } from '../js/collab/peer.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(cond, ms = 3000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error('timed out');
        await sleep(2);
    }
}

// Data channels and peer connections without WebRTC, used through the real Peer class. A channel's
// messages reach the other end on a later task, in order; closing one end closes both.
function fakeNet() {
    const net = { n: 0, offers: new Map(), answers: new Map(), log: [], failOffers: 0, offerTimes: [], answerCalls: 0 };

    class FakeDC {
        constructor(label) {
            this.label = label;
            this.readyState = 'connecting';
            this.binaryType = 'blob';
            this.bufferedAmount = 0;
            this.other = null;
            this.onmessage = this.onclose = this.onopen = this.onerror = null;
            this._listeners = {};
        }
        addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
        _fire(type) {
            this['on' + type]?.({});
            const ls = this._listeners[type] || [];
            this._listeners[type] = [];
            for (const fn of ls) fn({});
        }
        _open() {
            if (this.readyState !== 'connecting') return;
            this.readyState = 'open';
            this._fire('open');
        }
        send(data) {
            if (this.readyState !== 'open') throw new Error('InvalidStateError');
            const to = this.other, copy = typeof data === 'string' ? data : data.slice(0);
            net.log.push({ label: this.label, data: copy });
            setTimeout(() => { if (to.readyState === 'open') to.onmessage?.({ data: copy }); }, 0);
        }
        close() {
            for (const d of [this, this.other]) {
                if (d && d.readyState !== 'closed') {
                    d.readyState = 'closed';
                    setTimeout(() => d._fire('close'), 0);
                }
            }
        }
    }

    class FakePC {
        constructor() {
            this.connectionState = 'new';
            this.onconnectionstatechange = this.ondatachannel = null;
            this.other = null;
            this.dcs = [];
        }
        createDataChannel(label) {
            const a = new FakeDC(label), b = new FakeDC(label), remote = this.other;
            a.other = b;
            b.other = a;
            this.dcs.push(a);
            remote.dcs.push(b);
            setTimeout(() => {
                if (remote.connectionState === 'closed') return;
                b.readyState = 'open';
                remote.ondatachannel?.({ channel: b });
                a._open();
            }, 0);
            return a;
        }
        close() {
            if (this.connectionState === 'closed') return;
            this.connectionState = 'closed';
            for (const d of this.dcs) d.close();
        }
    }

    // signal.js's three functions: blobs are names for the objects kept here
    net.offerSession = async () => {
        net.offerTimes.push(Date.now());
        if (net.failOffers > 0) { net.failOffers--; throw new Error('no ICE'); }
        const pc = new FakePC(), dc = new FakeDC('collab'), offerBlob = 'offer-' + ++net.n;
        pc.dcs.push(dc);
        net.offers.set(offerBlob, { pc, dc });
        return { pc, dc, offerBlob };
    };
    net.answerSession = async (blob) => {
        net.answerCalls++;
        const offer = net.offers.get(blob);
        if (!offer) throw new Error('bad offer');
        const pc = new FakePC(), answerBlob = 'answer-' + ++net.n;
        let resolve;
        const channel = new Promise(r => { resolve = r; });
        pc.ondatachannel = (e) => resolve(e.channel);
        net.answers.set(answerBlob, { offer, pc });
        return { pc, channel, answerBlob };
    };
    net.completeSession = async (pc, blob) => {
        const a = net.answers.get(blob);
        if (!a || a.offer.pc !== pc) throw new Error('bad answer');
        pc.other = a.pc;
        a.pc.other = pc;
        const b = new FakeDC('collab');
        b.other = a.offer.dc;
        a.offer.dc.other = b;
        a.pc.dcs.push(b);
        setTimeout(() => {
            b.readyState = 'open';
            a.pc.ondatachannel?.({ channel: b });
            a.offer.dc._open();
        }, 0);
    };
    // the network drops a link: both ends close, without a bye
    net.cut = (peer) => {
        for (const d of [peer.dc, peer.dc.other]) {
            d.readyState = 'closed';
            setTimeout(() => d._fire('close'), 0);
        }
    };
    net.parts = () => net.log.filter(e => typeof e.data === 'string' && e.data.startsWith('{"type":"part"')).length;
    return net;
}

const rooms = [];
afterEach(() => {
    vi.useRealTimers();
    for (const r of rooms.splice(0)) r.close();
});

function makeRoom(net, isHost, name) {
    const r = new Room({ isHost, me: { name, avatar: '' }, signal: net });
    r.ups = [];
    r.downs = [];
    r.byes = [];
    r.onLinkUp = (pid) => r.ups.push(pid);
    r.onLinkDown = (pid) => r.downs.push(pid);
    r.onBye = (pid, reason) => r.byes.push([pid, reason]);
    rooms.push(r);
    return r;
}

/** The rendezvous and the handshake, then admit/join on the link they made. */
async function connect(net, host, guest, info) {
    const o = await net.offerSession();
    const a = await net.answerSession(o.offerBlob);
    await net.completeSession(o.pc, a.answerBlob);
    const dc = await a.channel;
    const joined = guest.join(new Peer(a.pc, dc));
    joined.catch(() => {});
    const pid = host.admit(new Peer(o.pc, o.dc), info);
    return { pid, joined };
}

const pidsOf = (room) => room.roster.map(p => p.pid);

/** Every two connected people have a link, and its two ends are one channel. */
function meshComplete(all) {
    const live = all.filter(r => r.roster.find(p => p.pid === r.pid && p.connected));
    for (const r of live) {
        for (const s of live) {
            if (r === s) continue;
            const a = r.links.get(s.pid), b = s.links.get(r.pid);
            if (!a || !b || a.dc.other !== b.dc || a.dc.readyState !== 'open') return false;
        }
        if (r.links.size !== live.length - 1) return false;
    }
    return true;
}

const sameRosters = (all) => all.every(r => JSON.stringify(r.roster) === JSON.stringify(all[0].roster));

async function fullRoom(net, guests = 3) {
    const host = makeRoom(net, true, 'Ana');
    const gs = [];
    for (let i = 0; i < guests; i++) {
        const g = makeRoom(net, false, 'Guest ' + (i + 1));
        const { pid, joined } = await connect(net, host, g, { name: 'Guest ' + (i + 1), avatar: 'fox', token: 'tok' + i });
        expect(pid).toBe('g' + (i + 1));
        expect((await joined).pid).toBe(pid);
        gs.push(g);
    }
    const all = [host, ...gs];
    await waitFor(() => meshComplete(all) && sameRosters(all));
    return { host, gs, all };
}

describe('Room: mesh and roster', () => {
    it('host + 3 guests form a full mesh, with the same roster everywhere', async () => {
        const net = fakeNet();
        const { host, gs, all } = await fullRoom(net);
        expect(pidsOf(host)).toEqual(['h', 'g1', 'g2', 'g3']);
        for (const r of all) {
            expect(r.roster).toEqual(host.roster);
            expect(r.links.size).toBe(3);
            expect(new Set(r.ups)).toEqual(new Set(['h', 'g1', 'g2', 'g3'].filter(p => p !== r.pid)));
        }
        const roster = host.roster;
        expect(roster.map(p => p.name)).toEqual(['Ana', 'Guest 1', 'Guest 2', 'Guest 3']);
        expect(roster.every(p => p.connected && p.avatar === (p.pid === 'h' ? '' : 'fox'))).toBe(true);
        expect(roster.map(p => p.color)).toEqual(PARTICIPANT_COLORS.slice(0, 4));
        expect(JSON.stringify(roster)).not.toMatch(/tok/);       // tokens stay on the host
        // the later-admitted side is polite, on both ends of each link
        expect(host.isPolite('g1')).toBe(false);
        expect(gs[0].isPolite('h')).toBe(true);
        expect(gs[0].isPolite('g2')).toBe(false);
        expect(gs[1].isPolite('g1')).toBe(true);
        // the live channel works on host and guest↔guest links
        const live = [];
        for (const r of all) r.onLive = (pid, data) => live.push([r.pid, pid, new Uint8Array(data)[0]]);
        await waitFor(() => all.every(r => [...r.links.values()].every(p => p._liveDc)));
        host.sendLive('g2', new Uint8Array([7]).buffer);
        gs[2].sendLive('g1', new Uint8Array([9]).buffer);
        gs[0].sendLive('g3', new Uint8Array([5]).buffer);
        await waitFor(() => live.length === 3);
        expect(live).toEqual(expect.arrayContaining([['g2', 'h', 7], ['g1', 'g3', 9], ['g3', 'g1', 5]]));
    });

    it('routes every other message type to on(), with the sender pid', async () => {
        const net = fakeNet();
        const { all } = await fullRoom(net);
        const got = [];
        for (const r of all) r.on('hello', (msg, from) => got.push([r.pid, from, msg.me]));
        for (const r of all) for (const s of all) if (r !== s) r.send(s.pid, { type: 'hello', me: r.pid });
        await waitFor(() => got.length === 12);
        for (const [to, from, me] of got) {
            expect(from).toBe(me);
            expect(to).not.toBe(from);
        }
        expect(new Set(got.map(g => g[0] + '<' + g[1])).size).toBe(12);

        // broadcast reaches every open link; a type without a handler waits for one
        const b = [];
        all[2].broadcast({ type: 'news', n: 1 });
        await sleep(20);
        for (const r of all) r.on('news', (msg, from) => b.push([r.pid, from, msg.n]));
        await waitFor(() => b.length === 3);
        expect(b.map(x => x[0]).sort()).toEqual(['g1', 'g3', 'h']);
        expect(b.every(x => x[1] === 'g2' && x[2] === 1)).toBe(true);
    });

    it('splits a long message into parts and reassembles it; binary arrives', async () => {
        const net = fakeNet();
        const { host, gs } = await fullRoom(net);
        const big = { type: 'big', text: 'x'.repeat(50000) + 'é∑'.repeat(30000) + 'end', list: Array.from({ length: 2000 }, (_, i) => i) };
        expect(JSON.stringify(big).length).toBeGreaterThan(100000);
        const got = [];
        for (const r of [host, gs[0], gs[2]]) r.on('big', (msg, from) => got.push([r.pid, from, msg]));
        const before = net.parts();
        gs[1].send('g3', big);
        gs[1].send('h', big);
        host.send('g1', big);
        await waitFor(() => got.length === 3);
        expect(net.parts() - before).toBeGreaterThanOrEqual(3 * 7);
        for (const [, , msg] of got) expect(msg).toEqual(big);
        expect(got.map(g => g[0] + '<' + g[1]).sort()).toEqual(['g1<h', 'g3<g2', 'h<g2']);

        const bytes = Uint8Array.from({ length: 70000 }, (_, i) => (i * 31) & 255);
        const bin = [];
        gs[2].on('canvas-binary', (msg, from) => bin.push([from, new Uint8Array(msg.buffer)]));
        gs[0].sendBinary('g3', bytes.buffer);
        host.sendBinary('g3', bytes.slice(0, 10).buffer);
        await waitFor(() => bin.length === 2);
        expect(bin[0][0]).toBe('g1');
        expect(bin[0][1]).toEqual(bytes);
        expect(bin[1]).toEqual(['h', bytes.slice(0, 10)]);
    });
});

describe('Room: admission security', () => {
    it('ignores relays and room messages that are not from the host, or name someone not in the roster', async () => {
        const net = fakeNet();
        const { host, gs } = await fullRoom(net);
        const [g1, g2, g3] = gs;
        const rosterBefore = JSON.stringify(g2.roster);
        const linksBefore = [...g2.links.values()];
        const answersBefore = net.answerCalls;
        const offersBefore = net.offerTimes.length;
        const forged = await net.offerSession();         // a valid offer: only the checks can stop it

        // the host link, but the sender is not in the roster
        host.links.get('g2').send({ type: 'relay', from: 'g9', payload: { kind: 'offer', blob: forged.offerBlob, n: 1 } });
        // a guest↔guest link, pretending to relay
        g1.links.get('g2').send({ type: 'relay', from: 'g3', payload: { kind: 'offer', blob: forged.offerBlob, n: 1 } });
        g1.links.get('g2').send({ type: 'relay', from: 'g1', payload: { kind: 'offer', blob: forged.offerBlob, n: 1 } });
        // roster, mesh-connect and welcome only count from the host
        g3.links.get('g2').send({ type: 'roster', roster: [{ pid: 'h', name: 'X' }, { pid: 'g7', name: 'Eve' }] });
        g3.links.get('g2').send({ type: 'room-welcome', pid: 'g5', roster: [] });
        g3.links.get('g2').send({ type: 'mesh-connect', to: 'g1' });
        // the host does not relay to someone not in the roster, nor to itself
        g1.send('h', { type: 'relay', to: 'g9', payload: { kind: 'offer', blob: forged.offerBlob } });
        g1.send('h', { type: 'relay', to: 'h', payload: { kind: 'offer', blob: forged.offerBlob } });
        await sleep(50);

        expect(net.answerCalls).toBe(answersBefore);
        expect(JSON.stringify(g2.roster)).toBe(rosterBefore);
        expect(g2.pid).toBe('g2');
        expect([...g2.links.values()]).toEqual(linksBefore);
        expect(net.offerTimes.length).toBe(offersBefore + 1);      // the forged one: nobody offered
    });
});

describe('Room: losing and leaving', () => {
    it('a guest that rejoins with the same token gets the same pid, and its links are rebuilt', async () => {
        const net = fakeNet();
        const { host, gs, all } = await fullRoom(net);
        const g2 = gs[1];
        const color = host.roster[2].color;
        net.cut(host.links.get('g2'));
        await waitFor(() => host.roster[2].connected === false && gs[0].roster[2].connected === false && gs[2].roster[2].connected === false);
        await waitFor(() => g2.links.size === 0 && !gs[0].links.has('g2') && !gs[2].links.has('g2'));
        expect(host.downs).toContain('g2');
        expect(g2.downs.sort()).toEqual(['g1', 'g3', 'h']);
        expect(pidsOf(host)).toEqual(['h', 'g1', 'g2', 'g3']);      // still listed, not connected

        const { pid, joined } = await connect(net, host, g2, { name: 'Guest 2', avatar: 'fox', token: 'tok1' });
        expect(pid).toBe('g2');
        expect((await joined).pid).toBe('g2');
        await waitFor(() => meshComplete(all) && sameRosters(all));
        expect(host.roster[2]).toMatchObject({ pid: 'g2', color, connected: true });
        expect(host.roster.length).toBe(4);

        // a new token is a new person
        const g4 = makeRoom(net, false, 'Zed');
        const r = await connect(net, host, g4, { name: 'Zed', token: 'other' });
        expect(r.pid).toBe('g4');
        await waitFor(() => meshComplete([...all, g4]) && sameRosters([...all, g4]));
        expect(new Set(host.roster.map(p => p.color)).size).toBe(5);
    });

    it('re-links a dropped guest↔guest link: the higher pid asks after 2 s, doubling to 30 s', async () => {
        const net = fakeNet();
        const { host, gs, all } = await fullRoom(net);
        const [g1, , g3] = gs;
        const asks = [];
        for (const g of gs) {
            const send = g.send.bind(g);
            g.send = (pid, msg) => { if (msg.type === 'mesh-connect') asks.push([g.pid, msg.to, Date.now()]); return send(pid, msg); };
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const t0 = Date.now();
        net.cut(g1.links.get('g3'));
        await vi.advanceTimersByTimeAsync(1900);
        expect(g1.links.has('g3') || g3.links.has('g1')).toBe(false);
        expect(asks).toEqual([]);
        await vi.advanceTimersByTimeAsync(200);
        expect(asks.map(a => [a[0], a[1], a[2] - t0])).toEqual([['g3', 'g1', 2000]]);
        expect(meshComplete(all)).toBe(true);
        expect(g1.ups.filter(p => p === 'g3').length).toBe(2);

        // the offers fail five times: asks at +2, +4, +8, +16, +30, +30 s
        asks.length = 0;
        net.failOffers = 5;
        const t1 = Date.now();
        net.cut(g3.links.get('g1'));
        await vi.advanceTimersByTimeAsync(95000);
        // (each message hop takes 1 ms under fake timers)
        expect(asks.map(a => [a[0], a[1], Math.round((a[2] - t1) / 100) * 100])).toEqual([2000, 6000, 14000, 30000, 60000, 90000].map(t => ['g3', 'g1', t]));
        expect(meshComplete(all)).toBe(true);

        // no retry once the other person has left
        asks.length = 0;
        net.cut(g3.links.get('g1'));
        g1.close();
        await vi.advanceTimersByTimeAsync(60000);
        expect(asks).toEqual([]);
        expect(pidsOf(host)).toEqual(['h', 'g2', 'g3']);
        expect(sameRosters([host, gs[1], g3])).toBe(true);
    });

    it('remove() sends bye removed; close() sends bye left / ended', async () => {
        const net = fakeNet();
        const { host, gs } = await fullRoom(net);
        const [g1, g2, g3] = gs;
        host.remove('g2');
        await waitFor(() => g2.byes.length === 1 && g2.links.size === 0);
        expect(g2.byes).toEqual([['h', 'removed']]);
        await waitFor(() => !g1.links.has('g2') && !g3.links.has('g2'));
        expect(pidsOf(host)).toEqual(['h', 'g1', 'g3']);
        await waitFor(() => sameRosters([host, g1, g3]));
        expect(host.links.has('g2')).toBe(false);

        g3.close('left');
        await waitFor(() => host.byes.length === 1 && g1.byes.length === 1);
        expect(host.byes).toEqual([['g3', 'left']]);
        expect(g1.byes).toEqual([['g3', 'left']]);
        await waitFor(() => !host.links.has('g3') && !g1.links.has('g3') && sameRosters([host, g1]));
        expect(pidsOf(g1)).toEqual(['h', 'g1']);
        await sleep(50);
        expect(g1.links.has('g3')).toBe(false);         // nobody re-links to someone who left

        host.close('ended');
        await waitFor(() => g1.byes.length === 2);
        expect(g1.byes[1]).toEqual(['h', 'ended']);
        await waitFor(() => g1.links.size === 0);
    });

    it('refuses a ninth person; a rejoining token still gets in', async () => {
        const net = fakeNet();
        const host = makeRoom(net, true, 'Ana');
        const gs = [];
        for (let i = 1; i < MAX_PEOPLE; i++) {
            const g = makeRoom(net, false, 'G' + i);
            const { pid, joined } = await connect(net, host, g, { name: 'G' + i, token: 't' + i });
            expect(pid).toBe('g' + i);
            await joined;
            expect(host.full).toBe(i === MAX_PEOPLE - 1);
            gs.push(g);
        }
        await waitFor(() => meshComplete([host, ...gs]));
        expect(new Set(host.roster.map(p => p.color)).size).toBe(MAX_PEOPLE);
        const ninth = makeRoom(net, false, 'Nine');
        const { pid, joined } = await connect(net, host, ninth, { name: 'Nine', token: 't9' });
        expect(pid).toBe(null);
        await expect(joined).rejects.toMatchObject({ reason: 'full', message: 'This session is full.' });
        expect(host.roster.length).toBe(MAX_PEOPLE);

        // g4 drops and comes back while the room is otherwise full
        net.cut(host.links.get('g4'));
        await waitFor(() => !host.full);
        const back = await connect(net, host, gs[3], { name: 'G4', token: 't4' });
        expect(back.pid).toBe('g4');
        await back.joined;
        expect(host.full).toBe(true);
    });
});
