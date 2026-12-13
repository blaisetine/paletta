/* Copyright 2014, Blaise Tine. */

// Paint together (one host, one guest): the invitation and reply links, the handshake
// (handshake.js), then the Session (session.js) with its session bar, pointing (pointer.js), and
// voice and camera (negotiate.js, media.js, video.js).
//
// The partner modules are imported as namespaces and every call into them is guarded: a missing
// class or method turns that feature off with a notice, and painting together goes on.

import { offerSession, answerSession, completeSession } from './signal.js';
import { Peer } from './peer.js';
import * as sessionModule from './session.js';
import * as negotiateModule from './negotiate.js';
import * as mediaModule from './media.js';
import * as pointerModule from './pointer.js';
import * as videoModule from './video.js';
import {
    hostHandshake, guestHandshake, safetyCode, guestToken, appVersion, serverVersion, whoIsBehind,
    inviteLink, replyLink, parseCode, parseLinkName, codeType, cleanName, HandshakeError, HOST_COLOR,
} from './handshake.js';
import { saveAs } from '../utils.js';
import { toast, describeError } from '../ui/toast.js';

const INVITE_LIFETIME = 30 * 60 * 1000;
const CONNECT_TIMEOUT = 20000;          // from Paste reply to an open channel
const CLOSE_DELAY = 1000;               // lets a decline reach the other side before closing
const NAME_KEY = 'paletta.collab.name';
const CHANNEL = 'paletta-collab';       // desktop: a reply link opened in another tab
const VIEWS = ['collab-idle', 'collab-busy', 'collab-offering', 'collab-join', 'collab-reply', 'collab-waiting',
               'collab-allow', 'collab-session', 'collab-ended', 'collab-error'];

const $ = (id) => document.getElementById(id);

function appBase() {
    return location.origin + location.pathname;
}

