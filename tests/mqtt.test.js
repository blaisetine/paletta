import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import {
    packet, connectPacket, subscribePacket, publishPacket, readPackets, parsePublish, MqttClient,
} from '../js/collab/mqtt.js';
import { attachMqttBroker } from '../e2e/mqtt-broker.js';

const bytes = (...a) => Uint8Array.from(a.flatMap(x => typeof x === 'string' ? [...Buffer.from(x)] : [x]));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(cond, ms = 3000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error('timed out');
        await sleep(5);
    }
}

// The WebSocket client surface MqttClient uses, over node:http (Node 20 has no WebSocket client).
class NodeWebSocket {
    constructor(url, protocol) {
        const u = new URL(url);
        const key = crypto.randomBytes(16).toString('base64');
        this.onopen = this.onmessage = this.onerror = this.onclose = null;
        this.protocol = '';
        this._closed = false;
        const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, headers: {
            Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': key, 'Sec-WebSocket-Protocol': protocol } });
        req.on('upgrade', (res, socket, head) => {
            const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
            if (res.headers['sec-websocket-accept'] !== accept || res.headers['sec-websocket-protocol'] !== protocol) {
                socket.destroy();
                this._gone();
                return;
            }
            this.protocol = protocol;
            this._socket = socket;
            let raw = Buffer.from(head);
            socket.on('data', (chunk) => {
                raw = Buffer.concat([raw, chunk]);
                while (raw.length >= 2) {
                    let len = raw[1] & 0x7f, at = 2;
                    if (len === 126) { if (raw.length < 4) return; len = raw.readUInt16BE(2); at = 4; }
                    else if (len === 127) { if (raw.length < 10) return; len = Number(raw.readBigUInt64BE(2)); at = 10; }
                    if (raw.length < at + len) return;
                    const op = raw[0] & 0x0f, data = raw.subarray(at, at + len);
                    raw = raw.subarray(at + len);
                    if (op === 0x2) {
                        const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.length);
                        this.onmessage?.({ data: ab });
                    } else if (op === 0x8) {
                        socket.end();
                    }
                }
            });
            socket.on('close', () => this._gone());
            socket.on('error', () => this._gone());
            this.onopen?.({});
        });
        req.on('response', (res) => { res.resume(); this._gone(); });
        req.on('error', () => { this.onerror?.({}); this._gone(); });
        req.end();
    }

    _frame(op, payload) {
        const mask = crypto.randomBytes(4), n = payload.length;
        const head = n < 126 ? Buffer.from([0x80 | op, 0x80 | n])
            : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 0xff])
                : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
        const body = Buffer.from(payload);
        for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
        return Buffer.concat([head, mask, body]);
    }

    send(data) { if (this._socket && !this._closed) this._socket.write(this._frame(0x2, data)); }

    close() {
        if (this._socket && !this._closed) {
            this._socket.write(this._frame(0x8, Buffer.from([0x03, 0xe8])));
            this._socket.end();
        }
    }

    _gone() {
        if (this._closed) return;
        this._closed = true;
        this.onclose?.({});
    }
}

// A scripted WebSocket: records what the client sends; the test pushes what the "broker" says.
function fakeSocketClass() {
    const made = [];
    class FakeSocket {
        constructor(url, protocol) {
            this.url = url;
            this.protocol = protocol;
            this.sent = [];
            this.closed = false;
            made.push(this);
        }
        send(b) { this.sent.push(Uint8Array.from(b)); }
        close() { this.closed = true; }
        push(b) { const u = Uint8Array.from(b); this.onmessage({ data: u.buffer }); }
        remoteClose() { this.onclose({}); }
    }
    return { FakeSocket, made };
}

