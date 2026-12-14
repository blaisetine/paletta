// @ts-check
/* Copyright 2014, Blaise Tine. */

// Paintings and settings, in one native IndexedDB database.
//
// Database "Paletta", version 2:
//   projects  id → {id, name, width, height, created, modified, size, thumb, source?}  (what the gallery lists)
//             a recording: the same fields plus {kind: 'recording', duration (ms, all segments), audioType,
//             segments: [{key, duration, continues, size}], finalHash, painting}; its thumb is the PNG of
//             the final frame (null when imported, until the player first reaches the end). A segment is a
//             sitting: a recording file of its own under `key` in files (the first under the id), so going
//             on with a recording adds a file and rewrites none. `finalHash`: the picture the last segment
//             ends on (canvas.js pictureHash). `painting`: the id of the painting recorded, or null.
//             Before segments, a recording was one file under its id (segmentsOf reads it so).
//             No `kind`: a project.
//   files     id → the project file Blob (v1, or v0 from before Phase 2); key → a recording segment's file
//   settings  key → any structured-clonable value
//   Projects  the version 1 store: read by the migration, never written or deleted here
//
// Upgrades only create stores. The migration copies paintings from the version 1 store and from the
// Chromium FileSystem the old app used (TEMPORARY storage: its `PERSISTENT` constant was always 0), and
// never deletes them: each copy carries a `source` so a retry skips what already moved.

import { readProjectInfo } from './projectFile.js';
import { readRecordingInfo } from './recording/recordingFile.js';

const DB_NAME = 'Paletta';
const DB_VERSION = 2;
const OLD_STORE = 'Projects';
const STORES = ['projects', 'files', 'settings'];

/**
 * @typedef {{id: number, name: string, width: number, height: number, created: number, modified: number,
 *            size: number, thumb: Blob | null, source?: string,
 *            kind?: 'recording', duration?: number, audioType?: string, segments?: Segment[],
 *            finalHash?: number | null, painting?: number | null}} ProjectRecord
 * @typedef {{key: number | string, duration: number, continues: boolean, size: number}} Segment
 * @typedef {{imported: number, unreadable: number}} MigrationReport
 */

/** @template T @param {IDBRequest<T>} request @returns {Promise<T>} */
function result(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

/** @param {IDBTransaction} tx @returns {Promise<void>} */
function completion(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new DOMException('The write was cancelled.', 'AbortError'));
    });
}

/**
 * A recording's segments, in order; a recording from before segments is one, under its id.
 * @param {ProjectRecord} record @returns {Segment[]}
 */
function segmentsOf(record) {
    return Array.isArray(record.segments) ? record.segments
        : [{ key: record.id, duration: record.duration || 0, continues: false, size: record.size || 0 }];
}

// A millisecond timestamp from 2001–2286, as the old app used for ids.
const isTimestamp = (/** @type {number} */ v) => Number.isSafeInteger(v) && v > 1e12 && v < 1e13;

class StorageUnavailableError extends Error {
    constructor() {
        super("Paintings can't be saved in this browser mode.");
        this.name = 'StorageUnavailableError';
    }
}

class ProjectStore {
    /**
     * @param {{indexedDB?: IDBFactory, onBlocked?: (blocked: boolean) => void}} [options]
     *        onBlocked(true) while another tab holds the old version open, onBlocked(false) once it let go
     */
    constructor(options = {}) {
        /** @type {IDBDatabase | null} */
        this.db = null;
        this.factory = options.indexedDB || globalThis.indexedDB;
        this.onBlocked = options.onBlocked || (() => {});
        this.lastId = 0;
    }

    get available() {
        return this.db !== null;
    }

    async open() {
        if (!this.factory) throw new StorageUnavailableError();
        const request = this.factory.open(DB_NAME, DB_VERSION);
        let blocked = false;
        request.onupgradeneeded = () => {
            const db = request.result;
            for (const name of STORES) {
                if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
            }
        };
        request.onblocked = () => {
            blocked = true;
            this.onBlocked(true);
        };
        try {
            this.db = await result(request);
        } catch (e) {
            throw (e instanceof DOMException && e.name === 'VersionError') ? e : new StorageUnavailableError();
        } finally {
            if (blocked) this.onBlocked(false);
        }
        // let a future version upgrade instead of blocking on this tab
        this.db.onversionchange = () => {
            if (this.db) this.db.close();
            this.db = null;
        };
    }

    /** @param {string[]} stores @param {IDBTransactionMode} mode */
    tx(stores, mode) {
        if (!this.db) throw new StorageUnavailableError();
        return this.db.transaction(stores, mode);
    }