function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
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
        this._version = null;           // Promise<string>, fetched once
        this._invite = null;            // host: {pc, dc, link, version, timer, connecting}
        this._join = null;              // guest: {pc, timer, hostName, cancelled}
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
        this._channel = null;           // BroadcastChannel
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

        const on = (id, fn) => $(id).addEventListener('click', fn, false);
        // the panel
        on('collab-invite-btn', () => this._startInvite());
        on('collab-join-btn', () => this._showJoin('', ''));
        on('collab-busy-cancel', () => this._busyCancel && this._busyCancel());
        on('collab-invite-share', () => this._share($('collab-invite-link').value, 'Paint with me in Paletta',
                                                    'Tap the link to paint with me in Paletta.'));
        on('collab-invite-copy', () => this._copy('collab-invite-link'));
        on('collab-reply-paste', () => this._pasteReply());
        on('collab-invite-cancel', () => this._cancelInvite());
        on('collab-join-go', () => this._joinTap());
        on('collab-join-cancel', () => this._home());
        on('collab-reply-share', () => this._share($('collab-reply-link').value, 'Paletta reply',
                                                   'My reply to paint together in Paletta.'));
        on('collab-reply-copy', () => this._copy('collab-reply-link'));
        on('collab-reply-cancel', () => this._cancelJoin());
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
        on('collab-rejoin-btn', () => this._showJoin('', this._other ? this._other.name : ''));
        on('collab-end-btn', () => this._end());

        window.addEventListener('hashchange', () => this.openLink(), false);
        try {
            this._channel = new BroadcastChannel(CHANNEL);
            this._channel.onmessage = (e) => this._onChannel(e.data);
        } catch { /* no BroadcastChannel: paste only */ }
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

    /** Opens an invitation (#join=…) or a reply (#reply=…) link in the address, then clears it. */
    openLink() {
        const hash = location.hash;
        const m = /^#(join|reply)=/.exec(hash);
        if (!m) {
            return;
        }
        history.replaceState(null, '', location.pathname + location.search);
        if (m[1] === 'join') {
            this._openInvitation(hash);
        } else {
            this._receiveReplyLink(hash);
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

    _copy(textareaId) {
        const area = $(textareaId);
        const text = area.value;
        const fallback = () => {
            area.focus();
            area.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch { /* not supported */ }
            toast(ok ? 'Copied.' : 'Select the text and copy it.');
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => toast('Copied.'), fallback);
        } else {
            fallback();
        }
    }

    _share(url, title, text) {
        if (!navigator.share) {
            return;
        }
        // no await before share(): it must run inside the tap
        navigator.share({ title, text, url }).catch((e) => {
            if (e && e.name !== 'AbortError') {
                toast('Sharing did not work. Use Copy instead.', { kind: 'error' });
            }
        });
    }

    // ---- host: the invitation --------------------------------------------------------------

    async _startInvite() {
        const name = this._takeName('collab-name');
        if (!name || this._invite || this._preparing) {
            return;
        }
        const ticket = {};
        this._preparing = ticket;
        $('collab-invite-link').value = '';
        $('collab-reply-input').value = '';
        this._busy('Preparing the invitation…', () => { this._preparing = null; this._home(); });
        let offer, version;
        try {
            version = await this._appVersion();
            offer = await offerSession();
        } catch (e) {
            if (this._preparing === ticket) {
                this._preparing = null;
                this._error('The invitation could not be made (' + describeError(e) + ').');
            }
            return;
        }
        if (this._preparing !== ticket) {
            offer.pc.close();               // cancelled meanwhile
            return;
        }
        this._preparing = null;
        const link = inviteLink(appBase(), offer.offerBlob, name);
        this._invite = {
            pc: offer.pc, dc: offer.dc, peer: new Peer(offer.pc, offer.dc), link, version, connecting: false,
            timer: setTimeout(() => this._expireInvite(), INVITE_LIFETIME),
        };
        $('collab-invite-link').value = link;
        $('collab-reply-input').value = '';
        $('collab-invite-share').hidden = !navigator.share;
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
        if (this._invite && !this._invite.connecting) {
            this._cancelInvite();
            toast('The invitation has expired. Tap Invite to make a new one.', { timeout: 8000 });
        }
    }

    _cancelInvite() {
        const inv = this._invite;
        this._invite = null;
        if (inv) {
            clearTimeout(inv.timer);
            try { inv.pc.close(); } catch { /* already closed */ }
        }
        this._home();
    }

    async _pasteReply() {
        const inv = this._invite;
        if (!inv || inv.connecting) {
            return;
        }
        const input = $('collab-reply-input');
        let text = input.value;
        if (!text.trim() && navigator.clipboard && navigator.clipboard.readText) {
            try {
                text = await navigator.clipboard.readText();
                input.value = text;
            } catch { /* no permission: the box is the way */ }
        }
        if (!text.trim()) {
            input.focus();
            toast('Paste their reply in the box, then tap Paste reply.');
            return;
        }
        const code = parseCode(text);
        const type = codeType(code);
        if (type !== 'answer') {
            toast(type === 'offer' ? 'That is an invitation, not a reply. Paste the reply they sent back.'
                                   : 'That is not a reply. Copy the whole reply they sent, then try again.', { kind: 'error' });
            return;
        }
        if (this._invite !== inv) {
            return;
        }
        inv.connecting = true;
        clearTimeout(inv.timer);
        this._busy('Connecting…', () => this._cancelInvite());
        try {
            await completeSession(inv.pc, code);
            await waitOpen(inv.dc, CONNECT_TIMEOUT);
        } catch {
            if (this._invite === inv) {
                this._invite = null;
                try { inv.pc.close(); } catch { /* already closed */ }
                this._error('Could not connect. The two devices may not reach each other on these networks: ' +
                            'try with both on the same Wi-Fi, then invite again.');
            }
            return;
        }
        if (this._invite !== inv) {
            return;                         // cancelled meanwhile
        }
        this._invite = null;
        // the Peer was made with the channel, so a hello that arrived during completeSession is queued
        this._hostHandshake(inv.peer, inv.version);
    }

    /** Desktop: a reply link opened in another tab of this browser. */
    _onChannel(data) {
        if (!data || data.type !== 'reply' || !this._invite || this._invite.connecting) {
            return;
        }
        this._channel.postMessage({ type: 'reply-taken' });
        $('collab-reply-input').value = String(data.code || '');
        this._show('collab-offering');
        this._openPanel();
        toast('A reply arrived in another tab.', { timeout: 0, action: { label: 'Connect', run: () => this._pasteReply() } });
    }

    _receiveReplyLink(hash) {
        const code = parseCode(hash);
        if (this._invite) {
            $('collab-reply-input').value = code;
            this._show('collab-offering');
            this._openPanel();
            return;
        }
        const help = 'This is a reply to an invitation. Copy the link, then tap Paste reply in the Paletta that sent the invitation.';
        const bc = this._channel;
        if (!bc) {
            toast(help, { timeout: 12000 });
            return;
        }
        const listener = (e) => {
            if (e.data && e.data.type === 'reply-taken') {
                clearTimeout(timer);
                bc.removeEventListener('message', listener);
                toast('The reply went to your other Paletta tab. You can close this one.', { timeout: 0 });
            }
        };
        const timer = setTimeout(() => {
            bc.removeEventListener('message', listener);
            toast(help, { timeout: 12000 });
        }, 1500);
        bc.addEventListener('message', listener);
        bc.postMessage({ type: 'reply', code });
    }

    _hostHandshake(peer, version) {
        this._pending = peer;
        hostHandshake(peer, {
            name: this._name, version,
            busy: () => this._connected,
            askAllow: (guest) => this._askAllow(peer, guest),
        }).then(({ guest }) => {
            this._pending = null;
            this._startHost(peer, guest);
        }, (e) => {
            this._pending = null;
            this._allow = null;
            setTimeout(() => { try { peer.close(); } catch { /* closed */ } }, CLOSE_DELAY);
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
            s = this._createSession(true, { name: this._name, color: HOST_COLOR }, { name: guest.name, color: guest.color });
            if (!s) {
                peer.close();
                return;
            }
        } else {
            this._other = { name: guest.name, color: guest.color };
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
        const text = $('collab-join-code').value;
        const code = parseCode(text);
        const type = codeType(code);
        if (type !== 'offer') {
            toast(type === 'answer' ? 'That is a reply, not an invitation.'
                                    : 'That is not an invitation. Copy the whole link you were sent, then try again.', { kind: 'error' });
            return;
        }
        if (!this.session) {
            // the host's painting replaces the canvas: a later save must not overwrite the stored painting that was open
            app.gallery.current = null;
        }
        this._startJoin(code, name, parseLinkName(text) || this._joinHostName);
    }

    async _startJoin(code, name, hostName) {
        const join = { pc: null, timer: 0, hostName, cancelled: false };
        this._join = join;
        $('collab-reply-link').value = '';
        this._busy('Preparing your reply…', () => this._cancelJoin());
        let answer, version;
        try {
            version = await this._appVersion();
            if (join.cancelled) {
                return;
            }
            answer = await answerSession(code);
        } catch {
            if (this._join === join) {
                this._join = null;
                this._error('This invitation could not be opened. Ask for a new one.');
            }
            return;
        }
        if (join.cancelled) {
            answer.pc.close();
            return;
        }
        join.pc = answer.pc;
        join.pc.addEventListener('connectionstatechange', () => {
            if (join.pc.connectionState === 'failed' && this._join === join) {
                this._cancelJoin();
                this._error('Could not connect. The two devices may not reach each other on these networks: ' +
                            'try with both on the same Wi-Fi, then ask for a new invitation.');
            }
        });
        join.timer = setTimeout(() => {
            if (this._join === join) {
                this._cancelJoin();
                this._error('Nobody connected in 30 minutes. Ask for a new invitation.');
            }
        }, INVITE_LIFETIME);
        const who = hostName || 'the person who invited you';
        $('collab-reply-text').textContent = 'Send this reply back to ' + who + '. You are connected as soon as they paste it.';
        $('collab-reply-wait').textContent = 'Waiting for ' + who + '…';
        $('collab-reply-link').value = replyLink(appBase(), answer.answerBlob);
        $('collab-reply-share').hidden = !navigator.share;
        this._show('collab-reply');

        let dc;
        try {
            dc = await waitOpen(await answer.channel, 0);
        } catch {
            if (this._join === join) {
                this._cancelJoin();
                this._error('The connection closed. Ask for a new invitation.');
            }
            return;
        }
        if (this._join !== join) {
            return;
        }
        clearTimeout(join.timer);
        this._join = null;
        this._guestHandshake(new Peer(join.pc, dc), name, version, hostName);
    }

    _cancelJoin() {
        const join = this._join;
        this._join = null;
        if (join) {
            join.cancelled = true;
            clearTimeout(join.timer);
            if (join.pc) {
                try { join.pc.close(); } catch { /* closed */ }
            }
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
        const handshake = guestHandshake(peer, { name, version, token: guestToken() });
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
                s = this._createSession(false, { name, color: colors.guest }, { name: host.name, color: colors.host });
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
        this._updateBar();
        this._renderSessionView();
        const other = this._other ? this._other.name : '';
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
        this._updateBar();
        this._renderSessionView();
        const other = this._other ? this._other.name : '';
        toast(s.isHost ? 'The connection to ' + other + ' was lost. Tap Invite again to send a new invitation.'
                       : 'The connection was lost. Ask ' + other + ' to invite you again.', { timeout: 8000 });
    }

    _onEnded(s, reason) {
        if (s !== this.session) {
            return;
        }
        const isHost = s.isHost;
        const other = this._other ? this._other.name : '';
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
        const meEl = $('collab-me-name'), otherEl = $('collab-other-name');
        meEl.textContent = me.name || '';
        meEl.style.color = me.color || '';
        otherEl.textContent = other.name || '';
        otherEl.style.color = other.color || '';
        $('collab-session-status').textContent = !this._connected ? 'connection lost'
                                               : s.state === 'syncing' ? (s.isHost ? 'sending the painting…' : 'joining…') : '';
        const w = this._wired;
        const media = w && w.media;
        const point = $('collab-point-btn');
        point.classList.toggle('active', this._pointOn);
        point.setAttribute('aria-pressed', String(this._pointOn));
        point.disabled = !this._connected;

        const mic = $('collab-mic-btn');
        const micState = media ? this._get(media, 'micState', 'off') : 'off';
        mic.classList.toggle('is-live', micState === 'live');
        mic.classList.toggle('is-muted', micState === 'muted');
        mic.title = micState === 'live' ? 'Microphone on: tap to mute' : micState === 'muted' ? 'Muted: tap to talk' : 'Microphone';
        mic.setAttribute('aria-label', mic.title);
        mic.disabled = !media;
        $('collab-micoff-btn').hidden = micState === 'off';

        const cam = $('collab-cam-btn');
        const camOn = media ? this._get(media, 'cameraState', 'off') === 'on' : false;
        cam.classList.toggle('active', camOn);
        cam.setAttribute('aria-pressed', String(camOn));
        cam.disabled = !media;

        $('collab-keep-btn').hidden = s.isHost;
        $('collab-remove-btn').hidden = !s.isHost || !this._connected;
        $('collab-invite-again-btn').hidden = !s.isHost || this._connected;
        $('collab-rejoin-btn').hidden = s.isHost || this._connected;
        const end = $('collab-end-btn');
        end.textContent = s.isHost ? 'End' : 'Leave';
        end.title = s.isHost ? 'End the session for both of you' : 'Leave the session';
    }

    // ---- session bar actions ---------------------------------------------------------------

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
