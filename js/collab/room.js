// The people in a collaboration, and a direct link to each other person (full mesh, at most 8 people).
//
// The host admits each guest over the link the rendezvous made, after the handshake and Allow, and gives
// it a participant id (pid): 'h' for the host, 'g1', 'g2', … in admission order. A guest who rejoins with
// the same token gets its pid back. Guest↔guest links are set up through the host, which relays the
// signal.js blobs: a guest accepts an offer only when the host relays it and the sender is in the host's
// roster, so only the host lets people in.
//
// Messages the Room handles itself (JSON on the reliable 'collab' channel):
//   room-welcome {pid, roster}   host → newcomer: your pid and who is here
//   roster {roster}              host → all: after any join, leave, rename or avatar change
//   mesh-connect {to}            host → guest: offer a link to `to` (to a newcomer, once per guest already here)
//                                guest → host: asks for that, to re-link a dropped guest↔guest link
//   relay {to, payload}          guest → host: forward to `to`
//   relay {from, payload}        host → guest: forwarded; payload {kind: 'offer' | 'answer', blob, n}
//   profile {name, avatar}       guest → host: a rename or a new avatar
//   bye {reason}                 'left', 'ended' (the host ends the session), 'removed' (host → that guest),
//                                'full' (host → a guest admitted past the limit)
//   part {id, i, n, data}        a piece of a long JSON message, per link
// Every other message, and binary data (as {type: 'canvas-binary', buffer}), goes to the handler set with
// on(type), with the sender's pid; messages of a type with no handler yet wait for one. The live channel
// (pointers) is opened by the side that made the offer: the host on host links, the newcomer on
// guest↔guest links.
//
// A dropped guest↔guest link is re-linked by the higher pid: it asks the host after 2 s, doubling the
// wait up to 30 s, while both people are in the roster. A guest that loses the host link loses the
// session (as in V1) and rejoins with join(); meanwhile the host keeps it in the roster as not connected.

import { Peer, sendBinary as peerSendBinary } from './peer.js';
import { offerSession, answerSession, completeSession } from './signal.js';
import { HOST_COLOR, GUEST_COLOR, cleanName, cleanAvatar } from './handshake.js';

export const MAX_PEOPLE = 8;
/** One color per person, the host's first; a guest takes the first one nobody here has. */
export const PARTICIPANT_COLORS = [HOST_COLOR, GUEST_COLOR, '#3aa45a', '#a64ad6', '#d4a017', '#e04a8a', '#22a8a0', '#8a6a4a'];

const PART = 16000;             // characters per 'part' message, well under the channel's message limit
const CLOSE_DELAY = 200;        // closing a link right after a bye: let the bye go out first
const RELINK_FIRST = 2000;
const RELINK_MAX = 30000;
const LINK_TIMEOUT = 20000;     // a guest↔guest link, from the request or offer to an open channel
const HELD_MAX = 500;           // messages kept for types that have no handler yet
const PID = /^(h|g[1-9]\d{0,5})$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const OWN = new Set(['room-welcome', 'roster', 'mesh-connect', 'relay', 'profile', 'bye']);
const BYE_TEXT = {
    closed: 'The connection closed.',
    ended: 'The host ended the session.',
    removed: 'The host removed you from the session.',
    full: 'This session is full.',
    left: 'You left the session.',
};

/** 'h' → 0, 'g3' → 3; anything else sorts last. */
function rank(pid) {
    if (pid === 'h') return 0;
    return typeof pid === 'string' && PID.test(pid) ? Number(pid.slice(1)) : Infinity;
}

function byPid(a, b) {
    return rank(a.pid) - rank(b.pid);
}

function closeQuietly(peer, pc) {
    try {
        if (peer) {
            peer.onclose = null;
            peer.onmessage = null;
            peer.onlive = null;
            peer.close();
        } else if (pc) {
            pc.close();
        }
    } catch { /* closed */ }
}

