'use strict';
/**
 * pet.js - "Boost": an original pixel companion for M Dash's Pocket style. Not based on any existing
 * character or franchise - a hand-authored sprite grid of our own (round body, two small turbo-fin
 * ears, a chest chevron), not traced or adapted from anything else. Two frames (eyes open / closed)
 * plus a vertical bounce whose speed follows engine revs, and a "sleeping" state (eyes closed, slow
 * bounce, a couple of drawn "z"s) when the engine isn't running.
 *
 *   const pet = new Pet();
 *   pet.draw(cv, x, y, cell, { shades: [light, mid, dark, darkest], rpm, awake, nowMs })
 *   x, y: top-left in canvas pixels. cell: pixel size of one sprite cell (the sprite is GRID_W/H cells).
 */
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

class Pet {
    constructor() {
        this.nextBlink = Date.now() + BLINK_MIN_MS + Math.random() * (BLINK_MAX_MS - BLINK_MIN_MS);
        this.blinkUntil = 0;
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
        const grid = closed ? CLOSED : OPEN;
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
