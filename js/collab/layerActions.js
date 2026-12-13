// Layer actions in a shared painting: the layer panel's own methods, applied when the host numbers
// them, by layer id rather than index, with what reverts each (for per-person undo).
//
// Op: {kind:'layer', id, action, layerId, newId?, value?, to?}
//   add {newId} · duplicate {layerId, newId} · delete {layerId} · merge {layerId} (into the one below)
//   visible/locked/opacity/blend {layerId, value} · move {layerId, to}

import { BlendMode } from '../rendering/blendOps.js';
import { Globals } from '../settings.js';
import { authorOf } from './sync.js';

export class LayerActions {
    constructor(device, layerPanel, authorId) {
        this.device = device;
        this.lp = layerPanel;
        this.P = Object.getPrototypeOf(layerPanel);   // the real methods; the session wraps the instance's
        this.authorId = authorId;
    }

    get layers() { return this.lp.layers; }

    _index(id) { return this.layers.findIndex(l => l.ID === id); }

    /**
     * Applies a numbered layer op. `first`: its first application (the author then follows it to the
     * new or merged layer); otherwise each person keeps their active layer.
     * @returns the effect that reverts it, or null when it no longer applies
     */
    apply(op, first = false) {
        const doc = this.device.doc, active = doc.activeLayer;
        const effect = this._apply(op);
        const follow = first && authorOf(op.id) === this.authorId && ['add', 'duplicate', 'merge'].includes(op.action);
        if (!follow && active && this.layers.includes(active) && doc.activeLayer !== active) {
            this.P.setActiveLayer.call(this.lp, this.layers.indexOf(active));
        }
        return effect;
    }

    _apply(op) {
        const lp = this.lp, P = this.P;
        if (op.action === 'add') {
            if (this.layers.length >= Globals.MAX_LAYERS || this._index(op.newId) >= 0) return null;
            P.newLayer.call(lp, 0x10000, BlendMode.NORMAL, true, false, null, false, op.newId);
            return { action: 'add', layer: this.layers[this.layers.length - 1] };
        }
        const i = this._index(op.layerId);
        if (i < 0) return null;
        const layer = this.layers[i];
        switch (op.action) {
        case 'duplicate':
            if (this.layers.length >= Globals.MAX_LAYERS || this._index(op.newId) >= 0) return null;
            P.newLayer.call(lp, layer.canonicalOpacity, layer.blendMode, layer.visible, layer.locked, layer.colorBuffer, false, op.newId);
            this.device.present(0, 0, this.device.canvasWidth, this.device.canvasHeight);
            return { action: 'add', layer: this.layers[this.layers.length - 1] };
        case 'delete':
            if (this.layers.length === 1) return null;
            P.deleteLayer.call(lp, i);
            return { action: 'delete', layer, index: i };
        case 'merge': {
            if (i === 0) return null;
            const dst = this.layers[i - 1];
            const before = { colorBuffer: dst.colorBuffer.slice(), tiles: dst.tiles.slice() };
            P.mergeLayer.call(lp, i);
            return { action: 'merge', layer, index: i, before };
        }
        case 'visible':
            if (layer.visible === op.value) return null;
            P.toggleLayerVisible.call(lp, i);
            return { action: 'visible', layer };
        case 'locked':
            if (layer.locked === op.value) return null;
            P.toggleLayerLocked.call(lp, i);
            return { action: 'locked', layer };
        case 'opacity': {
            const old = layer.canonicalOpacity;
            P.setLayerOpacity.call(lp, i, op.value);
            return { action: 'opacity', layer, old };
        }
        case 'blend': {
            const old = layer.blendMode;
            P.setLayerBlendMode.call(lp, i, op.value);
            return { action: 'blend', layer, old };
        }
        case 'move': {
            const to = Math.max(0, Math.min(this.layers.length - 1, op.to));
            if (to === i) return null;
            P.moveLayer.call(lp, i, to, true);
            return { action: 'move', layer, from: i };
        }
        }
        return null;
    }

    revert(e) {
        if (!e) return;
        const lp = this.lp, P = this.P, doc = this.device.doc, active = doc.activeLayer;
        const i = this.layers.indexOf(e.layer);
        switch (e.action) {
        case 'add': if (i >= 0) P.deleteLayer.call(lp, i); break;
        case 'delete': P.insertLayer.call(lp, e.index, e.layer); break;
        case 'merge': P.unmergeLayer.call(lp, e.index, e.layer, e.before); break;
        case 'visible': if (i >= 0) P.toggleLayerVisible.call(lp, i); break;
        case 'locked': if (i >= 0) P.toggleLayerLocked.call(lp, i); break;
        case 'opacity': if (i >= 0) P.setLayerOpacity.call(lp, i, e.old); break;
        case 'blend': if (i >= 0) P.setLayerBlendMode.call(lp, i, e.old); break;
        case 'move': if (i >= 0) P.moveLayer.call(lp, i, e.from, true); break;
        }
        if (active && this.layers.includes(active) && doc.activeLayer !== active) {
            P.setActiveLayer.call(lp, this.layers.indexOf(active));
        }
    }
}