/** Resolves once the data channel is open; rejects if it closes first. */
function whenOpen(dc) {
    return new Promise((resolve, reject) => {
        if (dc.readyState === 'open') { resolve(); return; }
        if (dc.readyState === 'closing' || dc.readyState === 'closed') { reject(new Error('closed')); return; }
        dc.addEventListener('open', () => resolve(), { once: true });
        dc.addEventListener('close', () => reject(new Error('closed')), { once: true });
    });
}

function byeError(reason) {
    const e = new Error(BYE_TEXT[reason] || BYE_TEXT.closed);
    e.reason = reason;
    return e;
}

/** A roster as received from the host: valid entries only, in pid order. */
function cleanRoster(list) {
    if (!Array.isArray(list)) return null;
    const seen = new Set(), out = [];
    for (const p of list) {
        if (!p || typeof p !== 'object' || !PID.test(String(p.pid)) || seen.has(p.pid)) continue;
        seen.add(p.pid);
        out.push({ pid: p.pid, name: cleanName(p.name) || (p.pid === 'h' ? 'Host' : 'Guest'), avatar: cleanAvatar(p.avatar),
                   color: COLOR.test(String(p.color)) ? p.color : PARTICIPANT_COLORS[rank(p.pid) % MAX_PEOPLE],
                   connected: p.connected !== false });
    }
    return out.sort(byPid);
}

export class Room {
    /**
     * @param {{isHost: boolean, me: {name: string, avatar?: string},
     *          signal?: {offerSession: Function, answerSession: Function, completeSession: Function},
     *          makePeer?: (pc: any, dc: any) => any}} options
     */
    constructor({ isHost, me, signal = { offerSession, answerSession, completeSession },
                  makePeer = (pc, dc) => new Peer(pc, dc) }) {
        this.isHost = !!isHost;
        /** @type {Map<string, any>} open direct links, pid → Peer */
        this.links = new Map();
        this.onRoster = (roster) => {};
        this.onLinkUp = (pid, peer) => {};
        this.onLinkDown = (pid) => {};
        this.onLive = (pid, data) => {};
        this.onBye = (pid, reason) => {};     // before the links close: 'left' | 'ended' | 'removed' | 'full'

        this._signal = signal;
        this._makePeer = makePeer;
        this._me = { name: cleanName(me && me.name) || (isHost ? 'Host' : 'Guest'), avatar: cleanAvatar(me && me.avatar) };
        this._pid = this.isHost ? 'h' : null;
        this._state = this.isHost ? 'open' : 'idle';     // guest: idle | joining | joined | lost | closed
        this._people = new Map();       // host: pid → {pid, name, avatar, color, connected}
        this._tokens = new Map();       // host: token → pid (tokens never leave the host)
        this._next = 1;                 // host: the next guest number
        this._roster = [];              // guest: as the host sent it
        this._join = null;              // guest: {resolve, reject} until room-welcome
        this._mesh = new Map();         // guest: pid → {attempt, timer, delay} while a link to pid is being made
        this._handlers = new Map();
        this._held = [];
        this._flushQueued = false;
        this._partId = 0;
        this._attemptId = 0;
        if (this.isHost) this._people.set('h', { pid: 'h', ...this._me, color: PARTICIPANT_COLORS[0], connected: true });
    }

    // ── public ───────────────────────────────────────────────────────────────

    /** 'h' for the host; a guest's arrives in 'room-welcome' (null until then). */
    get pid() { return this._pid; }

    /** [{pid, name, avatar, color, connected}], in pid order, me included. */
    get roster() {
        const list = this.isHost ? [...this._people.values()].sort(byPid) : this._roster;
        return list.map(p => ({ pid: p.pid, name: p.name, avatar: p.avatar, color: p.color, connected: p.connected }));
    }

    /** MAX_PEOPLE are connected: the host's handshake answers 'busy' (busy: () => room.full). */
    get full() {
        const list = this.isHost ? [...this._people.values()] : this._roster;
        return list.filter(p => p.connected).length >= MAX_PEOPLE;
    }

