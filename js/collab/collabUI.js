/* Copyright 2014, Blaise Tine. */

// Paint together (one host, one guest): the invitation link (the two devices meet through public
// relays, rendezvous.js), the handshake (handshake.js), then the Session (session.js) with its session bar, pointing (pointer.js), and
// voice and camera (negotiate.js, media.js, video.js).
//
// The partner modules are imported as namespaces and every call into them is guarded: a missing
// class or method turns that feature off with a notice, and painting together goes on.

import { newRoom, parseRoomCode, hostRendezvous, guestRendezvous } from './rendezvous.js';
import { Peer } from './peer.js';
import * as sessionModule from './session.js';
import * as negotiateModule from './negotiate.js';
import * as mediaModule from './media.js';
import * as pointerModule from './pointer.js';
import * as videoModule from './video.js';
import {
    hostHandshake, guestHandshake, safetyCode, guestToken, appVersion, serverVersion, whoIsBehind,
    inviteLink, parseCode, parseLinkName, codeType, cleanName, HandshakeError, HOST_COLOR,
} from './handshake.js';
import { AvatarPicker, renderAvatar, isAvatar } from './avatars.js';
import { RecordingWriter } from '../recording/recordingFile.js';
import { AudioCapture } from '../recording/audioCapture.js';
import { saveAs } from '../utils.js';
import { toast, describeError } from '../ui/toast.js';

