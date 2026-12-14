// Voice and camera for a room of up to 8 people: one capture, sent on every direct link.
//
// Audio is room-wide and never depends on the canvas shown. In group audio my microphone goes to
// every link and everyone's voice plays. In a private call between A and B, A sends only on the A↔B
// link (the other links' senders carry no track) and hears only B; B does the same. Mute states are
// kept across a call. Nobody else hears the call, and the call's audio is never recorded.
//
// Each link has one audio and one video sender, added on first use and then reused with
// replaceTrack (no renegotiation for mute, call or camera toggles after the first).
// Remote audio plays through one hidden <audio> element (iOS unlocks one element in the Join or
// Allow tap); a private call takes the other people's tracks out of its stream.
//
// Messages, on the direct link between the two people:
//   call {phase: 'ask' | 'accept' | 'decline' | 'end' | 'busy'}
// and broadcast to everyone, so that everyone sees who is in a call (not what is said):
//   audience {mode: 'group' | 'call', with}

const MIC_CONSTRAINTS = { audio: { echoCancellation: true, noiseSuppression: true } };
const CAMERA_CONSTRAINTS = {
    video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 320 }, frameRate: { ideal: 15 } },
};
const ASK_TIMEOUT = 30000;

let audioEl = null;
let audioStream = null;

function sharedAudio() {
    if (!audioEl && typeof document !== 'undefined') {
        audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.setAttribute('playsinline', '');
        audioEl.hidden = true;
        audioEl.dataset.collab = 'audio';
        document.body.appendChild(audioEl);
    }
    return audioEl;
}

function playAudio() {
    if (!audioStream) audioStream = new MediaStream();
    const el = sharedAudio();
    if (!el) return;
    if (el.srcObject !== audioStream) el.srcObject = audioStream;
    const p = el.play();
    if (p && p.catch) p.catch(() => {});
}

function friendlyError(device, err) {
    switch (err?.name) {
        case 'NotAllowedError':
        case 'SecurityError':
            return new Error(`Permission for the ${device} was denied. Allow it in the browser settings and try again.`);
        case 'NotFoundError':
        case 'OverconstrainedError':
            return new Error(`No ${device} was found on this device.`);
        case 'NotReadableError':
        case 'AbortError':
            return new Error(`The ${device} is in use by another app.`);
        default:
            return new Error(`Could not start the ${device}${err?.message ? `: ${err.message}` : '.'}`);
    }
}

async function capture(device, constraints) {
    if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(`The ${device} needs a secure (https) connection.`);
    }
    try {
        return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
        throw friendlyError(device, err);
    }
}

/** The microphone alone (a recording made without a session): the same settings and error texts. */
export function captureMicrophone() {
    return capture('microphone', MIC_CONSTRAINTS);
}

/** One direct link's senders and the remote tracks that arrive on it. */
class LinkMedia {
    constructor(pid, peer, owner) {
        this.pid = pid;
        this.peer = peer;
        this.pc = peer.pc;
        this.senders = { audio: null, video: null };
        this.remoteAudio = new Set();
        this.remoteVideo = null;        // {track, stream, live}
        this._owner = owner;
        this._cleanups = [];
        this._onTrack = (e) => owner._remoteTrack(this, e.track, e.streams?.[0]);
        this.pc.addEventListener('track', this._onTrack);
        for (const r of this.pc.getReceivers?.() || []) {
            if (r.track && r.track.readyState === 'live') owner._remoteTrack(this, r.track, null);
        }
    }

    listen(target, type, fn) {
        target.addEventListener(type, fn);
        this._cleanups.push(() => target.removeEventListener(type, fn));
    }

    /** Puts `track` (or nothing) on this link's sender of `kind`. */
    setTrack(kind, track, stream) {
        if (this.pc.signalingState === 'closed') return;
        const sender = this.senders[kind];
        if (!sender) {
            if (track) this.senders[kind] = this.peer.addTrack(track, stream);
            return;
        }
        if (sender.track === track) return;
        sender.replaceTrack(track).catch(() => {});
        if (track && stream && sender.setStreams) {
            try { sender.setStreams(stream); } catch { /* older browsers */ }
        }
    }

