import { describe, it, expect } from 'vitest';
import {
    hostHandshake, guestHandshake, safetyCode, guestToken, HandshakeError, HOST_COLOR, GUEST_COLOR,
    parseCode, parseLinkName, inviteLink, isInvitation, parseSwVersion, whoIsBehind, cleanName,
} from '../js/collab/handshake.js';

// Two fake peers joined back to back: send() delivers to the other side's onmessage on a later task,
// as a data channel does; close() fires both sides' onclose.
function fakePair() {
    const make = () => ({ onmessage: null, onclose: null, sent: [], other: null,
        send(msg) {
            this.sent.push(msg);
            const to = this.other;
            setTimeout(() => { if (to.onmessage) to.onmessage(JSON.parse(JSON.stringify(msg))); }, 0);
        },
        close() { for (const p of [this, this.other]) setTimeout(() => { if (p.onclose) p.onclose(); }, 0); },
    });
    const host = make(), guest = make();
    host.other = guest;
    guest.other = host;
    return { host, guest };
}

const sdp = (fp) => `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${fp}\r\na=setup:actpass\r\n`;
const FP_A = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const FP_B = '12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0';

describe('handshake', () => {
    it('welcomes the guest when the host allows', async () => {
        const { host, guest } = fakePair();
        let asked = null;
        const h = hostHandshake(host, { name: 'Ana', avatar: 'Fox <b>', version: 'v1', askAllow: (g) => { asked = g; return true; } });
        const g = guestHandshake(guest, { name: '  Sam  ', avatar: 'panda', version: 'v1', token: 'tok' });
        const [hr, gr] = await Promise.all([h, g]);
        expect(asked).toEqual({ name: 'Sam', avatar: 'panda', token: 'tok' });
        expect(hr.guest).toEqual({ name: 'Sam', avatar: 'panda', color: GUEST_COLOR, token: 'tok' });
        expect(gr.host).toEqual({ name: 'Ana', avatar: '', color: HOST_COLOR });      // not an avatar id: dropped
        expect(gr.colors).toEqual({ host: HOST_COLOR, guest: GUEST_COLOR });
        expect(guest.sent[0]).toEqual({ type: 'hello', name: 'Sam', avatar: 'panda', version: 'v1', token: 'tok' });
        expect(host.sent[0].type).toBe('welcome');
        // the peers are handed back for the Session to take over
        expect(host.onmessage).toBe(null);
        expect(guest.onmessage).toBe(null);
        expect(host.onclose).toBe(null);
        expect(guest.onclose).toBe(null);
    });

    it('waits for an asynchronous Allow', async () => {
        const { host, guest } = fakePair();
        let allow;
        const h = hostHandshake(host, { name: 'Ana', version: 'v1', askAllow: () => new Promise((r) => { allow = r; }) });
        const g = guestHandshake(guest, { name: 'Sam', version: 'v1', token: 't' });
        await new Promise((r) => setTimeout(r, 10));
        expect(host.sent).toEqual([]);
        allow(true);
        await expect(g).resolves.toMatchObject({ host: { name: 'Ana' } });
        await expect(h).resolves.toMatchObject({ guest: { name: 'Sam' } });
    });

    it('declines on a version mismatch, without asking', async () => {
        const { host, guest } = fakePair();
        let asked = false;
        const h = hostHandshake(host, { name: 'Ana', version: 'v2', askAllow: () => { asked = true; return true; } });
        const g = guestHandshake(guest, { name: 'Sam', version: 'v1', token: 't' });
        const [he, ge] = await Promise.all([h.catch((e) => e), g.catch((e) => e)]);
        expect(asked).toBe(false);
        expect(he).toBeInstanceOf(HandshakeError);
        expect(he.reason).toBe('version');
        expect(he.otherVersion).toBe('v1');
        expect(ge.reason).toBe('version');
        expect(ge.otherVersion).toBe('v2');
        expect(host.sent).toEqual([{ type: 'decline', reason: 'version', version: 'v2' }]);
    });

    it('declines when the host taps Decline', async () => {
        const { host, guest } = fakePair();
        const h = hostHandshake(host, { name: 'Ana', version: 'v1', askAllow: () => false });
        const g = guestHandshake(guest, { name: 'Sam', version: 'v1', token: 't' });
        const [he, ge] = await Promise.all([h.catch((e) => e), g.catch((e) => e)]);
        expect(he.reason).toBe('declined');
        expect(ge.reason).toBe('declined');
    });

    it('declines a guest while busy', async () => {
        const { host, guest } = fakePair();
        const h = hostHandshake(host, { name: 'Ana', version: 'v1', askAllow: () => true, busy: () => true });
        const g = guestHandshake(guest, { name: 'Sam', version: 'v1', token: 't' });
        const [he, ge] = await Promise.all([h.catch((e) => e), g.catch((e) => e)]);
        expect(he.reason).toBe('busy');
        expect(ge.reason).toBe('busy');
    });

    it('rejects both sides when the connection closes while the host decides', async () => {
        const { host, guest } = fakePair();
        let allow;
        const h = hostHandshake(host, { name: 'Ana', version: 'v1', askAllow: () => new Promise((r) => { allow = r; }) });
        const g = guestHandshake(guest, { name: 'Sam', version: 'v1', token: 't' });
        const outcomes = Promise.all([h.catch((e) => e), g.catch((e) => e)]);
        await new Promise((r) => setTimeout(r, 10));
        guest.close();
        const [he, ge] = await outcomes;
        expect(he.reason).toBe('closed');
        expect(ge.reason).toBe('closed');
        allow(true);                                  // a late Allow sends nothing
        await new Promise((r) => setTimeout(r, 10));
        expect(host.sent).toEqual([]);
    });

    it('times out when no hello comes', async () => {
        const { host } = fakePair();
        const e = await hostHandshake(host, { name: 'Ana', version: 'v1', askAllow: () => true, timeout: 20 }).catch((x) => x);
        expect(e.reason).toBe('timeout');
    });
});