    /**
     * Host: lets in a guest whose handshake succeeded, over that link. Returns its pid, or null when the
     * room is full (the guest then gets {type: 'bye', reason: 'full'}).
     * @param {any} peer
     * @param {{name?: string, avatar?: string, token?: string}} guest
     */
    admit(peer, { name, avatar, token } = {}) {
        if (!this.isHost) throw new Error('Only the host admits people');
        if (this._state === 'closed') throw new Error('The session has ended');
        token = String(token || '');
        let pid = token ? this._tokens.get(token) : undefined;
        const old = pid ? this._people.get(pid) : null;
        if (!(old && old.connected) && this.full) {
            peer.send({ type: 'bye', reason: 'full' });
            setTimeout(() => closeQuietly(peer), CLOSE_DELAY);
            return null;
        }
        if (!pid) {
            pid = 'g' + this._next++;
            if (token) this._tokens.set(token, pid);
        }
        this._dropLink(pid, true);      // the same person on a new link: the old one is stale
        this._people.set(pid, { pid, name: cleanName(name) || 'Guest', avatar: cleanAvatar(avatar),
                                color: this._colorFor(pid, old && old.color), connected: true });
        this._attach(pid, peer, true);
        this.send(pid, { type: 'room-welcome', pid, roster: this.roster });
        for (const p of this._people.values()) {
            if (p.pid !== 'h' && p.pid !== pid && p.connected && this.links.has(p.pid)) this.send(pid, { type: 'mesh-connect', to: p.pid });
        }
        this._rosterChanged(pid);
        this.onLinkUp?.(pid, peer);
        return pid;
    }

    /** Host: sends {type: 'bye', reason: 'removed'} to that guest, closes the link, drops it from the roster. */
    remove(pid) {
        if (!this.isHost || pid === 'h' || !this._people.has(pid)) return;
        this._people.delete(pid);
        const peer = this.links.get(pid);
        if (peer) {
            peer.send({ type: 'bye', reason: 'removed' });
            this._dropLink(pid, true, true);
        }
        this._rosterChanged();
    }

    /**
     * Guest: takes over the link to the host after the handshake. Resolves on 'room-welcome'; rejects
     * (error.reason: 'closed' | 'full' | 'removed' | 'ended' | 'left') if the link ends first. A guest that
     * lost the host link calls it again with the new link.
     * @returns {Promise<{pid: string, roster: object[]}>}
     */
    join(peer) {
        if (this.isHost) throw new Error('The host does not join');
        if (this._state === 'joining' || this._state === 'joined') throw new Error('Already in the room');
        this._state = 'joining';
        this._pid = null;
        this._roster = [];
        return new Promise((resolve, reject) => {
            this._join = { resolve, reject };
            this._attach('h', peer, false);
        });
    }

    /** Reliable; long JSON is split into 'part' messages. Returns false when there is no link to pid. */
    send(pid, msg) {
        const peer = this.links.get(pid);
        if (!peer) return false;
        const text = JSON.stringify(msg);
        if (text.length <= PART) {
            peer.send(msg);
            return true;
        }
        const id = ++this._partId, n = Math.ceil(text.length / PART);
        for (let i = 0; i < n; i++) peer.send({ type: 'part', id, i, n, data: text.slice(i * PART, (i + 1) * PART) });
        return true;
    }

    /** Arrives as {type: 'canvas-binary', buffer}. */
    sendBinary(pid, buffer) {
        const peer = this.links.get(pid);
        if (!peer) return false;
        peerSendBinary(peer, buffer);
        return true;
    }

    /** To every open link. */
    broadcast(msg) {
        for (const pid of [...this.links.keys()]) this.send(pid, msg);
    }

    /** The unreliable channel (pointers). */
    sendLive(pid, bytes) {
        this.links.get(pid)?.sendLive(bytes);
    }

