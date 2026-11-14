// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Eugenio Schintu

// Linked resize: while dragging the border of a window, every window touching
// the same dividing line follows it in real time, keeping the gap that was
// between them. The windows on the other side of the line move their opposite
// border (they grow when the window shrinks and vice versa); the windows on
// the same side whose border lies on the same line move it together with the
// dragged one, so that the whole line moves (e.g. both rows of a grid, or both
// windows of a side stack).
//
// On release, windows snapped to a zone stay snapped with the new size, so when
// dragged away they still return to their original size.

import GLib from 'gi://GLib';

import {GrabOpBits, frameRectEquals, isTileable} from './utils.js';

// Minimum size a linked window can be shrunk to
const MIN_SIZE = 120;

// Time after the release during which the sizes applied by the client are
// still followed
const SETTLE_TIME_MS = 400;

const EDGES = [
    {bit: GrabOpBits.WEST, side: 'left'},
    {bit: GrabOpBits.EAST, side: 'right'},
    {bit: GrabOpBits.NORTH, side: 'top'},
    {bit: GrabOpBits.SOUTH, side: 'bottom'},
];

const OPPOSITE = {left: 'right', right: 'left', top: 'bottom', bottom: 'top'};

function edgeOf(r, side) {
    switch (side) {
    case 'left':
        return r.x;
    case 'right':
        return r.x + r.width;
    case 'top':
        return r.y;
    default:
        return r.y + r.height;
    }
}

export class LinkedResize {
    constructor(settings, zoneManager) {
        this._settings = settings;
        this._zones = zoneManager;
        this._resize = null;

        global.display.connectObject(
            'grab-op-begin', (_d, window, op) => this._onGrabBegin(window, op),
            'grab-op-end', (_d, window) => this._onGrabEnd(window),
            this);
    }

    destroy() {
        global.display.disconnectObject(this);
        this._stop();
    }

    _onGrabBegin(window, op) {
        this._stop();
        if (!this._settings.get_boolean('linked-resize-enabled'))
            return;
        if (!(op & GrabOpBits.WINDOW) || !(op & GrabOpBits.EDGES) || !isTileable(window))
            return;

        const rect = window.get_frame_rect();
        const tolerance = this._settings.get_int('zone-gap') + 12;
        // Windows already handled by Mutter (side-by-side half screen)
        const tileMatch = window.get_tile_match();
        const others = this._zones.windowsOnMonitor(window.get_monitor())
            .filter(w => w !== window && w !== tileMatch && !w.get_maximize_flags())
            .map(w => ({window: w, rect: w.get_frame_rect()}));

        // window → {window, rect, moves: [{side, edge, offset}]}: `edge` of the
        // window follows the dragged `side`, `offset` pixels away from it
        const linked = new Map();
        for (const {bit, side} of EDGES) {
            if (op & bit)
                this._collectLine(rect, side, others, tolerance, linked);
        }
        const links = [...linked.values()];
        if (!links.length)
            return;

        // Check the snap state now: at the end of the resize the windows no
        // longer match the zone until we update it
        this._zones.snapState(window);
        for (const link of links)
            this._zones.snapState(link.window);

        this._resize = {window, links};
        window.connectObject(
            'size-changed', () => this._follow(),
            'position-changed', () => this._follow(),
            'unmanaged', () => this._stop(),
            this);
        for (const link of links)
            link.window.connectObject('unmanaged', () => this._unlink(link.window), this);
    }

