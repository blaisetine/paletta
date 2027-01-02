// An MP4 file (ISO BMFF) from encoded chunks (WebCodecs'), for the video export (player.js): one H.264 or
// HEVC video track and, when there is a voice, one AAC or Opus audio track.
//
// Layout (progressive, the movie first: it plays and seeks while it downloads):
//   ftyp · moov (mvhd, then per track: tkhd, [edts/elst], mdia: mdhd, hdlr, minf: vmhd|smhd, dinf, stbl:
//   stsd (avc1+avcC | hvc1+hvcC, with colr and pasp; mp4a+esds | Opus+dOps), stts, [stss], stsc, stsz, stco|co64)
//   · mdat (the samples as they came: the tracks interleaved; a run of one track's is one chunk)
// The samples are kept in Blobs of about 4 MB as they come (the browser may keep them out of memory); the
// movie box is made at the end, when its size, and so the offsets into mdat, are known.
//
// The writer refuses what would make a file that plays wrong: a video not starting with a keyframe at 0, times
// that do not increase, audio with gaps or overlaps, an empty sample, a missing or changed decoder description.

const MOVIE_TIMESCALE = 1000;
const BLOB_BYTES = 4 << 20;
const U32 = 0x100000000;
const LANGUAGE_UND = 0x55c4;            // 'und', ISO 639-2/T packed
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

// WebCodecs' VideoColorSpace names → ISO/IEC 23091-2 code points (2: unspecified)
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13, pq: 16, hlg: 18 };
const MATRICES = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 };
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** `n` (0 ≤ n < 2^53) in `size` big-endian bytes. */
function be(n, size) {
    const b = new Uint8Array(size);
    for (let i = size - 1; i >= 0; i--) {
        b[i] = n % 256;
        n = Math.floor(n / 256);
    }
    return b;
}

const ascii = (s) => Uint8Array.from(s, c => c.charCodeAt(0));

function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}

const bytes = (v) => (v instanceof Uint8Array ? v : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v));

function box(type, ...parts) {
    const body = concat(parts);
    return concat([be(8 + body.length, 4), ascii(type), body]);
}

const fullBox = (type, version, flags, ...parts) => box(type, be(version, 1), be(flags, 3), ...parts);

/** `count`, then `count` rows of `fields` numbers of `size` bytes (4 or 8); `get(i, row)` fills row i. */
function rows(count, fields, get, size = 4) {
    const body = new Uint8Array(4 + count * fields * size), view = new DataView(body.buffer);
    view.setUint32(0, count);
    const row = new Array(fields);
    for (let i = 0, at = 4; i < count; i++) {
        get(i, row);
        for (let f = 0; f < fields; f++, at += size) {
            if (size === 8) {
                view.setUint32(at, Math.floor(row[f] / U32));
                view.setUint32(at + 4, row[f] % U32);
            } else {
                view.setUint32(at, row[f]);
            }
        }
    }
    return body;
}

const table = (type, count, fields, get, size = 4) => fullBox(type, 0, 0, rows(count, fields, get, size));

/** An MPEG-4 descriptor: tag, size (7 bits a byte), payload. */
function descriptor(tag, ...parts) {
    const body = concat(parts), size = [];
    let n = body.length;
    do {
        size.unshift(n & 0x7f);
        n >>= 7;
    } while (n);
    for (let i = 0; i < size.length - 1; i++) size[i] |= 0x80;
    return concat([Uint8Array.of(tag, ...size), body]);
}

/** The AAC-LC AudioSpecificConfig for a rate and channel count (when the encoder gives none). */
export function aacConfig(sampleRate, channels) {
    const f = AAC_RATES.indexOf(sampleRate);
    if (f < 0 || channels < 1 || channels > 7) throw new Error('No AAC configuration for ' + sampleRate + ' Hz, ' + channels + ' channels.');
    return Uint8Array.of((2 << 3) | (f >> 1), ((f & 1) << 7) | (channels << 3));
}