    destroy() {
        this.pc.removeEventListener('track', this._onTrack);
        for (const fn of this._cleanups) fn();
        this._cleanups = [];
    }
}

export class RoomMedia {
    /** Can be called before a RoomMedia exists (the Join tap comes before the connection). */
    static unlockAudio() {
        playAudio();
    }

    /**
     * @param {{send: (pid: string, msg: object) => void, broadcast: (msg: object) => void}} room
     */
    constructor(room) {
        this._room = room;
        this._links = new Map();        // pid → LinkMedia
        this._mic = null;               // {stream, track}
        this._cam = null;
        this._muted = false;
        this._pending = { mic: null, cam: null };
        this._gen = { mic: 0, cam: 0 };
        this._call = null;              // {with, state: 'asking' | 'asked' | 'on', timer}
        this._audience = new Map();     // pid → {mode, with}
        this._destroyed = false;
        this.onStateChange = null;      // my mic, camera, call or someone's audience changed
        this.onRemoteVideo = null;      // fn(pid, stream | null)
        this.onRemoteAudio = null;      // fn(track, pid): a voice I can hear now (group audio, for the recording)
        this.onCallAsk = null;          // fn(pid): pid asks me for a private call; answer with acceptCall/declineCall
        this.onCallEvent = null;        // fn(kind: 'declined' | 'busy' | 'ended' | 'no-answer' | 'started', pid)
        if (!audioStream) audioStream = new MediaStream();
    }

    // ── links ─────────────────────────────────────────────────────────────────

    addLink(pid, peer) {
        this.removeLink(pid);
        const link = new LinkMedia(pid, peer, this);
        this._links.set(pid, link);
        this._sendTo(link);
    }

    removeLink(pid) {
        const link = this._links.get(pid);
        if (!link) return;
        this._links.delete(pid);
        for (const t of link.remoteAudio) audioStream.removeTrack(t);
        if (link.remoteVideo?.live) this.onRemoteVideo?.(pid, null);
        link.destroy();
        this._audience.delete(pid);
        if (this._call && this._call.with === pid) this._endCall('ended', false);
    }

    // ── state ─────────────────────────────────────────────────────────────────

    get micState() {
        if (!this._mic) return 'off';
        return this._muted ? 'muted' : 'live';
    }

    get cameraState() {
        return this._cam ? 'on' : 'off';
    }

    get micStream() {
        return this._mic ? this._mic.stream : null;
    }

    /** {mode: 'group'} or {mode: 'call', with: pid, state: 'asking' | 'asked' | 'on'}. */
    get call() {
        return this._call ? { mode: 'call', with: this._call.with, state: this._call.state } : { mode: 'group' };
    }

    /** Whether my audio is in a private call now (a recording pauses its audio meanwhile). */
    get inCall() {
        return !!this._call && this._call.state === 'on';
    }

    /** What another person announced: {mode: 'group'} or {mode: 'call', with}. */
    audienceOf(pid) {
        return this._audience.get(pid) || { mode: 'group' };
    }

    /** Voices I hear in group audio now (the recording mixes these; none during a private call). */
    get groupAudioTracks() {
        if (this.inCall) return [];
        const out = [];
        for (const link of this._links.values()) {
            if (this.audienceOf(link.pid).mode === 'call') continue;
            for (const t of link.remoteAudio) if (t.readyState === 'live') out.push(t);
        }
        return out;
    }

    /** pid's voice tracks as they arrive here, whatever the audience (a recording mixes those in group audio). */
    tracksOf(pid) {
        const link = this._links.get(pid);
        return link ? [...link.remoteAudio].filter(t => t.readyState === 'live') : [];
    }

    unlockAudio() {
        playAudio();
    }

    // ── microphone and camera ─────────────────────────────────────────────────

