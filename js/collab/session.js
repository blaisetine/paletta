import { SyncPeer } from './sync.js';
import { sendBinary } from './peer.js';

function serializeOp(op) {
    const s = { ...op.state };
    if (s.brushFootprint instanceof Float32Array) s.brushFootprint = Array.from(s.brushFootprint);
    return { id: op.id, seq: op.seq, state: s, events: op.events, endDab: op.endDab, cancelled: op.cancelled };
}

function deserializeOp(raw) {
    const s = { ...raw.state };
    if (Array.isArray(s.brushFootprint)) s.brushFootprint = new Float32Array(s.brushFootprint);
    return { id: raw.id, seq: raw.seq, state: s, events: raw.events, endDab: raw.endDab, cancelled: raw.cancelled };
}

export class Session {
    constructor({ device, layer, peer, isHost }) {
        this.device = device;
        this.layer = layer;
        this.peer = peer;
        this.isHost = isHost;
        this._isHost = isHost;
        this._seq = 0;
        this._connected = true;
        this._ready = false;
        this._onDisconnect = null;
        this._onReady = null;
        this._myPid = isHost ? 'h' : 'g';
        this._opCounter = 0;
        this.appliedOpIds = new Set();
        this._autosaveCounter = 0;
        this._onAutosave = null;
        this._pointerChannel = null;
        this._media = null;

        this.sync = new SyncPeer(device, layer, isHost ? 'h' : 'g');

        const origSink = device.strokeSink;
        this._origSink = origSink;
        let cur = null;
        const session = this;

        device.strokeSink = {
            begin(state, activeLayer) {
                cur = { state, events: [], endDab: null, cancelled: false };
                session.sync.beginLocalStroke();
                origSink?.begin(state, activeLayer);
            },
            events(evArray) {
                if (cur) cur.events.push(...evArray);
                origSink?.events(evArray);
            },
            end(endDab) {
                origSink?.end(endDab);
                if (cur) { cur.endDab = endDab; session._onLocalStroke(cur); cur = null; }
            },
            cancel() {
                origSink?.cancel();
                if (cur) { cur.cancelled = true; session._onLocalStroke(cur); cur = null; }
            },
        };

        peer.onmessage = msg => this._onMessage(msg);
        peer.onclose = () => this._onClose();

        if (isHost) {
            setTimeout(() => {
                sendBinary(peer, layer.colorBuffer.buffer);
                peer.send({ type: 'ready' });
            }, 100);
        }
    }

    _onLocalStroke(captured) {
        const op = this.sync.endLocalStroke(captured, this.layer.ID);
        op.id = this._myPid + ':' + (++this._opCounter);
        if (this.isHost) {
            op.seq = ++this._seq;
            this.sync.applyNumbered(op);
            this.appliedOpIds.add(op.id);
            this._afterApply();
            this.peer.send({ type: 'op', seq: op.seq, op: serializeOp(op) });
        } else {
            this.peer.send({ type: 'op-send', op: serializeOp(op) });
        }
    }

    _afterApply() {
        if (this._isHost) {
            if (++this._autosaveCounter % 32 === 0) this._onAutosave?.();
        }
    }

    _onMessage(msg) {
        if (msg.type === 'canvas-binary') {
            const pixels = new Uint32Array(msg.buffer);
            this.layer.colorBuffer.set(pixels);
            this._notifyRedraw();
        } else if (msg.type === 'ready') {
            this._ready = true;
            this._onReady?.();
        } else if (msg.type === 'op') {
            const op = deserializeOp(msg.op);
            op.seq = msg.seq;
            this.sync.applyNumbered(op);
            if (op.id) this.appliedOpIds.add(op.id);
        } else if (msg.type === 'op-send' && this.isHost) {
            const op = deserializeOp(msg.op);
            op.seq = ++this._seq;
            this.sync.applyNumbered(op);
            if (op.id) this.appliedOpIds.add(op.id);
            this._afterApply();
            this.peer.send({ type: 'op', seq: op.seq, op: msg.op });
        }
    }

    _notifyRedraw() {
        this.device.backBufferValid = false;
        this.device.present(0, 0, this.device.canvasWidth, this.device.canvasHeight);
    }

    _onClose() {
        this._connected = false;
        this.device.strokeSink = this._origSink;
        this._onDisconnect?.();
    }

    disconnect() {
        this.device.strokeSink = this._origSink;
        this.peer.close();
        this._connected = false;
        this._pointerChannel?.destroy();
        this._pointerChannel = null;
        this._onDisconnect?.();
    }

    setPointerChannel(pc) {
        this._pointerChannel = pc;
    }

    setMedia(mc) {
        this._media = mc;
    }

    get isActive() { return this._connected; }
    get isConnected() { return this._connected; }
    set onDisconnect(fn) { this._onDisconnect = fn; }
    set onReady(fn) { this._onReady = fn; }
    set onAutosave(fn) { this._onAutosave = fn; }
}