export class Mp4Writer {
    /**
     * @param {{video: {codec: 'avc1' | 'hvc1', width: number, height: number, timescale: number},
     *          audio?: {codec: 'mp4a' | 'Opus', sampleRate: number, channels: number, bitrate?: number} | null}} tracks
     *        timescale: the video's units a second (a frame's duration a whole number of them)
     */
    constructor({ video, audio = null }) {
        if (video.codec !== 'avc1' && video.codec !== 'hvc1') throw new Error('Unknown video codec ' + video.codec);
        if (audio && audio.codec !== 'mp4a' && audio.codec !== 'Opus') throw new Error('Unknown audio codec ' + audio.codec);
        const track = (kind, spec, timescale) => ({ kind, spec, timescale, description: null, colorSpace: null,
                                                    times: [], sizes: [], pos: [], keys: [], last: 0, delay: 0 });
        this.tracks = [track('video', video, video.timescale)];
        if (audio) this.tracks.push(track('audio', audio, audio.sampleRate));
        this.blobs = [];
        this.pending = [];
        this.pendingBytes = 0;
        this.bytes = 0;             // the samples' bytes so far (mdat's payload)
        this.done = false;
    }

    _track(kind) {
        const t = this.tracks.find(x => x.kind === kind);
        if (!t) throw new Error('No ' + kind + ' track.');
        return t;
    }

    /**
     * The encoder's decoder configuration for a track (WebCodecs' decoderConfig: description, colorSpace); the
     * same each time, or the file could not describe the samples.
     */
    configure(kind, { description = null, colorSpace = null } = {}) {
        const t = this._track(kind), d = description ? bytes(description).slice() : null;
        if (t.description || t.times.length) {
            const same = !!d === !!t.description && (!d || (d.length === t.description.length && d.every((b, i) => b === t.description[i])));
            if (!same) throw new Error('The ' + kind + ' encoder changed its configuration.');
            return;
        }
        t.description = d;
        if (colorSpace) t.colorSpace = { ...colorSpace };
    }

    /** The audio's encoder delay, in samples: left out by an edit list. */
    setAudioDelay(samples) {
        this._track('audio').delay = Math.max(0, Math.round(samples));
    }

    /**
     * One encoded sample. @param {'video' | 'audio'} kind
     * @param {{type: 'key' | 'delta', timestamp: number, duration?: number | null, data: Uint8Array}} chunk
     *        timestamp, duration: µs (WebCodecs'); data: kept, not copied
     */
    add(kind, { type, timestamp, duration = null, data }) {
        if (this.done) throw new Error('The file is finished.');
        const t = this._track(kind), n = t.times.length;
        if (!data || !data.length) throw new Error('An empty ' + kind + ' sample.');
        const time = Math.round(timestamp * t.timescale / 1e6);
        if (!Number.isFinite(time)) throw new Error('A ' + kind + ' sample without a time.');
        if (kind === 'video') {
            if (!n && type !== 'key') throw new Error('The video does not start with a keyframe.');
            if (!n && time !== 0) throw new Error('The video does not start at 0.');
            if (n && time <= t.times[n - 1]) throw new Error('Video samples out of order (' + timestamp + ' µs).');
        } else if (n ? Math.abs(time - (t.times[n - 1] + t.last)) > 1 : time !== 0) {
            throw new Error('The audio is not contiguous (' + timestamp + ' µs).');
        }
        const d = duration === null || duration === undefined ? 0 : Math.round(duration * t.timescale / 1e6);
        if (kind === 'audio' && !(d > 0)) throw new Error('An audio sample without a duration.');
        t.times.push(time);
        t.sizes.push(data.length);
        t.pos.push(this.bytes);
        if (type === 'key') t.keys.push(n + 1);
        t.last = d > 0 ? d : (n ? time - t.times[n - 1] : 1);      // (a video sample's own, else the one before's)
        this.bytes += data.length;
        this.pending.push(data);
        this.pendingBytes += data.length;
        if (this.pendingBytes >= BLOB_BYTES) this._spill();
    }

    _spill() {
        if (!this.pending.length) return;
        this.blobs.push(new Blob(this.pending));
        this.pending = [];
        this.pendingBytes = 0;
    }