const INVITE_LIFETIME = 30 * 60 * 1000;
const CONNECT_TIMEOUT = 20000;          // from the answer to an open channel
const CLOSE_DELAY = 1000;               // lets a decline reach the other side before closing
const NAME_KEY = 'paletta.collab.name';
const AVATAR_KEY = 'paletta.collab.avatar';
const LONG_PRESS = 500;                 // ms: a long press on an avatar opens its menu
const VIEWS = ['collab-idle', 'collab-busy', 'collab-offering', 'collab-join', 'collab-waiting', 'collab-record', 'collab-rec-consent',
               'collab-allow', 'collab-session', 'collab-ended', 'collab-error'];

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
        this.session = null;
        this._view = 'collab-idle';
        this._name = '';
        this._avatar = '';              // an animal id, '' for initials
        this._pickers = [];
        this._otherMic = 'off';         // the other person's microphone, from their 'presence' messages
        this._rec = null;               // host: the recording, {audio, waiting, ...}; guest: {audio} while recorded
        this._labelTimer = 0;
        this._version = null;           // Promise<string>, fetched once
        this._invite = null;            // host: {rv, link, version, timer}, for the whole session
        this._join = null;              // guest: {pc, rv, hostName, cancelled}
        this._joinCode = '';            // guest: the last invitation followed (Join again)
        this._pending = null;           // a connected Peer during the handshake
        this._cancelled = null;         // the pending Peer the user gave up on
        this._allow = null;             // the host's Allow / Decline answer
        this._guestToken = '';          // host: the token of the session's guest (a rejoin is let in)
        this._connected = false;        // a Peer is attached to the session
        this._code = '';                // safety code of the current connection
        this._me = null;
        this._other = null;
        this._wired = null;             // per attached Peer: {channel, pointMode, negotiator, media}
        this._overlay = null;           // PointerOverlay, per session
        this._video = null;             // VideoOverlay, per session
        this._pointOn = false;
        this._unavailable = new Set();  // features already reported as unavailable this session
        this._afterSession = [];
        this._readyOnce = false;
        this._hostName = '';            // whose painting it is (kept after the end, for Keep a copy)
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
        // the session bar
        on('collab-point-btn', () => this._togglePoint());
        on('collab-mic-btn', () => this._mic());
        on('collab-micoff-btn', () => this._micOff());
        on('collab-cam-btn', () => this._camera());
        on('collab-share-btn', () => this._sharePicture());
        on('collab-keep-btn', () => this._keepCopy());
        on('collab-remove-btn', () => this._removeGuest());
        on('collab-invite-again-btn', () => this._inviteAgain());
        on('collab-rejoin-btn', () => this._showJoin(this._joinCode, this._other ? this._other.name : ''));
        on('collab-end-btn', () => this._end());
        on('collab-rec-btn', () => this._recordTap());
        on('collab-rec-start', () => this._recordStart());
        on('collab-rec-cancel', () => this._show('collab-session'));
        on('collab-consent-ok', () => this._consent(true));
        on('collab-consent-leave', () => this._consent(false));

        window.addEventListener('hashchange', () => this.openLink(), false);
    }

    open() {
        this._show(this._view);
        app.panels.open(this);
        return true;
    }

    close() {
        app.panels.close(this);
    }

    /** True from the session's start until it ends, also while the connection is lost. */
    get isSessionActive() {
        return !!this.session;
    }

    /** Runs `fn` once the session ends (now if there is none). */
    afterSession(fn) {
        if (this.session) {
            this._afterSession.push(fn);
        } else {
            fn();
        }
    }

    /** Opens an invitation link (#join=…) in the address, then clears it. */
    openLink() {
        const hash = location.hash;
        const m = /^#(join|reply)=/.exec(hash);
        if (!m) {
            return;
        }
        history.replaceState(null, '', location.pathname + location.search);
        this._closePlayer();                // an invitation opened while a recording plays
        if (m[1] === 'join') {
            this._openInvitation(hash);
        } else {
            toast('This is a reply link from an older Paletta. Ask for a new invitation.', { timeout: 10000 });
        }
    }

    // ---- panel helpers ---------------------------------------------------------------------

    _show(id) {
        this._view = id;
        if (id === 'collab-session') {
            this._renderSessionView();
        }
        for (const v of VIEWS) {
            $(v).style.display = (v === id) ? '' : 'none';
        }
        if (this.widget && this.widget.opened) {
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
            if (this.widget.button) {
                this.widget.button.classList.add('is-open');
            }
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
    // One link, for the whole session: the guest's Paletta meets the host's through public relays
    // (rendezvous.js), so the host only lets the guest in. A guest who lost the connection taps the
    // same link again.

    async _startInvite() {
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
        const first = !this._pending;       // one guest at a time is asked; another is told it is busy
        if (first) {
            this._pending = peer;
        }
        hostHandshake(peer, {
            name: this._name, avatar: this._avatar, version,
            busy: () => !first || this._connected,
            askAllow: (guest) => this._askAllow(peer, guest),
        }).then(({ guest }) => {
            this._pending = null;
            this._startHost(peer, guest);
        }, (e) => {
            setTimeout(() => { try { peer.close(); } catch { /* closed */ } }, CLOSE_DELAY);
            if (!first) {
                return;
            }
            this._pending = null;
            this._allow = null;
            this._handshakeFailed(e, version, e.otherName || 'Your guest', true);
        });
    }

    _askAllow(peer, guest) {
        if (this.session && guest.token && guest.token === this._guestToken) {
            return true;                    // the session's guest coming back (same tab)
        }
        $('collab-allow-text').textContent = guest.name + ' wants to join';
        $('collab-allow-code').textContent = '····';
        safetyCode(peer.pc).then((code) => {
            this._code = code;
            $('collab-allow-code').textContent = code || '–';
        }, () => {});
        this._show('collab-allow');
        this._openPanel();
        return new Promise((resolve) => { this._allow = resolve; });
    }

    _answerAllow(allowed) {
        if (allowed) {
            this._unlockAudio();            // inside the tap (iOS autoplay rule)
        }
        const answer = this._allow;
        this._allow = null;
        if (answer) {
            answer(allowed);
        }
        if (!allowed) {
            this._home();
        }
    }

    _startHost(peer, guest) {
        this._guestToken = guest.token;
        let s = this.session;
        if (!s) {
            s = this._createSession(true, { name: this._name, avatar: this._avatar, color: HOST_COLOR },
                                    { name: guest.name, avatar: guest.avatar, color: guest.color });
            if (!s) {
                peer.close();
                return;
            }
        } else {
            this._other = { name: guest.name, avatar: guest.avatar, color: guest.color };
            try { if (s.other) { s.other.name = guest.name; } } catch { /* read-only */ }
        }
        this._attach(peer);
    }

    // ---- guest: joining --------------------------------------------------------------------

    _openInvitation(text) {
        if (this.session && (this.session.isHost || this._connected)) {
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
        const name = this._takeName('collab-join-name');
        if (!name || this._join) {
            return;
        }
        this._closePlayer();
        const text = $('collab-join-code').value;
        const code = parseCode(text);
        const type = codeType(code);
        if (type !== 'room') {
            toast(type === 'old' ? 'This invitation is from an older Paletta. Ask for a new invitation.'
                                 : 'That is not an invitation. Copy the whole link you were sent, then try again.', { kind: 'error' });
            return;
        }
        if (!this.session) {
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
        handshake.then(({ host, colors }) => {
            this._pending = null;
            // attached at once, with no await: the host sends the painting right after its welcome
            let s = this.session;
            if (!s) {
                s = this._createSession(false, { name, avatar: this._avatar, color: colors.guest },
                                        { name: host.name, avatar: host.avatar, color: colors.host });
                if (!s) {
                    peer.close();
                    return;
                }
            }
            this._attach(peer);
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
            }
            this._home();
            return;
        }
        this._error(reason === 'declined' ? other + ' did not let you in this time.'
                  : reason === 'busy' ? other + ' is already painting with someone else.'
                  : reason === 'closed' ? 'The connection closed before you were let in.'
                  : 'Joining did not work (' + describeError(e) + ').');
    }

    // ---- the session ----------------------------------------------------------------------

    _createSession(isHost, me, other) {
        let s;
        try {
            s = new sessionModule.Session({ device: app.device, isHost, me, other });
        } catch (e) {
            toast('Painting together could not start (' + describeError(e) + ').', { kind: 'error' });
            return null;
        }
        this.session = s;
        this._me = me;
        this._other = other;
        this._hostName = isHost ? me.name : other.name;
        this._readyOnce = false;
        this._unavailable.clear();
        s.onReady = () => this._onReady(s);
        s.onPeerLost = () => this._onPeerLost(s);
        s.onEnded = (reason) => this._onEnded(s, reason);
        s.onLocalSample = (x, y, size) => this._call(this._wired && this._wired.channel, 'sendRing', x, y, size);
        s.onLocalStrokeEnd = () => this._call(this._wired && this._wired.channel, 'sendClear');
        this._guard('Voice and camera', () => {
            s.on('sdp', (m) => this._call(this._wired && this._wired.negotiator, 'handle', m));
            s.on('ice', (m) => this._call(this._wired && this._wired.negotiator, 'handle', m));
        });
        s.on('presence', (m) => { this._otherMic = ['live', 'muted'].includes(m.mic) ? m.mic : 'off'; this._updateBar(); });
        s.on('rec', (m) => this._onRecMessage(s, m));
        this._otherMic = 'off';
        this._sentMic = null;
        this._overlay = this._guard('Pointing', () => new pointerModule.PointerOverlay(app.device));
        this._video = this._guard('Camera', () => new videoModule.VideoOverlay());
        return s;
    }

    _attach(peer) {
        const s = this.session;
        try {
            s.attachPeer(peer);
        } catch (e) {
            toast('The connection could not be used (' + describeError(e) + ').', { kind: 'error' });
            try { peer.close(); } catch { /* closed */ }
            return;
        }
        this._connected = true;
        this._wire(peer);
        this._updateBar();
        this._show('collab-session');
    }

    /** Pointing, voice and camera over this Peer. */
    _wire(peer) {
        const s = this.session;
        this._unwire();
        const w = { channel: null, pointMode: null, negotiator: null, media: null };
        w.channel = this._guard('Pointing', () => {
            const ch = new pointerModule.PointerChannel(peer);
            ch.onremote = (m) => this._onRemotePointer(m);
            return ch;
        });
        if (w.channel) {
            w.pointMode = this._guard('Pointing', () => new pointerModule.PointMode(app.device, w.channel));
            if (w.pointMode) {
                this._guard('Pointing', () => { w.pointMode.enabled = this._pointOn; });
            }
            if (s.isHost) {
                this._guard('Pointing', () => { peer.openLiveChannel(); });   // the guest receives it
            }
        }
        w.negotiator = this._guard('Voice and camera', () =>
            new negotiateModule.Negotiator(peer.pc, { polite: !s.isHost, send: (m) => s.send(m) }));
        if (w.negotiator) {
            w.media = this._guard('Voice and camera', () => new mediaModule.MediaController({ peer, negotiator: w.negotiator }));
            if (w.media) {
                w.media.onRemoteVideo = (stream) => this._onRemoteVideo(stream);
                w.media.onStateChange = () => this._updateBar();
                w.media.onRemoteAudio = (track) => this._recAddRemote(track);
                this._call(w.media, 'unlockAudio');
            }
        }
        this._wired = w;
    }

    _unwire() {
        const w = this._wired;
        this._wired = null;
        if (!w) {
            return;
        }
        this._call(w.pointMode, 'destroy');
        this._call(w.channel, 'destroy');
        this._call(w.media, 'destroy');
        this._call(w.negotiator, 'close');
        this._call(this._overlay, 'clear');
        this._call(this._video, 'hide');
    }

    _onRemotePointer(m) {
        if (!m || !this._overlay) {
            return;
        }
        const other = (this.session && this.session.other) || this._other || {};
        this._call(this._overlay, 'show', m.kind, m.x, m.y, m.size, other.color, other.name);   // 'clear' starts the dot's fade
    }

    _onRemoteVideo(stream) {
        if (stream) {
            this._call(this._video, 'show', stream);
        } else {
            this._call(this._video, 'hide');
        }
    }

    _onReady(s) {
        if (s !== this.session) {
            return;
        }
        this._sentMic = null;               // tell them our microphone state again
        this._updateBar();
        this._renderSessionView();
        const other = this._other ? this._other.name : '';
        if (s.isHost && this._rec) {
            this._recAsk(s);                // a guest joining an ongoing recording is told first
        }
        if (!this._readyOnce) {
            this._readyOnce = true;
            toast(s.isHost ? other + ' is painting with you.' : 'You are painting with ' + other + '.');
        } else {
            toast(other + ' is back.');
        }
        if (this._view === 'collab-session') {
            this._closePanel();
        }
    }

    _onPeerLost(s) {
        if (s !== this.session || !this._connected) {
            return;
        }
        this._connected = false;
        this._unwire();
        this._otherMic = 'off';
        if (s.isHost && this._rec) {
            this._recGuestOut();
        }
        this._updateBar();
        this._renderSessionView();
        const other = this._other ? this._other.name : '';
        toast(s.isHost ? 'The connection to ' + other + ' was lost. They can tap the same link to come back.'
                       : 'The connection was lost. Tap Join again to come back.', { timeout: 8000 });
    }

    _onEnded(s, reason) {
        if (s !== this.session) {
            return;
        }
        const isHost = s.isHost;
        const other = this._other ? this._other.name : '';
        if (isHost && this._rec) {
            this._recordStop(s);            // what was recorded is kept
        }
        this._rec = null;
        this._hideBlocker();
        this._unwire();
        this._call(this._overlay, 'destroy');
        this._call(this._video, 'destroy');
        this._overlay = null;
        this._video = null;
        this.session = null;
        this._connected = false;
        this._pointOn = false;
        this._guestToken = '';
        if (this._invite) {
            this._cancelInvite();
        }
        this._updateBar();
        const after = this._afterSession;
        this._afterSession = [];
        after.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } });

        if (isHost) {
            this._show('collab-idle');
            const said = reason === 'left' ? other + ' left.' : 'The session has ended.';
            toast(said + ' The painting stays in your gallery.');   // the Session saves it as it ends
            return;
        }
        $('collab-ended-text').textContent = reason === 'ended' ? other + ' ended the session.'
                                           : reason === 'removed' ? other + ' ended your visit.'
                                           : reason === 'local' ? 'You left ' + other + '’s painting.'
                                           : 'The session has ended.';
        $('collab-ended-note').textContent = 'The painting stays in ' + other + '’s gallery. Keep a copy saves one in your own gallery.' +
            (isIOS() ? ' On iPhone and iPad, the copy is in Paletta in Safari, not in the home-screen app.' : '');
        this._show('collab-ended');
        this._openPanel();
    }

    _renderSessionView() {
        const s = this.session;
        if (!s) {
            return;
        }
        const people = $('collab-session-people');
        people.textContent = '';
        for (const [person, away] of [[this._me, false], [this._other, !this._connected]]) {
            const item = document.createElement('div');
            item.className = 'collab-person';
            const pic = document.createElement('span');
            pic.className = 'collab-avatar is-large';
            renderAvatar(pic, person || {}, { away });
            const label = document.createElement('span');
            label.className = 'collab-person-name';
            label.textContent = (person && person.name) || '';
            item.append(pic, label);
            people.append(item);
        }
        const other = this._other ? this._other.name : '';
        $('collab-session-text').textContent = !this._connected ? 'Connection to ' + other + ' lost'
                                              : s.isHost ? other + ' is painting with you' : 'Painting with ' + other;
        $('collab-session-code').textContent = this._code;
        $('collab-session-code-row').hidden = !this._code || !this._connected;
        $('collab-session-note').textContent = s.isHost
            ? 'The painting is yours: it stays in your gallery and is saved when the session ends.'
            : 'This is ' + other + '’s painting. Keep a copy saves one in your own gallery.' +
              (isIOS() ? ' On iPhone and iPad, the copy is in Paletta in Safari.' : '');
    }

    _updateBar() {
        const s = this.session;
        const bar = $('collab-session-bar');
        bar.style.display = s ? 'flex' : 'none';
        if (!s) {
            return;
        }
        const me = this._me || {}, other = this._other || {};
        const w = this._wired;
        const media = w && w.media;
        const micState = media ? this._get(media, 'micState', 'off') : 'off';
        const meEl = $('collab-me-avatar'), otherEl = $('collab-other-avatar');
        renderAvatar(meEl, me, { away: false });
        renderAvatar(otherEl, other, { away: !this._connected });
        const mark = (el, state) => {
            if (state === 'live' || state === 'muted') el.dataset.mic = state; else delete el.dataset.mic;
        };
        mark(meEl, micState);
        if (this._connected && micState !== this._sentMic) {
            this._sentMic = micState;
            this._call(s, 'send', { type: 'presence', mic: micState });
        }
        mark(otherEl, this._connected ? this._otherMic : 'off');
        meEl.setAttribute('aria-label', (me.name || 'You') + ' (you)' + micText(micState));
        otherEl.setAttribute('aria-label', (other.name || '') + micText(this._connected ? this._otherMic : 'off') +
                                           (this._connected ? '' : ', connection lost'));
        const rec = this._rec && !this._rec.asked ? this._rec : null;    // a guest still deciding sees the question, not a dot
        const recording = !!rec && !rec.waiting;
        $('collab-rec-dot').hidden = !recording;
        $('collab-rec-note').hidden = !rec;
        $('collab-rec-note').textContent = this._rec && this._rec.waiting ? 'Waiting for ' + (other.name || 'your guest') + ' to agree…'
                                         : this._rec && this._rec.audio ? 'Recording the painting and the conversation'
                                         : 'Recording the painting';
        $('collab-session-status').textContent = !this._connected ? 'connection lost'
                                               : s.state === 'syncing' ? (s.isHost ? 'sending the painting…' : 'joining…') : '';
        const point = $('collab-point-btn');
        point.classList.toggle('active', this._pointOn);
        point.setAttribute('aria-pressed', String(this._pointOn));
        point.disabled = !this._connected;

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

        const recBtn = $('collab-rec-btn');
        recBtn.hidden = !s.isHost;
        recBtn.classList.toggle('is-recording', !!rec);
        recBtn.querySelector('.collab-ctl-label').textContent = recording ? 'Stop recording' : rec ? 'Cancel recording' : 'Record';
        $('collab-keep-btn').hidden = s.isHost;
        $('collab-remove-btn').hidden = !s.isHost || !this._connected;
        $('collab-invite-again-btn').hidden = !s.isHost || this._connected;
        $('collab-rejoin-btn').hidden = s.isHost || this._connected;
        const end = $('collab-end-btn');
        end.textContent = s.isHost ? 'End session' : 'Leave';
        end.title = s.isHost ? 'End the session for both of you' : 'Leave the session';
    }

    // ---- the avatar strip: a tap shows who it is; a long press or right-click opens the menu ----

    _initStrip() {
        for (const [id, who] of [['collab-me-avatar', 'me'], ['collab-other-avatar', 'other']]) {
            const el = $(id);
            let timer = 0, long = false;
            el.addEventListener('pointerdown', (e) => {
                long = false;
                clearTimeout(timer);
                timer = setTimeout(() => { long = true; this._openMenu(who, el); }, LONG_PRESS);
                e.preventDefault();
            });
            const cancel = () => clearTimeout(timer);
            el.addEventListener('pointerup', () => {
                cancel();
                if (!long) this._showLabel(who, el);
            });
            el.addEventListener('pointerleave', cancel);
            el.addEventListener('pointercancel', cancel);
            el.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                cancel();
                this._openMenu(who, el);
            });
            el.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ' || e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                    e.preventDefault();
                    this._openMenu(who, el);
                }
            });
        }
        document.addEventListener('pointerdown', (e) => {
            const menu = $('collab-menu');
            if (!menu.hidden && !menu.contains(e.target)) this._closeMenu();
        }, true);
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._closeMenu(); });
    }

    _showLabel(who, el) {
        const person = (who === 'me' ? this._me : this._other) || {};
        const label = $('collab-avatar-label');
        const mic = who === 'me' ? (this._wired && this._wired.media ? this._get(this._wired.media, 'micState', 'off') : 'off')
                                 : this._otherMic;
        label.textContent = (person.name || '') + (who === 'me' ? ' (you)' : '') + micText(who === 'me' || this._connected ? mic : 'off') +
                            (who === 'other' && !this._connected ? ', connection lost' : '');
        const bar = $('collab-session-bar').getBoundingClientRect(), r = el.getBoundingClientRect();
        label.style.left = (r.left + r.width / 2 - bar.left) + 'px';
        label.hidden = false;
        clearTimeout(this._labelTimer);
        this._labelTimer = setTimeout(() => { label.hidden = true; }, 1800);
    }

    /** The menu for my avatar or the other's: the panel's controls for that person that apply now. */
    _openMenu(who, el) {
        const menu = $('collab-menu');
        const items = [...document.querySelectorAll('#collab-session [data-menu="' + who + '"]')]
            .filter((b) => !b.hidden && !b.disabled);
        if (!items.length) {
            this._showLabel(who, el);       // no action: just who it is
            return;
        }
        const person = (who === 'me' ? this._me : this._other) || {};
        menu.textContent = '';
        const title = document.createElement('div');
        title.className = 'collab-menu-title';
        title.textContent = (person.name || '') + (who === 'me' ? ' (you)' : '');
        menu.append(title);
        for (const b of items) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'collab-menu-item' + (b.id === 'collab-end-btn' || b.id === 'collab-remove-btn' ? ' is-danger' : '');
            item.setAttribute('role', 'menuitem');
            item.dataset.for = b.id;
            const icon = b.querySelector('.collab-icon');
            if (icon) item.append(icon.cloneNode(true));
            item.append(document.createTextNode((b.querySelector('.collab-ctl-label') || b).textContent));
            item.addEventListener('click', () => { this._closeMenu(); b.click(); });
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
    }

    // ---- recording (the host's canvas; the guest is asked first, Zoom-style) -----------------

    _recordTap() {
        const s = this.session;
        if (!s || !s.isHost) {
            return;
        }
        if (this._rec) {
            this._recordStop(s);
            return;
        }
        $('collab-rec-audio').checked = false;      // Include audio is off by default
        this._show('collab-record');
        this._openPanel();
    }

    _recordStart() {
        const s = this.session;
        if (!s || !s.isHost || this._rec) {
            return;
        }
        const audio = $('collab-rec-audio').checked;
        this._rec = { audio, waiting: true, consented: false, ops: null, project: null, capture: null, name: this._pictureName() };
        this._show('collab-session');
        if (this._connected) {
            this._recAsk(s);                // capture starts once the guest agrees
        } else {
            this._recBegin(s);              // nobody else here: they are asked when they come back
        }
        this._updateBar();
    }

    _recAsk(s) {
        this._rec.consented = false;
        this._recRemoveRemote();
        this._call(s, 'send', { type: 'rec', phase: 'ask', audio: this._rec.audio, ongoing: !this._rec.waiting });
        this._updateBar();
    }

    _recBegin(s) {
        const rec = this._rec;
        rec.waiting = false;
        rec.ops = [];
        rec.started = Date.now();
        try {
            rec.project = s.startRecording((op, t) => rec.ops.push({ op, t }));
        } catch (e) {
            this._rec = null;
            toast('The recording could not start (' + describeError(e) + ').', { kind: 'error' });
            this._updateBar();
            return;
        }
        if (rec.audio) {
            rec.capture = this._guard('Recording audio', () => {
                const c = new AudioCapture();
                const media = this._wired && this._wired.media;
                const mic = media && this._get(media, 'micStream', null);
                if (mic) c.addStream('local', mic);
                c.start();
                return c;
            });
        }
        if (rec.consented) {
            this._recAddAllRemote();
        }
        if (this._connected) {
            this._call(s, 'send', { type: 'rec', phase: 'on', audio: rec.audio });
        }
        toast(rec.audio ? 'Recording the painting and the conversation.' : 'Recording the painting.');
        this._updateBar();
    }

    async _recordStop(s) {
        const rec = this._rec;
        this._rec = null;
        this._updateBar();
        if (!rec) {
            return;
        }
        if (this._connected) {
            this._call(s, 'send', { type: 'rec', phase: 'off' });
        }
        if (rec.waiting) {
            toast('The recording did not start.');
            return;
        }
        this._call(s, 'stopRecording');
        try {
            const captured = rec.capture ? await rec.capture.stop() : null;
            const audio = captured && captured.blob ? captured : null;
            const project = await rec.project;
            const w = new RecordingWriter({ name: rec.name, width: app.device.canvasWidth, height: app.device.canvasHeight, audio: !!audio });
            w.start(project);
            for (const { op, t } of rec.ops) w.addOp(op, t);
            const blob = await w.finish({ audioBlob: audio ? audio.blob : null, audioType: audio ? audio.type : '',
                                          duration: Date.now() - rec.started });
            const record = await app.gallery.saveRecording(blob, rec.name);
            toast('The recording is saved in your gallery.', { timeout: 8000, action: {
                label: 'Open', run: () => { if (!this.session) app.gallery.openRecording(record.id); } } });
        } catch (e) {
            toast('The recording could not be saved (' + describeError(e) + ').', { kind: 'error' });
        }
    }

    /** The guest's answer to 'ask', or their microphone joining the mix later. */
    _onRecMessage(s, m) {
        if (s !== this.session) {
            return;
        }
        if (s.isHost) {
            if (m.phase === 'ok' && this._rec) {
                this._rec.consented = true;
                if (this._rec.waiting) {
                    this._recBegin(s);
                } else {
                    this._recAddAllRemote();
                    this._call(s, 'send', { type: 'rec', phase: 'on', audio: this._rec.audio });
                }
                this._updateBar();
            }
            return;
        }
        // guest
        if (m.phase === 'ask') {
            this._rec = { audio: !!m.audio, asked: true };
            const host = (this._other && this._other.name) || 'The host';
            $('collab-consent-text').textContent = host + (m.ongoing ? ' is recording this painting' : ' wants to record this painting');
            $('collab-consent-note').textContent = (m.audio ? 'The recording includes the painting and your conversation, your voice included.'
                                                            : 'The recording includes the painting, your strokes included. No audio is recorded.') +
                ' It stays in ' + host + '’s gallery. Continue to stay, or leave the session.';
            this._showBlocker();
            this._show('collab-rec-consent');
            this._openPanel();
        } else if (m.phase === 'on') {
            this._rec = { audio: !!m.audio };
        } else if (m.phase === 'off') {
            if (this._rec && !this._rec.asked) {
                toast(((this._other && this._other.name) || 'The host') + ' stopped recording.');
            }
            this._rec = null;
            this._hideBlocker();
            if (this._view === 'collab-rec-consent') {
                this._show('collab-session');
            }
        }
        this._updateBar();
    }

    _consent(ok) {
        const s = this.session;
        this._hideBlocker();
        if (!ok) {
            this._end();                    // leaving is the way to decline
            return;
        }
        if (this._rec) {
            this._rec.asked = false;
        }
        this._call(s, 'send', { type: 'rec', phase: 'ok' });
        this._show('collab-session');
        this._closePanel();
        this._updateBar();
    }

    _recGuestOut() {
        this._recRemoveRemote();
        if (this._rec) {
            this._rec.consented = false;
        }
    }

    _recAddRemote(track) {
        const rec = this._rec;
        if (rec && rec.capture && rec.consented && track && track.kind === 'audio') {
            this._call(rec.capture, 'addStream', 'remote-' + track.id, new MediaStream([track]));
        }
    }

    _recAddAllRemote() {
        const media = this._wired && this._wired.media;
        for (const t of (media && this._get(media, 'remoteAudioTracks', [])) || []) {
            this._recAddRemote(t);
        }
    }

    _recRemoveRemote() {
        const rec = this._rec;
        const media = this._wired && this._wired.media;
        if (!rec || !rec.capture) {
            return;
        }
        for (const t of (media && this._get(media, 'remoteAudioTracks', [])) || []) {
            this._call(rec.capture, 'removeStream', 'remote-' + t.id);
        }
    }

    /** A recording playing in the gallery's player gives the canvas back before a session. */
    _closePlayer() {
        const player = app.gallery && app.gallery.player;
        if (player && player.isOpen) {
            player.close();
        }
    }

    /** While the guest decides about a recording, nothing of theirs is painted. */
    _showBlocker() {
        let b = $('collab-blocker');
        if (!b) {
            b = document.createElement('div');
            b.id = 'collab-blocker';
            b.className = 'collab-blocker';
            $('mainframe').appendChild(b);
        }
        b.hidden = false;
    }

    _hideBlocker() {
        const b = $('collab-blocker');
        if (b) {
            b.hidden = true;
        }
    }

    // ---- session actions ---------------------------------------------------------------------

    _togglePoint() {
        const pm = this._wired && this._wired.pointMode;
        if (!pm) {
            toast('Pointing is not available right now.');
            return;
        }
        this._pointOn = !this._pointOn;
        this._guard('Pointing', () => { pm.enabled = this._pointOn; });
        this._updateBar();
    }

    async _mic() {
        const media = this._wired && this._wired.media;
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

    _micOff() {
        this._call(this._wired && this._wired.media, 'micOff');
        this._updateBar();
    }

    async _camera() {
        const media = this._wired && this._wired.media;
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

    _pictureName() {
        const host = this._hostName;
        const name = (app.gallery.current && app.gallery.current.name) || (host ? host + '’s painting' : 'Paletta painting');
        return name.replace(/[\\/:*?"<>|]+/g, '_');
    }

    _sharePicture() {
        const name = this._pictureName();
        let canvas;
        try { canvas = app.device.getCanvas(); } catch { canvas = app.device.canvas; }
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

    _removeGuest() {
        const s = this.session;
        if (!s || !s.isHost) {
            return;
        }
        const other = this._other ? this._other.name : '';
        this._onPeerLostQuiet(s);           // first: the session may report the guest as lost
        this._guestToken = '';              // a removed guest is asked again
        this._guard('Remove', () => s.removeGuest());
        toast(other + ' was removed. Tap Invite again to invite someone.');
    }

    /** The guest is gone on purpose: as a lost connection, without the notice. */
    _onPeerLostQuiet(s) {
        if (s !== this.session || !this._connected) {
            return;
        }
        this._connected = false;
        this._unwire();
        this._updateBar();
        this._renderSessionView();
    }

    _end() {
        const s = this.session;
        if (!s) {
            return;
        }
        this._guard('End', () => s.end());
        if (this.session === s) {
            this._onEnded(s, 'local');     // in case the session did not report it
        }
    }

    // ---- guarded calls into the partner modules ---------------------------------------------

    _unlockAudio() {
        const MC = mediaModule.MediaController;
        try {
            if (MC && typeof MC.unlockAudio === 'function') {
                MC.unlockAudio();
            } else if (this._wired && this._wired.media) {
                this._wired.media.unlockAudio();
            }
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
