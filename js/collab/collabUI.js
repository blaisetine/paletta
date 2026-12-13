import { offerSession, answerSession, completeSession } from './signal.js';
import { Peer } from './peer.js';
import { Session } from './session.js';
import { MediaController } from './media.js';
import { PointerChannel, PointerOverlay } from './pointer.js';
import { VideoOverlay, attachRemoteTrack } from './video.js';
import { toast } from '../ui/toast.js';

const VIEWS = ['collab-idle', 'collab-offering', 'collab-joining', 'collab-connected', 'collab-busy'];

export class CollabUI {
    constructor() {
        this.panel = null;
        this.widget = null;    // set by toolbar.addWidget
        this._pc = null;
        this._dc = null;
        this.session = null;
        this._media = null;
        this._videoSender = null;
        this._pointerOverlay = null;
        this._videoOverlay = null;
    }

    init() {
        const that = this;
        this.panel = document.getElementById('collab');
        app.panels.register(this.panel, this, { outside: 'always' });

        document.getElementById('collab-close').addEventListener('click', () => app.toolbar.close(that));

        document.getElementById('collab-start-btn').addEventListener('click', () => that._startSession());
        document.getElementById('collab-join-btn').addEventListener('click', () => that._showJoin());

        document.getElementById('collab-offer-copy').addEventListener('click', () =>
            that._copy(document.getElementById('collab-offer-code').value));
        document.getElementById('collab-offer-cancel').addEventListener('click', () => that._cancelSetup());
        document.getElementById('collab-answer-connect').addEventListener('click', () => that._connectAsHost());

        document.getElementById('collab-join-cancel').addEventListener('click', () => that._cancelSetup());
        document.getElementById('collab-join-generate').addEventListener('click', () => that._generateAnswer());
        document.getElementById('collab-join-answer-copy').addEventListener('click', () =>
            that._copy(document.getElementById('collab-join-answer-code').value));

        document.getElementById('collab-end-btn').addEventListener('click', () => that._endSession());

        const micBtn = document.getElementById('collab-mic-btn');
        if (micBtn) {
            micBtn.addEventListener('click', async () => {
                if (!that.session) return;
                try {
                    if (!that._media) {
                        that._media = new MediaController();
                        await that._media.startMic();
                        that._media.addAudioToPeer(that.session.peer);
                    }
                    that._media.setMuted(!that._media.muted);
                    micBtn.classList.toggle('active', !that._media.muted);
                } catch (e) {
                    toast('Microphone error: ' + e.message, { kind: 'error' });
                }
            });
        }

        const camBtn = document.getElementById('collab-cam-btn');
        if (camBtn) {
            camBtn.addEventListener('click', async () => {
                if (!that.session) return;
                try {
                    if (!that._media) {
                        that._media = new MediaController();
                    }
                    if (!that._media.cameraActive) {
                        await that._media.startCamera();
                        that._videoSender = that._media.addVideoToPeer(that.session.peer);
                        camBtn.classList.add('active');
                    } else {
                        that._media.stopCamera();
                        that._videoSender = null;
                        camBtn.classList.remove('active');
                    }
                } catch (e) {
                    toast('Camera error: ' + e.message, { kind: 'error' });
                }
            });
        }

        const keepBtn = document.getElementById('collab-keep-btn');
        if (keepBtn) {
            keepBtn.addEventListener('click', async () => {
                try {
                    await app.gallery.saveCopy?.(app.device, app.gallery.current?.name || 'collab copy');
                    toast('Copy saved.');
                } catch (e) {
                    toast('Could not save copy: ' + e.message, { kind: 'error' });
                }
            });
        }

        const shareBtn = document.getElementById('collab-share-btn');
        if (shareBtn) {
            shareBtn.addEventListener('click', () => {
                const canvas = app.device?.canvas || document.getElementById('canvas');
                if (!canvas) return;
                canvas.toBlob(blob => {
                    if (!blob) return;
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = (app.gallery.current?.name || 'collab') + '.png';
                    a.click();
                    URL.revokeObjectURL(url);
                });
            });
        }

        const endSessionBtn = document.getElementById('collab-end-session-btn');
        if (endSessionBtn) {
            endSessionBtn.addEventListener('click', () => that._endSession());
        }
    }

    open() {
        app.panels.open(this);
        return true;
    }

    close() {
        app.panels.close(this);
    }

    get isSessionActive() {
        return !!(this.session && this.session.isConnected);
    }

    _show(id) {
        for (const v of VIEWS) {
            document.getElementById(v).style.display = (v === id) ? '' : 'none';
        }
    }

    _showSessionBar(label) {
        const bar = document.getElementById('collab-session-bar');
        if (bar) {
            bar.style.display = 'flex';
            document.getElementById('collab-session-label').textContent = label;
        }
    }

    _hideSessionBar() {
        const bar = document.getElementById('collab-session-bar');
        if (bar) bar.style.display = 'none';
    }

    async _startSession() {
        this._show('collab-busy');
        document.getElementById('collab-busy-msg').textContent = 'Creating invite code…';
        try {
            const { pc, dc, offerBlob } = await offerSession();
            this._pc = pc;
            this._dc = dc;
            document.getElementById('collab-offer-code').value = offerBlob;
            this._show('collab-offering');
        } catch (e) {
            this._pc = null; this._dc = null;
            this._show('collab-idle');
            toast('Could not create invite: ' + e.message, { kind: 'error' });
        }
    }

