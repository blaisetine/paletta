// A minimal MQTT 3.1.1 broker over WebSocket for the tests, so no test touches the public relays.
// RFC 6455 framing on node:http's upgrade, subprotocol 'mqtt'. CONNECT, SUBSCRIBE/UNSUBSCRIBE (exact
// topics, QoS 0 granted), PUBLISH fanned out at QoS 0 to every subscriber of the topic (the publisher
// too when it subscribed, as real brokers do), PINGREQ, DISCONNECT. Nothing is retained.
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 1 << 20;

function wsFrame(opcode, payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n])
    : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, payload]);
}

function mqttPacket(type, body) {
  const len = [];
  let n = body.length;
  do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; len.push(b); } while (n);
  return Buffer.concat([Buffer.from([type, ...len]), body]);
}

function readString(buf, at) {
  const n = buf.readUInt16BE(at);
  return { value: buf.toString('utf8', at + 2, at + 2 + n), next: at + 2 + n };
}

/**
 * Serves MQTT over WebSocket at `path` on `httpServer`. Returns `{close(), connections}` (the open
 * connections, for tests).
 */
export function attachMqttBroker(httpServer, path = '/mqtt') {
  const subs = new Map();             // topic → Set of connections
  const connections = new Set();

  function onUpgrade(req, socket) {
    if (new URL(req.url, 'http://x').pathname !== path) {
      if (httpServer.listenerCount('upgrade') === 1) socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const protocols = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
    const proto = protocols.find(p => p === 'mqtt' || p === 'mqttv3.1');
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket' || !proto) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
                 `Sec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${proto}\r\n\r\n`);
    socket.setNoDelay(true);
    connect(socket);
  }

  function connect(socket) {
    const conn = { socket, topics: new Set(), connected: false };
    connections.add(conn);
    let raw = Buffer.alloc(0);          // WebSocket bytes not yet framed
    let fragments = [];                 // a fragmented binary message
    let stream = Buffer.alloc(0);       // MQTT bytes not yet a whole packet
    let gone = false;

    const send = (bytes) => { if (!gone && !socket.destroyed) socket.write(wsFrame(0x2, bytes)); };
    conn.send = send;
    const end = () => {
      if (gone) return;
      gone = true;
      connections.delete(conn);
      for (const t of conn.topics) {
        const set = subs.get(t);
        set?.delete(conn);
        if (set && !set.size) subs.delete(t);
      }
      socket.destroy();
    };
    conn.end = end;
    const closeWs = (code) => {
      if (!gone && !socket.destroyed) socket.write(wsFrame(0x8, Buffer.from([code >> 8, code & 0xff])));
      end();
    };

    socket.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      while (raw.length >= 2) {
        const fin = raw[0] & 0x80, opcode = raw[0] & 0x0f, masked = raw[1] & 0x80;
        let len = raw[1] & 0x7f, at = 2;
        if (len === 126) { if (raw.length < 4) return; len = raw.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (raw.length < 10) return; len = Number(raw.readBigUInt64BE(2)); at = 10; }
        if (!masked || len > MAX_FRAME) { closeWs(1002); return; }  // clients must mask (RFC 6455 5.1)
        if (raw.length < at + 4 + len) return;
        const mask = raw.subarray(at, at + 4);
        const payload = Buffer.from(raw.subarray(at + 4, at + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        raw = raw.subarray(at + 4 + len);
        if (opcode === 0x8) { closeWs(1000); return; }
        if (opcode === 0x9) { if (!socket.destroyed) socket.write(wsFrame(0xa, payload)); continue; }
        if (opcode === 0xa) continue;
        if (opcode === 0x1) { closeWs(1003); return; }           // MQTT is binary only
        if (opcode === 0x2 || opcode === 0x0) {
          fragments.push(payload);
          if (!fin) continue;
          const message = Buffer.concat(fragments);
          fragments = [];
          stream = Buffer.concat([stream, message]);
          if (!mqttData()) return;
          continue;
        }
        closeWs(1002);
        return;
      }
    });
    socket.on('close', end);
    socket.on('error', end);

    // handles every whole MQTT packet in `stream`; false once the connection is ended
    function mqttData() {
      while (stream.length >= 2) {
        let len = 0, mul = 1, i = 1, ok = false;
        for (; i < 5 && i < stream.length; i++) {
          len += (stream[i] & 0x7f) * mul;
          mul *= 128;
          if (!(stream[i] & 0x80)) { ok = true; i++; break; }
        }
        if (!ok) { if (i >= 5) { closeWs(1002); return false; } return true; }
        if (stream.length < i + len) return true;
        const type = stream[0], body = stream.subarray(i, i + len);
        stream = stream.subarray(i + len);
        let keep;
        try { keep = handle(type, body); } catch { keep = false; }      // a truncated field
        if (!keep) { closeWs(1000); return false; }
      }
      return true;
    }

    function handle(type, body) {
      const kind = type >> 4;
      if (!conn.connected && kind !== 1) return false;     // the first packet must be CONNECT
      switch (kind) {
        case 1: {                                           // CONNECT
          if (conn.connected) return false;
          const { value: name, next } = readString(body, 0);
          if (name !== 'MQTT' && name !== 'MQIsdp') return false;
          const level = body[next];
          if (level !== 4 && level !== 3) { send(mqttPacket(0x20, Buffer.from([0, 1]))); return false; }
          conn.connected = true;
          send(mqttPacket(0x20, Buffer.from([0, 0])));
          return true;
        }
        case 3: {                                           // PUBLISH
          const qos = (type >> 1) & 3;
          const { value: topic, next } = readString(body, 0);
          const payload = body.subarray(next + (qos ? 2 : 0));
          if (qos === 1) send(mqttPacket(0x40, body.subarray(next, next + 2)));    // PUBACK
          const out = mqttPacket(0x30, Buffer.concat([body.subarray(0, next), payload]));
          for (const c of subs.get(topic) || []) c.send(out);
          return true;
        }
        case 8: {                                           // SUBSCRIBE
          if ((type & 0x0f) !== 2) return false;
          const granted = [];
          for (let at = 2; at < body.length;) {
            const { value: topic, next } = readString(body, at);
            at = next + 1;
            if (!subs.has(topic)) subs.set(topic, new Set());
            subs.get(topic).add(conn);
            conn.topics.add(topic);
            granted.push(0);
          }
          send(mqttPacket(0x90, Buffer.concat([body.subarray(0, 2), Buffer.from(granted)])));
          return true;
        }
        case 10: {                                          // UNSUBSCRIBE
          for (let at = 2; at < body.length;) {
            const { value: topic, next } = readString(body, at);
            at = next;
            subs.get(topic)?.delete(conn);
            conn.topics.delete(topic);
          }
          send(mqttPacket(0xb0, body.subarray(0, 2)));
          return true;
        }
        case 12:                                            // PINGREQ
          send(mqttPacket(0xd0, Buffer.alloc(0)));
          return true;
        case 14:                                            // DISCONNECT
          return false;
        default:
          return true;                                      // QoS 1/2 acknowledgements etc.: not used
      }
    }
  }

  httpServer.on('upgrade', onUpgrade);
  return {
    connections,
    close() {
      httpServer.off('upgrade', onUpgrade);
      for (const c of [...connections]) c.end();
    },
  };
}
