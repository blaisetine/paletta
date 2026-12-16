// @ts-check
// Usage counts with GoatCounter (js/vendor/goatcounter.js, loaded by index.html): the page views, and what is
// done in the app as events. Never anything painted, named or typed. Nothing is counted on a local server.

/**
 * Counts the event `name` once (`title`: how GoatCounter's dashboard shows it).
 * @param {string} name @param {string} [title]
 */
export function track(name, title = name) {
    const gc = /** @type {any} */ (globalThis).goatcounter;
    if (!gc || typeof gc.count !== 'function' || (gc.filter && gc.filter())) return;
    gc.count({ path: name, title, event: true });
}
