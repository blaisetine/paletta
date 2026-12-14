// A minimal MQTT 3.1.1 client over WebSocket: connect, subscribe and publish at QoS 0, keep-alive.
// Enough to meet through public brokers (rendezvous.js); nothing is retained or acknowledged.

const CONNECT = 0x10, CONNACK = 0x20, PUBLISH = 0x30, SUBSCRIBE = 0x82;
const PINGREQ = 0xc0, DISCONNECT = 0xe0;
const CONNECT_TIMEOUT = 15000;     // test.mosquitto.org takes about 8 s for its TLS handshake

const utf8 = new TextEncoder();

function lengthBytes(n) {
    const out = [];
    do {
        let b = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) b |= 0x80;
        out.push(b);
    } while (n > 0);
    return out;
}

function str(s) {
    const b = utf8.encode(s);
    return [b.length >> 8, b.length & 0xff, ...b];
}

/** One packet: the type byte, the remaining length, the body. */
export function packet(type, body) {
    const head = [type, ...lengthBytes(body.length)];
    const out = new Uint8Array(head.length + body.length);
    out.set(head, 0);
    out.set(body, head.length);
    return out;
}

export function connectPacket(clientId, keepAlive) {
    // protocol "MQTT", level 4, clean session, keep-alive seconds, client id
    return packet(CONNECT, [...str('MQTT'), 4, 0x02, keepAlive >> 8, keepAlive & 0xff, ...str(clientId)]);
}

export function subscribePacket(id, topic) {
    return packet(SUBSCRIBE, [id >> 8, id & 0xff, ...str(topic), 0]);
}

export function publishPacket(topic, payload) {
    const t = str(topic), body = new Uint8Array(t.length + payload.length);
    body.set(t, 0);
    body.set(payload, t.length);
    return packet(PUBLISH, body);
}

/**
 * Splits a byte stream into packets. Returns the complete packets ({type, body}) and the bytes left
 * over (a packet cut between two WebSocket messages). Throws on a remaining length over 4 bytes.
 */
export function readPackets(buf) {
    const out = [];
    let at = 0;
    while (at < buf.length) {
        let len = 0, mul = 1, i = at + 1, ok = false;
        for (let k = 0; k < 4 && i < buf.length; k++, i++) {
            len += (buf[i] & 0x7f) * mul;
            mul *= 128;
            if (!(buf[i] & 0x80)) { ok = true; i++; break; }
            if (k === 3) throw new Error('Malformed MQTT packet length.');
        }
        if (!ok || i + len > buf.length) break;
        out.push({ type: buf[at], body: buf.subarray(i, i + len) });
        at = i + len;
    }
    return { packets: out, rest: buf.subarray(at) };
}

/** A PUBLISH body: {topic, payload}. `type` (the first byte) tells whether a packet id follows (QoS > 0). */
export function parsePublish(body, type = PUBLISH) {
    const n = (body[0] << 8) | body[1];
    const skip = (type & 0x06) ? 2 : 0;
    return { topic: new TextDecoder().decode(body.subarray(2, 2 + n)), payload: body.subarray(2 + n + skip) };
}

export class MqttClient {
    /**
     * @param {string} url  ws:// or wss:// broker endpoint
     * @param {{clientId: string, keepAlive?: number, WebSocketImpl?: any}} options
     */
    constructor(url, { clientId, keepAlive = 30, WebSocketImpl = globalThis.WebSocket }) {
        this.onmessage = null;      // fn(topic, payload: Uint8Array)
        this.onclose = null;        // once, when an open connection ends (either side)
        this._open = false;
        this._closed = false;
        this._rest = new Uint8Array(0);
        this._nextId = 1;
        this._ping = 0;
        this._lastRx = 0;
        this._keepAlive = keepAlive;
        this.ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { reject(new Error('The relay did not answer.')); this.close(); }, CONNECT_TIMEOUT);
            this._settle = (err) => {
                clearTimeout(timer);
                if (err) reject(err); else resolve();
            };
        });
        this.ready.catch(() => {});
        let ws;
        try {
            ws = this._ws = new WebSocketImpl(url, 'mqtt');
        } catch (e) {
            // a bad URL, or one the page's security policy forbids
            this._ws = null;
            this._gone(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => ws.send(connectPacket(clientId, keepAlive));
        ws.onmessage = (e) => {
            const d = e.data;
            if (d instanceof ArrayBuffer) this._data(new Uint8Array(d));
            else if (ArrayBuffer.isView(d)) this._data(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
            // text frames are not MQTT: ignore
        };
        ws.onerror = () => {};
        ws.onclose = () => this._gone(new Error('The relay closed the connection.'));
    }

    get isOpen() { return this._open; }

    subscribe(topic) {
        if (!this._open) return;
        const id = this._nextId++ & 0xffff || 1;
        this._ws.send(subscribePacket(id, topic));
    }

    /** @param {string} topic @param {Uint8Array} payload */
    publish(topic, payload) {
        if (this._open) this._ws.send(publishPacket(topic, payload));
    }

    close() {
        if (this._closed) return;
        if (this._open) {
            try { this._ws.send(packet(DISCONNECT, [])); } catch { /* closing */ }
        }
        try { this._ws?.close(); } catch { /* closed */ }
        this._gone(new Error('Closed.'));
    }

    _data(bytes) {
        if (this._closed) return;
        this._lastRx = Date.now();
        let buf = bytes;
        if (this._rest.length) {
            buf = new Uint8Array(this._rest.length + bytes.length);
            buf.set(this._rest, 0);
            buf.set(bytes, this._rest.length);
        }
        let packets, rest;
        try {
            ({ packets, rest } = readPackets(buf));
        } catch (e) {
            this._settle(e);
            this.close();
            return;
        }
        this._rest = rest.slice();
        for (const p of packets) {
            const kind = p.type & 0xf0;
            if (kind === CONNACK) {
                if (this._open) continue;
                if (p.body[1] === 0) {
                    this._open = true;
                    if (this._keepAlive > 0) this._ping = setInterval(() => this._keepAliveTick(), this._keepAlive * 500);
                    this._settle(null);
                } else {
                    this._settle(new Error('The relay refused the connection.'));
                    this.close();
                    return;
                }
            } else if (kind === PUBLISH && this._open) {
                const { topic, payload } = parsePublish(p.body, p.type);
                this.onmessage?.(topic, payload);
                if (this._closed) return;
            }
            // SUBACK, PINGRESP and anything else: nothing to do at QoS 0
        }
    }

    _keepAliveTick() {
        // pings go every half keep-alive; nothing heard for 1.5 keep-alives means the link is dead
        // (a dropped network may never close the socket by itself)
        if (Date.now() - this._lastRx > this._keepAlive * 1500) {
            this.close();
            return;
        }
        try { this._ws.send(packet(PINGREQ, [])); } catch { /* closing */ }
    }

    _gone(err) {
        const wasOpen = this._open;
        this._open = false;
        clearInterval(this._ping);
        if (this._closed) return;
        this._closed = true;
        this._settle?.(err);
        if (wasOpen) this.onclose?.();
    }
}
