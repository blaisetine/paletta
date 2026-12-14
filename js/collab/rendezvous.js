// Meeting through public relays, so the guest only taps the invitation link (no reply to send back).
//
// The invitation carries a room id and a secret key. Both apps connect to a few public MQTT brokers
// (redundancy: any one is enough) and publish on a topic derived from the room id. Every message is
// encrypted with AES-GCM under the room key: the brokers see only ciphertext and IP addresses.
//
//   guest → room  {t:'knock', from}                 repeated until an offer comes
//   host  → room  {t:'offer', to, blob}             one RTCPeerConnection per guest (signal.js)
//   guest → room  {t:'answer', from, to, blob}
// Then the WebRTC connection opens directly between the two devices and the brokers are not used.
// The host stays in the room while the invitation lasts (and for the whole session: a guest who
// lost the connection rejoins with the same link).

import { MqttClient } from './mqtt.js';
import { offerSession, answerSession, completeSession } from './signal.js';
import { Peer } from './peer.js';

export const DEFAULT_RELAYS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
];
const RELAYS_KEY = 'paletta.collab.relays';    // comma-separated override (tests, self-hosting)
const OPEN_TIMEOUT = 15000;                     // at least mqtt.js's connect timeout
const KNOCK_EVERY = 2000;
const RESEND_EVERY = 3000;
const ANSWER_TIMEOUT = 45000;                   // a guest who knocked gets an offer within this
const RETRY_FIRST = 2000;                       // reconnecting a dropped broker: first delay, doubling
const RETRY_MAX = 60000;

/** The relays to use: the override in localStorage, else the public ones. */
export function relayURLs() {
    try {
        const v = localStorage.getItem(RELAYS_KEY);
        if (v) return v.split(',').map(s => s.trim()).filter(Boolean);
    } catch { /* storage disabled */ }
    return DEFAULT_RELAYS;
}

function b64url(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text) {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
    return Uint8Array.from(s, c => c.charCodeAt(0));
}

function randomId(n) {
    return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

/** A new room: `{room, key}`; the invitation code is `room.key`. */
export function newRoom() {
    return { room: randomId(16), key: randomId(32) };
}

const ROOM_CODE = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

/** `{room, key}` from an invitation code, or null. */
export function parseRoomCode(code) {
    const m = ROOM_CODE.exec(String(code || ''));
    return m ? { room: m[1], key: m[2] } : null;
}

async function roomTopic(room) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('paletta-room:' + room)));
    return 'paletta/r/' + Array.from(h.subarray(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

/** AES-GCM under the room key, bound to the topic. */
export async function roomCipher(key, topic) {
    const k = await crypto.subtle.importKey('raw', fromB64url(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const ad = new TextEncoder().encode(topic);
    return {
        async seal(obj) {
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: ad }, k,
                                                                  new TextEncoder().encode(JSON.stringify(obj))));
            const out = new Uint8Array(12 + ct.length);
            out.set(iv, 0);
            out.set(ct, 12);
            return out;
        },
        async open(bytes) {
            const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: ad }, k,
                                                   bytes.subarray(12));
            return JSON.parse(new TextDecoder().decode(pt));
        },
    };
}

