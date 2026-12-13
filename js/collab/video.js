export class VideoOverlay {
    constructor(containerEl) {
        this._container = containerEl;
        this._video = containerEl.querySelector('video');
        this._makeDraggable();
    }

    attachStream(stream) {
        this._video.srcObject = stream;
        this._container.style.display = 'block';
        this._video.play().catch(() => {});
    }

    detachStream() {
        this._video.srcObject = null;
        this._container.style.display = 'none';
    }

    destroy() {
        this.detachStream();
        this._container.onmousedown = null;
    }

    _makeDraggable() {
        const el = this._container;
        let startX, startY, startLeft, startTop;

        el.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            startX = e.clientX;
            startY = e.clientY;
            const rect = el.getBoundingClientRect();
            startLeft = rect.left;
            startTop = rect.top;

            const onMove = (e) => {
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                el.style.left = (startLeft + dx) + 'px';
                el.style.top = (startTop + dy) + 'px';
                el.style.right = 'auto';
                el.style.bottom = 'auto';
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
            e.preventDefault();
        });
    }
}

export function attachRemoteTrack(event, overlay) {
    if (event.track.kind === 'video') {
        overlay.attachStream(event.streams[0] || new MediaStream([event.track]));
    }
}
