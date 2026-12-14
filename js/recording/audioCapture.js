// The conversation as heard on the host, for a recording: every added stream (the host's
// microphone, the guest's remote audio) mixed with WebAudio into one track that MediaRecorder writes.
//
// Paused writes silence (the gain goes to 0), so the audio keeps the painting's clock.
// Chrome only feeds a remote WebRTC stream into WebAudio while it also plays in a media element:
// the caller keeps the remote <audio> element playing.

const TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];
const TIMESLICE = 1000;

export class AudioCapture {
    static supported() {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        return !!(AC && globalThis.MediaRecorder && AC.prototype.createMediaStreamDestination);
    }

    /** The first audio type this browser records, or '' to let MediaRecorder choose. */
    static pickType() {
        const MR = globalThis.MediaRecorder;
        if (!MR || !MR.isTypeSupported) return '';
        return TYPES.find(t => MR.isTypeSupported(t)) || '';
    }

    constructor() {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        this.ctx = new AC();
        this.mix = this.ctx.createGain();
        this.dest = this.ctx.createMediaStreamDestination();
        this.mix.connect(this.dest);
        this.sources = new Map();       // id → MediaStreamAudioSourceNode
        this.recorder = null;
        this.chunks = [];
        this.paused = false;
    }

    /** Mixes in a stream's audio (replacing what was added under the same id). */
    addStream(id, stream) {
        this.removeStream(id);
        if (!stream || !stream.getAudioTracks().length) return;
        const node = this.ctx.createMediaStreamSource(stream);
        node.connect(this.mix);
        this.sources.set(id, node);
    }

    removeStream(id) {
        const node = this.sources.get(id);
        if (!node) return;
        node.disconnect();
        this.sources.delete(id);
    }

    setPaused(paused) {
        this.paused = !!paused;
        this.mix.gain.setValueAtTime(this.paused ? 0 : 1, this.ctx.currentTime);
    }

    start() {
        if (this.recorder) return;
        if (this.ctx.state === 'suspended') this.ctx.resume();
        const type = AudioCapture.pickType();
        this.recorder = new MediaRecorder(this.dest.stream, type ? { mimeType: type } : undefined);
        this.chunks = [];
        this.recorder.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
        this.recorder.start(TIMESLICE);
    }

    /** @returns {Promise<{blob: Blob | null, type: string}>} the audio written since start() */
    async stop() {
        const rec = this.recorder;
        this.recorder = null;
        if (rec && rec.state !== 'inactive') {
            await new Promise((resolve) => {
                rec.onstop = resolve;
                rec.onerror = resolve;
                rec.stop();
            });
        }
        for (const id of [...this.sources.keys()]) this.removeStream(id);
        this.ctx.close().catch(() => {});
        const type = (rec && rec.mimeType) || (this.chunks[0] && this.chunks[0].type) || '';
        const blob = this.chunks.length ? new Blob(this.chunks, { type }) : null;
        this.chunks = [];
        return { blob, type };
    }
}
