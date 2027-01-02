// The tracks and blocks of a WebM (Matroska) file: the voice of a recording, as MediaRecorder writes it
// (audioCapture.js), for the video export to decode it as the video reaches it (player.js).
//
// It reads what MediaRecorder writes: the EBML header, a Segment (its size often unknown: the file was written
// live), Info (TimecodeScale), Tracks, and Clusters (Timecode) of SimpleBlocks or BlockGroups, unlaced. The
// elements it needs the content of are read through in order, so an unknown size never needs to be known; the
// others are skipped by their size. It throws on what it cannot read (a laced block, an element cut short):
// the caller then decodes the file as a whole (decodeAudioData).

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067, INFO = 0x1549a966, TIMECODE_SCALE = 0x2ad7b1;
const TRACKS = 0x1654ae6b, TRACK_ENTRY = 0xae, TRACK_NUMBER = 0xd7, TRACK_TYPE = 0x83, CODEC_ID = 0x86, CODEC_PRIVATE = 0x63a2;
const AUDIO = 0xe1, SAMPLING_FREQUENCY = 0xb5, CHANNELS = 0x9f;
const CLUSTER = 0x1f43b675, TIMECODE = 0xe7, SIMPLE_BLOCK = 0xa3, BLOCK_GROUP = 0xa0, BLOCK = 0xa1;
const ENTERED = new Set([SEGMENT, INFO, TRACKS, TRACK_ENTRY, AUDIO, CLUSTER, BLOCK_GROUP]);     // read through, in order
const CODECS = { A_OPUS: 'opus', A_VORBIS: 'vorbis', A_AAC: 'mp4a.40.2', V_VP8: 'vp8', V_VP9: 'vp09', V_MPEG4_ISO_AVC: 'avc1' };

/**
 * @param {Uint8Array} b the file
 * @returns {{tracks: {number: number, type: number, codecId: string, codec: string, codecPrivate: Uint8Array | null,
 *            sampleRate: number, channels: number, blocks: {timestamp: number, key: boolean, data: Uint8Array}[]}[]}}
 *          type: 1 video, 2 audio; timestamp: µs
 */
export function readWebm(b) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let at = 0;
    // a variable-size integer: its length from the first byte's leading zeros; `marker` keeps the length bit (an ID)
    const vint = (marker) => {
        if (at >= b.length) throw new Error('WebM cut short');
        const first = b[at];
        let len = 1;
        while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
        if (len > 8 || at + len > b.length) throw new Error('WebM: a bad number at ' + at);
        let v = marker ? first : first & (0xff >> len), ones = (first & (0xff >> len)) === (0xff >> len);
        for (let i = 1; i < len; i++) {
            v = v * 256 + b[at + i];
            ones = ones && b[at + i] === 0xff;
        }
        at += len;
        return marker ? v : ones ? -1 : v;                // -1: unknown size
    };
    const uint = (start, size) => { let v = 0; for (let i = 0; i < size; i++) v = v * 256 + b[start + i]; return v; };

    if (b.length < 4 || view.getUint32(0) !== EBML) throw new Error('Not a WebM file.');
    let scale = 1e6;                        // ns a timecode unit
    const tracks = [];
    let track = null, cluster = 0;
    while (at < b.length) {
        const start = at, id = vint(true), size = vint(false), body = at;
        if (ENTERED.has(id)) {
            if (id === TRACK_ENTRY) {
                track = { number: 0, type: 0, codecId: '', codec: '', codecPrivate: null, sampleRate: 0, channels: 1, blocks: [] };
                tracks.push(track);
            }
            continue;                       // its children come next
        }
        if (size < 0) throw new Error('WebM: an element of unknown size at ' + start);
        if (body + size > b.length) {
            if (id === SIMPLE_BLOCK || id === BLOCK) break;         // the last block cut short: the file ends there
            throw new Error('WebM: an element cut short at ' + start);
        }
        at = body + size;
        switch (id) {
        case TIMECODE_SCALE: scale = uint(body, size); break;
        case TRACK_NUMBER: if (track) track.number = uint(body, size); break;
        case TRACK_TYPE: if (track) track.type = uint(body, size); break;
        case CODEC_ID:
            if (track) {
                track.codecId = String.fromCharCode(...b.subarray(body, body + size)).replace(/\0+$/, '');
                track.codec = CODECS[track.codecId] || '';
            }
            break;
        case CODEC_PRIVATE: if (track) track.codecPrivate = b.slice(body, body + size); break;
        case SAMPLING_FREQUENCY: if (track) track.sampleRate = size === 4 ? view.getFloat32(body) : view.getFloat64(body); break;
        case CHANNELS: if (track) track.channels = uint(body, size); break;
        case TIMECODE: cluster = uint(body, size); break;
        case SIMPLE_BLOCK:
        case BLOCK: {
            const save = at;
            at = body;
            const number = vint(false);
            if (at + 3 > body + size) throw new Error('WebM: a block cut short at ' + start);
            const rel = view.getInt16(at), flags = b[at + 2];
            if (flags & 0x06) throw new Error('WebM: laced blocks');
            const data = b.subarray(at + 3, body + size);
            at = save;
            const owner = tracks.find(t => t.number === number);
            if (owner && data.length) {
                owner.blocks.push({ timestamp: Math.round((cluster + rel) * scale / 1000), key: id === BLOCK || !!(flags & 0x80), data });
            }
            break;
        }
        }
    }
    return { tracks };
}