    /** fn(msg, fromPid); one handler per type (null removes it). Messages that waited for it follow. */
    on(type, fn) {
        if (!fn) {
            this._handlers.delete(type);
            return;
        }
        this._handlers.set(type, fn);
        if (this._held.length && !this._flushQueued) {
            // after the caller's other on() calls, so that held messages of several types keep their order
            this._flushQueued = true;
            queueMicrotask(() => this._flushHeld());
        }
    }

    /** For perfect negotiation on the link to pid: the later-admitted side (the higher pid) is polite. */
    isPolite(pid) {
        return rank(this._pid) > rank(pid);
    }

    /** A rename or a new avatar: everyone gets the new roster. */
    setMe({ name, avatar } = {}) {
        this._me = { name: cleanName(name) || this._me.name, avatar: cleanAvatar(avatar) };
        if (this.isHost) {
            Object.assign(this._people.get('h'), this._me);
            this._rosterChanged();
        } else if (this._state === 'joined') {
            this.send('h', { type: 'profile', ...this._me });
        }
    }

    /** Leaves: 'ended' (host) or 'left' (guest) goes to every link in a bye. No onLinkDown follows. */
    close(reason) {
        if (this._state === 'closed') return;
        const r = this.isHost ? 'ended' : 'left';
        if (reason && reason !== r) console.warn('collab: room closed with', r, 'instead of', reason);
        for (const [pid, peer] of [...this.links]) {
            peer.send({ type: 'bye', reason: r });
            this._dropLink(pid, false, true);
        }
        this._endJoin('left');
        this._forgetAll();
        this._state = 'closed';
    }

    // ── links ────────────────────────────────────────────────────────────────

    _attach(pid, peer, liveOpener) {
        this.links.set(pid, peer);
        let parts = null;
        peer.onmessage = (raw) => {
            if (this.links.get(pid) !== peer || !raw || typeof raw !== 'object') return;
            let msg = raw;
            if (msg.type === 'part') {
                if (!Number.isInteger(msg.i) || !Number.isInteger(msg.n) || typeof msg.data !== 'string') return;
                if (msg.i === 0) parts = { id: msg.id, n: msg.n, chunks: [] };
                if (!parts || parts.id !== msg.id || parts.chunks.length !== msg.i) { parts = null; return; }
                parts.chunks.push(msg.data);
                if (parts.chunks.length < parts.n) return;
                try { msg = JSON.parse(parts.chunks.join('')); } catch { msg = null; }
                parts = null;
                if (!msg || typeof msg !== 'object') return;
            }
            this._receive(pid, msg);
        };
        peer.onclose = () => this._linkClosed(pid, peer);
        peer.onlive = (data) => this.onLive?.(pid, data);
        if (liveOpener && typeof peer.openLiveChannel === 'function') {
            try { Promise.resolve(peer.openLiveChannel()).catch(() => {}); } catch { /* no live channel: no pointers */ }
        }
    }

    /** Takes the link out (closing it, after a bye has gone out when `linger`). */
    _dropLink(pid, notify, linger = false) {
        const peer = this.links.get(pid);
        if (!peer) return;
        this.links.delete(pid);
        peer.onclose = null;
        peer.onmessage = null;
        peer.onlive = null;
        if (linger) setTimeout(() => closeQuietly(peer), CLOSE_DELAY);
        else closeQuietly(peer);
        if (notify) this.onLinkDown?.(pid);
    }

    _linkClosed(pid, peer) {
        if (this.links.get(pid) !== peer) return;
        this._dropLink(pid, true);
        if (this.isHost) {
            const p = this._people.get(pid);
            if (p) {
                p.connected = false;
                this._rosterChanged();
            }
        } else if (pid === 'h') {
            this._lost();
        } else if (this._eligible(pid) && this.isPolite(pid)) {
            this._schedule(pid);
        }
    }

    // ── receiving ────────────────────────────────────────────────────────────

