// Perfect negotiation (js/collab/negotiate.js) between two fake RTCPeerConnections.
//
// The fake keeps the parts of the JSEP state machine the pattern depends on: an operation chain,
// the signalling states, negotiationneeded fired only in 'stable', rollback, and no implicit
// rollback (setRemoteDescription(offer) in have-local-offer fails, as on older Safari). An offer
// carries the offerer's tracks; an answer cannot add tracks, so a side whose offer was rolled back
// must offer again.
import { describe, it, expect } from 'vitest';
import { Negotiator } from '../js/collab/negotiate.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function stateError(msg) {
    const e = new Error(msg);
    e.name = 'InvalidStateError';
    return e;
}

class FakePC {
    constructor(name) {
        this.name = name;
        this.signalingState = 'stable';
        this.localDescription = null;
        this.remoteDescription = null;
        this.onnegotiationneeded = null;
        this.onicecandidate = null;
        this.tracks = [];
        this.negotiated = new Set();   // own tracks the other side has accepted
        this.received = new Set();     // the other side's tracks seen in its offers
        this.rollbacks = 0;
        this._chain = Promise.resolve();
        this._pendingOffer = null;
        this._negQueued = false;
        this._seq = 0;
    }

    _op(fn) {
        const p = this._chain.then(fn);
        this._chain = p.catch(() => {}).then(() => this._checkNeg());
        return p;
    }

    _checkNeg() {
        if (this.signalingState !== 'stable' || this._negQueued) return;
        if (this.tracks.every(t => this.negotiated.has(t))) return;
        this._negQueued = true;
        setTimeout(() => {
            this._negQueued = false;
            if (this.signalingState === 'stable' && !this.tracks.every(t => this.negotiated.has(t))) {
                this.onnegotiationneeded?.();
            }
        }, 0);
    }

    addTrack(id) {
        this.tracks.push(id);
        this._checkNeg();
    }

    setLocalDescription(desc) {
        return this._op(() => {
            const type = desc?.type ?? (this.signalingState === 'have-remote-offer' ? 'answer' : 'offer');
            if (type === 'rollback') {
                if (this.signalingState !== 'have-local-offer') throw stateError('rollback in ' + this.signalingState);
                this.rollbacks++;
                this.signalingState = 'stable';
                this.localDescription = this._stableLocal ?? null;
                this._pendingOffer = null;
                return;
            }
            if (type === 'offer') {
                if (this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
                    throw stateError('offer in ' + this.signalingState);
                }
                this._pendingOffer = [...this.tracks];
                this.localDescription = { type, sdp: JSON.stringify({ from: this.name, tracks: this._pendingOffer, n: ++this._seq }) };
                this.signalingState = 'have-local-offer';
            } else {
                if (this.signalingState !== 'have-remote-offer') throw stateError('answer in ' + this.signalingState);
                this.localDescription = { type, sdp: JSON.stringify({ from: this.name, tracks: [], n: ++this._seq }) };
                this._stableLocal = this.localDescription;
                this.signalingState = 'stable';
            }
            setTimeout(() => this.onicecandidate?.({ candidate: { candidate: `${this.name}-${this._seq}`, sdpMid: '0' } }), 0);
        });
    }

    setRemoteDescription(desc) {
        return this._op(() => {
            const body = JSON.parse(desc.sdp);
            if (desc.type === 'offer') {
                if (this.signalingState !== 'stable') throw stateError('remote offer in ' + this.signalingState);
                for (const t of body.tracks) this.received.add(t);
                this.signalingState = 'have-remote-offer';
            } else {
                if (this.signalingState !== 'have-local-offer') throw stateError('remote answer in ' + this.signalingState);
                for (const t of this._pendingOffer) this.negotiated.add(t);
                this._pendingOffer = null;
                this._stableLocal = this.localDescription;
                this.signalingState = 'stable';
            }
            this.remoteDescription = { type: desc.type, sdp: desc.sdp };
        });
    }

    addIceCandidate(c) {
        return this._op(() => {
            if (!this.remoteDescription) throw stateError('candidate without remote description');
            this.lastCandidate = c;
        });
    }
}

function seededRandom(seed) {
    return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
}

