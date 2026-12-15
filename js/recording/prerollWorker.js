// @ts-check
// The player's pre-roll (preroll.js) in a worker: the recording painted once, at full speed, beside playback.
//   in:  {blobs: Blob[], continues: boolean[], dpr: number, options?: {every, msPerKB, max}}
//   out: {snapshot: {seg, index, t, blob, carry}} as each is taken, then {done: true}; {error: string} when it fails

import { installPage, studio } from './headless.js';

self.onmessage = async (/** @type {MessageEvent} */ e) => {
    const { blobs, continues, dpr, options } = e.data;
    try {
        installPage(dpr);
        const device = await studio();
        const [{ readRecording }, { preroll }] = await Promise.all([import('./recordingFile.js'), import('./preroll.js')]);
        const segments = [];
        for (const b of blobs) segments.push(await readRecording(b, { input: false }));
        await preroll(device, { segments, continues }, { options, onSnapshot: (snapshot) => self.postMessage({ snapshot }) });
        self.postMessage({ done: true });
    } catch (err) {
        self.postMessage({ error: String((err && err.stack) || err) });
    }
};