    /** @returns {Blob} the file (video/mp4) */
    finish() {
        if (this.done) throw new Error('The file is finished.');
        for (const t of this.tracks) {
            if (!t.times.length) throw new Error('No ' + t.kind + ' samples.');
            if (!t.description && t.kind === 'video') throw new Error('No video decoder description.');
            if (t.kind === 'audio' && t.spec.codec === 'mp4a' && !t.description) t.description = aacConfig(t.spec.sampleRate, t.spec.channels);
        }
        this._spill();
        this.done = true;
        const video = this.tracks[0];
        const ftyp = box('ftyp', ascii('isom'), be(0x200, 4), ascii('isom'), ascii('iso2'), ascii(video.spec.codec), ascii('mp41'));
        const large = 8 + this.bytes > U32 - 1;
        const mdatHeader = large ? concat([be(1, 4), ascii('mdat'), be(16 + this.bytes, 8)]) : concat([be(8 + this.bytes, 4), ascii('mdat')]);
        // the offsets depend on the movie box's size, which does not depend on them (the width of stco's entries aside)
        let wide = false, moov = this._moov(0, false);
        if (ftyp.length + moov.length + mdatHeader.length + this.bytes > U32 - 1) {
            wide = true;
            moov = this._moov(0, true);
        }
        moov = this._moov(ftyp.length + moov.length + mdatHeader.length, wide);
        const out = new Blob([ftyp, moov, mdatHeader, ...this.blobs], { type: 'video/mp4' });
        this.blobs = [];
        return out;
    }

    _moov(base, wide) {
        const durations = this.tracks.map(t => this._presented(t));
        const movie = Math.max(...durations);
        const v1 = movie > U32 - 1, w = v1 ? 8 : 4;
        const mvhd = fullBox('mvhd', v1 ? 1 : 0, 0, new Uint8Array(2 * w), be(MOVIE_TIMESCALE, 4), be(movie, w), be(0x10000, 4), be(0x0100, 2),
                             new Uint8Array(10), ...MATRIX.map(m => be(m, 4)), new Uint8Array(24), be(this.tracks.length + 1, 4));
        return box('moov', mvhd, ...this.tracks.map((t, i) => this._trak(t, i + 1, durations[i], base, wide)));
    }

    /** What a track shows, in the movie's timescale: its media, less the audio's encoder delay. */
    _presented(t) {
        const media = t.times[t.times.length - 1] + t.last;
        return Math.round(Math.max(0, media - t.delay) * MOVIE_TIMESCALE / t.timescale);
    }

    _trak(t, id, presented, base, wide) {
        const video = t.kind === 'video', spec = t.spec;
        // (times: version 1, 64-bit, when a duration needs it; creation and modification left 0)
        const tkhd = (() => {
            const v1 = presented > U32 - 1, w = v1 ? 8 : 4;
            return fullBox('tkhd', v1 ? 1 : 0, 3, new Uint8Array(2 * w), be(id, 4), new Uint8Array(4), be(presented, w),
                           new Uint8Array(8), be(0, 2), be(0, 2), be(video ? 0 : 0x0100, 2), new Uint8Array(2), ...MATRIX.map(m => be(m, 4)),
                           be(video ? spec.width * 0x10000 : 0, 4), be(video ? spec.height * 0x10000 : 0, 4));
        })();
        const media = t.times[t.times.length - 1] + t.last;
        const edts = t.delay ? box('edts', fullBox('elst', 0, 0, be(1, 4), be(presented, 4), be(t.delay, 4), be(1, 2), be(0, 2))) : null;
        const mdhd = (() => {
            const v1 = media > U32 - 1, w = v1 ? 8 : 4;
            return fullBox('mdhd', v1 ? 1 : 0, 0, new Uint8Array(2 * w), be(t.timescale, 4), be(media, w), be(LANGUAGE_UND, 2), be(0, 2));
        })();
        const name = video ? 'VideoHandler' : 'SoundHandler';
        const hdlr = fullBox('hdlr', 0, 0, new Uint8Array(4), ascii(video ? 'vide' : 'soun'), new Uint8Array(12), ascii(name), new Uint8Array(1));
        const mhd = video ? fullBox('vmhd', 0, 1, new Uint8Array(8)) : fullBox('smhd', 0, 0, new Uint8Array(4));
        const dinf = box('dinf', fullBox('dref', 0, 0, be(1, 4), fullBox('url ', 0, 1)));
        const minf = box('minf', mhd, dinf, this._stbl(t, base, wide));
        return box('trak', tkhd, ...(edts ? [edts] : []), box('mdia', mdhd, hdlr, minf));
    }

