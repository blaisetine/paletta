export class Peer {
    constructor(pc, dc) {
        this._pc = pc;
        this._dc = dc;
        this._onmessage = null;
        this._onclose = null;
        this._liveDc = null;
        this._onlive = null;
        // messages that arrive while no handler is set (between the handshake and the session) wait here
        this._queue = [];

        dc.binaryType = 'arraybuffer';

        dc.onmessage = e => {
            this._queue.push(e.data instanceof ArrayBuffer ? { type: 'canvas-binary', buffer: e.data } : JSON.parse(e.data));
            this._flush();
        };

        const fireClose = () => { if (this._onclose) this._onclose(); };
        dc.onclose = fireClose;
        pc.onconnectionstatechange = () => {
            const s = pc.connectionState;
            if (s === 'failed' || s === 'closed') fireClose();
        };

        pc.ondatachannel = e => {
            if (e.channel.label === 'live') {
                this._liveDc = e.channel;
                this._liveDc.binaryType = 'arraybuffer';
                this._liveDc.onmessage = ev => this._onlive?.(ev.data);
                this._liveDc.onerror = () => { this._liveDc = null; };
                this._liveDc.onclose = () => { this._liveDc = null; };
            }
        };
    }

    set onmessage(fn) {
        this._onmessage = fn;
        if (fn && this._queue.length) queueMicrotask(() => this._flush());
    }

    _flush() {
        while (this._onmessage && this._queue.length) this._onmessage(this._queue.shift());
    }
    set onclose(fn) { this._onclose = fn; }
    set onlive(fn) { this._onlive = fn; }

    get isOpen() { return this._dc.readyState === 'open'; }
    get pc() { return this._pc; }
    get dc() { return this._dc; }

    send(msg) {
        if (this._dc.readyState === 'open') this._dc.send(JSON.stringify(msg));
    }

    openLiveChannel() {
        return new Promise(resolve => {
            const dc = this._pc.createDataChannel('live', { ordered: false, maxRetransmits: 0 });
            dc.binaryType = 'arraybuffer';
            dc.onmessage = e => this._onlive?.(e.data);
            dc.onerror = () => { this._liveDc = null; };
            dc.onclose = () => { this._liveDc = null; };
            dc.onopen = () => {
                this._liveDc = dc;
                resolve();
            };
        });
    }

    sendLive(data) {
        if (this._liveDc && this._liveDc.readyState === 'open') this._liveDc.send(data);
    }

    addTrack(track, stream) {
        return this._pc.addTrack(track, stream);
    }

    removeTrack(sender) {
        this._pc.removeTrack(sender);
    }

    close() {
        this._dc.close();
        this._pc.close();
    }
}

export function sendBinary(peer, buffer) {
    if (peer._dc.readyState === 'open') peer._dc.send(buffer);
}
