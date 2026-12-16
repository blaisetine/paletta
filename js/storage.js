// @ts-check
/* Copyright 2012, Blaise Tine. */

// Paintings, recordings and settings, in one native IndexedDB database.
//
// Database "paletta", version 1:
//   projects  id → {id, name, width, height, created, modified, size, thumb}  (what the gallery lists)
//             a recording: the same fields plus {kind: 'recording', duration (ms, all sittings), audioType,
//             segments: [{key, duration, continues, size}], finalHash, painting}; its thumb is the PNG of
//             the final frame (null when imported, until the player first reaches the end). A segment is a
//             sitting: a recording file of one sitting under `key` ([id, k]) in files, so going on with a
//             recording adds a file and rewrites none. `finalHash`: the picture the last segment ends on
//             (canvas.js pictureHash). `painting`: the id of the painting recorded, or null.
//             No `kind`: a painting.
//   files     id → the painting file Blob; [id, k] → a recording's sitting k
//   settings  key → any structured-clonable value

import { readProjectInfo } from './projectFile.js';
import { readRecordingInfo } from './recording/recordingFile.js';

const DB_NAME = 'paletta';
const DB_VERSION = 1;
const STORES = ['projects', 'files', 'settings'];

/**
 * @typedef {{id: number, name: string, width: number, height: number, created: number, modified: number,
 *            size: number, thumb: Blob | null,
 *            kind?: 'recording', duration?: number, audioType?: string, segments?: Segment[],
 *            finalHash?: number | null, painting?: number | null}} ProjectRecord
 * @typedef {{key: [number, number], duration: number, continues: boolean, size: number}} Segment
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

class StorageUnavailableError extends Error {
    constructor() {
        super("Paintings can't be saved in this browser mode.");
        this.name = 'StorageUnavailableError';
    }
}

class ProjectStore {
    /** @param {{indexedDB?: IDBFactory}} [options] */
    constructor(options = {}) {
        /** @type {IDBDatabase | null} */
        this.db = null;
        this.factory = options.indexedDB || globalThis.indexedDB;
        this.lastId = 0;
    }

    get available() {
        return this.db !== null;
    }

    async open() {
        if (!this.factory) throw new StorageUnavailableError();
        const request = this.factory.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            for (const name of STORES) request.result.createObjectStore(name);
        };
        try {
            this.db = await result(request);
        } catch (e) {
            throw (e instanceof DOMException && e.name === 'VersionError') ? e : new StorageUnavailableError();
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
     * Stores a painting file (validated by reading its header) under `id`, or a new id when null.
     * @param {number | null} id @param {Blob} blob @param {{created?: number, modified?: number}} [extra]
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
     * Adds a segment (a recording file of one sitting, validated by reading its header) to the recording
     * `id`, or starts a new recording with it when `id` is null or no longer stored.
     * @param {number | null} id @param {Blob} blob
     * @param {{thumb?: Blob | null, name?: string, modified?: number, continues?: boolean, painting?: number | null}} [extra]
     *        thumb: PNG of the final frame; continues: the segment starts on the picture the last one ended on
     * @returns {Promise<ProjectRecord>}
     */
    async addSegment(id, blob, extra = {}) {
        const info = await readRecordingInfo(blob);
        const old = (id === null) ? undefined : await this.record(id);
        const rid = old ? old.id : await this.__newId();
        const segments = old ? /** @type {Segment[]} */ (old.segments).slice() : [];
        /** @type {[number, number]} */
        const key = [rid, segments.length];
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
        const blobs = await Promise.all(/** @type {Segment[]} */ (record.segments).map((s) => result(files.get(s.key))));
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
        /** @type {IDBValidKey[]} */
        const keys = (old && old.kind === 'recording') ? /** @type {Segment[]} */ (old.segments).map((s) => s.key) : [id];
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

    /** Asks the browser not to evict the paintings. @returns {Promise<boolean>} */
    async requestPersistence() {
        const s = globalThis.navigator && navigator.storage;
        if (!s || !s.persist) return false;
        return (await s.persisted()) || s.persist();
    }
}

export { ProjectStore, StorageUnavailableError };