    // Windows touching the line of the dragged `side` of `rect`. The line
    // starts as long as the dragged border and grows with every window found
    // along it, so that windows reached only through another one (the second
    // row of a grid, the second window of a stack) are found too.
    _collectLine(rect, side, others, tolerance, linked) {
        const edge = edgeOf(rect, side);
        const opposite = OPPOSITE[side];
        const horizontal = side === 'left' || side === 'right';
        const forward = side === 'right' || side === 'bottom';
        const span = r => horizontal
            ? [r.y, r.y + r.height] : [r.x, r.x + r.width];
        let [lineStart, lineEnd] = span(rect);

        const found = new Set();
        let grown = true;
        while (grown) {
            grown = false;
            for (const other of others) {
                if (found.has(other))
                    continue;
                const r = other.rect;
                const [start, end] = span(r);
                const shared = Math.min(end, lineEnd) - Math.max(start, lineStart);

                let move = null;
                const facing = edgeOf(r, opposite);
                const aligned = edgeOf(r, side);
                // Beyond the line: it must really face it, not just touch a corner
                const beyond = forward ? facing >= edge - 2 : facing <= edge + 2;
                if (beyond && Math.abs(facing - edge) <= tolerance && shared > tolerance)
                    move = {side, edge: opposite, offset: facing - edge};
                // Same side, border on the same line, next to it along the line
                else if ((forward ? facing < edge : facing > edge) &&
                    Math.abs(aligned - edge) <= tolerance && shared >= -tolerance)
                    move = {side, edge: side, offset: aligned - edge};
                if (!move)
                    continue;

                found.add(other);
                lineStart = Math.min(lineStart, start);
                lineEnd = Math.max(lineEnd, end);
                grown = true;
                let link = linked.get(other.window);
                if (!link) {
                    link = {window: other.window, rect: other.rect, moves: []};
                    linked.set(other.window, link);
                }
                link.moves.push(move);
            }
        }
    }

    _unlink(window) {
        if (!this._resize)
            return;
        window.disconnectObject(this);
        this._resize.links = this._resize.links.filter(l => l.window !== window);
    }

    // Move the linked border of each window according to the dragged border
    _follow() {
        const resize = this._resize;
        if (!resize)
            return;
        const current = resize.window.get_frame_rect();
        const rect = this._clamp(current, resize.links);
        resize.rect = rect;
        if (!frameRectEquals(rect, current))
            resize.window.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);

        for (const link of resize.links) {
            const r = link.rect;
            const e = {
                left: r.x, right: r.x + r.width, top: r.y, bottom: r.y + r.height,
            };
            // A window moves at most one border per axis, so the other one
            // still has its original position here
            for (const {side, edge, offset} of link.moves) {
                const target = edgeOf(rect, side) + offset;
                switch (edge) {
                case 'left':
                    e.left = Math.min(target, e.right - MIN_SIZE);
                    break;
                case 'right':
                    e.right = Math.max(target, e.left + MIN_SIZE);
                    break;
                case 'top':
                    e.top = Math.min(target, e.bottom - MIN_SIZE);
                    break;
                default:
                    e.bottom = Math.max(target, e.top + MIN_SIZE);
                }
            }
            link.requested = {
                x: e.left, y: e.top, width: e.right - e.left, height: e.bottom - e.top,
            };
            const {x, y, width, height} = link.requested;
            if (!frameRectEquals(link.window.get_frame_rect(), link.requested))
                link.window.move_resize_frame(false, x, y, width, height);
        }
    }

    // The dragged border stops when a linked window reaches the minimum size,
    // instead of going over it
    _clamp(current, links) {
        const e = {
            left: current.x, right: current.x + current.width,
            top: current.y, bottom: current.y + current.height,
        };
        for (const {rect: r, moves} of links) {
            for (const {side, edge, offset} of moves) {
                switch (edge) {
                case 'left': // its right border stays: the line can't go past it
                    e[side] = Math.min(e[side], r.x + r.width - MIN_SIZE - offset);
                    break;
                case 'right':
                    e[side] = Math.max(e[side], r.x + MIN_SIZE - offset);
                    break;
                case 'top':
                    e[side] = Math.min(e[side], r.y + r.height - MIN_SIZE - offset);
                    break;
                default:
                    e[side] = Math.max(e[side], r.y + MIN_SIZE - offset);
                }
            }
        }
        return {x: e.left, y: e.top, width: e.right - e.left, height: e.bottom - e.top};
    }

    _onGrabEnd(window) {
        const resize = this._resize;
        if (!resize || resize.window !== window)
            return;
        // The client applies the last drag size even after the release: keep
        // following it (and stopping it at the limit) for a while
        this._follow();
        resize.settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_TIME_MS, () => {
            resize.settleId = 0;
            this._follow();
            this._zones.updateTarget(window, resize.rect);
            // The neighbor's client may not have applied the size yet
            for (const link of resize.links) {
                if (link.requested)
                    this._zones.updateTarget(link.window, link.requested);
            }
            this._stop();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stop() {
        const resize = this._resize;
        if (!resize)
            return;
        this._resize = null;
        if (resize.settleId)
            GLib.source_remove(resize.settleId);
        resize.window.disconnectObject(this);
        for (const link of resize.links)
            link.window.disconnectObject(this);
    }
}