    async micOn() {
        if (this._mic) { this.setMuted(false); return; }
        this._muted = false;
        return this._start('mic', 'microphone', MIC_CONSTRAINTS);
    }

    micOff() {
        this._gen.mic++;
        this._stop('mic');
        this._muted = false;
    }

    setMuted(muted) {
        if (!this._mic) return;
        this._muted = !!muted;
        this._mic.track.enabled = !this._muted;
        this.onStateChange?.();
    }

    async cameraOn() {
        if (this._cam) return;
        return this._start('cam', 'camera', CAMERA_CONSTRAINTS);
    }

    cameraOff() {
        this._gen.cam++;
        this._stop('cam');
    }

    _start(kind, device, constraints) {
        if (this._pending[kind]) return this._pending[kind];
        const gen = this._gen[kind];
        this._pending[kind] = capture(device, constraints).then((stream) => {
            const track = stream.getTracks()[0];
            if (this._destroyed || gen !== this._gen[kind]) {
                for (const t of stream.getTracks()) t.stop();
                return;
            }
            this[`_${kind}`] = { stream, track };
            if (kind === 'mic') track.enabled = !this._muted;
            track.addEventListener('ended', () => {
                if (this[`_${kind}`]?.track !== track) return;
                if (kind === 'mic') this.micOff(); else this.cameraOff();
                this.onStateChange?.();
            });
            for (const link of this._links.values()) this._sendTo(link);
            this.onStateChange?.();
        }).finally(() => { this._pending[kind] = null; });
        return this._pending[kind];
    }

    _stop(kind) {
        const local = this[`_${kind}`];
        this[`_${kind}`] = null;
        if (!local) return;
        for (const link of this._links.values()) this._sendTo(link);
        for (const t of local.stream.getTracks()) t.stop();
    }

    /** What this link should carry: my microphone unless a private call excludes it; my camera. */
    _sendTo(link) {
        const audioOk = !this.inCall || this._call.with === link.pid;
        link.setTrack('audio', audioOk && this._mic ? this._mic.track : null, this._mic?.stream);
        link.setTrack('video', this._cam ? this._cam.track : null, this._cam?.stream);
    }

    // ── remote tracks ─────────────────────────────────────────────────────────

    _remoteTrack(link, track, stream) {
        if (this._destroyed) return;
        if (track.kind === 'audio') {
            if (!link.remoteAudio.has(track)) {
                link.remoteAudio.add(track);
                link.listen(track, 'ended', () => { link.remoteAudio.delete(track); audioStream.removeTrack(track); });
            }
            this._updateHearing();
            return;
        }
        if (track.kind !== 'video') return;
        if (link.remoteVideo?.track !== track) {
            const rv = { track, stream: new MediaStream([track]), live: false };
            link.remoteVideo = rv;
            const gone = () => {
                if (link.remoteVideo !== rv || !rv.live) return;
                rv.live = false;
                this.onRemoteVideo?.(link.pid, null);
            };
            const back = () => {
                if (link.remoteVideo !== rv || rv.live || track.readyState === 'ended') return;
                rv.live = true;
                this.onRemoteVideo?.(link.pid, rv.stream);
            };
            link.listen(track, 'ended', gone);
            link.listen(track, 'mute', gone);
            link.listen(track, 'unmute', back);
            if (stream) link.listen(stream, 'removetrack', (e) => { if (e.track === track) gone(); });
        }
        const rv = link.remoteVideo;
        if (!rv.live && !track.muted) {
            rv.live = true;
            this.onRemoteVideo?.(link.pid, rv.stream);
        }
    }

    /** The voices I should hear now: the call's other person, or everyone in group audio. */
    get audibleTracks() {
        const hear = [];
        for (const link of this._links.values()) {
            const audible = this.inCall ? this._call.with === link.pid : this.audienceOf(link.pid).mode !== 'call';
            if (audible) for (const t of link.remoteAudio) if (t.readyState === 'live') hear.push(t);
        }
        return hear;
    }