describe('mqtt packets', () => {
    it('encodes CONNECT, SUBSCRIBE and PUBLISH', () => {
        expect([...connectPacket('abc', 30)]).toEqual([...bytes(0x10, 15, 0, 4, 'MQTT', 4, 0x02, 0, 30, 0, 3, 'abc')]);
        expect([...subscribePacket(0x0102, 'a/b')]).toEqual([...bytes(0x82, 8, 1, 2, 0, 3, 'a/b', 0)]);
        expect([...publishPacket('t', bytes(9, 8))]).toEqual([...bytes(0x30, 5, 0, 1, 't', 9, 8)]);
        expect([...packet(0xc0, [])]).toEqual([0xc0, 0]);
    });

    it('encodes and decodes multi-byte remaining lengths', () => {
        for (const n of [0, 1, 124, 125, 126, 16380, 16381, 20000, 2097148, 2097149]) {
            const payload = new Uint8Array(n).map((_, i) => i * 7);
            const p = publishPacket('xy', payload);
            const rem = n + 4;
            const lenBytes = rem < 128 ? 1 : rem < 16384 ? 2 : rem < 2097152 ? 3 : 4;
            expect(p.length).toBe(1 + lenBytes + rem);
            const { packets, rest } = readPackets(p);
            expect(rest.length).toBe(0);
            expect(packets.length).toBe(1);
            expect(packets[0].type).toBe(0x30);
            const { topic, payload: got } = parsePublish(packets[0].body);
            expect(topic).toBe('xy');
            expect(Buffer.from(got).equals(Buffer.from(payload))).toBe(true);
        }
    });

    it('reads packets split at every byte', () => {
        const parts = [publishPacket('room', new Uint8Array(300).fill(5)), packet(0xd0, []),
                       publishPacket('é/ü', bytes(1, 2, 3)), packet(0x90, [0, 1, 0])];
        const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of parts) { all.set(p, at); at += p.length; }
        for (let cut = 0; cut <= all.length; cut++) {
            const a = readPackets(all.subarray(0, cut));
            const joined = new Uint8Array(a.rest.length + all.length - cut);
            joined.set(a.rest, 0);
            joined.set(all.subarray(cut), a.rest.length);
            const b = readPackets(joined);
            expect(b.rest.length).toBe(0);
            const got = [...a.packets, ...b.packets];
            expect(got.map(p => p.type)).toEqual([0x30, 0xd0, 0x30, 0x90]);
            expect(got.map(p => p.body.length)).toEqual(parts.map(p => p.length - (p.length > 129 ? 3 : 2)));
            expect(parsePublish(got[2].body).topic).toBe('é/ü');
        }
    });

    it('rejects a remaining length longer than four bytes', () => {
        expect(() => readPackets(bytes(0x30, 0xff, 0xff, 0xff, 0xff, 0x01))).toThrow();
        expect(readPackets(bytes(0x30, 0xff, 0xff, 0xff)).packets.length).toBe(0);   // still incomplete
    });

    it('skips the packet id of a QoS 1 PUBLISH', () => {
        const body = bytes(0, 1, 't', 0, 7, 'hi');
        expect(Buffer.from(parsePublish(body, 0x32).payload).toString()).toBe('hi');
        expect(parsePublish(bytes(0, 1, 't', 'hi'), 0x30).payload.length).toBe(2);
    });
});

