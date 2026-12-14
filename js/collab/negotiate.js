// Renegotiation over the existing data channel ("perfect negotiation", W3C WebRTC §10.7).
//
// The link swap in signal.js is one-shot: tracks added after the connection is up (microphone,
// camera) must renegotiate through the session's reliable channel. Both sides run the same code;
// on glare (both offer at once) the impolite side ignores the incoming offer and the polite side
// rolls its own offer back and answers.
//
// Messages: {type:'sdp', description:{type, sdp}} and {type:'ice', candidate}.

function plain(description) {
    return { type: description.type, sdp: description.sdp };
}

// setLocalDescription() without an argument creates the right offer or answer itself; older
// Safari only takes an explicit description
async function setLocal(pc) {
    try {
        await pc.setLocalDescription();
    } catch (err) {
        if (err?.name !== 'TypeError') throw err;
        const description = pc.signalingState === 'have-remote-offer'
            ? await pc.createAnswer() : await pc.createOffer();
        await pc.setLocalDescription(description);
    }
}

export class Negotiator {
    constructor(pc, { polite, send }) {
        this.pc = pc;
        this.polite = !!polite;
        this._send = send;
        this.makingOffer = false;
        this.ignoreOffer = false;
        this.isSettingRemoteAnswerPending = false;
        this._closed = false;

        this._onNegotiationNeeded = async () => {
            try {
                this.makingOffer = true;
                await setLocal(pc);
                if (!this._closed) this._send({ type: 'sdp', description: plain(pc.localDescription) });
            } catch (err) {
                if (!this._closed) console.warn('negotiate: offer failed', err);
            } finally {
                this.makingOffer = false;
            }
        };
        this._onIceCandidate = ({ candidate }) => {
            if (!candidate || this._closed) return;
            this._send({ type: 'ice', candidate: candidate.toJSON ? candidate.toJSON() : candidate });
        };
        pc.onnegotiationneeded = this._onNegotiationNeeded;
        pc.onicecandidate = this._onIceCandidate;
    }

    async handle(msg) {
        if (this._closed) return;
        const pc = this.pc;
        try {
            if (msg.type === 'sdp') {
                const description = msg.description;
                const readyForOffer = !this.makingOffer
                    && (pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
                const offerCollision = description.type === 'offer' && !readyForOffer;
                this.ignoreOffer = !this.polite && offerCollision;
                if (this.ignoreOffer) return;

                if (offerCollision) {
                    // explicit rollback: implicit rollback in setRemoteDescription is newer than iOS 15.
                    // Queued behind a pending setLocalDescription(offer) by the pc's operation chain.
                    await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
                }
                this.isSettingRemoteAnswerPending = description.type === 'answer';
                try {
                    await pc.setRemoteDescription(description);
                } finally {
                    this.isSettingRemoteAnswerPending = false;
                }
                if (description.type === 'offer') {
                    await setLocal(pc);
                    if (!this._closed) this._send({ type: 'sdp', description: plain(pc.localDescription) });
                }
            } else if (msg.type === 'ice') {
                try {
                    await pc.addIceCandidate(msg.candidate);
                } catch (err) {
                    if (!this.ignoreOffer) throw err;   // candidates of an ignored offer are expected to fail
                }
            }
        } catch (err) {
            if (!this._closed) console.warn('negotiate:', msg.type, err);
        }
    }

    close() {
        this._closed = true;
        if (this.pc.onnegotiationneeded === this._onNegotiationNeeded) this.pc.onnegotiationneeded = null;
        if (this.pc.onicecandidate === this._onIceCandidate) this.pc.onicecandidate = null;
    }
}