    _sampleEntry(t) {
        const spec = t.spec;
        if (t.kind === 'video') {
            const name = new Uint8Array(32);
            const cs = t.colorSpace;
            const code = (map, v) => (v && map[v] !== undefined ? map[v] : 2);
            const colr = cs ? box('colr', ascii('nclx'), be(code(PRIMARIES, cs.primaries), 2), be(code(TRANSFER, cs.transfer), 2),
                                  be(code(MATRICES, cs.matrix), 2), be(cs.fullRange ? 0x80 : 0, 1)) : null;
            return box(spec.codec, new Uint8Array(6), be(1, 2), new Uint8Array(16), be(spec.width, 2), be(spec.height, 2),
                       be(0x480000, 4), be(0x480000, 4), new Uint8Array(4), be(1, 2), name, be(0x18, 2), be(0xffff, 2),
                       box(spec.codec === 'avc1' ? 'avcC' : 'hvcC', t.description), ...(colr ? [colr] : []), box('pasp', be(1, 4), be(1, 4)));
        }
        const head = [new Uint8Array(6), be(1, 2), new Uint8Array(8), be(spec.channels, 2), be(16, 2), new Uint8Array(4),
                      be(spec.sampleRate * 0x10000, 4)];
        if (spec.codec === 'mp4a') {
            const rate = be(spec.bitrate || 0, 4);
            const esds = fullBox('esds', 0, 0, descriptor(3, be(0, 2), be(0, 1),
                descriptor(4, be(0x40, 1), be((0x05 << 2) | 1, 1), be(0, 3), rate, rate, descriptor(5, t.description)),
                descriptor(6, be(2, 1))));
            return box('mp4a', ...head, esds);
        }
        // Opus: dOps from the encoder's OpusHead (little-endian) when it gives one; dOps is big-endian
        const h = t.description, opusHead = h && h.length >= 19 && String.fromCharCode(...h.subarray(0, 8)) === 'OpusHead';
        const preSkip = opusHead ? h[10] | (h[11] << 8) : 0;
        const gain = opusHead ? (h[16] | (h[17] << 8)) : 0;
        const dOps = box('dOps', be(0, 1), be(spec.channels, 1), be(preSkip, 2), be(spec.sampleRate, 4), be(gain, 2), be(0, 1));
        return box('Opus', ...head, dOps);
    }

    _stbl(t, base, wide) {
        const n = t.times.length, video = t.kind === 'video';
        const delta = (i) => (i + 1 < n ? t.times[i + 1] - t.times[i] : t.last);
        const runs = [];                        // stts: [count, delta]
        for (let i = 0; i < n; i++) {
            const d = delta(i), last = runs[runs.length - 1];
            if (last && last[1] === d) last[0]++;
            else runs.push([1, d]);
        }
        // chunks: runs of samples one after the other in mdat
        const chunks = [];                      // [first sample, count]
        for (let i = 0; i < n; i++) {
            const c = chunks[chunks.length - 1];
            if (c && t.pos[i] === t.pos[i - 1] + t.sizes[i - 1]) c[1]++;
            else chunks.push([i, 1]);
        }
        const stsc = [];                        // [first chunk (1-based), samples per chunk]
        chunks.forEach((c, k) => { if (!stsc.length || stsc[stsc.length - 1][1] !== c[1]) stsc.push([k + 1, c[1]]); });
        const same = t.sizes.every(s => s === t.sizes[0]);
        const stsz = same ? fullBox('stsz', 0, 0, be(t.sizes[0], 4), be(n, 4))
                          : fullBox('stsz', 0, 0, be(0, 4), rows(n, 1, (i, r) => { r[0] = t.sizes[i]; }));
        const parts = [
            fullBox('stsd', 0, 0, be(1, 4), this._sampleEntry(t)),
            table('stts', runs.length, 2, (i, r) => { r[0] = runs[i][0]; r[1] = runs[i][1]; }),
        ];
        if (video && t.keys.length < n) parts.push(table('stss', t.keys.length, 1, (i, r) => { r[0] = t.keys[i]; }));
        parts.push(table('stsc', stsc.length, 3, (i, r) => { r[0] = stsc[i][0]; r[1] = stsc[i][1]; r[2] = 1; }), stsz,
                   table(wide ? 'co64' : 'stco', chunks.length, 1, (i, r) => { r[0] = base + t.pos[chunks[i][0]]; }, wide ? 8 : 4));
        return box('stbl', ...parts);
    }
}
