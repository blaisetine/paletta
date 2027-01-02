// A strict reader of the MP4 files the video export writes (js/recording/mp4Mux.js), for the tests (tests/ and
// e2e/, in the page): the boxes, and each track's samples from its tables. It throws on what a player could not
// read: a box larger than its parent, tables that disagree on the number of samples, samples outside mdat or
// overlapping.

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'udta', 'mvex']);
const VISUAL = new Set(['avc1', 'hvc1']);
const AUDIO = new Set(['mp4a', 'Opus']);

const type4 = (b, at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** The boxes of bytes[start, end): {type, start, end, body (where its content starts), children?}. */
export function readBoxes(b, start = 0, end = b.length) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength), out = [];
    let at = start;
    while (at < end) {
        if (end - at < 8) throw new Error(`a box header cut short at ${at}`);
        let size = view.getUint32(at), body = at + 8;
        const type = type4(b, at + 4);
        if (size === 1) {
            if (end - at < 16) throw new Error(`a large box header cut short at ${at}`);
            size = view.getUint32(at + 8) * 0x100000000 + view.getUint32(at + 12);
            body = at + 16;
        } else if (size === 0) {
            size = end - at;                          // to the end
        }
        if (size < body - at) throw new Error(`box ${type} at ${at}: size ${size} smaller than its header`);
        if (at + size > end) throw new Error(`box ${type} at ${at}: size ${size} beyond its parent (${end - at} left)`);
        const box = { type, start: at, end: at + size, body };
        if (CONTAINERS.has(type)) box.children = readBoxes(b, body, at + size);
        else if (type === 'stsd') box.children = readEntries(b, body + 8, at + size, view.getUint32(body + 4));
        out.push(box);
        at += size;
    }
    return out;
}

function readEntries(b, start, end, count) {
    const entries = readBoxes(b, start, end);
    if (entries.length !== count) throw new Error(`stsd: ${entries.length} entries, says ${count}`);
    for (const e of entries) {
        const skip = VISUAL.has(e.type) ? 78 : AUDIO.has(e.type) ? 28 : null;
        if (skip === null) throw new Error(`unknown sample entry ${e.type}`);
        if (e.body + skip > e.end) throw new Error(`sample entry ${e.type} cut short`);
        e.children = readBoxes(b, e.body + skip, e.end);
    }
    return entries;
}

const find = (boxes, path) => {
    let list = boxes, box = null;
    for (const type of path.split('/')) {
        box = list && list.find(x => x.type === type);
        if (!box) return null;
        list = box.children;
    }
    return box;
};

/**
 * The file's brands (major, compatible), its movie and tracks with their samples: {offset, size, time, duration, sync} in the
 * track's timescale, in decode order. @param {Uint8Array} b
 */
