/* Copyright 2012, Blaise Tine. */

// Paint together (a host and up to 7 guests): the invitation link (the devices meet through public
// relays, rendezvous.js), the handshake and Allow (handshake.js), then one Room (room.js) with a direct
// link to each other person. Each person may own one canvas (canvas.js; the host's is the painting it
// opened); a device shows one canvas at a time, chosen from the avatar strip. Voice and camera are
// room-wide (roomMedia.js, negotiate.js, video.js) and never follow the canvas shown; pointers do
// (pointer.js). An owner can record its own canvas; everyone else is told, nobody has to agree.
// Recording alone uses the same flow (the toolbar's Record button, the same dialog, bar and file): a
// canvas session with no network numbers the strokes, as a session would.
//
// Calls into the feature modules are guarded: a failure turns that feature off with a notice, and
// painting together goes on.

import { newRoom, parseRoomCode, hostRendezvous, guestRendezvous } from './rendezvous.js';
import { Peer } from './peer.js';
import { Room } from './room.js';
import { CanvasSession, CanvasRouter, finalSaving } from './canvas.js';
import { RoomMedia, captureMicrophone } from './roomMedia.js';
import { Negotiator } from './negotiate.js';
import { PointerHub, PointerOverlay, PointMode } from './pointer.js';
import { VideoOverlay } from './video.js';
import {
    hostHandshake, guestHandshake, safetyCode, guestToken, appVersion, serverVersion, whoIsBehind,
    inviteLink, parseCode, parseLinkName, isInvitation, cleanName, HandshakeError, GUEST_COLOR,
} from './handshake.js';
import { AvatarPicker, renderAvatar, isAvatar } from './avatars.js';
import { RecordingWriter } from '../recording/recordingFile.js';
import { track } from '../analytics.js';
import { EventCapture } from '../recording/eventCapture.js';
import { AudioCapture } from '../recording/audioCapture.js';
import { formatTime } from '../recording/player.js';
import { encodeProject } from '../projectFile.js';
import { DEFAULT_PAPER } from '../rendering/surface.js';
import { BlendMode } from '../rendering/blendOps.js';
import { saveAs } from '../utils.js';
import { toast, describeError } from '../ui/toast.js';

const INVITE_LIFETIME = 30 * 60 * 1000;
const CONNECT_TIMEOUT = 20000;          // from the answer to an open channel
const CLOSE_DELAY = 1000;               // lets a decline reach the other side before closing
const END_WAIT = 5000;                  // ending: at most this long to bring my own canvas back on screen
const NAME_KEY = 'paletta.collab.name';
const AVATAR_KEY = 'paletta.collab.avatar';
const LONG_PRESS = 500;                 // ms: a long press on an avatar opens its menu
const VIEWS = ['collab-idle', 'collab-busy', 'collab-offering', 'collab-join', 'collab-waiting', 'collab-record',
               'collab-allow', 'collab-session', 'collab-ended', 'collab-error'];
const ACCESS_TEXT = { rw: 'Can paint', ro: 'Read-only', private: 'Private' };
const LEVELS = ['private', 'ro', 'rw'];

const $ = (id) => document.getElementById(id);

function appBase() {
    return location.origin + location.pathname;
}

function micText(state) {
    return state === 'live' ? ', microphone on' : state === 'muted' ? ', muted' : '';
}

function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/** A room with nobody else in it: recording alone. */
function localRoom() {
    return { pid: 'me', links: new Map(), send() {}, sendBinary() {}, broadcast() {}, on() {} };
}

/** The toolbar's Record button: starts and stops a recording, alone or in a session. */
export class RecordButton {
    init() {
        this.update(false);
    }

    open() {
        app.collabUI.recordTap();
        return false;
    }

    close() {}

    update(recording) {
        const b = this.widget && this.widget.button;
        if (!b) return;
        b.classList.toggle('is-recording', recording);
        b.title = recording ? 'Stop recording' : 'Record';
        b.setAttribute('aria-label', b.title);
        b.setAttribute('role', 'button');
    }
}

/** The pointer packets' canvas byte for a canvas (its owner's pid): 'h' → 0, 'gN' → N. */
function canvasByte(pid) {
    return pid === 'h' ? 0 : Number(String(pid).slice(1)) % 256;
}

/** `promise`, or a rejection with `message` after `ms`. */
function withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), ms);
        promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
}

/** A readable message for a failure to make or follow an invitation. */
function relayError(e, what) {
    const m = (e && e.message) || '';
    if (m === 'Could not reach the relays.') {
        return what + ': Paletta could not reach the meeting points on the internet. Check the connection, then try again.';
    }
    return /^(Nobody answered|Could not connect)/.test(m) ? m : what + ' (' + describeError(e) + ').';
}

/** Resolves once the data channel is open; rejects on close or after `timeout` ms (0: none). */
function waitOpen(dc, timeout) {
    return new Promise((resolve, reject) => {
        if (dc.readyState === 'open') {
            resolve(dc);
            return;
        }
        const timer = timeout ? setTimeout(() => reject(new Error('The connection timed out.')), timeout) : 0;
        dc.addEventListener('open', () => { clearTimeout(timer); resolve(dc); }, { once: true });
        dc.addEventListener('close', () => { clearTimeout(timer); reject(new Error('The connection closed.')); }, { once: true });
    });
}

export class CollabUI {
    constructor() {
        this.panel = null;
        this.widget = null;             // set by toolbar.addWidget
        this.session = null;            // see _createSession
        this._view = 'collab-idle';
        this._name = '';
        this._avatar = '';              // an animal id, '' for initials
        this._pickers = [];
        this._rec = null;               // my recording of my canvas (see _recordStart)
        this._storing = null;           // a recording that stopped, being stored (see recordingStoring)
        this._wake = null;              // Promise<WakeLockSentinel|null> while the screen is kept on
        this._labelTimer = 0;
        this._version = null;           // Promise<string>, fetched once
        this._invite = null;            // host: {rv, link, version, timer}, for the whole session
        this._allows = [];              // host: guests waiting for Allow, first shown: {peer, guest, resolve}
        this._tokens = new Map();       // host: pid → token of the people let in (a rejoin skips Allow)
        this._join = null;              // guest: {pc, rv, hostName, cancelled}
        this._joinCode = '';            // guest: the last invitation followed (Join again)
        this._pending = null;           // guest: the connected Peer during the handshake
        this._cancelled = null;         // guest: the pending Peer the user gave up on
        this._code = '';                // safety code of the last connection let in
        this._pointOn = false;
        this._unavailable = new Set();  // features already reported as unavailable this session
        this._afterSession = [];
        this._hostName = '';            // the host's name (kept after the end)
        this._shownName = null;         // after the end: the name of the other person's painting left on screen
        this._preparing = null;         // the invitation being made
        this._busyCancel = null;
        this._joinHostName = '';
    }

    init() {
        this.panel = $('collab');
        app.panels.register(this.panel, this, { outside: 'always' });

        try { this._name = cleanName(localStorage.getItem(NAME_KEY)); } catch { /* storage disabled */ }
        $('collab-name').value = this._name;
        $('collab-join-name').value = this._name;
        try {
            const a = localStorage.getItem(AVATAR_KEY) || '';
            this._avatar = isAvatar(a) ? a : '';
        } catch { /* storage disabled */ }
        this._pickers = ['collab-avatar-pick', 'collab-join-avatar-pick'].map((id) =>
            this._guard('Avatars', () => new AvatarPicker($(id), { value: this._avatar, onChange: (v) => this._setAvatar(v) })));
        this._initStrip();

        const on = (id, fn) => $(id).addEventListener('click', fn, false);
        // the panel
        on('collab-invite-btn', () => this._startInvite());
        on('collab-join-btn', () => this._showJoin('', ''));
        on('collab-busy-cancel', () => this._busyCancel && this._busyCancel());
        on('collab-invite-share', () => this._shareLink($('collab-invite-link').value, 'Paint with me in Paletta',
                                                        'Tap the link to paint with me in Paletta.', 'collab-invite-link'));
        on('collab-invite-copy', () => this._copy('collab-invite-link'));
        on('collab-invite-cancel', () => this._cancelInvite());
        on('collab-join-go', () => this._joinTap());
        on('collab-join-cancel', () => this._home());
        on('collab-wait-cancel', () => this._cancelPending());
        on('collab-allow-btn', () => this._answerAllow(true));
        on('collab-decline-btn', () => this._answerAllow(false));
        on('collab-ended-keep', () => this._keepCopy());
        on('collab-ended-done', () => { this._show('collab-idle'); app.toolbar.close(this); });
        on('collab-error-ok', () => this._home());
        // the session's controls
        on('collab-point-btn', () => this._togglePoint());
        on('collab-mic-btn', () => this._mic());
        on('collab-micoff-btn', () => this._micOff());
        on('collab-cam-btn', () => this._camera());
        on('collab-create-btn', () => this._createCanvas());
        for (const level of LEVELS) on('collab-access-' + level, () => this._setAccess(level));
        on('collab-share-btn', () => this._sharePicture());
        on('collab-keep-btn', () => this._keepCopy());
        on('collab-invite-again-btn', () => this._inviteAgain());
        on('collab-rejoin-btn', () => this._showJoin(this._joinCode, this._hostName));
        on('collab-end-btn', () => this._end());
        on('collab-rec-btn', () => this._recordTap());
        on('collab-rec-start', () => this._recordStart());
        on('collab-rec-cancel', () => this._recordCancelDialog());
        on('collab-bar-mic', () => this._barMute());
        // the private call prompt in the bar
        on('collab-call-accept', () => this._callAnswer(true));
        on('collab-call-decline', () => this._callAnswer(false));
        on('collab-call-end', () => { this._call(this.session && this.session.media, 'endCall'); this._updateBar(); });

        window.addEventListener('hashchange', () => this.openLink(), false);
        document.addEventListener('visibilitychange', () => this._updateWakeLock());     // a hidden page loses its lock
    }

    open() {
        this._show(this._view);
        app.panels.open(this);
        return true;
    }

    close() {
        app.panels.close(this);
        const r = app.recordButton.widget;
        if (r && r.button) r.button.classList.remove('is-open');
    }

    /** The toolbar button the panel shows open and stands beside: Record's for the recording dialog. */
    get anchorButton() {
        const w = this._view === 'collab-record' ? app.recordButton.widget : this.widget;
        return (w && w.button) || null;
    }

    /** Shows the panel's button open, and only that one. */
    _markOpen() {
        const open = !!(this.widget && this.widget.opened), b = this.anchorButton;
        for (const w of [this.widget, app.recordButton.widget]) {
            if (w && w.button) w.button.classList.toggle('is-open', open && w.button === b);
        }
    }

