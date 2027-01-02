// A recording's video encoded offline with WebCodecs (player.js paints each frame): each frame handed to
// VideoEncoder with its own timestamp, whatever it took to paint, the voice decoded and encoded with AudioEncoder
// on the same timeline, the chunks written into an MP4 (mp4Mux.js) as they come.
//
// Codecs, the first this browser encodes: H.264 (High, Main, Constrained Baseline), then HEVC, for the video;
// AAC-LC, then Opus, for the voice. The bitrate is 0.2 bit a pixel a frame, between 2 and 16 Mbit/s, variable
// (a still painting costs little): measured, the frames then come out of the decoder as painted but for the
// 4:2:0 colour's own loss, a frame after a change too (at 0.1, such frames show blocks; above 0.2 nothing is
// gained); a keyframe every 2 s (a seek decodes at most 2 s).
//
// The voice: each segment's audio from its start in the video to the segment's end, silence elsewhere. A WebM
// (Opus) recording is decoded as the video reaches it (AudioDecoder; about 1 s of it held); any other, or where
// AudioDecoder cannot, with decodeAudioData, one segment at a time. The encoder's delay (AAC's priming) is
// measured once, through a decoder, and left out of the file with an edit list.

import { Mp4Writer } from './mp4Mux.js';
import { readWebm } from './webm.js';

const AUDIO_RATE = 48000;
const KEYFRAME_SECONDS = 2;
const BITS_PER_PIXEL = 0.2;
const MIN_BITRATE = 2e6, MAX_BITRATE = 16e6;
const VIDEO_QUEUE = 2;                  // frames waiting in the encoder (each a copy of the frame)
const AUDIO_QUEUE = 4;
const AUDIO_AHEAD = 0.5;                // s of voice encoded ahead of the video: the file interleaves about this often
const DECODE_QUEUE = 16;                // packets of the voice in the decoder
const GAP = 0.05;                       // s: a decoded block this far from the end of the one before starts at its own time
// H.264 levels: [level_idc, MaxFS (macroblocks), MaxMBPS]; HEVC: [level ×30, MaxLumaPs, MaxLumaSr]
const AVC_LEVELS = [[31, 3600, 108000], [32, 5120, 216000], [40, 8192, 245760], [42, 8704, 522240], [50, 22080, 589824],
                    [51, 36864, 983040], [52, 36864, 2073600]];
const HEVC_LEVELS = [[93, 983040, 33177600], [120, 2228224, 66846720], [123, 2228224, 133693440], [150, 8912896, 267386880],
                     [153, 8912896, 534773760]];

const hex = (n) => n.toString(16).padStart(2, '0');

/** The codec strings to try for a video of w × h at `fps`, best first. */
export function videoCodecs(w, h, fps) {
    const mbs = Math.ceil(w / 16) * Math.ceil(h / 16), side = Math.max(Math.ceil(w / 16), Math.ceil(h / 16));
    const avc = AVC_LEVELS.find(([, fs, mbps]) => mbs <= fs && mbs * fps <= mbps && side * side <= 8 * fs);
    const hevc = HEVC_LEVELS.find(([, ps, sr]) => w * h <= ps && w * h * fps <= sr && Math.max(w, h) <= Math.sqrt(8 * ps));
    const out = [];
    if (avc) for (const p of ['6400', '4d00', '42e0']) out.push({ codec: 'avc1', string: 'avc1.' + p + hex(avc[0]) });
    if (hevc) out.push({ codec: 'hvc1', string: 'hvc1.1.6.L' + hevc[0] + '.B0' });
    return out;
}

/** The video's bitrate: bits a pixel a frame, within bounds. */
export const videoBitrate = (w, h, fps) => Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, w * h * fps * BITS_PER_PIXEL)));