function hexId(n) {
    return Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * An encrypted room on several brokers at once. Resolves once one broker is connected; rejects when
 * none is reachable. A broker that drops (or was unreachable) is retried in the background while the
 * meeting is open, so a long-lived host stays reachable.
 */
export async function openMeeting({ room, key, urls = relayURLs(), MqttImpl = MqttClient }) {
    const topic = await roomTopic(room);
    const cipher = await roomCipher(key, topic);
    const me = randomId(9);
    const seen = new Set();
    let closed = false;
    const receive = (t, payload) => {
        if (t !== topic || closed) return;
        cipher.open(payload).then((msg) => {
            if (closed || !msg || typeof msg !== 'object' || msg.from === me || seen.has(msg.id)) return;
            seen.add(msg.id);
            if (seen.size > 500) seen.delete(seen.values().next().value);
            if (msg.to && msg.to !== me) return;
            meeting.onmessage?.(msg);
        }, () => { /* not ours, or tampered: drop */ });
    };
    // one slot per broker: its current client and its reconnect timer
    const slots = urls.map(url => ({ url, client: null, timer: 0, delay: RETRY_FIRST }));
    const connect = (slot) => {
        slot.timer = 0;
        // client ids: alphanumeric and at most 23 characters, which every MQTT 3.1.1 broker must accept
        const c = slot.client = new MqttImpl(slot.url, { clientId: 'paletta' + hexId(8) });
        c.onmessage = receive;
        const retry = () => {
            if (closed || slot.client !== c || slot.timer) return;
            slot.timer = setTimeout(() => connect(slot), slot.delay * (0.75 + Math.random() / 2));
            slot.delay = Math.min(slot.delay * 2, RETRY_MAX);
        };
        c.onclose = retry;
        c.ready.then(() => {
            if (closed) return;
            slot.delay = RETRY_FIRST;
            c.subscribe(topic);
        }, retry);
        return c.ready;
    };
    const meeting = {
        me,
        onmessage: null,
        async send(obj) {
            const bytes = await cipher.seal({ ...obj, id: randomId(9), from: me });
            if (closed) return;
            for (const s of slots) s.client?.publish(topic, bytes);
        },
        close() {
            if (closed) return;
            closed = true;
            for (const s of slots) {
                clearTimeout(s.timer);
                try { s.client?.close(); } catch { /* closed */ }
            }
        },
    };
    const first = slots.map(connect);
    await new Promise((resolve, reject) => {
        let failed = 0;
        const fail = () => { clearTimeout(timer); reject(new Error('Could not reach the relays.')); };
        const timer = setTimeout(fail, OPEN_TIMEOUT);
        if (!first.length) fail();
        for (const ready of first) {
            ready.then(() => { clearTimeout(timer); resolve(); }, () => { if (++failed === first.length) fail(); });
        }
    }).catch((e) => { meeting.close(); throw e; });
    return meeting;
}

/**
 * Host: waits in the room. For each guest that knocks, makes an offer and, once the guest answers,
 * calls onPeer(peer): a Peer made with the data channel (so nothing that arrives early is lost),
 * whose channel may still be connecting.
 * @returns {Promise<{close: () => void}>}
 */
export async function hostRendezvous({ room, key, onPeer, urls, MqttImpl, signal = { offerSession, completeSession } }) {
    const meeting = await openMeeting({ room, key, urls, MqttImpl });
    const guests = new Map();       // guest id → {pc, peer, done, timer}
    let closed = false;
    const drop = (id) => {
        const g = guests.get(id);
        if (!g) return;
        clearInterval(g.timer);
        if (!g.done) { try { g.pc.close(); } catch { /* closed */ } }
        guests.delete(id);
    };
    meeting.onmessage = async (msg) => {
        if (closed) return;
        if (msg.t === 'knock') {
            const known = guests.get(msg.from);
            if (known && !known.done) return;           // already offering
            if (known) guests.delete(msg.from);         // knocking again: a new connection
            const g = { pc: null, peer: null, done: false, timer: 0 };
            guests.set(msg.from, g);
            let offer;
            try { offer = await signal.offerSession(); } catch { guests.delete(msg.from); return; }
            if (closed || guests.get(msg.from) !== g) { offer.pc.close(); return; }
            g.pc = offer.pc;
            g.peer = new Peer(offer.pc, offer.dc);
            const send = () => meeting.send({ t: 'offer', to: msg.from, blob: offer.offerBlob });
            send();
            const started = Date.now();
            g.timer = setInterval(() => (Date.now() - started > ANSWER_TIMEOUT ? drop(msg.from) : send()), RESEND_EVERY);
        } else if (msg.t === 'answer') {
            const g = guests.get(msg.from);
            if (!g || g.done || !g.pc) return;
            g.done = true;
            clearInterval(g.timer);
            try {
                await signal.completeSession(g.pc, msg.blob);
            } catch {
                try { g.pc.close(); } catch { /* closed */ }
                guests.delete(msg.from);
                return;
            }
            if (closed) { try { g.pc.close(); } catch { /* closed */ } return; }
            onPeer(g.peer);
        }
    };
    return {
        close() {
            closed = true;
            for (const id of [...guests.keys()]) drop(id);
            meeting.close();
        },
    };
}

/**
 * Guest: knocks until the host offers, answers, and resolves `{pc, channel}` (channel: a Promise of
 * the RTCDataChannel, as answerSession gives). `abort()` on the returned handle gives up (a pending
 * `done` rejects with "Cancelled.").
 * @returns {{done: Promise<{pc: RTCPeerConnection, channel: Promise<RTCDataChannel>}>, abort: () => void}}
 */
export function guestRendezvous({ room, key, urls, MqttImpl, timeout = 30000, signal = { answerSession } }) {
    let meeting = null, finished = false, knock = 0, resend = 0, timer = 0, linger = 0;
    let settle = null;
    const stop = () => {
        clearInterval(knock);
        clearInterval(resend);
        clearTimeout(timer);
    };
    const leave = () => {
        stop();
        clearTimeout(linger);
        meeting?.close();
    };
    const done = new Promise((resolve, reject) => {
        settle = (err, value) => {
            if (finished) return;
            finished = true;
            if (err) reject(err); else resolve(value);
        };
    });
    done.catch(() => {});
    (async () => {
        const m = await openMeeting({ room, key, urls, MqttImpl });
        if (finished) { m.close(); return; }
        meeting = m;
        let answering = false;
        meeting.onmessage = async (msg) => {
            if (msg.t !== 'offer' || answering || finished) return;
            answering = true;
            clearInterval(knock);
            clearTimeout(timer);
            let answer;
            try {
                answer = await signal.answerSession(msg.blob);
            } catch (e) {
                leave();
                settle(e);
                return;
            }
            if (finished) { try { answer.pc.close(); } catch { /* closed */ } return; }
            const send = () => meeting.send({ t: 'answer', to: msg.from, blob: answer.answerBlob });
            send();
            // the answer is repeated a few times (a broker may lose it), then the meeting is left:
            // the direct connection does not need it
            let n = 0;
            resend = setInterval(() => {
                if (++n <= 4) send();
                else leave();
            }, RESEND_EVERY);
            answer.channel.then(() => { stop(); linger = setTimeout(leave, 1000); });
            settle(null, { pc: answer.pc, channel: answer.channel });
        };
        const doKnock = () => meeting.send({ t: 'knock' });
        doKnock();
        knock = setInterval(doKnock, KNOCK_EVERY);
        timer = setTimeout(() => {
            leave();
            settle(new Error('Nobody answered. The invitation may have ended, or the host is offline.'));
        }, timeout);
    })().catch((e) => settle(e));
    return {
        done,
        abort() {
            leave();
            settle(new Error('Cancelled.'));
        },
    };
}
