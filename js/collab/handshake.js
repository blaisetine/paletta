// @ts-check
/* Copyright 2014, Blaise Tine. */

// The first messages on a new connection, before the Session takes it over:
//   guest → host  {type:'hello', name, avatar, version, token}
//   host → guest  {type:'welcome', hostName, hostAvatar, hostColor, guestColor}  or  {type:'decline', reason, version}
// `avatar` is an animal id ('' for none: the initials are shown); the receiver checks it against its list.
// Both sides also show a 4-digit safety code taken from the two DTLS fingerprints, so the two people
// can check (over the phone) that nobody sits in between.
//
// The functions only use peer.send, peer.onmessage and peer.onclose (and pc descriptions for the code),
// so the tests drive them with fake peers.

export const HOST_COLOR = '#e0703a';
export const GUEST_COLOR = '#3a8de0';

const TOKEN_KEY = 'paletta.collab.token';
const NAME_MAX = 24;
const HELLO_TIMEOUT = 20000;             // the guest says hello as soon as the channel opens

/**
 * @typedef {{send: (msg: any) => void, onmessage: any, onclose: any}} HandshakePeer
 * @typedef {'declined' | 'version' | 'busy' | 'closed' | 'timeout'} HandshakeReason
 */

export class HandshakeError extends Error {
    /**
     * @param {HandshakeReason} reason
     * @param {string} message
     * @param {{otherVersion?: string, otherName?: string}} [extra]
     */
    constructor(reason, message, extra = {}) {
        super(message);
        this.name = 'HandshakeError';
        this.reason = reason;
        this.otherVersion = extra.otherVersion || '';
        this.otherName = extra.otherName || '';
    }
}

/** An avatar id as received: a short lowercase word, or ''. @param {any} id */
export function cleanAvatar(id) {
    const s = String(id || '');
    return /^[a-z]{1,16}$/.test(s) ? s : '';
}