/**
 * What this browser encodes a video of w × h with, and the voice (`channels`: 0 for none).
 * @returns {Promise<{video: {codec: 'avc1' | 'hvc1', config: object}, audio: {codec: 'mp4a' | 'Opus', config: object} | null} | null>}
 *          null: no video encoder; audio null when a voice was asked for: no audio encoder
 */
export async function planEncoding(w, h, fps, channels) {
    const VE = globalThis.VideoEncoder;
    if (!VE || !globalThis.VideoFrame || !VE.isConfigSupported) return null;
    let video = null;
    for (const c of videoCodecs(w, h, fps)) {
        const config = { codec: c.string, width: w, height: h, framerate: fps, bitrate: videoBitrate(w, h, fps), bitrateMode: 'variable',
                         latencyMode: 'quality', ...(c.codec === 'avc1' ? { avc: { format: 'avc' } } : { hevc: { format: 'hevc' } }) };
        const ok = await VE.isConfigSupported(config).then(r => r.supported, () => false);
        if (ok) {
            video = { codec: c.codec, config };
            break;
        }
    }
    if (!video) return null;
    let audio = null;
    const AE = globalThis.AudioEncoder;
    if (channels && AE && AE.isConfigSupported && globalThis.AudioData) {
        const mono = channels === 1;
        for (const c of [{ codec: 'mp4a', config: { codec: 'mp4a.40.2', bitrate: mono ? 96000 : 128000, aac: { format: 'aac' } } },
                         { codec: 'Opus', config: { codec: 'opus', bitrate: mono ? 64000 : 96000 } }]) {
            const config = { ...c.config, sampleRate: AUDIO_RATE, numberOfChannels: channels };
            if (await AE.isConfigSupported(config).then(r => r.supported, () => false)) {
                audio = { codec: c.codec, config };
                break;
            }
        }
    }
    return { video, audio };
}

/**
 * A task (a message: no timer's clamp), behind those waiting: the page handles its events (Cancel) and the
 * encoders' outputs between frames.
 */
function nextTask() {
    return new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
        ch.port2.postMessage(0);
    });
}

/** Until encoder's queue holds at most `max` (its dequeue event, else a short wait). */
async function drain(codec, max, failed) {
    while (codec.encodeQueueSize > max) {
        if (failed()) return;
        await new Promise((resolve) => {
            if ('ondequeue' in codec) codec.addEventListener('dequeue', resolve, { once: true });
            else setTimeout(resolve, 2);
        });
    }
}

/** The position in `x` (planar channel 0) where it first reaches a quarter of `peak`. */
function onset(x, peak) {
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) >= peak / 4) return i;
    return -1;
}

/**
 * The audio encoder's delay in samples, as a decoder given its decoderConfig leaves it: a tone at 0.1 s encoded,
 * decoded, and found. 0 when it cannot be measured (no decoder for it).
 */
async function encoderDelay(config) {
    const AD = globalThis.AudioDecoder;
    if (!AD) return 0;
    const rate = config.sampleRate, ch = config.numberOfChannels, n = Math.round(rate * 0.3), at = Math.round(rate * 0.1);
    const pcm = new Float32Array(n * ch), PEAK = 0.5;
    for (let c = 0; c < ch; c++) for (let i = at; i < at + rate * 0.02; i++) pcm[c * n + i] = PEAK * Math.sin(2 * Math.PI * 1000 * (i - at) / rate);
    const chunks = [];
    let decoderConfig = null, failed = false;
    const enc = new AudioEncoder({
        output: (chunk, meta) => {
            if (meta && meta.decoderConfig) decoderConfig = meta.decoderConfig;
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            chunks.push(new EncodedAudioChunk({ type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration, data }));
        },
        error: () => { failed = true; },
    });
    try {
        enc.configure(config);
        enc.encode(new AudioData({ format: 'f32-planar', sampleRate: rate, numberOfFrames: n, numberOfChannels: ch, timestamp: 0, data: pcm }));
        await enc.flush();
    } catch {
        return 0;
    } finally {
        if (enc.state !== 'closed') enc.close();
    }
    if (failed || !chunks.length) return 0;
    const dc = { codec: config.codec, sampleRate: rate, numberOfChannels: ch, ...(decoderConfig || {}) };
    if (!(await AD.isConfigSupported(dc).then(r => r.supported, () => false))) return 0;
    const out = [];
    const dec = new AudioDecoder({
        output: (a) => {
            const x = new Float32Array(a.numberOfFrames);
            a.copyTo(x, { planeIndex: 0, format: 'f32-planar' });
            out.push(x);
            a.close();
        },
        error: () => { failed = true; },
    });
    try {
        dec.configure(dc);
        for (const c of chunks) dec.decode(c);
        await dec.flush();
    } catch {
        return 0;
    } finally {
        if (dec.state !== 'closed') dec.close();
    }
    const all = new Float32Array(out.reduce((s, x) => s + x.length, 0));
    out.reduce((p, x) => { all.set(x, p); return p + x.length; }, 0);
    const found = onset(all, PEAK), wanted = onset(pcm.subarray(0, n), PEAK);
    return failed || found < 0 ? 0 : Math.max(0, found - wanted);
}