    /** True from the session's start until it ends, also while the connection is lost. */
    get isSessionActive() {
        return !!this.session;
    }

    /** True while I record (or wait to), alone or in a session. */
    get isRecording() {
        return !!this._rec;
    }

    /**
     * A recording that stopped is stored after its file is made and its painting saved: until then the painting
     * shown is what it records and links to. Settles once it is stored or failed (never rejects); null when none is.
     */
    get recordingStoring() {
        return this._storing;
    }

    /** Runs `fn` once the session, or a recording made alone, ends (now if there is none). */
    afterSession(fn) {
        if (this.session || (this._rec && this._rec.solo)) {
            this._afterSession.push(fn);
        } else {
            fn();
        }
    }

    /** Opens an invitation link (#join=…) in the address, then clears it. */
    openLink() {
        const hash = location.hash;
        if (!/^#join=/.test(hash)) {
            return;
        }
        if (this._rec && this._rec.solo) {
            toast('Stop recording to paint together.');
            this.afterSession(() => this.openLink());
            return;
        }
        history.replaceState(null, '', location.pathname + location.search);
        this._closePlayer();                // an invitation opened while a recording plays
        this._openInvitation(hash);
    }

    // ---- panel helpers ---------------------------------------------------------------------

    _show(id) {
        this._view = id;
        $('collab-title').textContent = (id === 'collab-record') ? 'Record' : 'Paint together';
        if (id === 'collab-session') {
            this._renderSessionView();
        }
        for (const v of VIEWS) {
            $(v).style.display = (v === id) ? '' : 'none';
        }
        if (this.widget && this.widget.opened) {
            this._markOpen();
            app.panels.onResize();          // the height changed: keep it inside the window
        }
    }

    _busy(message, onCancel) {
        $('collab-busy-msg').textContent = message;
        this._busyCancel = onCancel || null;
        $('collab-busy-cancel').hidden = !onCancel;
        this._show('collab-busy');
    }

    _home() {
        this._show(this.session ? 'collab-session' : 'collab-idle');
    }

    _error(text) {
        $('collab-error-text').textContent = text;
        this._show('collab-error');
        this._openPanel();
    }

    /** Opens the panel as its toolbar button does, so the button shows it open. */
    _openPanel() {
        if (this.widget && this.widget.opened) {
            return;
        }
        this.open();
        if (this.widget) {
            this.widget.opened = true;
            this._markOpen();
        }
    }

    _closePanel() {
        if (this.widget && this.widget.opened) {
            app.toolbar.close(this);
        }
    }

    /** The name typed in `inputId`, remembered; null (and a hint) when it is empty. */
    _takeName(inputId) {
        const input = $(inputId);
        const name = cleanName(input.value);
        if (!name) {
            input.focus();
            toast('Type your name first.');
            return null;
        }
        this._name = name;
        $('collab-name').value = name;
        $('collab-join-name').value = name;
        try { localStorage.setItem(NAME_KEY, name); } catch { /* storage disabled */ }
        return name;
    }

    _appVersion() {
        if (!this._version) {
            this._version = appVersion();
        }
        return this._version;
    }