    _receive(from, msg) {
        const type = msg.type;
        if (typeof type !== 'string') return;
        if (OWN.has(type)) {
            if (this.isHost) this._hostMessage(from, msg);
            else this._guestMessage(from, msg);
            return;
        }
        const fn = this._handlers.get(type);
        if (fn) {
            fn(msg, from);
            return;
        }
        this._held.push({ msg, from });
        if (this._held.length > HELD_MAX) this._held.shift();
    }

    _flushHeld() {
        this._flushQueued = false;
        const held = this._held;
        this._held = [];
        const keep = [];
        for (const h of held) {
            const fn = this._handlers.get(h.msg.type);
            if (fn) fn(h.msg, h.from);
            else keep.push(h);
        }
        this._held = keep.concat(this._held);
    }

    // ── host ─────────────────────────────────────────────────────────────────

    _hostMessage(from, msg) {
        const who = this._people.get(from);
        if (!who || from === 'h') return;
        switch (msg.type) {
        case 'relay': {
            const to = msg.to, p = msg.payload;
            if (!this._linkedGuest(to) || to === from) return;
            if (!p || (p.kind !== 'offer' && p.kind !== 'answer') || typeof p.blob !== 'string') return;
            const n = Number.isSafeInteger(p.n) ? p.n : 0;
            this.send(to, { type: 'relay', from, payload: { kind: p.kind, blob: p.blob, n } });
            return;
        }
        case 'mesh-connect':
            if (this._linkedGuest(msg.to) && msg.to !== from) this.send(from, { type: 'mesh-connect', to: msg.to });
            return;
        case 'profile':
            who.name = cleanName(msg.name) || who.name;
            who.avatar = cleanAvatar(msg.avatar);
            this._rosterChanged();
            return;
        case 'bye':
            this.onBye?.(from, 'left');
            this._people.delete(from);
            this._dropLink(from, true);
            this._rosterChanged();
            return;
        }
    }

    _linkedGuest(pid) {
        return pid !== 'h' && !!this._people.get(pid)?.connected && this.links.has(pid);
    }

    _rosterChanged(except) {
        const roster = this.roster;
        for (const pid of [...this.links.keys()]) if (pid !== except) this.send(pid, { type: 'roster', roster });
        this.onRoster?.(this.roster);
    }

    _colorFor(pid, previous) {
        const others = [...this._people.values()].filter(p => p.pid !== pid);
        const taken = new Set(others.map(p => p.color));
        const live = new Set(others.filter(p => p.connected).map(p => p.color));
        if (previous && !live.has(previous)) return previous;
        return PARTICIPANT_COLORS.find(c => !taken.has(c)) || PARTICIPANT_COLORS.find(c => !live.has(c))
            || PARTICIPANT_COLORS[rank(pid) % MAX_PEOPLE];
    }

    // ── guest ────────────────────────────────────────────────────────────────

    _guestMessage(from, msg) {
        if (from !== 'h') {
            // another guest may only say goodbye; roster, mesh and relay messages come from the host
            if (msg.type === 'bye') this._guestLeft(from);
            return;
        }
        switch (msg.type) {
        case 'room-welcome':
            this._welcome(msg);
            return;
        case 'roster':
            if (this._state === 'joined') this._setRoster(msg.roster);
            return;
        case 'mesh-connect':
            if (this._state === 'joined') this._meshConnect(msg.to);
            return;
        case 'relay':
            if (this._state === 'joined') this._relayed(msg.from, msg.payload);
            return;
        case 'bye':
            this._hostBye(msg.reason);
            return;
        }
    }

    _welcome(msg) {
        const roster = cleanRoster(msg.roster);
        if (this._state !== 'joining' || !roster || !PID.test(String(msg.pid)) || msg.pid === 'h') return;
        this._pid = msg.pid;
        this._state = 'joined';
        const join = this._join;
        this._join = null;
        this._setRoster(roster);
        this.onLinkUp?.('h', this.links.get('h'));
        join.resolve({ pid: this._pid, roster: this.roster });
    }