/**
 * A segment's WebM (Opus) voice, decoded as it is read: only what is read next is kept. The decoded parts follow
 * each other, as decodeAudioData and the player's audio element put them (the first is shorter by the codec's
 * pre-skip); a block far from where the one before ended starts where its time says.
 */
class StreamedVoice {
    constructor(track, rate) {
        this.track = track;
        this.rate = rate;
        this.next = 0;                  // the next block to decode
        this.parts = [];                // decoded: {at (sample), channels: Float32Array[]}
        this.end = 0;                   // the samples decoded reach this far
        this.started = false;           // a part was decoded
        this.error = null;
        this.flushed = false;
        this.wake = null;
        this.decoder = new AudioDecoder({
            output: (a) => {
                const stamped = Math.round(a.timestamp * rate / 1e6), channels = [];
                const at = this.started && Math.abs(stamped - this.end) <= rate * GAP ? this.end : stamped;
                this.started = true;
                for (let c = 0; c < a.numberOfChannels; c++) {
                    const x = new Float32Array(a.numberOfFrames);
                    a.copyTo(x, { planeIndex: c, format: 'f32-planar' });
                    channels.push(x);
                }
                if (a.sampleRate !== rate) this.error = new Error('The voice decodes at ' + a.sampleRate + ' Hz.');
                a.close();
                this.parts.push({ at, channels });
                this.end = Math.max(this.end, at + channels[0].length);
                this._wake();
            },
            error: (e) => { this.error = e; this._wake(); },
        });
        this.decoder.configure(StreamedVoice.config(track));
    }

    static config(track) {
        return { codec: track.codec, sampleRate: track.sampleRate, numberOfChannels: track.channels,
                 ...(track.codecPrivate ? { description: track.codecPrivate } : {}) };
    }

    _wake() {
        const w = this.wake;
        this.wake = null;
        if (w) w();
    }

    /** The samples [from, to) of the segment (its time 0: the audio's), one Float32Array a channel. */
    async read(from, to) {
        const blocks = this.track.blocks, dec = this.decoder;
        while (this.end < to && !this.error) {
            if (this.next < blocks.length && dec.decodeQueueSize < DECODE_QUEUE) {
                const b = blocks[this.next++];
                dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: b.timestamp, data: b.data }));
            } else if (this.next >= blocks.length) {
                if (this.flushed) break;                // the voice ended: silence after it
                this.flushed = true;
                await dec.flush();
            } else {
                await new Promise((resolve) => {
                    this.wake = resolve;
                    dec.addEventListener('dequeue', () => this._wake(), { once: true });
                });
            }
        }
        if (this.error) throw this.error;
        const channels = this.track.channels, out = [];
        for (let c = 0; c < channels; c++) out.push(new Float32Array(to - from));
        for (const p of this.parts) {
            const lo = Math.max(from, p.at), hi = Math.min(to, p.at + p.channels[0].length);
            if (lo >= hi) continue;
            for (let c = 0; c < channels; c++) out[c].set(p.channels[Math.min(c, p.channels.length - 1)].subarray(lo - p.at, hi - p.at), lo - from);
        }
        this.parts = this.parts.filter(p => p.at + p.channels[0].length > to);
        return out;
    }

    close() {
        if (this.decoder.state !== 'closed') this.decoder.close();
        this.parts = [];
    }
}