    /** @returns {Promise<ProjectRecord[]>} newest first */
    async list() {
        /** @type {ProjectRecord[]} */
        const all = await result(this.tx(['projects'], 'readonly').objectStore('projects').getAll());
        return all.sort((a, b) => b.modified - a.modified || b.id - a.id);
    }

    /** @param {number} id @returns {Promise<Blob | undefined>} */
    load(id) {
        return result(this.tx(['files'], 'readonly').objectStore('files').get(id));
    }

    /** @param {Set<number>} [taken] */
    async __newId(taken) {
        const ids = taken || new Set(/** @type {number[]} */ (await result(this.tx(['projects'], 'readonly').objectStore('projects').getAllKeys())));
        let id = Math.max(Date.now(), this.lastId + 1);
        while (ids.has(id)) ++id;
        this.lastId = id;
        return id;
    }

    /**
     * Stores a project file (validated by reading its header) under `id`, or a new id when null.
     * @param {number | null} id @param {Blob} blob @param {{created?: number, modified?: number, source?: string}} [extra]
     * @returns {Promise<ProjectRecord>}
     */
    async save(id, blob, extra = {}) {
        const info = await readProjectInfo(blob);
        /** @type {ProjectRecord} */
        const record = {
            id: (id === null) ? await this.__newId() : id,
            name: info.name, width: info.width, height: info.height,
            created: extra.created || info.created, modified: extra.modified || info.modified,
            size: blob.size, thumb: info.thumb
        };
        if (extra.source) record.source = extra.source;
        const tx = this.tx(['projects', 'files'], 'readwrite');
        tx.objectStore('files').put(blob, record.id);
        tx.objectStore('projects').put(record, record.id);
        await completion(tx);
        return record;
    }

    /** @param {number} id @returns {Promise<ProjectRecord | undefined>} */
    record(id) {
        return result(this.tx(['projects'], 'readonly').objectStore('projects').get(id));
    }

    /**
     * Adds a segment (a version 1 or 2 recording file, validated by reading its header) to the recording
     * `id`, or starts a new recording with it when `id` is null or no longer stored.
     * @param {number | null} id @param {Blob} blob
     * @param {{thumb?: Blob | null, name?: string, modified?: number, continues?: boolean, painting?: number | null}} [extra]
     *        thumb: PNG of the final frame; continues: the segment starts on the picture the last one ended on
     * @returns {Promise<ProjectRecord>}
     */
    async addSegment(id, blob, extra = {}) {
        const info = await readRecordingInfo(blob);
        if (info.segments) throw new Error('addSegment: one recording at a time, not a bundle');
        const old = (id === null) ? undefined : await this.record(id);
        const rid = old ? old.id : await this.__newId();
        const segments = old ? segmentsOf(old).slice() : [];
        const key = segments.length ? rid + '/' + segments.length : rid;
        segments.push({ key, duration: info.duration, continues: !!(old && extra.continues), size: blob.size });
        /** @type {ProjectRecord} */
        const record = {
            id: rid, kind: 'recording',
            name: extra.name || (old && old.name) || info.name, width: info.width, height: info.height,
            created: old ? old.created : info.created, modified: extra.modified || Date.now(),
            size: segments.reduce((n, s) => n + s.size, 0),
            thumb: (extra.thumb !== undefined) ? extra.thumb : (old ? old.thumb : null),
            duration: segments.reduce((n, s) => n + s.duration, 0),
            audioType: info.audioType || (old && old.audioType) || '',
            segments, finalHash: info.finalHash,
            painting: (extra.painting !== undefined) ? extra.painting : ((old && old.painting) || null)
        };
        const tx = this.tx(['projects', 'files'], 'readwrite');
        tx.objectStore('files').put(blob, key);
        tx.objectStore('projects').put(record, rid);
        await completion(tx);
        return record;
    }

    /**
     * Stores a recording file as a new recording of one segment.
     * @param {Blob} blob @param {{thumb?: Blob | null, name?: string, modified?: number, painting?: number | null}} [extra]
     */
    saveRecording(blob, extra = {}) {
        return this.addSegment(null, blob, extra);
    }

    /**
     * A recording's segment files, in order. Rejects when one is no longer stored.
     * @param {ProjectRecord} record @returns {Promise<Blob[]>}
     */
    async loadRecording(record) {
        const files = this.tx(['files'], 'readonly').objectStore('files');
        const blobs = await Promise.all(segmentsOf(record).map((s) => result(files.get(s.key))));
        if (blobs.some((b) => !b)) throw new Error('This recording is no longer stored.');
        return /** @type {Blob[]} */ (blobs);
    }