    _setRoster(list) {
        const roster = cleanRoster(list);
        if (!roster) return;
        this._roster = roster;
        const here = new Map(roster.map(p => [p.pid, p]));
        // a person removed, gone or disconnected (their session is lost): no link to them
        for (const pid of [...this.links.keys()]) if (pid !== 'h' && !here.get(pid)?.connected) this._dropLink(pid, true);
        for (const pid of [...this._mesh.keys()]) if (!this._eligible(pid)) this._forget(pid);
        // a lower pid offers to me when it arrives; if no link comes, I ask after a link's time
        for (const p of roster) {
            if (this._eligible(p.pid) && this.isPolite(p.pid) && !this.links.has(p.pid) && !this._mesh.has(p.pid)) {
                this._schedule(p.pid, LINK_TIMEOUT);
            }
        }
        this.onRoster?.(this.roster);
    }

    _guestLeft(pid) {
        this.onBye?.(pid, 'left');
        this._forget(pid);
        this._dropLink(pid, true);
        const before = this._roster.length;
        this._roster = this._roster.filter(p => p.pid !== pid);
        if (this._roster.length !== before) this.onRoster?.(this.roster);
    }

    _hostBye(reason) {
        const r = (reason === 'removed' || reason === 'full') ? reason : 'ended';
        if (this._state === 'joined') this.onBye?.('h', r);
        this._endJoin(r);
        this._forgetAll();
        this._state = 'closed';
        for (const pid of [...this.links.keys()]) this._dropLink(pid, true);
    }

    /** The host link is gone: the session is lost (join() again to rejoin). */
    _lost() {
        this._endJoin('closed');
        this._forgetAll();
        this._state = 'lost';
        for (const pid of [...this.links.keys()]) this._dropLink(pid, true);
    }

    _endJoin(reason) {
        const join = this._join;
        this._join = null;
        if (join) join.reject(byeError(reason));
    }

    // ── guest↔guest links ────────────────────────────────────────────────────

    _eligible(pid) {
        return this._state === 'joined' && pid !== 'h' && pid !== this._pid
            && !!this._roster.find(p => p.pid === pid && p.connected);
    }

    _meshState(pid) {
        let st = this._mesh.get(pid);
        if (!st) {
            st = { attempt: null, timer: 0, delay: RELINK_FIRST };
            this._mesh.set(pid, st);
        }
        return st;
    }

    /** Asks the host for a link to pid after `ms` (default: the current backoff). */
    _schedule(pid, ms) {
        const st = this._meshState(pid);
        clearTimeout(st.timer);
        st.timer = setTimeout(() => this._relink(pid), ms === undefined ? st.delay : ms);
    }

    _relink(pid) {
        const st = this._mesh.get(pid);
        if (!st) return;
        st.timer = 0;
        if (!this._eligible(pid) || this.links.has(pid)) { this._forget(pid); return; }
        if (st.attempt) return;         // one is under way: its end decides
        this._begin(pid, 'request');
        st.delay = Math.min(st.delay * 2, RELINK_MAX);
        this.send('h', { type: 'mesh-connect', to: pid });
    }

    /** A new attempt at a link to pid ('request' | 'offer' | 'answer'), replacing any other. */
    _begin(pid, kind) {
        const st = this._meshState(pid);
        this._abandon(st);
        const a = { kind, id: ++this._attemptId, n: 0, pc: null, dc: null, peer: null, answered: false, timer: 0 };
        a.timer = setTimeout(() => this._failed(pid, a), LINK_TIMEOUT);
        st.attempt = a;
        return a;
    }

    _current(pid, a) {
        return this._state === 'joined' && this._mesh.get(pid)?.attempt === a;
    }

    _abandon(st) {
        const a = st.attempt;
        if (!a) return;
        st.attempt = null;
        clearTimeout(a.timer);
        closeQuietly(a.peer, a.pc);
    }