describe('safety code', () => {
    it('is the same on both sides (local and remote swapped) and 4 digits', async () => {
        const a = await safetyCode({ localDescription: { sdp: sdp(FP_A) }, remoteDescription: { sdp: sdp(FP_B) } });
        const b = await safetyCode({ localDescription: { sdp: sdp(FP_B) }, remoteDescription: { sdp: sdp(FP_A) } });
        expect(a).toMatch(/^\d{4}$/);
        expect(a).toBe(b);
    });

    it('changes with a fingerprint and ignores letter case', async () => {
        const a = await safetyCode({ localDescription: { sdp: sdp(FP_A) }, remoteDescription: { sdp: sdp(FP_B) } });
        const lower = await safetyCode({ localDescription: { sdp: sdp(FP_A.toLowerCase()) }, remoteDescription: { sdp: sdp(FP_B) } });
        const other = await safetyCode({ localDescription: { sdp: sdp(FP_A) }, remoteDescription: { sdp: sdp(FP_A.replace('AA', 'AB')) } });
        expect(lower).toBe(a);
        expect(other).not.toBe(a);
    });

    it('is empty without both descriptions', async () => {
        expect(await safetyCode({ localDescription: { sdp: sdp(FP_A) }, remoteDescription: null })).toBe('');
    });
});

describe('links and tokens', () => {
    it('keeps the guest token for the tab', () => {
        const store = new Map();
        const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
        const t = guestToken(storage);
        expect(t).toMatch(/^[0-9a-f]{24}$/);
        expect(guestToken(storage)).toBe(t);
        expect(guestToken(null)).not.toBe(t);
    });

    it('reads the code from a link or a bare code', () => {
        const code = 'A'.repeat(22) + '.' + 'b_-'.repeat(14) + 'c';
        const link = inviteLink('https://x.org/paletta/', code, 'Ana Lee');
        expect(link.startsWith('https://x.org/paletta/#join=' + code)).toBe(true);
        expect(parseCode(link)).toBe(code);
        expect(parseLinkName(link)).toBe('Ana Lee');
        expect(parseCode('  ' + code.slice(0, 10) + '\n' + code.slice(10) + ' ')).toBe(code);
        expect(isInvitation(code)).toBe(true);
        expect(isInvitation(code.slice(1))).toBe(false);
        expect(isInvitation(btoa(JSON.stringify({ type: 'offer', sdp: 'v=0', candidates: [] })))).toBe(false);   // another version's code
        expect(isInvitation('not a code')).toBe(false);
        expect(parseCode('https://x.org/paletta/#reply=' + code)).not.toBe(code);                               // only invitations
    });

    it('tells who has the older version', () => {
        expect(parseSwVersion("// x\nconst VERSION = 'f0d58e826c3b';\n")).toBe('f0d58e826c3b');
        expect(whoIsBehind('a', 'b', 'a')).toBe('them');
        expect(whoIsBehind('a', 'b', 'b')).toBe('me');
        expect(whoIsBehind('a', 'b', '')).toBe('unknown');
        expect(cleanName('  a   b  ')).toBe('a b');
    });
});