    _showJoin() {
        document.getElementById('collab-offer-input').value = '';
        document.getElementById('collab-join-answer-row').style.display = 'none';
        document.getElementById('collab-join-generate-row').style.display = '';
        this._show('collab-joining');
    }

    _cancelSetup() {
        if (this._pc) { this._pc.close(); }
        this._pc = null; this._dc = null;
        this._show('collab-idle');
    }

    async _connectAsHost() {
        const answerBlob = document.getElementById('collab-answer-input').value.trim();
        if (!answerBlob) return;
        this._show('collab-busy');
        document.getElementById('collab-busy-msg').textContent = 'Connecting…';
        try {
            await completeSession(this._pc, answerBlob);
            await new Promise((res, rej) => {
                const t = setTimeout(() => rej(new Error('Connection timed out')), 15000);
                this._dc.onopen = () => { clearTimeout(t); res(); };
                if (this._dc.readyState === 'open') { clearTimeout(t); res(); }
            });
            this._startSessionWith(new Peer(this._pc, this._dc), true);
        } catch (e) {
            if (this._pc) this._pc.close();
            this._pc = null; this._dc = null;
            this._show('collab-idle');
            toast('Connection failed: ' + e.message, { kind: 'error' });
        }
    }

    async _generateAnswer() {
        const offerBlob = document.getElementById('collab-offer-input').value.trim();
        if (!offerBlob) return;
        this._show('collab-busy');
        document.getElementById('collab-busy-msg').textContent = 'Generating reply…';
        try {
            const { pc, dc, answerBlob } = await answerSession(offerBlob);
            this._pc = pc; this._dc = dc;
            document.getElementById('collab-join-answer-code').value = answerBlob;
            document.getElementById('collab-join-generate-row').style.display = 'none';
            document.getElementById('collab-join-answer-row').style.display = '';
            this._show('collab-joining');
            dc.onopen = () => this._startSessionWith(new Peer(pc, dc), false);
            if (dc.readyState === 'open') this._startSessionWith(new Peer(pc, dc), false);
        } catch (e) {
            if (this._pc) this._pc.close();
            this._pc = null; this._dc = null;
            this._show('collab-idle');
            toast('Could not generate reply: ' + e.message, { kind: 'error' });
        }
    }

    _startSessionWith(peer, isHost) {
        const device = app.device;
        const layer = device.doc.activeLayer;
        if (!layer) { toast('Open a painting before starting a session.', { kind: 'error' }); return; }

        this.session = new Session({ device, layer, peer, isHost });

        // Pointer overlay
        const mainCanvas = device.canvas || document.getElementById('canvas');
        if (mainCanvas) {
            this._pointerOverlay = new PointerOverlay(mainCanvas);
            const pc = new PointerChannel(peer, isHost ? 'h' : 'g');
            pc.onpointer = ({ pid, x, y }) => this._pointerOverlay?.update(pid, x, y, '#4a9eff', pid);
            pc.onclear = ({ pid }) => this._pointerOverlay?.clear(pid);
            this.session.setPointerChannel(pc);
            if (isHost) peer.openLiveChannel().catch(() => {});
        }

        // Video overlay (remote track → overlay)
        const voEl = document.getElementById('video-overlay');
        if (voEl) {
            this._videoOverlay = new VideoOverlay(voEl);
            peer.pc.ontrack = e => attachRemoteTrack(e, this._videoOverlay);
        }

        this.session.onAutosave = () =>
            app.gallery.saveSession?.(app.device, app.gallery.current?.name || 'collab');

        this.session.onDisconnect = () => {
            this.session = null;
            this._hideSessionBar();
            this._pointerOverlay?.destroy(); this._pointerOverlay = null;
            this._videoOverlay?.destroy(); this._videoOverlay = null;
            if (this._media) {
                this._media.stopMic();
                this._media.stopCamera();
                this._media = null;
                this._videoSender = null;
            }
            const camBtn = document.getElementById('collab-cam-btn');
            if (camBtn) camBtn.classList.remove('active');
            const micBtn = document.getElementById('collab-mic-btn');
            if (micBtn) micBtn.classList.remove('active');
            this._show('collab-idle');
            toast('Session ended.');
        };

        if (isHost) {
            this._show('collab-connected');
            this._showSessionBar('Connected to guest');
        } else {
            this.session.onReady = () => {
                this._show('collab-connected');
                this._showSessionBar('Connected to host');
            };
            this._show('collab-busy');
            document.getElementById('collab-busy-msg').textContent = 'Syncing canvas…';
        }
    }

    _endSession() {
        if (this.session) { this.session.disconnect(); this.session = null; }
        if (this._pc) { this._pc.close(); }
        this._pc = null; this._dc = null;
        this._hideSessionBar();
        this._pointerOverlay?.destroy(); this._pointerOverlay = null;
        this._videoOverlay?.destroy(); this._videoOverlay = null;
        if (this._media) {
            this._media.stopMic();
            this._media.stopCamera();
            this._media = null;
            this._videoSender = null;
        }
        const camBtn = document.getElementById('collab-cam-btn');
        if (camBtn) camBtn.classList.remove('active');
        const micBtn = document.getElementById('collab-mic-btn');
        if (micBtn) micBtn.classList.remove('active');
        this._show('collab-idle');
    }

    _copy(text) {
        navigator.clipboard.writeText(text).catch(() => {});
    }
}