    _failed(pid, a) {
        const st = this._mesh.get(pid);
        if (!st || st.attempt !== a) return;
        this._abandon(st);
        if (this._eligible(pid) && this.isPolite(pid) && !this.links.has(pid)) this._schedule(pid);
        else if (!st.timer) this._mesh.delete(pid);
    }

    _forget(pid) {
        const st = this._mesh.get(pid);
        if (!st) return;
        clearTimeout(st.timer);
        this._abandon(st);
        this._mesh.delete(pid);
    }

    _forgetAll() {
        for (const pid of [...this._mesh.keys()]) this._forget(pid);
    }

    _meshConnect(to) {
        if (!this._eligible(to) || this.links.has(to)) return;
        const a = this._mesh.get(to)?.attempt;
        if (a && a.kind !== 'request') return;      // a link to `to` is already being made
        this._offer(to);
    }

    async _offer(to) {
        const a = this._begin(to, 'offer');
        let o;
        try {
            o = await this._signal.offerSession();
        } catch {
            this._failed(to, a);
            return;
        }
        if (!this._current(to, a)) { closeQuietly(null, o.pc); return; }
        a.pc = o.pc;
        a.dc = o.dc;
        a.n = a.id;
        a.peer = this._makePeer(o.pc, o.dc);        // made now, so that nothing arriving early is lost
        a.peer.onclose = () => this._failed(to, a);
        this.send('h', { type: 'relay', to, payload: { kind: 'offer', blob: o.offerBlob, n: a.n } });
    }

    _relayed(from, payload) {
        if (!payload || typeof payload.blob !== 'string' || !this._eligible(from)) return;
        if (payload.kind === 'offer') this._answer(from, payload.blob, payload.n);
        else if (payload.kind === 'answer') this._complete(from, payload.blob, payload.n);
    }

    async _answer(from, blob, n) {
        const mine = this._mesh.get(from)?.attempt;
        if (mine && mine.kind === 'offer' && !this.isPolite(from)) return;    // both offered: the impolite side's offer wins
        this._dropLink(from, true);     // the other side is re-linking: this link is stale
        const a = this._begin(from, 'answer');
        let ans;
        try {
            ans = await this._signal.answerSession(blob);
        } catch {
            this._failed(from, a);
            return;
        }
        if (!this._current(from, a)) { closeQuietly(null, ans.pc); return; }
        a.pc = ans.pc;
        this.send('h', { type: 'relay', to: from, payload: { kind: 'answer', blob: ans.answerBlob, n } });
        let dc;
        try {
            dc = await ans.channel;
        } catch {
            this._failed(from, a);
            return;
        }
        if (!this._current(from, a)) { try { dc.close(); } catch { /* closed */ } return; }
        a.dc = dc;
        a.peer = this._makePeer(ans.pc, dc);        // before the open, so the offerer's live channel is caught
        a.peer.onclose = () => this._failed(from, a);
        try {
            await whenOpen(dc);
        } catch {
            this._failed(from, a);
            return;
        }
        if (this._current(from, a)) this._linkUp(from, a, false);
    }

    async _complete(from, blob, n) {
        const a = this._mesh.get(from)?.attempt;
        if (!a || a.kind !== 'offer' || !a.pc || a.answered || n !== a.n) return;
        a.answered = true;
        try {
            await this._signal.completeSession(a.pc, blob);
            await whenOpen(a.dc);
        } catch {
            this._failed(from, a);
            return;
        }
        if (this._current(from, a)) this._linkUp(from, a, true);
    }

    _linkUp(pid, a, liveOpener) {
        const st = this._mesh.get(pid);
        clearTimeout(a.timer);
        clearTimeout(st.timer);
        this._mesh.delete(pid);
        this._dropLink(pid, true);
        this._attach(pid, a.peer, liveOpener);
        this.onLinkUp?.(pid, a.peer);
    }
}
