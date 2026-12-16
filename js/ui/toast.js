// @ts-check
/* Copyright 2012, Blaise Tine. */

// Short status messages in one polite live region, newest at the bottom.

/** @type {HTMLElement | null} */
let region = null;

function container() {
    if (!region || !region.isConnected) {
        region = document.createElement('div');
        region.id = 'toasts';
        region.setAttribute('role', 'status');
        region.setAttribute('aria-live', 'polite');
        document.body.appendChild(region);
    }
    return region;
}

/**
 * @param {string} message
 * @param {{kind?: 'info' | 'error', timeout?: number, action?: {label: string, run: () => void}}} [options]
 *        timeout in ms; 0 keeps the toast until closed
 * @returns {{close: () => void, element: HTMLElement}}
 */
function toast(message, options = {}) {
    const kind = options.kind || 'info';
    const timeout = (options.timeout === undefined) ? (kind === 'error' ? 8000 : 3000) : options.timeout;
    const el = document.createElement('div');
    el.className = 'toast toast-' + kind;
    const text = document.createElement('span');
    text.textContent = message;
    el.appendChild(text);
    if (options.action) {
        const action = options.action;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = action.label;
        button.addEventListener('click', () => { close(); action.run(); });
        el.appendChild(button);
    }
    let timer = 0;
    const close = () => {
        if (timer) clearTimeout(timer);
        el.remove();
    };
    el.addEventListener('click', (e) => { if (e.target === el || e.target === text) close(); });
    container().appendChild(el);
    if (timeout > 0) timer = window.setTimeout(close, timeout);
    return { close, element: el };
}

/** A user-readable reason for a storage or file error. @param {any} e */
function describeError(e) {
    if (e && e.name === 'QuotaExceededError') return 'There is not enough storage space for this painting.';
    if (e && (e.name === 'ProjectFileError' || e.name === 'RecordingFileError' || e.name === 'StorageUnavailableError')) return e.message;
    return 'Something went wrong' + (e && e.message ? ': ' + e.message : '.');
}

export { toast, describeError };
