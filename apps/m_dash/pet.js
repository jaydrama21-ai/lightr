'use strict';
/**
 * pet.js - the pixel companion for M Dash's Pocket style.
 *
 * The built-in default, "Boost", is original - a hand-authored sprite grid of our own (round body,
 * two small turbo-fin ears, a chest chevron), not traced or adapted from any existing character or
 * franchise. We don't draw anyone else's characters here, reworked or not - but the companion can be
 * swapped for art the owner supplies themselves: drop a `pet_custom.json` file (see SCHEMA below) into
 * this app's data directory (ctx.dataDir, i.e. <installed app>/data/pet_custom.json) and it's used
 * instead of Boost from the next app start. Use tools/sprite_editor.html (in this repo) to draw one -
 * it exports exactly this format. What goes in that file, whose, and whether they have the rights to
 * it is the owner's call, not something this app inspects or restricts.
 *
 * Either sprite gets the same behaviour: two frames (eyes/face open vs. closed), an idle blink, a
 * vertical bounce whose speed follows engine revs, and a "sleeping" state (closed frame, slow bounce,
 * a couple of drawn "z"s) when the engine isn't running.
 *
 *   const custom = Pet.loadCustom(ctx.dataDir, ctx.log);   // null if no/invalid pet_custom.json
 *   const pet = new Pet(custom);
 *   pet.draw(cv, x, y, cell, { shades: [light, mid, dark, darkest], rpm, awake, nowMs })
 *   x, y: top-left in canvas pixels. cell: pixel size of one sprite cell (the sprite is GRID_W/H cells).
 *
 * SCHEMA for pet_custom.json:
 *   {
 *     "name": "whatever you want to call it",
 *     "open":   [ <GRID_H strings, each GRID_W characters, '.'/'1'/'2'/'3'> ],
 *     "closed": [ <same shape - the blink/sleep frame> ]
 *   }
 * '.' is transparent (screen shows through); '1'/'2'/'3' index the light/mid/dark shade passed to
 * draw() (the fourth, 'darkest', isn't used by the grid itself - it's reserved for callers). Rows/
 * cols beyond GRID_H/GRID_W are ignored; a short row is padded with '.'.
 */
const fs = require('fs');
const path = require('path');
const GRID_W = 13, GRID_H = 15;
// '.' = background (not drawn - the screen shows through). '1'/'2'/'3' index into the 4-shade palette passed in.
const OPEN = [
    '.............',
    '..3.......3..',
    '..33.....33..',
    '...33...33...',
    '.....333.....',
    '...3222223...',
    '..322222223..',
    '..213222132..',
    '..233222332..',
    '..222222222..',
    '..222323222..',
    '..322232223..',
    '....32123....',
    '.....1.1.....',
    '.............',
];
const CLOSED = [
    '.............',
    '..3.......3..',
    '..33.....33..',
    '...33...33...',
    '.....333.....',
    '...3222223...',
    '..322222223..',
    '..233333332..',
    '..222222222..',
    '..222222222..',
    '..222323222..',
    '..322232223..',
    '....32123....',
    '.....1.1.....',
    '.............',
];
const BLINK_MIN_MS = 2200, BLINK_MAX_MS = 4800, BLINK_HOLD_MS = 140;
const VALID_CELL = /^[.123]*$/;

function normalizeGrid(rows, label) {
    if (!Array.isArray(rows)) throw new Error(label + ' is not an array');
    const out = [];
    for (let gy = 0; gy < GRID_H; gy++) {
        let row = typeof rows[gy] === 'string' ? rows[gy] : '';
        if (!VALID_CELL.test(row)) throw new Error(label + '[' + gy + '] has characters other than . 1 2 3');
        if (row.length > GRID_W) row = row.slice(0, GRID_W);
        while (row.length < GRID_W) row += '.';
        out.push(row);
    }
    return out;
}

class Pet {
    /** custom: { name, open, closed } as loaded by Pet.loadCustom(), or omit/null for the built-in "Boost". */
    constructor(custom) {
        this.name = (custom && custom.name) || 'Boost';
        this.open = (custom && custom.open) || OPEN;
        this.closed = (custom && custom.closed) || CLOSED;
        this.nextBlink = Date.now() + BLINK_MIN_MS + Math.random() * (BLINK_MAX_MS - BLINK_MIN_MS);
        this.blinkUntil = 0;
    }

    /**
     * Reads <dataDir>/pet_custom.json if present. Returns { name, open, closed } (each grid
     * normalized to GRID_W x GRID_H) on success, or null if the file is missing or invalid -
     * callers fall back to the built-in sprite either way, so a bad file never breaks the app.
     */
    static loadCustom(dataDir, log) {
        if (!dataDir) return null;
        const file = path.join(dataDir, 'pet_custom.json');
        let raw;
        try { raw = fs.readFileSync(file, 'utf8'); }
        catch (e) { return null; } // no custom file - use Boost
        try {
            const spec = JSON.parse(raw);
            const open = normalizeGrid(spec.open, 'open');
            const closed = normalizeGrid(spec.closed, 'closed');
            return { name: typeof spec.name === 'string' && spec.name ? spec.name : 'Custom', open, closed };
        } catch (e) {
            if (log) log.warn('pet_custom.json: ' + e.message + ' - using the default sprite');
            return null;
        }
    }

    /** opts.shades: [light, mid, dark, darkest] (indices 1,2,3 of the grid; 0/'.' is never drawn). */
    draw(cv, x, y, cell, opts) {
        opts = opts || {};
        const shades = opts.shades || ['#8bac0f', '#306230', '#0f380f', '#0f380f'];
        const nowMs = opts.nowMs || Date.now();
        const awake = opts.awake !== false;
        let closed = !awake;
        if (awake) {
            if (nowMs > this.nextBlink) { this.blinkUntil = nowMs + BLINK_HOLD_MS; this.nextBlink = nowMs + BLINK_MIN_MS + Math.random() * (BLINK_MAX_MS - BLINK_MIN_MS); }
            closed = nowMs < this.blinkUntil;
        }
        // bounce: a slow idle breathe when parked, a quicker bob that speeds up with revs while driving
        const rpm = opts.rpm || 0;
        const freq = awake ? 1.1 + Math.min(2.2, rpm / 2600) : 0.45;
        const amp = awake ? 0.22 : 0.12;
        const bob = Math.round(Math.sin(nowMs / 1000 * freq) * amp * cell);
        const grid = closed ? this.closed : this.open;
        for (let gy = 0; gy < GRID_H; gy++) {
            const row = grid[gy];
            for (let gx = 0; gx < GRID_W; gx++) {
                const c = row[gx];
                if (c === '.') continue;
                cv.fillRect(x + gx * cell, y + bob + gy * cell, cell, cell, shades[Number(c) - 1]);
            }
        }
        if (!awake) {
            // a couple of small "z"s, drawn as text (not part of the sprite grid) above the sleeping companion
            cv.text('z', x + GRID_W * cell + 2, y + bob + 10, cell * 1.6, shades[2], { font: 'bold' });
            cv.text('z', x + GRID_W * cell + cell * 1.6, y + bob - cell * 0.6, cell * 1.1, shades[2], { font: 'bold' });
        }
    }
}

module.exports = { Pet, GRID_W, GRID_H };
