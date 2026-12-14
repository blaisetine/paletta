// Voice and camera over the session's existing RTCPeerConnection.
//
// Local tracks are added and removed on the live connection; the Negotiator (negotiate.js) picks
// up the resulting negotiationneeded and renegotiates over the data channel. Remote audio plays
// through one hidden <audio> element; remote video is handed to onRemoteVideo (video.js).
//
// The hidden <audio> element is shared by every controller and outlives destroy(): iOS lets an
// element play only after play() was called on it inside a user gesture (the Join / Allow tap),
// and a rejoin creates a new controller without a new tap.

const MIC_CONSTRAINTS = { audio: { echoCancellation: true, noiseSuppression: true } };
const CAMERA_CONSTRAINTS = {
    video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 320 }, frameRate: { ideal: 15 } },
};

let audioEl = null;
let audioStream = null;   // remote audio tracks of the current controller

function sharedAudio() {
    if (!audioEl) {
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
    const el = sharedAudio();
    if (!audioStream) audioStream = new MediaStream();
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

export class MediaController {
    // Can be called before any controller exists (the Join tap comes before the connection)
    static unlockAudio() {
        playAudio();
    }

    constructor({ peer, negotiator }) {
        this._peer = peer;
        this._negotiator = negotiator;   // renegotiates on negotiationneeded; kept for the owner's lifetime
        this._pc = peer.pc;
        this._mic = null;                // {stream, track}
        this._cam = null;
        this._micSender = null;          // kept after micOff so micOn reuses the transceiver
        this._camSender = null;
        this._micPending = null;
        this._camPending = null;
        this._gen = { mic: 0, cam: 0 };
        this._muted = false;
        this._destroyed = false;
        this._remoteVideo = null;        // {track, stream, live}
        this._remoteCleanups = [];
        this.onRemoteVideo = null;
        this.onRemoteAudio = null;       // fn(track): a remote audio track arrived (the recording mixes it in)
        this.onStateChange = null;       // optional: fires when mic/camera state changes on its own

        if (!audioStream) audioStream = new MediaStream();
        this._onTrack = e => this._addRemoteTrack(e.track, e.streams?.[0]);
        this._pc.addEventListener('track', this._onTrack);
    }

    get micState() {
        if (!this._mic) return 'off';
        return this._muted ? 'muted' : 'live';
    }

    get cameraState() {
        return this._cam ? 'on' : 'off';
    }

    /** The local microphone's stream while it is on (muted or not), else null. */
    get micStream() {
        return this._mic ? this._mic.stream : null;
    }

    /** Every remote audio track being played. */
    get remoteAudioTracks() {
        return audioStream ? audioStream.getAudioTracks().filter(t => t.readyState === 'live') : [];
    }

    unlockAudio() {
        playAudio();
    }

    async micOn() {
        if (this._mic) { this.setMuted(false); return; }
        if (!this._micPending) {
            this._muted = false;
            this._micPending = this._start('mic', 'microphone', MIC_CONSTRAINTS)
                .finally(() => { this._micPending = null; });
        }
        return this._micPending;
    }

    micOff() {
        this._gen.mic++;   // a micOn still waiting for permission is cancelled
        this._stop(this._mic, '_micSender');
        this._mic = null;
        this._muted = false;
    }

    setMuted(muted) {
        if (!this._mic) return;
        this._muted = !!muted;
        this._mic.track.enabled = !this._muted;
    }

    async cameraOn() {
        if (this._cam) return;
        if (!this._camPending) {
            this._camPending = this._start('cam', 'camera', CAMERA_CONSTRAINTS)
                .finally(() => { this._camPending = null; });
        }
        return this._camPending;
    }

    cameraOff() {
        this._gen.cam++;
        this._stop(this._cam, '_camSender');
        this._cam = null;
    }

    destroy() {
        if (this._destroyed) return;
        this.micOff();
        this.cameraOff();
        this._destroyed = true;
        this._pc.removeEventListener('track', this._onTrack);
        for (const fn of this._remoteCleanups) fn();
        this._remoteCleanups = [];
        if (this._remoteVideo?.live) this.onRemoteVideo?.(null);
        this._remoteVideo = null;
        for (const t of audioStream.getTracks()) audioStream.removeTrack(t);
        if (audioEl) audioEl.pause();
        this.onRemoteVideo = null;
        this.onStateChange = null;
    }

    // kind 'mic' | 'cam': fills this._mic / this._cam and this._micSender / this._camSender
    async _start(kind, device, constraints) {
        const gen = this._gen[kind];
        const stream = await capture(device, constraints);
        const track = stream.getTracks()[0];
        if (this._destroyed || gen !== this._gen[kind] || this._pc.signalingState === 'closed') {
            for (const t of stream.getTracks()) t.stop();
            return;
        }
        const senderKey = `_${kind}Sender`;
        const reused = this[senderKey] && this._reuseSender(this[senderKey], track, stream);
        if (!reused) this[senderKey] = this._peer.addTrack(track, stream);
        this[`_${kind}`] = { stream, track };
        if (kind === 'mic') track.enabled = !this._muted;
        // the OS or the user can end the capture (permission revoked, device unplugged)
        track.addEventListener('ended', () => {
            if (this[`_${kind}`]?.track !== track) return;
            if (kind === 'mic') this.micOff(); else this.cameraOff();
            this.onStateChange?.();
        });
    }

    // removeTrack leaves the transceiver behind; reusing it keeps the SDP from growing an m-line per toggle
    _reuseSender(sender, track, stream) {
        const tr = this._pc.getTransceivers?.().find(t => t.sender === sender);
        if (!tr || tr.stopped || tr.currentDirection === 'stopped') return false;
        try {
            sender.replaceTrack(track).catch(() => {});
            if (sender.setStreams) sender.setStreams(stream);
            // removeTrack turned sendrecv into recvonly (sendonly into inactive); undo that
            tr.direction = tr.direction === 'inactive' ? 'sendonly' : 'sendrecv';
            return true;
        } catch {
            return false;
        }
    }

    _stop(local, senderKey) {
        if (!local) return;
        const sender = this[senderKey];
        if (sender && this._pc.signalingState !== 'closed') {
            try { this._peer.removeTrack(sender); } catch { /* connection already gone */ }
        }
        for (const t of local.stream.getTracks()) t.stop();
    }

    _addRemoteTrack(track, stream) {
        if (this._destroyed) return;
        const listen = (target, type, fn) => {
            target.addEventListener(type, fn);
            this._remoteCleanups.push(() => target.removeEventListener(type, fn));
        };

        if (track.kind === 'audio') {
            if (!audioStream.getTracks().includes(track)) {
                audioStream.addTrack(track);
                listen(track, 'ended', () => audioStream.removeTrack(track));
            }
            playAudio();
            this.onRemoteAudio?.(track);
            return;
        }
        if (track.kind !== 'video') return;

        // a transceiver keeps its receiver track across camera off/on, so the same track can come back
        if (this._remoteVideo?.track !== track) {
            const rv = { track, stream: new MediaStream([track]), live: false };
            this._remoteVideo = rv;
            const gone = () => {
                if (this._remoteVideo !== rv || !rv.live) return;
                rv.live = false;
                this.onRemoteVideo?.(null);
            };
            const back = () => {
                if (this._remoteVideo !== rv || rv.live || track.readyState === 'ended') return;
                rv.live = true;
                this.onRemoteVideo?.(rv.stream);
            };
            listen(track, 'ended', gone);
            listen(track, 'mute', gone);
            listen(track, 'unmute', back);
            if (stream) listen(stream, 'removetrack', e => { if (e.track === track) gone(); });
        }
        // a receiver track starts muted until its first frame arrives; 'unmute' then shows it
        const rv = this._remoteVideo;
        if (!rv.live && !track.muted) {
            rv.live = true;
            this.onRemoteVideo?.(rv.stream);
        }
    }
}