// Two negotiators over an ordered, JSON-serialised channel with per-message random delay
function connect(rnd = () => 0, guestPolite = true) {
    const a = new FakePC('host'), b = new FakePC('guest');
    let inFlight = 0;
    const link = (to) => {
        let tail = Promise.resolve();
        return msg => {
            const wire = JSON.stringify(msg);
            inFlight++;
            const delay = Math.floor(rnd() * 4);
            tail = tail.then(() => sleep(delay)).then(() => to.n.handle(JSON.parse(wire))).finally(() => { inFlight--; });
        };
    };
    const ends = { a: { pc: a }, b: { pc: b } };
    ends.a.n = new Negotiator(a, { polite: false, send: link(ends.b) });
    ends.b.n = new Negotiator(b, { polite: guestPolite, send: link(ends.a) });
    ends.settled = async () => {
        for (let i = 0; i < 400; i++) {
            await sleep(2);
            const done = inFlight === 0 && !a._negQueued && !b._negQueued
                && !ends.a.n.makingOffer && !ends.b.n.makingOffer
                && a.signalingState === 'stable' && b.signalingState === 'stable'
                && a.tracks.every(t => a.negotiated.has(t)) && b.tracks.every(t => b.negotiated.has(t));
            if (done) return true;
        }
        return false;
    };
    return ends;
}

describe('Negotiator (perfect negotiation)', () => {
    it('renegotiates a track added on one side', async () => {
        const { a, b, settled } = connect();
        a.pc.addTrack('host-mic');
        expect(await settled()).toBe(true);
        expect([...b.pc.received]).toEqual(['host-mic']);
        expect(a.pc.rollbacks + b.pc.rollbacks).toBe(0);
        expect(b.pc.lastCandidate).toBeTruthy();   // ICE travels too
    });

    it('glare: the polite side rolls back, both end stable with both tracks', async () => {
        const { a, b, settled } = connect();
        a.pc.addTrack('host-mic');
        b.pc.addTrack('guest-mic');   // same tick: both make an offer
        expect(await settled()).toBe(true);
        expect(b.pc.rollbacks).toBe(1);      // polite guest rolled its offer back
        expect(a.pc.rollbacks).toBe(0);      // impolite host ignored the guest's offer
        expect([...a.pc.received]).toEqual(['guest-mic']);
        expect([...b.pc.received]).toEqual(['host-mic']);
    });

    it('control: with no polite side, glare deadlocks (the check above can fail)', async () => {
        const { a, b, settled } = connect(undefined, false);
        a.pc.addTrack('host-mic');
        b.pc.addTrack('guest-mic');
        expect(await settled()).toBe(false);
        expect(a.pc.signalingState).toBe('have-local-offer');
        expect(b.pc.signalingState).toBe('have-local-offer');
    });

    it('converges under random message delays and repeated glare (100 seeds)', async () => {
        for (let seed = 1; seed <= 100; seed++) {
            const rnd = seededRandom(seed);
            const { a, b, settled } = connect(rnd);
            const steps = [];
            for (let i = 0; i < 3; i++) {
                steps.push(sleep(Math.floor(rnd() * 6)).then(() => a.pc.addTrack(`host-${i}`)));
                steps.push(sleep(Math.floor(rnd() * 6)).then(() => b.pc.addTrack(`guest-${i}`)));
            }
            await Promise.all(steps);
            expect(await settled(), `seed ${seed}`).toBe(true);
            expect([...a.pc.received].sort(), `seed ${seed}`).toEqual(['guest-0', 'guest-1', 'guest-2']);
            expect([...b.pc.received].sort(), `seed ${seed}`).toEqual(['host-0', 'host-1', 'host-2']);
            expect(a.pc.rollbacks, `seed ${seed}`).toBe(0);
        }
    });

    it('close() detaches only its own handlers and ignores later messages', async () => {
        const { a, b } = connect();
        a.n.close();
        expect(a.pc.onnegotiationneeded).toBe(null);
        expect(a.pc.onicecandidate).toBe(null);
        const other = () => {};
        b.pc.onicecandidate = other;
        b.n.close();
        expect(b.pc.onicecandidate).toBe(other);
        await a.n.handle({ type: 'sdp', description: { type: 'offer', sdp: JSON.stringify({ tracks: ['x'] }) } });
        expect(a.pc.signalingState).toBe('stable');
    });
});