    _copy(textareaId, done = 'Copied.') {
        const area = $(textareaId);
        const text = area.value;
        const fallback = () => {
            area.focus();
            area.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch { /* not supported */ }
            toast(ok ? done : 'Select the link and copy it.');
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => toast(done), fallback);
        } else {
            fallback();
        }
    }

    /** Share Link: the system share sheet (installed apps) where the browser has one; else the link is copied. */
    _shareLink(url, title, text, textareaId) {
        if (!navigator.share) {
            this._copy(textareaId, 'This browser has no share menu. The link is copied: paste it in a message.');
            return;
        }
        // no await before share(): it must run inside the tap
        navigator.share({ title, text, url }).catch((e) => {
            if (e && e.name !== 'AbortError') {
                toast('Sharing did not work. Use Copy Link instead.', { kind: 'error' });
            }
        });
    }

    // ---- host: the invitation --------------------------------------------------------------
    // One link, for the whole session: each guest's Paletta meets the host's through public relays
    // (rendezvous.js), and the host lets each one in. A guest who lost the connection taps the same
    // link again.

    /** Recording alone: painting together waits until it stops (true, with a hint). */
    _blockedBySoloRecording() {
        if (this._rec && this._rec.solo) {
            toast('Stop recording to paint together.');
            return true;
        }
        return false;
    }

    async _startInvite() {
        if (this._blockedBySoloRecording()) {
            return;
        }
        const name = this._takeName('collab-name');
        if (!name || this._invite || this._preparing) {
            return;
        }
        this._closePlayer();
        const ticket = {};
        this._preparing = ticket;
        $('collab-invite-link').value = '';
        this._busy('Preparing the invitation…', () => { this._preparing = null; this._home(); });
        const inv = { rv: null, link: '', version: '', timer: 0 };
        const room = newRoom();
        try {
            inv.version = await this._appVersion();
            inv.rv = await hostRendezvous({ ...room, onPeer: (peer) => this._onGuestPeer(inv, peer) });
        } catch (e) {
            if (this._preparing === ticket) {
                this._preparing = null;
                this._error(relayError(e, 'The invitation could not be made'));
            }
            return;
        }
        if (this._preparing !== ticket) {
            inv.rv.close();                 // cancelled meanwhile
            return;
        }
        this._preparing = null;
        inv.link = inviteLink(appBase(), room.room + '.' + room.key, name);
        inv.timer = setTimeout(() => this._expireInvite(), INVITE_LIFETIME);
        this._invite = inv;
        $('collab-invite-link').value = inv.link;
        this._show('collab-offering');
    }

    _inviteAgain() {
        this._openPanel();
        if (this._invite) {
            this._show('collab-offering');
            return;
        }
        $('collab-name').value = this._name;
        this._startInvite();
    }

    _expireInvite() {
        if (this._invite && !this.session) {
            this._cancelInvite();
            toast('The invitation has expired. Tap Invite to make a new one.', { timeout: 8000 });
        }
    }

    _cancelInvite() {
        const inv = this._invite;
        this._invite = null;
        if (inv) {
            clearTimeout(inv.timer);
            try { inv.rv.close(); } catch { /* closed */ }
        }
        this._home();
    }

    /** A guest's Paletta answered through the relays: the direct connection is opening. */
    _onGuestPeer(inv, peer) {
        waitOpen(peer.dc, CONNECT_TIMEOUT).then(() => {
            if (this._invite !== inv) {
                peer.close();
                return;
            }
            this._hostHandshake(peer, inv.version);
        }, () => {
            try { peer.close(); } catch { /* closed */ }
        });
    }

    _hostHandshake(peer, version) {
        hostHandshake(peer, {
            name: this._name, avatar: this._avatar, version,
            busy: () => !!(this.session && this.session.room.full),
            askAllow: (guest) => this._askAllow(peer, guest),
        }).then(({ guest }) => {
            this._startHost(peer, guest);
        }, (e) => {
            setTimeout(() => { try { peer.close(); } catch { /* closed */ } }, CLOSE_DELAY);
            this._allowGone(peer);
            this._handshakeFailed(e, version, e.otherName || 'Your guest', true);
        });
    }

    /** Guests are asked one at a time, in the order they arrive; a person of this session coming back is let in. */
    _askAllow(peer, guest) {
        if (this.session && guest.token && [...this._tokens.values()].includes(guest.token)) {
            return true;
        }
        return new Promise((resolve) => {
            this._allows.push({ peer, guest, resolve });
            if (this._allows.length === 1) {
                this._showAllow();
            }
        });
    }

    _showAllow() {
        const a = this._allows[0];
        if (!a) {
            return;
        }
        $('collab-allow-text').textContent = a.guest.name + ' wants to join';
        $('collab-allow-code').textContent = '····';
        safetyCode(a.peer.pc).then((code) => {
            if (this._allows[0] !== a) return;
            this._code = code;
            $('collab-allow-code').textContent = code || '–';
        }, () => {});
        this._show('collab-allow');
        this._openPanel();
    }

    _answerAllow(allowed) {
        if (allowed) {
            this._unlockAudio();            // inside the tap (iOS autoplay rule)
        }
        const a = this._allows.shift();
        if (a) {
            a.resolve(allowed);
        }
        if (this._allows.length) {
            this._showAllow();
        } else if (!allowed) {
            this._home();
        }
    }

    /** A guest waiting for Allow gave up (or the handshake ended): the next one is asked. */
    _allowGone(peer) {
        const i = this._allows.findIndex((a) => a.peer === peer);
        if (i < 0) {
            return;
        }
        this._allows.splice(i, 1);
        if (i === 0) {
            if (this._allows.length) this._showAllow();
            else if (this._view === 'collab-allow') this._home();
        }
    }

    _startHost(peer, guest) {
        let s = this.session;
        if (!s) {
            s = this._createSession(true);
            if (!s) {
                try { peer.close(); } catch { /* closed */ }
                return;
            }
        }
        let pid;
        try {
            pid = s.room.admit(peer, { name: guest.name, avatar: guest.avatar, token: guest.token });
        } catch (e) {
            toast('The connection could not be used (' + describeError(e) + ').', { kind: 'error' });
            try { peer.close(); } catch { /* closed */ }
            return;
        }
        if (!pid) {
            toast(guest.name + ' could not join: the session is full.');
            return;
        }
        if (guest.token) {
            this._tokens.set(pid, guest.token);
        }
        if (!this._allows.length) {         // nobody else waiting (an Allow still shown was this guest's, answered)
            this._show('collab-session');
            this._closePanel();
        }
        this._updateBar();
    }

    // ---- guest: joining --------------------------------------------------------------------

    _openInvitation(text) {
        const s = this.session;
        if (s && (s.isHost || !s.hostLost || parseCode(text) !== this._joinCode)) {
            toast('End this session before joining another one.');
            return;
        }
        if (this._invite) {
            this._cancelInvite();           // following someone else's invitation instead
        }
        if (this._join) {
            this._cancelJoin();             // a newer invitation replaces the one being answered
        }
        this._showJoin(text, parseLinkName(text), false);
        // the painting screen, after offering to save the painting that is open
        const show = () => {
            try { app.gallery.showCanvas(); } catch (e) { toast(describeError(e), { kind: 'error' }); }
            this._openPanel();
        };
        if (!this.session && app.device.isCanvasDirty && app.gallery.mainframe.style.display !== 'none') {
            app.gallery.unlessUnsaved(show);   // closing the dialog keeps the invitation in the panel
        } else {
            show();
        }
    }

    _showJoin(text, hostName, openPanel = true) {
        this._joinHostName = hostName || '';
        $('collab-join-code').value = text ? parseCode(text) : '';
        $('collab-join-title').textContent = hostName ? 'Join ' + hostName + '’s painting?' : 'Join the painting?';
        $('collab-join-name').value = this._name;
        this._show('collab-join');
        if (openPanel) {
            this._openPanel();
        }
    }

    _joinTap() {
        this._unlockAudio();                // inside the tap (iOS autoplay rule)
        if (this._blockedBySoloRecording()) {
            return;
        }
        const name = this._takeName('collab-join-name');
        if (!name || this._join) {
            return;
        }
        this._closePlayer();
        const text = $('collab-join-code').value;
        const code = parseCode(text);
        if (!isInvitation(code)) {
            toast('That is not an invitation. Copy the whole link you were sent, then try again.', { kind: 'error' });
            return;
        }
        if (this.session) {
            if (this.session.isHost || !this.session.hostLost || code !== this._joinCode) {
                toast('End this session before joining another one.');
                return;
            }
        } else {
            // the host's painting replaces the canvas: a later save must not overwrite the stored painting that was open
            app.gallery.current = null;
        }
        this._joinCode = code;              // Join again uses the same link
        this._startJoin(code, name, parseLinkName(text) || this._joinHostName);
    }

    async _startJoin(code, name, hostName) {
        const join = { pc: null, rv: null, hostName, cancelled: false };
        this._join = join;
        const who = hostName || 'the host';
        this._busy('Connecting to ' + who + '…', () => this._cancelJoin());
        let version, dc;
        try {
            version = await this._appVersion();
            if (join.cancelled) {
                return;
            }
            join.rv = guestRendezvous(parseRoomCode(code));
            const conn = await join.rv.done;
            if (join.cancelled) {
                conn.pc.close();
                return;
            }
            join.pc = conn.pc;
            dc = await withTimeout(conn.channel.then((ch) => waitOpen(ch, 0)), CONNECT_TIMEOUT,
                                   'Could not connect. The two devices may not reach each other on these networks: ' +
                                   'try with both on the same Wi-Fi.');
        } catch (e) {
            if (this._join === join) {
                this._join = null;
                try { join.rv && join.rv.abort(); } catch { /* closed */ }
                try { join.pc && join.pc.close(); } catch { /* closed */ }
                this._error(relayError(e, 'Joining did not work'));
            }
            return;
        }
        if (this._join !== join) {
            return;
        }
        this._join = null;
        this._guestHandshake(new Peer(join.pc, dc), name, version, hostName);
    }

    _cancelJoin() {
        const join = this._join;
        this._join = null;
        if (join) {
            join.cancelled = true;
            try { join.rv && join.rv.abort(); } catch { /* closed */ }
            try { join.pc && join.pc.close(); } catch { /* closed */ }
        }
        this._home();
    }

    _cancelPending() {
        const peer = this._pending;
        if (peer) {
            this._cancelled = peer;
            try { peer.close(); } catch { /* closed */ }
        }
        this._home();
    }

    _guestHandshake(peer, name, version, hostName) {
        this._pending = peer;
        const handshake = guestHandshake(peer, { name, avatar: this._avatar, version, token: guestToken() });
        $('collab-wait-text').textContent = 'Connected. Waiting for ' + (hostName || 'the host') + ' to let you in…';
        $('collab-wait-code').textContent = '····';
        this._show('collab-waiting');
        safetyCode(peer.pc).then((code) => {
            this._code = code;
            $('collab-wait-code').textContent = code || '–';
        }, () => {});
        handshake.then(({ host }) => {
            this._pending = null;
            let s = this.session;
            const first = !s;
            if (first) {
                this._hostName = host.name;
                s = this._createSession(false);
                if (!s) {
                    peer.close();
                    return;
                }
            }
            this._joinRoom(s, peer, first);
        }, (e) => {
            this._pending = null;
            try { peer.close(); } catch { /* closed */ }
            if (this._cancelled === peer) {
                this._cancelled = null;
                return;
            }
            this._handshakeFailed(e, version, hostName || 'The host', false);
        });
    }

    /** The Room takes over the link to the host (a first join, or Join again after a lost connection). */
    _joinRoom(s, peer, first) {
        let joining;
        try {
            joining = s.room.join(peer);
        } catch (e) {
            toast('The connection could not be used (' + describeError(e) + ').', { kind: 'error' });
            try { peer.close(); } catch { /* closed */ }
            return;
        }
        this._show('collab-session');
        joining.then(() => {
            if (s !== this.session) {
                return;
            }
            s.hostLost = false;
            if (first) {
                this._navigate('h');
                toast('You are painting with ' + this._nameOf(s, 'h') + '.');
                if (this._view === 'collab-session') this._closePanel();
            } else {
                toast('You are back.');
            }
            this._updateBar();
        }, (e) => {
            if (s !== this.session) {
                return;
            }
            const host = this._nameOf(s, 'h');
            const reason = e && e.reason;
            const text = reason === 'full' ? 'This session is full.'
                       : reason === 'removed' ? host + ' removed you from the session.'
                       : reason === 'ended' ? host + ' ended the session.'
                       : 'The connection closed before you were let in.';
            if (first) {
                s.ending = true;
                this._teardown(s);
                this._error(text);
            } else {
                s.hostLost = true;
                this._updateBar();
                toast(text, { kind: 'error' });
            }
        });
    }

    async _handshakeFailed(e, version, other, isHost) {
        const reason = (e instanceof HandshakeError) ? e.reason : '';
        if (reason === 'version') {
            this._busy('Checking for updates…', null);
            const who = whoIsBehind(version, e.otherVersion, await serverVersion());
            this._error(who === 'me' ? 'Your Paletta is out of date. Close Paletta and open it again to update, then try again.'
                      : who === 'them' ? other + '’s Paletta is out of date. Ask them to close Paletta and open it again to update, then try again.'
                      : 'You and ' + other + ' have different versions of Paletta. Close Paletta and open it again on both devices, then try again.');
            return;
        }
        if (isHost) {
            if (reason === 'closed') {
                toast(other + ' left before joining.');
            } else if (reason === 'timeout') {
                toast('The other device did not answer. Invite again to try once more.', { kind: 'error' });
            } else if (reason === 'busy') {
                toast(other + ' could not join: the session is full.');
            }
            if (!this._allows.length && this._view === 'collab-allow') {
                this._home();
            }
            return;
        }
        this._error(reason === 'declined' ? other + ' did not let you in this time.'
                  : reason === 'busy' ? 'This session is full.'
                  : reason === 'closed' ? 'The connection closed before you were let in.'
                  : 'Joining did not work (' + describeError(e) + ').');
    }

    // ---- the session ----------------------------------------------------------------------
    // this.session: {isHost, room, router, media, hub, overlay, pointMode, video, negotiators (pid → Negotiator),
    //   mine (my CanvasSession), size (my canvas's {w, h}), viewers (who views mine), target (the canvas being
    //   shown), hostLost (guest), ending, known (the roster last seen, others), mics (pid → mic state),
    //   sentMic, recs (owner → {audio}: other people's recordings under way), videos (pid → stream), lastCall}

    _createSession(isHost) {
        let s;
        try {
            const room = new Room({ isHost, me: { name: this._name, avatar: this._avatar } });
            s = { isHost, room, router: CanvasRouter.for(room), media: null, hub: null, overlay: null, pointMode: null, video: null,
                  negotiators: new Map(), mine: null, size: null, viewers: new Set(), target: null, hostLost: false,
                  ending: false, known: new Map(), rosterSeen: isHost, mics: new Map(), sentMic: null, recs: new Map(),
                  videos: new Map(), lastCall: null, creating: false };
        } catch (e) {
            toast('Painting together could not start (' + describeError(e) + ').', { kind: 'error' });
            return null;
        }
        this.session = s;
        track(isHost ? 'together-host' : 'together-join', isHost ? 'Paint together: host' : 'Paint together: join');
        this._unavailable.clear();
        this._shownName = null;
        if (isHost) {
            this._hostName = this._name;
        }
        const room = s.room;
        room.onRoster = (roster) => this._onRoster(s, roster);
        room.onLinkUp = (pid, peer) => this._onLinkUp(s, pid, peer);
        room.onLinkDown = (pid) => this._onLinkDown(s, pid);
        room.onBye = (pid, reason) => this._onBye(s, pid, reason);
        room.onLive = (pid, data) => this._call(s.hub, 'receive', pid, data);
        s.router.onInfo = () => { if (s === this.session) this._updateBar(); };
        room.on('presence', (m, from) => {
            s.mics.set(from, ['live', 'muted'].includes(m.mic) ? m.mic : 'off');
            if (s === this.session) this._updateBar();
        });
        room.on('rec', (m, from) => this._onRecMessage(s, m, from));
        s.media = this._guard('Voice and camera', () => {
            const media = new RoomMedia(room);
            media.onStateChange = () => this._onMediaState(s);
            media.onRemoteVideo = (pid, stream) => this._onRemoteVideo(s, pid, stream);
            media.onRemoteAudio = (track, pid) => this._recAddTracks(pid);
            media.onCallAsk = () => this._updateBar();
            media.onCallEvent = (kind, pid) => this._onCallEvent(s, kind, pid);
            return media;
        });
        for (const type of ['sdp', 'ice']) room.on(type, (m, from) => this._call(s.negotiators.get(from), 'handle', m));
        for (const type of ['call', 'audience']) room.on(type, (m, from) => this._call(s.media, 'handle', m, from));
        s.hub = this._guard('Pointing', () => {
            const hub = new PointerHub((buf) => { for (const pid of room.links.keys()) room.sendLive(pid, buf); });
            hub.onremote = (m) => this._onRemotePointer(s, m);
            return hub;
        });
        s.overlay = this._guard('Pointing', () => new PointerOverlay(app.device));
        if (s.hub) {
            s.pointMode = this._guard('Pointing', () => {
                const pm = new PointMode(app.device, s.hub);
                pm.enabled = this._pointOn;
                pm.forced = true;           // until a canvas is on screen
                return pm;
            });
        }
        s.video = this._guard('Camera', () => new VideoOverlay());
        if (isHost) {
            // the painting on screen becomes the host's canvas; guests paint on it
            try {
                s.mine = new CanvasSession({ owner: 'h', room, device: app.device, access: 'rw', name: this._paintingName(),
                                             router: s.router });
            } catch (e) {
                toast('Painting together could not start (' + describeError(e) + ').', { kind: 'error' });
                s.ending = true;
                this._teardown(s);
                return null;
            }
            s.size = { w: app.device.canvasWidth, h: app.device.canvasHeight };
            this._wireCanvas(s, s.mine);
            this._navigate('h');
        }
        this._updateBar();
        return s;
    }

    _onLinkUp(s, pid, peer) {
        if (s !== this.session) {
            return;
        }
        this._guard('Voice and camera', () => {
            this._call(s.negotiators.get(pid), 'close');
            s.negotiators.set(pid, new Negotiator(peer.pc, { polite: s.room.isPolite(pid), send: (m) => s.room.send(pid, m) }));
            if (s.media) s.media.addLink(pid, peer);
        });
        this._call(s.hub, 'removeLink', pid);       // its pointer sequence starts over
        this._call(s.router, 'announce', pid);
        s.room.send(pid, { type: 'presence', mic: this._micState() });
        if (this._rec && !this._rec.waiting) {
            s.room.send(pid, { type: 'rec', owner: s.room.pid, phase: 'on', audio: this._rec.audio });
        }
        if (!s.isHost && pid === 'h') {
            s.hostLost = false;
        }
        const cs = s.router.shownOn(app.device);
        if (cs && !cs.isOwner && cs.owner === pid) {
            cs.resubscribe();               // a new link to that canvas's owner: a new snapshot, my pending strokes kept
        }
        this._updateForced();
        this._updateBar();
    }

    _onLinkDown(s, pid) {
        if (s !== this.session) {
            return;
        }
        this._call(s.negotiators.get(pid), 'close');
        s.negotiators.delete(pid);
        this._recLinkDown(pid);
        this._call(s.media, 'removeLink', pid);
        this._call(s.hub, 'removeLink', pid);
        this._call(s.overlay, 'clear', pid);
        s.mics.delete(pid);
        if (!s.isHost && pid === 'h' && !s.ending) {
            s.hostLost = true;
            this._call(s.overlay, 'clearAll');
            toast('The connection was lost. Tap Join again to come back.', { timeout: 8000 });
        }
        this._updateBar();
    }

    _onBye(s, pid, reason) {
        if (s !== this.session) {
            return;
        }
        if (!s.isHost && pid === 'h') {
            this._onEnded(s, reason);
            return;
        }
        this._personGone(s, pid, reason);
    }

    /** Toasts for people arriving, leaving and losing the connection; their canvases go with them. */
    _onRoster(s, roster) {
        if (s !== this.session) {
            return;
        }
        const now = new Map(roster.filter((p) => p.pid !== s.room.pid).map((p) => [p.pid, p]));
        for (const [pid, p] of now) {
            const old = s.known.get(pid);
            if (!old) {
                if (s.rosterSeen) toast(s.isHost ? p.name + ' is painting with you.' : p.name + ' joined.');
            } else if (old.connected && !p.connected) {
                this._personGone(s, pid, 'left');
                toast(s.isHost ? 'The connection to ' + p.name + ' was lost. They can tap the same link to come back.'
                               : 'The connection to ' + p.name + ' was lost.', { timeout: 8000 });
            } else if (!old.connected && p.connected) {
                toast(p.name + ' is back.');
            }
        }
        for (const [pid, old] of s.known) {
            if (!now.has(pid)) {
                this._personGone(s, pid, 'left');
                toast(old.name + ' left.');
            }
        }
        s.known = now;
        s.rosterSeen = true;
        this._updateBar();
    }

    _personGone(s, pid, reason) {
        this._call(s.router, 'peerLeft', pid, reason);
        s.recs.delete(pid);
        this._recLinkDown(pid);
        s.mics.delete(pid);
        this._call(s.overlay, 'clear', pid);
    }

    _onMediaState(s) {
        if (s !== this.session || !s.media) {
            return;
        }
        const c = s.media.call;
        if (c.mode === 'call') {
            s.lastCall = c;
        }
        this._recMediaChanged();
        this._recVoices();
        this._updateBar();
    }

    _onRemoteVideo(s, pid, stream) {
        if (s !== this.session) {
            return;
        }
        if (stream) s.videos.set(pid, stream);
        else s.videos.delete(pid);
        const first = s.videos.values().next().value;
        if (first) this._call(s.video, 'show', first);
        else this._call(s.video, 'hide');
    }

    _onRemotePointer(s, m) {
        if (s !== this.session || !m) {
            return;
        }
        const p = this._person(s, m.pid) || {};
        this._call(s.overlay, 'show', m.pid, m.kind, m.x, m.y, m.size, p.color || GUEST_COLOR, p.name || '');
    }

    async _onEnded(s, reason) {
        if (s !== this.session || s.ending) {
            return;
        }
        s.ending = true;
        const isHost = s.isHost;
        if (this._rec) {
            this._recordStop();             // what was recorded is kept
        }
        await this._showMineBeforeEnd(s);
        const shown = s.router.shownOn(app.device);
        const mineShown = !!shown && shown === s.mine;
        const owner = shown ? shown.owner : 'h';
        const ownerName = this._nameOf(s, owner);
        this._shownName = mineShown ? null : ((shown && shown.name) || ownerName + '’s painting');
        if (!mineShown && s.mine) {
            app.gallery.current = null;     // another person's painting is on screen: a save must not overwrite mine
        }
        this._teardown(s);

        if (isHost) {
            this._show('collab-idle');
            toast('The session has ended. The painting stays in your gallery.');   // its CanvasSession saves it as it ends
            return;
        }
        const host = this._hostName || 'The host';
        $('collab-ended-text').textContent = reason === 'ended' ? host + ' ended the session.'
                                           : reason === 'removed' ? host + ' ended your visit.'
                                           : reason === 'full' ? 'This session is full.'
                                           : reason === 'local' ? (mineShown ? 'You left the session.' : 'You left ' + ownerName + '’s painting.')
                                           : 'The session has ended.';
        $('collab-ended-note').textContent = mineShown ? 'Your painting stays in your gallery.'
            : 'The painting stays in ' + ownerName + '’s gallery. Keep a copy saves one in your own gallery.' +
              (isIOS() ? ' On iPhone and iPad, the copy is in Paletta in Safari, not in the home-screen app.' : '');
        $('collab-ended-keep').hidden = mineShown;
        this._show('collab-ended');
        this._openPanel();
    }

    /** The host's painting, or my canvas with operations not yet saved, back on screen so that it is saved. */
    async _showMineBeforeEnd(s) {
        const mine = s.mine;
        if (!mine || mine.shown) {
            return;
        }
        if (!s.isHost && !mine.unsaved) {
            return;
        }
        s.target = mine.owner;
        await Promise.race([mine.show().catch(() => false), new Promise((r) => setTimeout(r, END_WAIT))]);
    }

    _teardown(s) {
        if (this.session !== s) {
            return;
        }
        s.ending = true;
        try { s.room.close(); } catch (e) { console.error('room close', e); }
        for (const cs of [...s.router.sessions.values()]) this._call(cs, 'destroy');
        for (const n of s.negotiators.values()) this._call(n, 'close');
        s.negotiators.clear();
        this._call(s.pointMode, 'destroy');
        this._call(s.hub, 'destroy');
        this._call(s.media, 'destroy');
        this._call(s.overlay, 'destroy');
        this._call(s.video, 'destroy');
        this.session = null;
        this._pointOn = false;
        this._tokens.clear();
        for (const a of this._allows.splice(0)) a.resolve(false);
        this._closeMenu();
        if (this._invite) {
            this._cancelInvite();
        }
        this._updateBar();
        this._runAfterSession();
    }

    _runAfterSession() {
        const after = this._afterSession;
        this._afterSession = [];
        after.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } });
    }

    // ---- canvases -----------------------------------------------------------------------------

    _wireCanvas(s, cs) {
        cs.onLocalSample = (x, y, size) => this._call(s.hub, 'sendRing', x, y, size);
        cs.onLocalStrokeEnd = () => this._call(s.hub, 'sendClear');
        cs.onReady = () => { if (s === this.session) this._updateBar(); };
        cs.onAccess = () => { if (s === this.session) this._updateBar(); };
        cs.onClosed = (reason) => this._canvasClosed(s, cs, reason);
        if (cs.isOwner) {
            cs.onViewer = (pid, here) => {
                if (here) s.viewers.add(pid);
                else s.viewers.delete(pid);
            };
        }
    }

    _viewerFor(s, pid) {
        let cs = s.router.get(pid);
        if (cs) {
            return cs;
        }
        try {
            cs = new CanvasSession({ owner: pid, room: s.room, device: app.device, router: s.router });
        } catch (e) {
            toast('That canvas could not be shown (' + describeError(e) + ').', { kind: 'error' });
            return null;
        }
        this._wireCanvas(s, cs);
        return cs;
    }

    /** Shows pid's canvas (mine when pid is me). Resolves whether it is on screen. */
    async _navigate(pid) {
        const s = this.session;
        if (!s) {
            return false;
        }
        const cs = pid === s.room.pid ? s.mine : this._viewerFor(s, pid);
        if (!cs) {
            return false;
        }
        s.target = pid;
        if (s.router.shownOn(app.device) !== cs) {
            this._call(s.hub, 'setCanvas', null);
            this._call(s.overlay, 'clearAll');
        }
        this._updateBar();
        let ok = false;
        try {
            ok = await cs.show();
        } catch (e) {
            toast('That canvas could not be shown (' + describeError(e) + ').', { kind: 'error' });
        }
        if (s !== this.session || s.target !== pid) {
            return ok;
        }
        s.target = null;
        if (ok) {
            this._call(s.hub, 'setCanvas', canvasByte(pid));
        }
        this._updateBar();
        return ok;
    }

    _canShow(s, pid) {
        const info = s.router.canvases.get(pid);
        return !!info && info.access !== 'private';
    }

    /** A canvas I was viewing went away: back to mine, or to the host's. */
    _canvasClosed(s, cs, reason) {
        if (s !== this.session || s.ending) {
            return;
        }
        const name = this._nameOf(s, cs.owner);
        const back = s.mine && cs !== s.mine ? s.mine.owner : (cs.owner !== 'h' && this._canShow(s, 'h') ? 'h' : null);
        const said = reason === 'private' ? name + '’s canvas is private now.' : reason === 'ended' ? name + '’s canvas closed.' : '';
        const where = back === s.room.pid ? 'Back to your canvas.' : back ? 'Back to ' + this._nameOf(s, back) + '’s canvas.' : '';
        if (said || where) {
            toast((said + ' ' + where).trim());
        }
        this._call(s.hub, 'setCanvas', null);
        this._call(s.overlay, 'clearAll');
        if (back) {
            this._navigate(back);
        } else {
            this._updateBar();
        }
    }

    /** Painting is blocked (Point forced on) unless a canvas I may paint on is on screen and loaded. */
    _updateForced() {
        const s = this.session;
        if (!s || !s.pointMode) {
            return;
        }
        const cs = s.router.shownOn(app.device);
        const forced = !cs || !cs.ready || cs.readOnly || (s.target !== null && s.target !== cs.owner);
        try { s.pointMode.forced = forced; } catch (e) { console.error('Pointing', e); }
    }

    async _createCanvas() {
        const s = this.session;
        if (!s) {
            return;
        }
        if (s.mine) {
            this._navigate(s.mine.owner);
            return;
        }
        if (!s.room.pid || s.creating) {
            return;
        }
        s.creating = true;
        const d = app.device, w = d.canvasWidth, h = d.canvasHeight;
        let project;
        try {
            project = await encodeProject({ name: 'canvas', width: w, height: h, bgColor: 0xffffffff, paper: DEFAULT_PAPER, layers: [
                { opacity: 0x10000, blendMode: BlendMode.NORMAL, visible: true, locked: false, colorBuffer: new Uint32Array(w * h),
                  ID: (Math.random() * 0x100000000) >>> 0 }] }, null);
        } catch (e) {
            project = null;
            toast('Your canvas could not be made (' + describeError(e) + ').', { kind: 'error' });
        }
        s.creating = false;
        if (!project || s !== this.session || s.mine) {
            return;
        }
        try {
            s.mine = new CanvasSession({ owner: s.room.pid, room: s.room, device: d, access: 'ro', name: this._paintingName(),
                                         project, router: s.router });
        } catch (e) {
            toast('Your canvas could not be made (' + describeError(e) + ').', { kind: 'error' });
            return;
        }
        s.size = { w, h };
        this._wireCanvas(s, s.mine);
        this._updateBar();
        if (await this._navigate(s.mine.owner)) {
            toast('Your canvas is read-only for the others. You can change this in Sharing.');
        }
    }

    _setAccess(level) {
        const s = this.session;
        if (!s || !s.mine) {
            return;
        }
        try {
            s.mine.setAccess(level);
        } catch (e) {
            toast(describeError(e), { kind: 'error' });
        }
        this._updateBar();
    }

    // ---- people -------------------------------------------------------------------------------

    _person(s, pid) {
        return s ? s.room.roster.find((p) => p.pid === pid) || null : null;
    }

    _nameOf(s, pid) {
        if (s && pid === s.room.pid) {
            return this._name;
        }
        const p = this._person(s, pid);
        return (p && p.name) || (pid === 'h' ? this._hostName || 'The host' : 'Someone');
    }

    _away(s, pid) {
        if (pid === s.room.pid) {
            return false;
        }
        const p = this._person(s, pid);
        return (!s.isHost && s.hostLost) || !p || !p.connected;
    }

    _micState() {
        const media = this.session && this.session.media;
        return media ? this._get(media, 'micState', 'off') : 'off';
    }

    _micOf(s, pid) {
        return pid === s.room.pid ? this._micState() : (this._away(s, pid) ? 'off' : s.mics.get(pid) || 'off');
    }

    _inCall(s, pid) {
        if (!s.media) return false;
        if (pid === s.room.pid) return this._get(s.media, 'inCall', false);
        return s.media.audienceOf(pid).mode === 'call';
    }

    _isRecording(s, pid) {
        if (pid === s.room.pid) return !!this._rec && !this._rec.waiting;
        return s.recs.has(pid);
    }

    _removePerson(pid) {
        const s = this.session;
        if (!s || !s.isHost || pid === 'h') {
            return;
        }
        const name = this._nameOf(s, pid);
        s.known.delete(pid);                // no "left" notice
        this._tokens.delete(pid);           // a removed guest is asked again
        this._personGone(s, pid, 'removed');
        this._guard('Remove', () => s.room.remove(pid));
        toast(name + ' was removed.');
        this._updateBar();
    }

    // ---- the bar and the session view ---------------------------------------------------------

    _statusLine(s, cs) {
        const owner = cs ? (cs.isOwner ? 'Your canvas' : this._nameOf(s, cs.owner) + '’s canvas') : 'No canvas on screen';
        const access = cs ? ACCESS_TEXT[cs.access] || '' : '';
        const c = s.media ? s.media.call : { mode: 'group' };
        const audio = c.mode === 'call' && c.state === 'on' ? 'Private call with ' + this._nameOf(s, c.with) : 'Group audio';
        return [owner, access, audio].filter(Boolean).join(' · ');
    }

    _renderSessionView() {
        const s = this.session;
        if (!s) {
            return;
        }
        const people = $('collab-session-people');
        people.textContent = '';
        const me = s.room.pid;
        const roster = s.room.roster;
        const mine = roster.find((p) => p.pid === me) || { name: this._name, avatar: this._avatar, color: s.isHost ? undefined : GUEST_COLOR };
        for (const person of [mine, ...roster.filter((p) => p.pid !== me)]) {
            const item = document.createElement('div');
            item.className = 'collab-person';
            const pic = document.createElement('span');
            pic.className = 'collab-avatar is-large';
            renderAvatar(pic, person, { away: person !== mine && this._away(s, person.pid) });
            const label = document.createElement('span');
            label.className = 'collab-person-name';
            label.textContent = (person.name || '') + (person === mine ? ' (you)' : '');
            item.append(pic, label);
            people.append(item);
        }
        const others = roster.filter((p) => p.pid !== me && p.connected).map((p) => p.name);
        const names = others.join(', ');
        $('collab-session-text').textContent = s.hostLost ? 'Connection to ' + this._nameOf(s, 'h') + ' lost'
                                              : !others.length ? (s.isHost ? 'Nobody else is here now' : 'Joining…')
                                              : s.isHost ? names + (others.length === 1 ? ' is' : ' are') + ' painting with you'
                                              : 'Painting with ' + names;
        const cs = s.router.shownOn(app.device);
        $('collab-session-canvas').textContent = this._statusLine(s, cs);
        $('collab-session-code').textContent = this._code;
        $('collab-session-code-row').hidden = !this._code || s.hostLost || !others.length;
        $('collab-session-note').textContent = !cs ? ''
            : cs.isOwner ? (s.isHost ? 'The painting is yours: it stays in your gallery and is saved when the session ends.'
                                     : 'This canvas is yours: it stays in your gallery.')
            : 'This is ' + this._nameOf(s, cs.owner) + '’s painting. Keep a copy saves one in your own gallery.' +
              (isIOS() ? ' On iPhone and iPad, the copy is in Paletta in Safari.' : '');
    }

    /** The screen stays on while painting together or recording: a locked tablet or phone drops the connection. */
    _updateWakeLock() {
        if (!this.session && !this._rec) {
            const w = this._wake;
            this._wake = null;
            if (w) w.then((lock) => lock && lock.release()).catch(() => {});
            return;
        }
        if (this._wake || !navigator.wakeLock || document.visibilityState !== 'visible') {
            return;
        }
        const p = this._wake = navigator.wakeLock.request('screen').then((lock) => {
            lock.addEventListener('release', () => { if (this._wake === p) this._wake = null; });
            return lock;
        }, () => {
            if (this._wake === p) this._wake = null;
            return null;
        });
    }

    _updateBar() {
        const s = this.session;
        const solo = !s && this._rec && this._rec.solo ? this._rec : null;
        const bar = $('collab-session-bar');
        bar.style.display = s || solo ? 'flex' : 'none';
        this._updateWakeLock();
        this._renderStrip(s);
        globalThis.app?.recordButton?.update(!!this._rec);
        if (!s) {
            // recording alone: the same bar, with the dot and what is recorded
            $('collab-call').hidden = true;
            $('collab-rec-dot').hidden = !solo || solo.waiting;
            $('collab-canvas-status').textContent = !solo ? '' : solo.waiting ? 'Starting the recording…'
                : !solo.audio ? 'Recording your canvas'
                : solo.solo.muted ? 'Recording your canvas · muted' : 'Recording your canvas and your voice';
            $('collab-session-status').textContent = '';
            this._renderBarMic();
            return;
        }
        this._updateForced();
        const media = s.media;
        const micState = this._micState();
        this._renderBarMic();
        if (micState !== s.sentMic) {
            s.sentMic = micState;
            s.room.broadcast({ type: 'presence', mic: micState });
        }
        const cs = s.router.shownOn(app.device);
        const rec = this._rec;
        let note = '';
        if (rec) {
            note = rec.audio ? 'Recording your canvas and the conversation' : 'Recording your canvas';
        } else {
            for (const [pid, r] of s.recs) {
                note = this._nameOf(s, pid) + (r.audio ? ' is recording their canvas and the conversation' : ' is recording their canvas');
                break;
            }
        }
        $('collab-rec-dot').hidden = !rec && !s.recs.size;
        $('collab-rec-note').hidden = !note;
        $('collab-rec-note').textContent = note;

        const anyone = s.room.roster.some((p) => p.pid !== s.room.pid && p.connected);
        $('collab-canvas-status').textContent = this._statusLine(s, cs);
        $('collab-session-status').textContent = s.hostLost || (s.isHost && s.known.size && !anyone) ? 'connection lost'
                                               : cs && !cs.ready ? 'loading the canvas…' : '';
        const point = $('collab-point-btn');
        point.classList.toggle('active', this._pointOn);
        point.setAttribute('aria-pressed', String(this._pointOn));
        point.disabled = !s.room.links.size;

        const mic = $('collab-mic-btn');
        mic.classList.toggle('is-live', micState === 'live');
        mic.classList.toggle('is-muted', micState === 'muted');
        mic.title = micState === 'live' ? 'Microphone on: tap to mute' : micState === 'muted' ? 'Muted: tap to talk' : 'Microphone';
        mic.setAttribute('aria-label', mic.title);
        mic.querySelector('.collab-ctl-label').textContent = micState === 'live' ? 'Mute' : micState === 'muted' ? 'Unmute' : 'Microphone';
        mic.disabled = !media;
        $('collab-micoff-btn').hidden = micState === 'off';

        const cam = $('collab-cam-btn');
        const camOn = media ? this._get(media, 'cameraState', 'off') === 'on' : false;
        cam.classList.toggle('active', camOn);
        cam.setAttribute('aria-pressed', String(camOn));
        cam.disabled = !media;

        const create = $('collab-create-btn');
        create.hidden = !!s.mine;
        create.disabled = !s.room.pid || s.creating;
        $('collab-access').hidden = !s.mine;
        for (const level of LEVELS) {
            const b = $('collab-access-' + level);
            const on = !!s.mine && s.mine.access === level;
            b.setAttribute('aria-checked', String(on));
            b.classList.toggle('active', on);
        }

        const recBtn = $('collab-rec-btn');
        recBtn.hidden = !s.mine;
        recBtn.classList.toggle('is-recording', !!rec);
        recBtn.querySelector('.collab-ctl-label').textContent = rec && !rec.waiting ? 'Stop recording' : rec ? 'Cancel recording' : 'Record';
        $('collab-keep-btn').hidden = !cs || cs.isOwner;
        $('collab-invite-again-btn').hidden = !s.isHost;
        $('collab-rejoin-btn').hidden = s.isHost || !s.hostLost;
        const end = $('collab-end-btn');
        end.textContent = s.isHost ? 'End session' : 'Leave';
        end.title = s.isHost ? 'End the session for everyone' : 'Leave the session';

        const c = media ? media.call : { mode: 'group' };
        $('collab-call').hidden = c.mode !== 'call';
        if (c.mode === 'call') {
            const name = this._nameOf(s, c.with);
            $('collab-call-text').textContent = c.state === 'asked' ? name + ' asks for a private call'
                                              : c.state === 'asking' ? 'Calling ' + name + '…' : 'Private call with ' + name;
            $('collab-call-accept').hidden = c.state !== 'asked';
            $('collab-call-decline').hidden = c.state !== 'asked';
            $('collab-call-end').hidden = c.state === 'asked';
            $('collab-call-end').textContent = c.state === 'asking' ? 'Cancel' : 'End call';
        }
        if (this._view === 'collab-session') {
            this._renderSessionView();
        }
    }

    // ---- the avatar strip: a tap shows that person's canvas; a long press or right-click opens the menu ----

    _initStrip() {
        document.addEventListener('pointerdown', (e) => {
            const menu = $('collab-menu');
            if (!menu.hidden && !menu.contains(e.target)) this._closeMenu();
        }, true);
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._closeMenu(); });
    }

    /** Me first, then the others in pid order, each with its marks: canvas shown, has a canvas, mic, call, recording. */
    _renderStrip(s) {
        const strip = $('collab-strip');
        if (!s) {
            strip.textContent = '';
            return;
        }
        const me = s.room.pid;
        const roster = s.room.roster;
        const mine = roster.find((p) => p.pid === me) || { pid: me, name: this._name, avatar: this._avatar, color: s.isHost ? undefined : GUEST_COLOR };
        const list = [mine, ...roster.filter((p) => p.pid !== me)];
        const items = new Map([...strip.children].map((el) => [el.dataset.key, el]));
        const shown = s.router.shownOn(app.device);
        list.forEach((p, i) => {
            const isMe = p === mine;
            const key = isMe ? 'me' : p.pid;
            let item = items.get(key);
            items.delete(key);
            if (!item) item = this._stripItem(key);
            if (strip.children[i] !== item) strip.insertBefore(item, strip.children[i] || null);
            const el = item.firstChild;
            el.dataset.pid = p.pid || '';
            const away = !isMe && this._away(s, p.pid);
            renderAvatar(el, p, { away });
            const mic = this._micOf(s, p.pid);
            for (const m of [el, item.querySelector('.collab-strip-mic')]) {
                if (mic === 'live' || mic === 'muted') m.dataset.mic = mic; else delete m.dataset.mic;
            }
            const hasCanvas = isMe ? !!s.mine : s.router.canvases.has(p.pid);
            const isShown = !!shown && !!p.pid && shown.owner === p.pid;
            const call = !away && this._inCall(s, p.pid);
            const recording = !!p.pid && this._isRecording(s, p.pid);
            item.classList.toggle('is-shown', isShown);
            item.classList.toggle('has-canvas', hasCanvas);
            item.classList.toggle('is-call', call);
            item.querySelector('.collab-strip-rec').hidden = !recording;
            el.setAttribute('aria-label', (p.name || (isMe ? 'You' : '')) + (isMe ? ' (you)' : '') + micText(mic) +
                (hasCanvas ? ', has a canvas' : '') + (isShown ? ', canvas on screen' : '') + (call ? ', in a private call' : '') +
                (recording ? ', recording' : '') + (away ? ', connection lost' : ''));
        });
        for (const el of items.values()) el.remove();
    }

    _stripItem(key) {
        const item = document.createElement('span');
        item.className = 'collab-strip-item';
        item.dataset.key = key;
        const el = document.createElement('span');
        el.id = key === 'me' ? 'collab-me-avatar' : 'collab-avatar-' + key;
        el.className = 'collab-avatar collab-strip-avatar';
        el.setAttribute('role', 'button');
        el.tabIndex = 0;
        el.setAttribute('aria-haspopup', 'menu');
        const mic = document.createElement('span');
        mic.className = 'collab-strip-mic';
        mic.setAttribute('aria-hidden', 'true');
        const rec = document.createElement('span');
        rec.className = 'collab-strip-rec';
        rec.setAttribute('aria-hidden', 'true');
        rec.hidden = true;
        item.append(el, mic, rec);

        let timer = 0, long = false, pressed = false;
        const cancel = () => clearTimeout(timer);
        el.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;     // a right-click opens the menu (contextmenu)
            pressed = true;
            long = false;
            cancel();
            timer = setTimeout(() => { long = true; this._openMenu(el); }, LONG_PRESS);
            e.preventDefault();
        });
        el.addEventListener('pointerup', (e) => {
            cancel();
            if (e.button !== 0 || !pressed) return;
            pressed = false;
            if (!long) this._tapAvatar(el);
        });
        el.addEventListener('pointerleave', () => { cancel(); pressed = false; });
        el.addEventListener('pointercancel', () => { cancel(); pressed = false; });
        el.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            cancel();
            pressed = false;
            this._openMenu(el);
        });
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                e.preventDefault();
                this._openMenu(el);
            }
        });
        return item;
    }

    /** That person's canvas, when there is one I may see; my own avatar: my canvas, or the host's. */
    _tapAvatar(el) {
        const s = this.session;
        if (!s) {
            return;
        }
        const isMe = el.id === 'collab-me-avatar';
        const pid = isMe ? s.room.pid : el.dataset.pid;
        const shown = s.router.shownOn(app.device);
        let target = null, reason = '';
        if (isMe) {
            target = s.mine ? s.mine.owner : (s.room.pid && this._canShow(s, 'h') ? 'h' : null);
        } else {
            const info = s.router.canvases.get(pid), name = this._nameOf(s, pid);
            if (!info) reason = name + ' has no canvas';
            else if (info.access === 'private') reason = name + '’s canvas is private';
            else target = pid;
        }
        if (!target || (shown && shown.owner === target && s.target === null)) {
            this._showLabel(el, reason);
            return;
        }
        this._navigate(target);
    }

    _showLabel(el, reason = '') {
        const s = this.session;
        if (!s) {
            return;
        }
        const isMe = el.id === 'collab-me-avatar';
        const pid = isMe ? s.room.pid : el.dataset.pid;
        const away = !isMe && this._away(s, pid);
        const label = $('collab-avatar-label');
        label.textContent = reason || (this._nameOf(s, pid) + (isMe ? ' (you)' : '') + micText(this._micOf(s, pid)) +
                                       (away ? ', connection lost' : ''));
        const bar = $('collab-session-bar').getBoundingClientRect(), r = el.getBoundingClientRect();
        label.style.left = (r.left + r.width / 2 - bar.left) + 'px';
        label.hidden = false;
        clearTimeout(this._labelTimer);
        this._labelTimer = setTimeout(() => { label.hidden = true; }, 1800);
    }

    /**
     * The menu for an avatar. Mine: the session view's controls that apply now ([data-menu="me"]).
     * Another person's: show their canvas, a private call, and Remove for the host.
     */
    _openMenu(el) {
        const s = this.session;
        if (!s) {
            return;
        }
        const isMe = el.id === 'collab-me-avatar';
        const pid = isMe ? s.room.pid : el.dataset.pid;
        const shown = s.router.shownOn(app.device);
        const items = [];
        if (isMe) {
            if (s.mine && shown !== s.mine) {
                items.push({ id: 'collab-show-canvas', label: 'Show my canvas', icon: 'canvas', run: () => this._navigate(s.mine.owner) });
            }
            for (const b of document.querySelectorAll('#collab-session [data-menu="me"]')) {
                if (b.hidden || b.disabled || b.closest('[hidden]')) continue;
                items.push({ id: b.id, label: (b.querySelector('.collab-ctl-label') || b).textContent, iconNode: b.querySelector('.collab-icon'),
                             group: b.dataset.menuGroup || '', checked: b.getAttribute('aria-checked'),
                             danger: b.id === 'collab-end-btn', run: () => b.click() });
            }
        } else {
            const name = this._nameOf(s, pid);
            if (this._canShow(s, pid) && !(shown && shown.owner === pid)) {
                items.push({ id: 'collab-show-canvas', label: 'Show ' + name + '’s canvas', icon: 'canvas', run: () => this._navigate(pid) });
            }
            const media = s.media;
            const c = media ? media.call : null;
            if (c && c.mode === 'call' && c.with === pid) {
                if (c.state === 'asked') {
                    items.push({ id: 'collab-accept-call-btn', label: 'Accept private call', icon: 'call', run: () => this._callAnswer(true) });
                    items.push({ id: 'collab-decline-call-btn', label: 'Decline private call', icon: 'call', run: () => this._callAnswer(false) });
                } else {
                    items.push({ id: 'collab-endcall-btn', label: c.state === 'asking' ? 'Cancel call' : 'End call', icon: 'call',
                                 run: () => { media.endCall(); this._updateBar(); } });
                }
            } else if (c && c.mode === 'group' && s.room.links.has(pid)) {
                items.push({ id: 'collab-call-btn', label: 'Private call', icon: 'call', run: () => this._startCall(pid) });
            }
            if (s.isHost) {
                items.push({ id: 'collab-remove-btn', label: 'Remove', icon: 'remove', danger: true, run: () => this._removePerson(pid) });
            }
        }
        if (!items.length) {
            this._showLabel(el);            // no action: just who it is
            return;
        }
        const menu = $('collab-menu');
        menu.textContent = '';
        const title = document.createElement('div');
        title.className = 'collab-menu-title';
        title.textContent = this._nameOf(s, pid) + (isMe ? ' (you)' : '');
        menu.append(title);
        let group = '';
        for (const it of items) {
            if (it.group && it.group !== group) {
                const g = document.createElement('div');
                g.className = 'collab-menu-title';
                g.textContent = it.group;
                menu.append(g);
            }
            group = it.group || '';
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'collab-menu-item' + (it.danger ? ' is-danger' : '');
            item.setAttribute('role', it.checked !== null && it.checked !== undefined ? 'menuitemradio' : 'menuitem');
            if (it.checked !== null && it.checked !== undefined) item.setAttribute('aria-checked', it.checked);
            item.dataset.for = it.id;
            if (it.iconNode) {
                item.append(it.iconNode.cloneNode(true));
            } else if (it.icon) {
                const icon = document.createElement('span');
                icon.className = 'collab-icon collab-icon-' + it.icon;
                item.append(icon);
            }
            item.append(document.createTextNode(it.label));
            item.addEventListener('click', () => { this._closeMenu(); it.run(); });
            menu.append(item);
        }
        menu.hidden = false;
        const r = el.getBoundingClientRect(), m = menu.getBoundingClientRect();
        menu.style.left = Math.max(8, Math.min(window.innerWidth - m.width - 8, r.left + r.width / 2 - m.width / 2)) + 'px';
        menu.style.top = Math.min(window.innerHeight - m.height - 8, r.bottom + 6) + 'px';
        const first = menu.querySelector('.collab-menu-item');
        if (first) first.focus();
    }

    _closeMenu() {
        $('collab-menu').hidden = true;
    }

    _setAvatar(id) {
        this._avatar = isAvatar(id) ? id : '';
        for (const p of this._pickers) {
            if (p) this._guard('Avatars', () => { p.value = this._avatar; });
        }
        try { localStorage.setItem(AVATAR_KEY, this._avatar); } catch { /* storage disabled */ }
        if (this.session) {
            this._call(this.session.room, 'setMe', { name: this._name, avatar: this._avatar });
        }
    }

    // ---- private calls ------------------------------------------------------------------------

    _startCall(pid) {
        const s = this.session;
        if (!s || !s.media) {
            return;
        }
        this._unlockAudio();
        if (!s.media.startCall(pid)) {
            toast('A private call is not possible right now.');
        }
        this._updateBar();
    }

    _callAnswer(yes) {
        const s = this.session;
        if (!s || !s.media) {
            return;
        }
        if (yes) {
            this._unlockAudio();            // inside the tap (iOS autoplay rule)
            s.media.acceptCall();
        } else {
            s.media.declineCall();
        }
        this._updateBar();
    }

    _onCallEvent(s, kind, pid) {
        if (s !== this.session) {
            return;
        }
        const name = this._nameOf(s, pid);
        const last = s.lastCall;
        if (kind !== 'started') {
            s.lastCall = null;
        }
        if (kind === 'declined') toast(name + ' declined the private call.');
        else if (kind === 'busy') toast(name + ' is in another call.');
        else if (kind === 'no-answer') toast(name + ' did not answer.');
        else if (kind === 'ended' && last && last.state === 'on') toast('The private call has ended. Back to group audio.');
        else if (kind === 'ended' && last && last.state === 'asked') toast(name + ' cancelled the call.');
        this._recMediaChanged();
        this._updateBar();
    }

    // ---- recording: an owner records its own canvas; everyone else is told ----------------------
    // It starts at once. Everyone in the session gets a notice and the bar's dot (late joiners on
    // arrival); with audio, the voices of the group conversation are mixed in. Anyone who does not
    // want to be recorded can leave. During my private call the audio pauses (the call is never recorded).

    /** The toolbar's Record button: the same flow alone and in a session. */
    recordTap() {
        const s = this.session;
        if (s && !s.mine && !this._rec) {
            toast('Create your canvas to record it.');
            return;
        }
        this._recordTap();
    }

    _recordTap() {
        const s = this.session;
        if (this._rec) {
            this._recordStop();
            return;
        }
        if (s ? !s.mine : this._invite || this._preparing || this._join) {
            if (!s) toast('Record once the session has started, or cancel the invitation.');
            return;
        }
        $('collab-rec-audio').checked = false;      // Include audio is off by default
        $('collab-rec-text').textContent = s
            ? 'Paletta records your canvas as it happens, everyone’s strokes on it included, so it can be played back later. Everyone in the session is told.'
            : 'Paletta records your canvas as it happens, so it can be played back later.';
        $('collab-rec-audio-text').textContent = s ? 'Include audio (the group conversation)' : 'Include audio (your microphone)';
        // a painting with a recording: this one goes on with it (a new sitting), unless unchecked
        const before = this._recordingBefore();
        $('collab-rec-continue-row').hidden = !before;
        $('collab-rec-continue').checked = true;
        if (before) {
            $('collab-rec-continue-text').textContent = 'Go on with this painting’s recording (' + formatTime(before.duration || 0) + ')';
        }
        this._show('collab-record');
        this._openPanel();
    }

    /** The recording of the stored painting on the canvas, or null. */
    _recordingBefore() {
        const g = app.gallery;
        return (g && g.current && g.recordingFor) ? g.recordingFor(g.current.id) : null;
    }

    /** What a recording starting now goes on with: {id, finalHash, painting}, or null for a new recording. */
    _resumeChoice() {
        const before = this._recordingBefore();
        return (before && $('collab-rec-continue').checked)
            ? { id: before.id, finalHash: before.finalHash ?? null, painting: before.painting } : null;
    }

    _recordCancelDialog() {
        if (this.session) {
            this._show('collab-session');
        } else {
            this._show('collab-idle');
            this._closePanel();
        }
    }

    _recordStart() {
        const s = this.session;
        if (this._rec) {
            return;
        }
        if (!s) {
            this._soloStart();
            return;
        }
        if (!s.mine) {
            return;
        }
        this._rec = { audio: $('collab-rec-audio').checked, resume: this._resumeChoice(), waiting: true, streams: new Map(),
                      ops: null, project: null, capture: null, local: null, started: 0, name: this._pictureName(true), size: { ...s.size } };
        this._show('collab-session');
        this._closePanel();
        this._recBegin();
    }

    /** Recording alone: the microphone first (when asked for), then a canvas session with no network. */
    async _soloStart() {
        const rec = this._rec = { solo: { cs: null, mic: null, muted: false }, audio: $('collab-rec-audio').checked,
                                  resume: this._resumeChoice(), waiting: true,
                                  ops: null, project: null, capture: null, local: null, started: 0, name: this._pictureName(true), size: null };
        this._show('collab-idle');
        this._closePanel();
        this._closePlayer();
        this._updateBar();
        if (rec.audio) {
            let mic;
            try {
                mic = await captureMicrophone();
            } catch (e) {
                if (this._rec === rec) {
                    this._rec = null;
                    toast(describeError(e) + ' The recording did not start.', { kind: 'error' });
                    this._soloDone(rec);
                    this._updateBar();
                }
                return;
            }
            rec.solo.mic = mic;
            if (this._rec !== rec) {            // stopped meanwhile
                this._soloDone(rec);
                return;
            }
        }
        const d = app.device;
        try {
            rec.solo.cs = new CanvasSession({ owner: 'me', room: localRoom(), device: d, access: 'private', name: rec.name, keepsUndo: true });
            await rec.solo.cs.show();
        } catch (e) {
            if (this._rec === rec) {
                this._rec = null;
                toast('The recording could not start (' + describeError(e) + ').', { kind: 'error' });
                this._updateBar();
            }
            this._soloDone(rec);
            return;
        }
        if (this._rec !== rec) {
            return;                             // stopped meanwhile: _recordStop cleaned up
        }
        rec.size = { w: d.canvasWidth, h: d.canvasHeight };
        this._recBegin();
    }

    /** A recording made alone is over: its canvas session goes (the painting is saved, as at a session's end), the microphone stops. */
    _soloDone(rec) {
        const solo = rec && rec.solo;
        if (!solo) {
            return;
        }
        if (solo.cs) this._call(solo.cs, 'destroy');
        if (solo.mic) for (const t of solo.mic.getTracks()) t.stop();
        solo.cs = solo.mic = null;
        if (!this.session && !this._rec) {
            this._runAfterSession();
        }
    }

    _recBegin() {
        const s = this.session, rec = this._rec;
        const mine = rec.solo ? rec.solo.cs : s.mine;
        rec.waiting = false;
        rec.started = Date.now();
        // encoded and compressed as it goes
        const writer = rec.writer = new RecordingWriter({ name: rec.name, width: rec.size.w, height: rec.size.h, audio: !!rec.audio });
        // called as each operation is numbered: painting goes on whatever happens here
        const onOp = (op, t) => {
            if (rec.failed) return;
            try {
                writer.addOp(op, t);
            } catch (e) {
                rec.failed = e;                 // told when it stops
            }
        };
        try {
            rec.project = mine.startRecording(onOp, { hash: !!rec.resume });
            rec.events = new EventCapture(app);
            rec.events.start();
        } catch (e) {
            if (rec.events) rec.events.stop();
            this._rec = null;
            toast('The recording could not start (' + describeError(e) + ').', { kind: 'error' });
            this._soloDone(rec);
            this._updateBar();
            return;
        }
        if (rec.audio) {
            rec.capture = this._guard('Recording audio', () => {
                const c = new AudioCapture();
                c.start();
                return c;
            });
            this._recMediaChanged();
            this._recVoices();
        }
        if (!rec.solo) {
            s.room.broadcast({ type: 'rec', owner: s.room.pid, phase: 'on', audio: rec.audio });
        }
        toast(!rec.audio ? 'Recording your canvas.'
              : rec.solo ? 'Recording your canvas and your voice.' : 'Recording your canvas and the conversation.');
        this._updateBar();
    }

    _recordStop() {
        const stored = this._recordStore().then(() => {}, () => {});
        const all = this._storing ? Promise.all([this._storing, stored]).then(() => {}) : stored;
        this._storing = all;
        all.then(() => { if (this._storing === all) this._storing = null; });
        return stored;
    }

    async _recordStore() {
        const s = this.session;
        const rec = this._rec;
        this._rec = null;
        this._updateBar();
        if (!rec) {
            return;
        }
        if (s && !rec.solo) {
            s.room.broadcast({ type: 'rec', owner: s.room.pid, phase: 'off' });
        }
        if (rec.waiting) {
            toast('The recording did not start.');
            this._soloDone(rec);
            return;
        }
        const mine = rec.solo ? rec.solo.cs : s && s.mine;
        const t0 = mine ? mine.recordingT0 : null;
        const finalHash = mine ? this._call(mine, 'recordingHash') : null;
        const startHash = mine ? mine.recordingStartHash : null;
        if (mine) {
            this._call(mine, 'stopRecording');
        }
        const events = rec.events ? rec.events.stopLog(t0 === null ? undefined : t0) : [];
        try {
            const captured = rec.capture ? await rec.capture.stop() : null;
            this._soloDone(rec);
            const audio = captured && captured.blob ? captured : null;
            const project = await rec.project;
            if (rec.failed) throw rec.failed;
            const w = rec.writer;
            w.start(project);
            w.setEvents(events);
            if (rec.events) {
                w.setMeta({ viewport: rec.events.viewport, start: rec.events.state, solo: !!rec.solo,
                            ...(finalHash ? { finalHash } : {}) });
            }
            const blob = await w.finish({ audioBlob: audio ? audio.blob : null, audioType: audio ? audio.type : '',
                                          duration: Date.now() - rec.started });
            // the painting recorded, as stored: in a session going on, a save now; else its canvas's last save
            if (!rec.solo && mine) await this._call(mine, 'saveNow');
            await finalSaving();
            const g = app.gallery, painting = (g.current && g.current.id) || null;
            const resume = (rec.resume && rec.resume.painting === painting) ? rec.resume : null;
            const continues = !!(resume && startHash !== null && startHash === resume.finalHash);
            const record = await g.saveRecording(blob, rec.name, { painting, resume: resume ? resume.id : null, continues });
            track(rec.solo ? 'recording-alone' : 'recording-together', rec.solo ? 'Recording made alone' : 'Recording made together');
            const more = (record.segments || []).length > 1;
            toast(more ? 'The recording goes on: ' + formatTime(record.duration || 0) + ' in all.' : 'The recording is saved in your gallery.',
                  { timeout: 8000, action: {
                      label: 'Open', run: () => { if (!this.session && !this._rec) app.gallery.openRecording(record.id); } } });
        } catch (e) {
            this._soloDone(rec);
            toast('The recording could not be saved (' + describeError(e) + ').', { kind: 'error' });
        }
    }

    /** My microphone in the mix (or not), and the pause while I am in a private call. */
    _recMediaChanged() {
        const s = this.session, rec = this._rec;
        if (!rec || !rec.capture) {
            return;
        }
        if (rec.solo) {
            const mic = rec.solo.mic;
            if (mic && rec.local !== mic) {
                this._call(rec.capture, 'addStream', 'local', mic);
                rec.local = mic;
            }
            return;
        }
        if (!s || !s.media) {
            return;
        }
        const mic = s.media.micStream;
        if (mic && rec.local !== mic) {
            this._call(rec.capture, 'addStream', 'local', mic);
            rec.local = mic;
        } else if (!mic && rec.local) {
            this._call(rec.capture, 'removeStream', 'local');
            rec.local = null;
        }
        const paused = !!s.media.inCall;
        if (rec.capture.paused !== paused) {
            this._call(rec.capture, 'setPaused', paused);
        }
    }

    /** The mix holds the group conversation: a person in a private call leaves it until they are back. */
    _recVoices() {
        const s = this.session;
        for (const pid of s && this._rec ? s.room.links.keys() : []) {
            this._recAddTracks(pid);
        }
    }

    /** pid's voice joins the mix while they are in group audio. */
    _recAddTracks(pid) {
        const s = this.session, rec = this._rec;
        if (!s || !rec || rec.solo || !rec.capture || !s.media) {
            return;
        }
        if (s.media.audienceOf(pid).mode === 'call') {
            this._recDropVoice(pid);
            return;
        }
        const ids = rec.streams.get(pid) || new Set();
        rec.streams.set(pid, ids);
        for (const t of s.media.tracksOf(pid)) {
            const id = 'remote-' + t.id;
            if (ids.has(id)) continue;
            ids.add(id);
            this._call(rec.capture, 'addStream', id, new MediaStream([t]));
        }
    }

    /** pid is gone: their voice leaves the mix (told again if they come back, at link-up). */
    _recLinkDown(pid) {
        const s = this.session, rec = this._rec;
        if (s) {
            s.viewers.delete(pid);
        }
        if (!rec) {
            return;
        }
        this._recDropVoice(pid);
    }

    _recDropVoice(pid) {
        const rec = this._rec;
        if (!rec || !rec.streams) {
            return;
        }
        for (const id of rec.streams.get(pid) || []) this._call(rec.capture, 'removeStream', id);
        rec.streams.delete(pid);
    }

    /** Another owner's recording: a notice when it starts (or when I arrive), the dot while it runs, a notice when it stops. */
    _onRecMessage(s, m, from) {
        if (s !== this.session || !m || m.owner !== from) {
            return;                         // only the owner speaks for its recording
        }
        const name = this._nameOf(s, from);
        if (m.phase === 'on') {
            if (!s.recs.has(from)) {
                toast(name + (m.audio ? ' is recording their canvas and the conversation, your voice included.'
                                      : ' is recording their canvas, your strokes on it included.'), { timeout: 8000 });
            }
            s.recs.set(from, { audio: !!m.audio });
        } else if (m.phase === 'off') {
            if (s.recs.delete(from)) toast(name + ' stopped recording.');
        }
        this._updateBar();
    }

    /** A recording playing in the gallery's player gives the canvas back before a session. */
    _closePlayer() {
        const player = app.gallery && app.gallery.player;
        if (player && player.isOpen) {
            player.close();
        }
    }

    // ---- session actions ---------------------------------------------------------------------

    _togglePoint() {
        const pm = this.session && this.session.pointMode;
        if (!pm) {
            toast('Pointing is not available right now.');
            return;
        }
        this._pointOn = !this._pointOn;
        this._guard('Pointing', () => { pm.enabled = this._pointOn; });
        this._updateBar();
    }

    async _mic() {
        const media = this.session && this.session.media;
        if (!media) {
            return;
        }
        try {
            const state = media.micState;
            if (state === 'off') {
                await media.micOn();
            } else {
                media.setMuted(state === 'live');
            }
        } catch (e) {
            toast(e && e.message ? e.message : 'The microphone did not start.', { kind: 'error' });
        }
        this._updateBar();
    }

    /** The bar's mute button shows my microphone: in a session, or in a recording made alone. */
    _barMicState() {
        const rec = this._rec;
        if (!this.session && rec && rec.solo) {
            return !rec.solo.mic ? 'off' : rec.solo.muted ? 'muted' : 'live';
        }
        return this.session ? this._micState() : 'off';
    }

    _barMute() {
        const rec = this._rec;
        if (!this.session && rec && rec.solo) {
            if (!rec.solo.mic) return;
            rec.solo.muted = !rec.solo.muted;
            for (const t of rec.solo.mic.getAudioTracks()) t.enabled = !rec.solo.muted;     // muted: silence, in step
        } else {
            const state = this._micState();
            if (state === 'off') return;
            this._call(this.session.media, 'setMuted', state === 'live');
        }
        this._updateBar();
    }

    _renderBarMic() {
        const state = this._barMicState();
        const b = $('collab-bar-mic');
        b.hidden = state === 'off';
        b.classList.toggle('is-live', state === 'live');
        b.classList.toggle('is-muted', state === 'muted');
        b.title = state === 'muted' ? 'Unmute' : 'Mute';
        b.setAttribute('aria-label', b.title);
        b.setAttribute('aria-pressed', String(state === 'muted'));
    }

    _micOff() {
        this._call(this.session && this.session.media, 'micOff');
        this._recMediaChanged();
        this._updateBar();
    }

    async _camera() {
        const media = this.session && this.session.media;
        if (!media) {
            return;
        }
        try {
            if (media.cameraState === 'on') {
                media.cameraOff();
            } else {
                await media.cameraOn();
            }
        } catch (e) {
            toast(e && e.message ? e.message : 'The camera did not start.', { kind: 'error' });
        }
        this._updateBar();
    }

    /** The name of my painting (for a new canvas, or a recording of mine). */
    _paintingName() {
        return (app.gallery.current && app.gallery.current.name) || (this._name ? this._name + '’s painting' : 'Paletta painting');
    }

    /** The name of the painting on screen (`mine`: of my canvas), for a file. */
    _pictureName(mine = false) {
        const s = this.session;
        const cs = s && s.router.shownOn(app.device);
        let name;
        if (s && (mine || !cs || cs.isOwner)) {
            name = this._paintingName();
        } else if (s) {
            name = cs.name || this._nameOf(s, cs.owner) + '’s painting';
        } else {
            name = this._shownName || (app.gallery.current && app.gallery.current.name) || 'Paletta painting';
        }
        return name.replace(/[\\/:*?"<>|]+/g, '_');
    }

    _sharePicture() {
        const name = this._pictureName();
        let canvas;
        try { canvas = app.device.getPicture(); } catch { canvas = app.device.canvas; }
        canvas.toBlob((blob) => {
            if (!blob) {
                toast('The picture could not be made.', { kind: 'error' });
                return;
            }
            const file = new File([blob], name + '.png', { type: 'image/png' });
            if (!(navigator.canShare && navigator.canShare({ files: [file] }))) {
                saveAs(file, file.name);
                return;
            }
            const share = () => navigator.share({ files: [file], title: name }).catch((e) => {
                if (e && e.name === 'NotAllowedError') {
                    // Safari: the picture took too long for the tap; one more tap shares it
                    toast('The picture is ready.', { timeout: 10000, action: { label: 'Share', run: () => share() } });
                } else if (e && e.name !== 'AbortError') {
                    toast(describeError(e), { kind: 'error' });
                }
            });
            share();
        }, 'image/png');
    }

    _keepCopy() {
        const name = this._pictureName();
        Promise.resolve().then(() => app.gallery.saveCopy(app.device, name)).then(() => {
            toast('A copy is saved in your gallery.');
        }, (e) => {
            toast('The copy could not be saved (' + describeError(e) + ').', { kind: 'error' });
        });
    }

    /** The host's End ends the session for everyone; a guest's Leave leaves it. */
    _end() {
        const s = this.session;
        if (!s) {
            return;
        }
        this._onEnded(s, 'local');
    }

    // ---- guarded calls into the feature modules ---------------------------------------------

    _unlockAudio() {
        try {
            RoomMedia.unlockAudio();
        } catch (e) {
            console.warn('audio unlock', e);
        }
    }

    /** fn(), or null with a one-time notice that `feature` is unavailable. */
    _guard(feature, fn) {
        try {
            return fn();
        } catch (e) {
            console.error(feature, e);
            if (!this._unavailable.has(feature)) {
                this._unavailable.add(feature);
                toast(feature + ' is not available in this session.', { kind: 'error' });
            }
            return null;
        }
    }

    /** obj[method](...args) when it exists; errors are logged, not thrown. */
    _call(obj, method, ...args) {
        if (!obj || typeof obj[method] !== 'function') {
            return undefined;
        }
        try {
            const r = obj[method](...args);
            if (r && typeof r.catch === 'function') {
                r.catch((e) => console.error(method, e));
            }
            return r;
        } catch (e) {
            console.error(method, e);
            return undefined;
        }
    }

    _get(obj, prop, fallback) {
        try {
            const v = obj[prop];
            return v === undefined ? fallback : v;
        } catch {
            return fallback;
        }
    }
}
