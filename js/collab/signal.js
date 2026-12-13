const STUN = [{ urls: 'stun:stun.l.google.com:19302' }];
const GATHER_MS = 5000;

function newPC() {
    return new RTCPeerConnection({ iceServers: STUN });
}

function gatherICE(pc) {
    const candidates = [];
    pc.onicecandidate = e => { if (e.candidate) candidates.push(e.candidate); };
    return new Promise(res => {
        if (pc.iceGatheringState === 'complete') { res(candidates); return; }
        const done = () => { clearTimeout(t); res(candidates); };
        const t = setTimeout(done, GATHER_MS);
        pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === 'complete') done();
        };
    });
}

function encode(type, sdp, candidates) {
    return btoa(JSON.stringify({ type, sdp, candidates }));
}

function decode(blob) {
    return JSON.parse(atob(blob));
}

export async function offerSession() {
    const pc = newPC();
    const dc = pc.createDataChannel('collab', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    const candidates = await gatherICE(pc);
    const offerBlob = encode(pc.localDescription.type, pc.localDescription.sdp, candidates);
    return { pc, dc, offerBlob };
}

export async function answerSession(offerBlob) {
    const { type, sdp, candidates } = decode(offerBlob);
    const pc = newPC();
    let resolveDC;
    const dcPromise = new Promise(res => { resolveDC = res; });
    pc.ondatachannel = e => { resolveDC(e.channel); };
    await pc.setRemoteDescription({ type, sdp });
    for (const c of candidates) await pc.addIceCandidate(c).catch(() => {});   // one bad address must not fail the rest
    await pc.setLocalDescription(await pc.createAnswer());
    const iceList = await gatherICE(pc);
    const answerBlob = encode(pc.localDescription.type, pc.localDescription.sdp, iceList);
    // the channel opens only once the host has the answer: hand it back as a promise
    return { pc, channel: dcPromise, answerBlob };
}

export async function completeSession(pc, answerBlob) {
    const { type, sdp, candidates } = decode(answerBlob);
    await pc.setRemoteDescription({ type, sdp });
    for (const c of candidates) await pc.addIceCandidate(c).catch(() => {});   // one bad address must not fail the rest
}