    /**
     * Changes a recording's picture, name or painting. Resolves to the record, or null when it is gone.
     * @param {number} id @param {{thumb?: Blob | null, name?: string, painting?: number | null}} fields
     * @returns {Promise<ProjectRecord | null>}
     */
    async updateRecording(id, fields) {
        const old = await this.record(id);
        if (!old || old.kind !== 'recording') return null;
        const record = { ...old };
        if (fields.thumb !== undefined) record.thumb = fields.thumb;
        if (fields.name !== undefined) record.name = fields.name;
        if (fields.painting !== undefined) record.painting = fields.painting;
        const tx = this.tx(['projects'], 'readwrite');
        tx.objectStore('projects').put(record, id);
        await completion(tx);
        return record;
    }

    /** A painting, or a recording with all its segments. @param {number} id */
    async remove(id) {
        const old = await this.record(id);
        const keys = (old && old.kind === 'recording') ? segmentsOf(old).map((s) => s.key) : [id];
        const tx = this.tx(['projects', 'files'], 'readwrite');
        for (const key of keys) tx.objectStore('files').delete(key);
        tx.objectStore('projects').delete(id);
        await completion(tx);
    }

    /** @param {string} key */
    getSetting(key) {
        return result(this.tx(['settings'], 'readonly').objectStore('settings').get(key));
    }

    /** @param {string} key @param {any} value */
    async setSetting(key, value) {
        const tx = this.tx(['settings'], 'readwrite');
        tx.objectStore('settings').put(value, key);
        await completion(tx);
    }

    /**
     * Copies paintings left by older versions. A source is marked done only when every readable
     * painting in it was copied; storage failures throw and the next start retries.
     * @returns {Promise<MigrationReport>}
     */
    async migrate() {
        const report = { imported: 0, unreadable: 0 };
        const records = await this.list();
        const sources = new Set(records.map((r) => r.source).filter(Boolean));
        const ids = new Set(records.map((r) => r.id));

        /** @param {string} source @param {number} oldId @param {Blob} blob */
        const copy = async (source, oldId, blob) => {
            if (sources.has(source)) return;
            let info;
            try {
                info = await readProjectInfo(blob);
            } catch {
                report.unreadable++;                  // unreadable by any version: nothing to copy
                return;
            }
            const id = (Number.isSafeInteger(oldId) && oldId > 0 && !ids.has(oldId)) ? oldId : await this.__newId(ids);
            const when = isTimestamp(oldId) ? oldId : info.modified;   // v0 dates have no time of day
            await this.save(id, blob, { created: when, modified: when, source });
            ids.add(id);
            sources.add(source);
            report.imported++;
        };

        if (!(await this.getSetting('migrated.idb')) && this.db && this.db.objectStoreNames.contains(OLD_STORE)) {
            const keys = await result(this.tx([OLD_STORE], 'readonly').objectStore(OLD_STORE).getAllKeys());
            for (const key of keys) {
                const blob = await result(this.tx([OLD_STORE], 'readonly').objectStore(OLD_STORE).get(key));
                if (blob instanceof Blob) await copy('idb:' + String(key), Number(key), blob);
            }
            await this.setSetting('migrated.idb', true);
        }

        const requestFS = /** @type {any} */ (globalThis).webkitRequestFileSystem;
        if (requestFS && !(await this.getSetting('migrated.fs'))) {
            for (const type of [0, 1]) {                // TEMPORARY, where the old app wrote; PERSISTENT, just in case
                const fs = await new Promise((resolve) => requestFS.call(globalThis, type, 0, resolve, () => resolve(null)));
                if (!fs) continue;
                for (const entry of await readAllEntries(fs.root)) {
                    if (!entry.isFile) continue;
                    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
                    await copy('fs:' + type + ':' + entry.name, Number(entry.name), file);
                }
            }
            await this.setSetting('migrated.fs', true);
        }
        return report;
    }

    /** Asks the browser not to evict the paintings. @returns {Promise<boolean>} */
    async requestPersistence() {
        const s = globalThis.navigator && navigator.storage;
        if (!s || !s.persist) return false;
        return (await s.persisted()) || s.persist();
    }
}

// readEntries returns at most ~100 entries per call: read until an empty batch (B22).
/** @param {any} root @returns {Promise<any[]>} */
async function readAllEntries(root) {
    const reader = root.createReader(), all = [];
    for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) return all;
        all.push(...batch);
    }
}

export { ProjectStore, StorageUnavailableError, segmentsOf };