/** A segment's voice decoded whole (decodeAudioData, at the video's rate). */
class BufferedVoice {
    constructor(buffer) {
        this.buffer = buffer;
    }

    async read(from, to) {
        const b = this.buffer, out = [];
        for (let c = 0; c < b.numberOfChannels; c++) {
            const x = new Float32Array(to - from), data = b.getChannelData(c);
            if (from < data.length) x.set(data.subarray(from, Math.min(to, data.length)));
            out.push(x);
        }
        return out;
    }

    close() {
        this.buffer = null;
    }
}

/**
 * The voice of the video: each part's audio (a segment's) from `start` to `end` ms of the video, silence
 * elsewhere, read in order at 48 kHz.
 */
export class VoiceTimeline {
    /** @param {{start: number, end: number, blob: Blob}[]} parts */
    static async open(parts) {
        const AD = globalThis.AudioDecoder, list = [];
        for (const p of parts) {
            const bytes = new Uint8Array(await p.blob.arrayBuffer());
            let track = null;
            try {
                track = readWebm(bytes).tracks.find(t => t.type === 2) || null;
            } catch {
                track = null;                       // not WebM, or not as MediaRecorder writes it: decoded whole
            }
            const streamed = !!(track && AD && track.codec && track.sampleRate === AUDIO_RATE &&
                                await AD.isConfigSupported(StreamedVoice.config(track)).then(r => r.supported, () => false));
            list.push({ start: Math.round(p.start * AUDIO_RATE / 1000), end: Math.round(p.end * AUDIO_RATE / 1000),
                        track: streamed ? track : null, bytes: streamed ? null : bytes, source: null });
        }
        // the channels: the recordings' (a voice mixed by WebAudio is stereo), at most 2
        const channels = Math.min(2, Math.max(1, ...list.map(p => (p.track ? p.track.channels : 2))));
        return new VoiceTimeline(list, channels);
    }

    constructor(parts, channels) {
        this.parts = parts;
        this.channels = channels;
        this.rate = AUDIO_RATE;
        this.pos = 0;
    }

    async _source(p) {
        if (!p.source) {
            if (p.track) {
                p.source = new StreamedVoice(p.track, AUDIO_RATE);
            } else {
                const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
                const buffer = await new OAC(this.channels, 1, AUDIO_RATE).decodeAudioData(p.bytes.buffer);
                p.bytes = null;
                p.source = new BufferedVoice(buffer);
            }
        }
        return p.source;
    }

    /** The next `n` samples, planar (channel after channel). */
    async pull(n) {
        const out = new Float32Array(this.channels * n), from = this.pos, to = from + n;
        for (const p of this.parts) {
            const lo = Math.max(from, p.start), hi = Math.min(to, p.end);
            if (lo < hi) {
                const data = await (await this._source(p)).read(lo - p.start, hi - p.start);
                for (let c = 0; c < this.channels; c++) out.set(data[Math.min(c, data.length - 1)], c * n + lo - from);
            }
            if (p.end <= to) {                          // done with it
                if (p.source) p.source.close();
                p.source = null;
                p.track = null;
                p.bytes = null;
            }
        }
        this.pos = to;
        return out;
    }

    close() {
        for (const p of this.parts) if (p.source) p.source.close();
    }
}