/** A name as shown to the other person: single spaces, at most NAME_MAX characters. @param {any} name */
export function cleanName(name) {
    return String(name || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

/**
 * Listens on the peer until `onMessage` settles; then gives the peer back (onmessage/onclose unset),
 * so the Session can set its own.
 * @param {HandshakePeer} peer
 * @param {number} timeout   ms, 0 for none
 * @param {(msg: any, resolve: (v: any) => void, reject: (e: Error) => void, isDone: () => boolean) => void} onMessage
 */
function listen(peer, timeout, onMessage) {
    return new Promise((resolve, reject) => {
        let done = false;
        let timer = null;
        /** @param {(v: any) => void} fn @param {any} value */
        const finish = (fn, value) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            peer.onmessage = null;
            peer.onclose = null;
            fn(value);
        };
        if (timeout > 0) {
            timer = setTimeout(() => finish(reject, new HandshakeError('timeout', 'The other device did not answer.')), timeout);
        }
        peer.onclose = () => finish(reject, new HandshakeError('closed', 'The connection closed.'));
        peer.onmessage = (/** @type {any} */ msg) => {
            if (done || !msg || typeof msg !== 'object') return;
            onMessage(msg, (v) => finish(resolve, v), (e) => finish(reject, e), () => done);
        };
    });
}

/**
 * Host side: waits for the guest's hello, checks the version, asks the user, answers.
 * @param {HandshakePeer} peer
 * @param {{name: string, avatar?: string, version: string,
 *          askAllow: (guest: {name: string, avatar: string, token: string}) => Promise<boolean> | boolean,
 *          busy?: () => boolean, timeout?: number}} options
 * @returns {Promise<{guest: {name: string, avatar: string, color: string, token: string}}>}
 */
export function hostHandshake(peer, { name, avatar = '', version, askAllow, busy, timeout = HELLO_TIMEOUT }) {
    return listen(peer, timeout, (msg, resolve, reject, isDone) => {
        if (msg.type !== 'hello') return;
        const guest = { name: cleanName(msg.name) || 'Guest', avatar: cleanAvatar(msg.avatar), color: GUEST_COLOR,
                        token: String(msg.token || '') };
        const decline = (/** @type {HandshakeReason} */ reason, /** @type {string} */ text) => {
            peer.send({ type: 'decline', reason, version });
            reject(new HandshakeError(reason, text, { otherVersion: String(msg.version || ''), otherName: guest.name }));
        };
        if (String(msg.version || '') !== version) {
            decline('version', 'The two Paletta versions differ.');
            return;
        }
        if (busy && busy()) {
            decline('busy', 'Someone else is already painting here.');
            return;
        }
        // no timeout while the user decides; a guest who gives up closes the connection
        // (listen() then rejects with 'closed', and the answer below is dropped)
        Promise.resolve().then(() => askAllow({ name: guest.name, avatar: guest.avatar, token: guest.token })).then((allowed) => {
            if (isDone()) return;
            if (allowed) {
                peer.send({ type: 'welcome', hostName: cleanName(name) || 'Host', hostAvatar: cleanAvatar(avatar),
                            hostColor: HOST_COLOR, guestColor: GUEST_COLOR });
                resolve({ guest });
            } else {
                decline('declined', guest.name + ' was not let in.');
            }
        }, () => {
            if (!isDone()) decline('declined', guest.name + ' was not let in.');
        });
    });
}

/**
 * Guest side: says hello and waits for the host's answer (which waits on the host's Allow tap).
 * @param {HandshakePeer} peer
 * @param {{name: string, avatar?: string, version: string, token: string, timeout?: number}} options
 * @returns {Promise<{host: {name: string, avatar: string, color: string}, colors: {host: string, guest: string}}>}
 */
export function guestHandshake(peer, { name, avatar = '', version, token, timeout = 0 }) {
    const answer = listen(peer, timeout, (msg, resolve, reject) => {
        if (msg.type === 'welcome') {
            const colors = { host: String(msg.hostColor || HOST_COLOR), guest: String(msg.guestColor || GUEST_COLOR) };
            resolve({ host: { name: cleanName(msg.hostName) || 'Host', avatar: cleanAvatar(msg.hostAvatar), color: colors.host },
                      colors });
        } else if (msg.type === 'decline') {
            const reason = (msg.reason === 'version' || msg.reason === 'busy') ? msg.reason : 'declined';
            const text = reason === 'version' ? 'The two Paletta versions differ.'
                       : reason === 'busy' ? 'Someone else is already painting there.'
                       : 'The host did not let you in.';
            reject(new HandshakeError(reason, text, { otherVersion: String(msg.version || '') }));
        }
    });
    peer.send({ type: 'hello', name: cleanName(name) || 'Guest', avatar: cleanAvatar(avatar), version, token });
    return answer;
}

/** The first `a=fingerprint:` line of an SDP, normalised. @param {string | undefined} sdp */
export function fingerprintLine(sdp) {
    const m = /^a=fingerprint:.*$/m.exec(sdp || '');
    return m ? m[0].trim().toLowerCase() : '';
}

/**
 * The 4-digit safety code: SHA-256 over both fingerprint lines, sorted, so both sides get the same.
 * @param {{localDescription: {sdp: string} | null, remoteDescription: {sdp: string} | null}} pc
 * @returns {Promise<string>}  '' when a description or the crypto API is missing
 */
export async function safetyCode(pc) {
    const lines = [fingerprintLine(pc.localDescription?.sdp), fingerprintLine(pc.remoteDescription?.sdp)];
    if (!lines[0] || !lines[1] || !globalThis.crypto?.subtle) return '';
    lines.sort();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n')));
    return String(new DataView(digest).getUint32(0) % 10000).padStart(4, '0');
}

/**
 * The guest's token for this tab: kept in sessionStorage, so a reload (or a rejoin in the same tab)
 * is recognised by the host.
 * @param {Storage | null} [storage]
 */
export function guestToken(storage = globalThis.sessionStorage || null) {
    try {
        const kept = storage && storage.getItem(TOKEN_KEY);
        if (kept) return kept;
    } catch { /* storage disabled */ }
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    try { if (storage) storage.setItem(TOKEN_KEY, token); } catch { /* storage disabled */ }
    return token;
}

// ---- links and codes ------------------------------------------------------------------------

/**
 * The invitation link. The host's name rides after the code (base64 has no '&'), so the guest
 * can be asked "Join Ana's painting?".
 * @param {string} base  location.origin + location.pathname
 * @param {string} code @param {string} [name]
 */
export function inviteLink(base, code, name) {
    const n = cleanName(name);
    return base + '#join=' + code + (n ? '&from=' + encodeURIComponent(n) : '');
}

/**
 * The code from a pasted invitation link (`…#join=…`) or a bare code. Line breaks and spaces that a
 * messaging app may add are dropped.
 * @param {string} text
 */
export function parseCode(text) {
    let s = String(text || '').trim();
    const m = /#(?:join|reply)=([^&]*)/.exec(s);
    if (m) s = m[1];
    s = s.replace(/\s+/g, '');
    try { s = decodeURIComponent(s); } catch { /* not percent-encoded */ }
    return s;
}

/** The host name carried by an invitation link, or ''. @param {string} text */
export function parseLinkName(text) {
    const m = /[#&]from=([^&]*)/.exec(String(text || ''));
    if (!m) return '';
    try { return cleanName(decodeURIComponent(m[1])); } catch { return ''; }
}

/**
 * 'room' (an invitation: a room id and its key), 'old' (a code from the earlier two-link versions,
 * which carried a WebRTC offer or answer) or null (not a code).
 * @param {string} code
 */
export function codeType(code) {
    if (/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(code)) return 'room';
    try {
        const v = JSON.parse(atob(code));
        return (v && typeof v.sdp === 'string') ? 'old' : null;
    } catch {
        return null;
    }
}

// ---- version ---------------------------------------------------------------------------------
// The app version is sw.js's VERSION (a hash of every precached file, regenerated on each release):
// the service worker serves exactly those files, so it is the build this page runs.

/** @param {string} text  sw.js source */
export function parseSwVersion(text) {
    const m = /const VERSION = '([^']+)'/.exec(text || '');
    return m ? m[1] : '';
}

/** The sw.js VERSION on the server right now, or '' when offline. @param {RequestCache} [cache] */
export async function serverVersion(cache = 'no-store') {
    try {
        const response = await fetch('sw.js', { cache });
        return response.ok ? parseSwVersion(await response.text()) : '';
    } catch {
        return '';
    }
}

/** The version this page runs: the controlling service worker's, else (no worker) the server's. */
export async function appVersion() {
    const controller = globalThis.navigator?.serviceWorker?.controller;
    if (controller) {
        const v = await new Promise((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => resolve(''), 2000);
            channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(String(e.data || '')); };
            controller.postMessage('version', [channel.port2]);
        });
        if (v) return v;
    }
    return (await serverVersion('no-cache')) || 'unknown';
}

/**
 * Which side has the older Paletta, given the server's current version.
 * @param {string} mine @param {string} theirs @param {string} latest
 * @returns {'me' | 'them' | 'unknown'}
 */
export function whoIsBehind(mine, theirs, latest) {
    if (!latest || mine === theirs) return 'unknown';
    if (latest === mine) return 'them';
    if (latest === theirs) return 'me';
    return 'unknown';
}