export function readMp4(b) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const boxes = readBoxes(b);
    if (!boxes.length || boxes[0].type !== 'ftyp') throw new Error('no ftyp first');
    const ftyp = boxes[0], brands = [];
    for (let at = ftyp.body + 8; at < ftyp.end; at += 4) brands.push(type4(b, at));
    const moov = find(boxes, 'moov'), mdats = boxes.filter(x => x.type === 'mdat');
    if (!moov) throw new Error('no moov');
    if (mdats.length !== 1) throw new Error(`${mdats.length} mdat boxes`);
    const mdat = mdats[0];
    const u32 = (at) => view.getUint32(at), u64 = (at) => u32(at) * 0x100000000 + u32(at + 4);
    const full = (box) => ({ version: b[box.body], at: box.body + 4 });
    const timed = (box, after) => {                     // [timescale, duration] of mvhd / mdhd
        const { version, at } = full(box), w = version ? 8 : 4, p = at + 2 * w + after;
        return [u32(p), version ? u64(p + 4) : u32(p + 4)];
    };
    const [movieScale, movieDuration] = timed(find(moov.children, 'mvhd'), 0);
    const tracks = moov.children.filter(x => x.type === 'trak').map((trak) => {
        const tkhd = find(trak.children, 'tkhd'), th = full(tkhd), w = th.version ? 8 : 4;
        const id = u32(th.at + 2 * w), tkDuration = th.version ? u64(th.at + 2 * w + 8) : u32(th.at + 2 * w + 8);
        const width = u32(tkhd.end - 8) / 0x10000, height = u32(tkhd.end - 4) / 0x10000;
        const [timescale, duration] = timed(find(trak.children, 'mdia/mdhd'), 0);
        const hdlr = find(trak.children, 'mdia/hdlr'), handler = type4(b, hdlr.body + 8);
        const stbl = find(trak.children, 'mdia/minf/stbl');
        const entry = find(stbl.children, 'stsd').children[0];
        const table = (type, fields, size = 4) => {
            const box = find(stbl.children, type);
            if (!box) return null;
            const at = box.body + 4, n = u32(at), rows = [];
            if (at + 4 + n * fields * size > box.end) throw new Error(`${type}: ${n} entries do not fit`);
            for (let i = 0; i < n; i++) {
                const row = [];
                for (let f = 0; f < fields; f++) { const p = at + 4 + (i * fields + f) * size; row.push(size === 8 ? u64(p) : u32(p)); }
                rows.push(row);
            }
            return rows;
        };
        const stts = table('stts', 2), stsc = table('stsc', 3), stss = table('stss', 1);
        const offsets = (table('stco', 1) || table('co64', 1, 8) || []).map(r => r[0]);
        const stszBox = find(stbl.children, 'stsz'), constant = u32(stszBox.body + 4), count = u32(stszBox.body + 8);
        if (!constant && stszBox.body + 12 + 4 * count > stszBox.end) throw new Error('stsz: sizes do not fit');
        const sizes = Array.from({ length: count }, (_, i) => constant || u32(stszBox.body + 12 + 4 * i));
        const sttsCount = stts.reduce((a, r) => a + r[0], 0);
        if (sttsCount !== count) throw new Error(`stts counts ${sttsCount} samples, stsz ${count}`);
        // the samples' offsets, chunk by chunk (stsc: [first chunk, samples per chunk, entry])
        const samples = [];
        for (let c = 0, k = 0; c < offsets.length; c++) {
            while (k + 1 < stsc.length && stsc[k + 1][0] <= c + 1) k++;
            if (!stsc.length || stsc[k][2] !== 1) throw new Error('stsc: a chunk without sample description 1');
            let at = offsets[c];
            for (let i = 0; i < stsc[k][1]; i++) {
                if (samples.length >= count) throw new Error('stsc holds more samples than stsz');
                samples.push({ offset: at, size: sizes[samples.length] });
                at += sizes[samples.length - 1];
            }
        }
        if (samples.length !== count) throw new Error(`the chunks hold ${samples.length} samples, stsz ${count}`);
        let time = 0, s = 0;
        for (const [n, delta] of stts) {
            for (let i = 0; i < n; i++, s++) {
                samples[s].time = time;
                samples[s].duration = delta;
                time += delta;
            }
        }
        if (time !== duration) throw new Error(`the samples last ${time}, mdhd says ${duration}`);
        const sync = stss ? new Set(stss.map(r => r[0])) : null;
        if (stss && stss.some(r => r[0] < 1 || r[0] > count)) throw new Error('stss: a sample out of range');
        samples.forEach((x, i) => {
            x.sync = !sync || sync.has(i + 1);
            if (x.offset < mdat.body || x.offset + x.size > mdat.end) throw new Error(`sample ${i} outside mdat`);
        });
        const elst = find(trak.children, 'edts/elst');
        const edit = elst ? { duration: u32(elst.body + 8), mediaTime: view.getInt32(elst.body + 12) } : null;
        return { id, handler, timescale, duration, tkDuration, width, height, entry, samples, edit };
    });
    // no two samples share bytes
    const all = tracks.flatMap(t => t.samples).sort((x, y) => x.offset - y.offset);
    for (let i = 1; i < all.length; i++) if (all[i].offset < all[i - 1].offset + all[i - 1].size) throw new Error('samples overlap');
    return { major: type4(b, ftyp.body), brands, boxes, movie: { timescale: movieScale, duration: movieDuration }, mdat, tracks };
}

/** The box `type` inside a sample entry (avcC, colr, esds, dOps…): its content. */
export function entryBox(b, entry, type) {
    const x = entry.children.find(c => c.type === type);
    return x ? b.subarray(x.body, x.end) : null;
}