    /** Puts in the played stream exactly the voices I should hear now. */
    _updateHearing() {
        const hear = new Set(this.audibleTracks);
        for (const t of audioStream.getAudioTracks()) if (!hear.has(t)) audioStream.removeTrack(t);
        for (const t of hear) {
            if (!audioStream.getTracks().includes(t)) {
                audioStream.addTrack(t);
                if (!this.inCall) this.onRemoteAudio?.(t, this._pidOf(t));
            }
        }
        if (hear.size) playAudio();
    }

    _pidOf(track) {
        for (const link of this._links.values()) if (link.remoteAudio.has(track)) return link.pid;
        return null;
    }

    // ── private calls ─────────────────────────────────────────────────────────

    /** Asks pid for a private call. */
    startCall(pid) {
        if (this._call || !this._links.has(pid)) return false;
        this._call = { with: pid, state: 'asking', timer: setTimeout(() => this._endCall('no-answer', true), ASK_TIMEOUT) };
        this._room.send(pid, { type: 'call', phase: 'ask' });
        this.onStateChange?.();
        return true;
    }

    acceptCall() {
        if (!this._call || this._call.state !== 'asked') return;
        this._room.send(this._call.with, { type: 'call', phase: 'accept' });
        this._begin();
    }

    declineCall() {
        if (!this._call || this._call.state !== 'asked') return;
        this._room.send(this._call.with, { type: 'call', phase: 'decline' });
        this._clearCall();
    }

    /** Ends the call (either person can), or withdraws my request. */
    endCall() {
        if (!this._call) return;
        this._endCall('ended', true);
    }

    /** A 'call' or 'audience' message from pid. */
    handle(msg, pid) {
        if (msg.type === 'audience') {
            if (msg.mode === 'call') this._audience.set(pid, { mode: 'call', with: msg.with });
            else this._audience.delete(pid);
            this._updateHearing();
            this.onStateChange?.();
            return;
        }
        if (msg.type !== 'call') return;
        const c = this._call;
        switch (msg.phase) {
        case 'ask':
            if (c) { this._room.send(pid, { type: 'call', phase: 'busy' }); return; }
            this._call = { with: pid, state: 'asked', timer: setTimeout(() => this.declineCall(), ASK_TIMEOUT) };
            this.onStateChange?.();
            this.onCallAsk?.(pid);
            return;
        case 'accept':
            if (c && c.with === pid && c.state === 'asking') this._begin();
            return;
        case 'decline':
        case 'busy':
            if (c && c.with === pid && c.state === 'asking') {
                this._clearCall();
                this.onCallEvent?.(msg.phase === 'busy' ? 'busy' : 'declined', pid);
            }
            return;
        case 'end':
            if (c && c.with === pid) this._endCall('ended', false);
            return;
        }
    }

    _begin() {
        clearTimeout(this._call.timer);
        this._call.state = 'on';
        this._applyCall();
        this._room.broadcast({ type: 'audience', mode: 'call', with: this._call.with });
        this.onCallEvent?.('started', this._call.with);
    }

    _endCall(kind, tell) {
        const c = this._call;
        if (!c) return;
        if (tell) this._room.send(c.with, { type: 'call', phase: 'end' });
        const wasOn = c.state === 'on';
        this._clearCall();
        if (wasOn) this._room.broadcast({ type: 'audience', mode: 'group' });
        this.onCallEvent?.(kind, c.with);
    }

    _clearCall() {
        clearTimeout(this._call.timer);
        this._call = null;
        this._applyCall();
    }

    _applyCall() {
        for (const link of this._links.values()) this._sendTo(link);
        this._updateHearing();
        this.onStateChange?.();
    }

    destroy() {
        if (this._destroyed) return;
        if (this._call) this._endCall('ended', true);
        this.micOff();
        this.cameraOff();
        this._destroyed = true;
        for (const pid of [...this._links.keys()]) this.removeLink(pid);
        for (const t of audioStream.getTracks()) audioStream.removeTrack(t);
        if (audioEl) audioEl.pause();
        this.onStateChange = null;
        this.onRemoteVideo = null;
    }
}