describe('MqttClient (scripted socket)', () => {
    it('connects, subscribes, publishes and reassembles split packets', async () => {
        const { FakeSocket, made } = fakeSocketClass();
        const c = new MqttClient('wss://x/mqtt', { clientId: 'me', WebSocketImpl: FakeSocket });
        const ws = made[0];
        expect(ws.protocol).toBe('mqtt');
        expect(ws.binaryType).toBe('arraybuffer');
        c.publish('t', bytes(1));                       // not open yet: dropped
        ws.onopen();
        expect([...ws.sent[0]]).toEqual([...connectPacket('me', 30)]);
        ws.push([0x20, 2]);
        ws.push([0, 0]);
        await c.ready;
        expect(c.isOpen).toBe(true);
        c.subscribe('room');
        c.publish('room', bytes(4, 2));
        expect([...ws.sent[1]]).toEqual([...subscribePacket(1, 'room')]);
        expect([...ws.sent[2]]).toEqual([...publishPacket('room', bytes(4, 2))]);
        expect(ws.sent.length).toBe(3);

        const got = [];
        c.onmessage = (topic, payload) => got.push([topic, [...payload]]);
        const p = publishPacket('room', new Uint8Array(200).fill(3));
        ws.push([0x90, 3, 0, 1, 0, ...p.subarray(0, 1)]);       // SUBACK, then a PUBLISH cut in three
        ws.push(p.subarray(1, 2));
        expect(got.length).toBe(0);
        ws.push([...p.subarray(2), 0xd0, 0]);
        expect(got.length).toBe(1);
        expect(got[0][0]).toBe('room');
        expect(got[0][1].length).toBe(200);

        let closes = 0;
        c.onclose = () => closes++;
        c.close();
        expect([...ws.sent.at(-1)]).toEqual([0xe0, 0]);
        expect(ws.closed).toBe(true);
        expect(closes).toBe(1);
        ws.remoteClose();
        expect(closes).toBe(1);
    });

    it('rejects ready when the broker refuses, closes or cannot be created', async () => {
        const { FakeSocket, made } = fakeSocketClass();
        const a = new MqttClient('wss://x/mqtt', { clientId: 'a', WebSocketImpl: FakeSocket });
        made[0].onopen();
        made[0].push([0x20, 2, 0, 5]);
        await expect(a.ready).rejects.toThrow(/refused/);
        expect(made[0].closed).toBe(true);

        const b = new MqttClient('wss://x/mqtt', { clientId: 'b', WebSocketImpl: FakeSocket });
        let closes = 0;
        b.onclose = () => closes++;
        made[1].remoteClose();
        await expect(b.ready).rejects.toThrow(/closed/);
        expect(closes).toBe(0);                         // onclose is for connections that were open

        class Throws { constructor() { throw new Error('blocked by policy'); } }
        const c = new MqttClient('wss://x/mqtt', { clientId: 'c', WebSocketImpl: Throws });
        await expect(c.ready).rejects.toThrow(/blocked/);
        c.close();
    });

    it('fires onclose once when an open connection drops', async () => {
        const { FakeSocket, made } = fakeSocketClass();
        const c = new MqttClient('wss://x/mqtt', { clientId: 'a', WebSocketImpl: FakeSocket });
        made[0].onopen();
        made[0].push([0x20, 2, 0, 0]);
        await c.ready;
        let closes = 0;
        c.onclose = () => closes++;
        made[0].remoteClose();
        made[0].remoteClose();
        expect(closes).toBe(1);
        expect(c.isOpen).toBe(false);
        c.publish('t', bytes(1));
        expect(made[0].sent.length).toBe(1);
    });
});

describe('MqttClient against the e2e broker', () => {
    let server, broker, url;
    beforeAll(async () => {
        server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
        broker = attachMqttBroker(server, '/mqtt');
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        url = `ws://127.0.0.1:${server.address().port}/mqtt`;
    });
    afterAll(async () => {
        broker.close();
        await new Promise(r => server.close(r));
    });

    const client = async (id, opts = {}) => {
        const c = new MqttClient(url, { clientId: id, WebSocketImpl: NodeWebSocket, ...opts });
        const got = [];
        c.onmessage = (topic, payload) => got.push({ topic, payload: Buffer.from(payload) });
        await c.ready;
        return { c, got };
    };

    it('fans a publish out to every subscriber of the topic, the publisher included', async () => {
        const a = await client('a'), b = await client('b'), other = await client('o');
        a.c.subscribe('paletta/r/1');
        b.c.subscribe('paletta/r/1');
        other.c.subscribe('paletta/r/2');
        await sleep(50);
        const big = crypto.randomBytes(70000);           // 64-bit WebSocket length, 3-byte MQTT length
        a.c.publish('paletta/r/1', bytes(1, 2, 3));
        b.c.publish('paletta/r/1', big);
        await waitFor(() => a.got.length === 2 && b.got.length === 2);
        expect(a.got[0].topic).toBe('paletta/r/1');
        expect([...a.got[0].payload]).toEqual([1, 2, 3]);
        expect(b.got[1].payload.equals(big)).toBe(true);
        expect(a.got[1].payload.equals(big)).toBe(true);
        await sleep(50);
        expect(other.got.length).toBe(0);
        for (const x of [a, b, other]) x.c.close();
        await waitFor(() => broker.connections.size === 0);
    });

    it('keeps an idle connection alive with pings', async () => {
        const a = await client('k', { keepAlive: 1 });
        let closed = false;
        a.c.onclose = () => { closed = true; };
        await sleep(2200);                               // a dead link would be closed after 1.5 s
        expect(closed).toBe(false);
        expect(a.c.isOpen).toBe(true);
        a.c.close();
    });

    it('refuses a WebSocket without the mqtt subprotocol, and other paths', async () => {
        const status = await new Promise((resolve) => {
            const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/mqtt', headers: {
                Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
            req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
            req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
            req.on('error', () => resolve('error'));
            req.end();
        });
        expect(status).toBe(400);
        const other = new MqttClient(url.replace('/mqtt', '/other'), { clientId: 'x', WebSocketImpl: NodeWebSocket });
        await expect(other.ready).rejects.toThrow();
    });
});