/**
 * The encoders and the file of one video of `frames` frames at `fps`; frame(canvas, i) in order, then finish().
 * @param {{video: {codec: string, config: object}, audio: {codec: string, config: object} | null}} plan
 * @param {{frames: number, fps: number, voice?: VoiceTimeline | null}} options
 */
export class VideoEncoding {
    constructor(plan, { frames, fps, voice = null }) {
        this.plan = plan;
        this.frames = frames;
        this.fps = fps;
        this.voice = plan.audio ? voice : null;
        const v = plan.video.config;
        this.writer = new Mp4Writer({
            video: { codec: plan.video.codec, width: v.width, height: v.height, timescale: fps * 1000 },
            audio: this.voice ? { codec: plan.audio.codec, sampleRate: AUDIO_RATE, channels: this.voice.channels, bitrate: plan.audio.config.bitrate } : null,
        });
        this.error = null;
        this.encoded = 0;               // video chunks written
        this.fed = 0;                   // voice samples given to the encoder
        this.total = Math.round(frames * AUDIO_RATE / fps);
        const fail = (e) => { if (!this.error) this.error = e instanceof Error ? e : new Error(String(e)); };
        const take = (kind) => (chunk, meta) => {
            try {
                if (meta && meta.decoderConfig) this.writer.configure(kind, meta.decoderConfig);
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                this.writer.add(kind, { type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration, data });
                if (kind === 'video') this.encoded++;
            } catch (e) {
                fail(e);
            }
        };
        this.video = new VideoEncoder({ output: take('video'), error: fail });
        this.audio = this.voice ? new AudioEncoder({ output: take('audio'), error: fail }) : null;
        this._fail = fail;
    }

    async start() {
        this.video.configure(this.plan.video.config);
        if (this.audio) {
            const config = { ...this.plan.audio.config, numberOfChannels: this.voice.channels };
            this.writer.setAudioDelay(await encoderDelay(config));
            this.audio.configure(config);
        }
    }

    _check() {
        if (this.error) throw this.error;
    }

    /** Encodes what `canvas` shows as frame `i` (at i / fps s); waits while the encoders are full. */
    async frame(canvas, i) {
        this._check();
        const ts = Math.round(i * 1e6 / this.fps), next = Math.round((i + 1) * 1e6 / this.fps);
        const f = new VideoFrame(canvas, { timestamp: ts, duration: next - ts });
        try {
            this.video.encode(f, { keyFrame: i % (KEYFRAME_SECONDS * this.fps) === 0 });
        } finally {
            f.close();
        }
        await this._voiceTo(Math.min(this.total, Math.round(((i + 1) / this.fps + AUDIO_AHEAD) * AUDIO_RATE)));
        await drain(this.video, VIDEO_QUEUE, () => !!this.error);
        await nextTask();
        this._check();
    }

    async _voiceTo(target) {
        if (!this.audio) return;
        const block = AUDIO_RATE * AUDIO_AHEAD;
        while (this.fed < target) {
            const n = Math.min(block, target - this.fed), data = await this.voice.pull(n), ch = this.voice.channels;
            this.audio.encode(new AudioData({ format: 'f32-planar', sampleRate: AUDIO_RATE, numberOfFrames: n, numberOfChannels: ch,
                                              timestamp: Math.round(this.fed * 1e6 / AUDIO_RATE), data }));
            this.fed += n;
            await drain(this.audio, AUDIO_QUEUE, () => !!this.error);
            this._check();
        }
    }

    /** @returns {Promise<Blob>} the file, once every frame given is in it */
    async finish() {
        await this._voiceTo(this.total);
        await this.video.flush();
        if (this.audio) await this.audio.flush();
        this._check();
        if (this.encoded !== this.frames) throw new Error('The encoder gave ' + this.encoded + ' frames of ' + this.frames + '.');
        return this.writer.finish();
    }

    close() {
        for (const c of [this.video, this.audio]) if (c && c.state !== 'closed') c.close();
        if (this.voice) this.voice.close();
    }
}
