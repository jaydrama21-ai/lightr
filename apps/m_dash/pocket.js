'use strict';
/**
 * pocket.js - the handheld-console-style frame for M Dash's "Pocket" style: shell, D-pad, A/B buttons,
 * Select/Start, and a monochrome LCD-green screen with dot-matrix bar gauges. Our own layout, not a
 * copy of any specific device - a generic "retro handheld" shape (D-pad left, screen centre, two round
 * buttons right, two pills below) built from this kit's own drawing primitives.
 */
const { withAlpha, mix } = require('./kit/canvas');

// the four-shade monochrome LCD look (lightest to darkest), same family of greens as the real hardware's
const GREEN = ['#9bbc0f', '#8bac0f', '#306230', '#0f380f'];

function shell(cv, t, W, H) {
    const shellBg = '#d7d6c6', shellEdge = '#b9b8a6', bezel = '#38392f';
    cv.roundRect(0, 0, W, H, 28, shellBg);
    cv.strokeRoundRect(2, 2, W - 4, H - 4, 26, 2, shellEdge);
    return { shellBg, shellEdge, bezel };
}

/** D-pad: a plus made of two rectangles, with a small centre pip. */
function dpad(cv, cx, cy, arm, c) {
    cv.roundRect(cx - arm * 0.32, cy - arm, arm * 0.64, arm * 2, 6, c);
    cv.roundRect(cx - arm, cy - arm * 0.32, arm * 2, arm * 0.64, 6, c);
    cv.circle(cx, cy, arm * 0.22, withAlpha('#000000', 0.25));
}

/** A round console button (A/B-style) with its label underneath. */
function roundButton(cv, cx, cy, r, color, label, labelColor) {
    cv.circle(cx, cy + r * 0.12, r, withAlpha('#000000', 0.25));
    cv.circle(cx, cy, r, color);
    cv.circle(cx, cy - r * 0.18, r * 0.62, withAlpha('#ffffff', 0.18));
    if (label) cv.text(label, cx, cy + r + 30, 20, labelColor || '#5a5a52', { align: 'center', font: 'bold' });
}

/** A Select/Start-style pill with its label above. */
function pill(cv, x, y, w, h, color, label) {
    cv.roundRect(x, y, w, h, h / 2, color);
    cv.text(label, x + w / 2, y - 12, 16, '#5a5a52', { align: 'center', font: 'bold', spacing: 1 });
}

/**
 * Draws the whole console frame and returns the LCD screen's inner rect ({x, y, w, h}) to draw into.
 * cv: a canvas/recorder. W, H: the full canvas size.
 */
function frame(cv, W, H) {
    const col = shell(cv, null, W, H);
    const bz = { x: 236, y: 28, w: 1000, h: H - 56 };
    cv.roundRect(bz.x, bz.y, bz.w, bz.h, 16, col.bezel);
    const scr = { x: bz.x + 28, y: bz.y + 28, w: bz.w - 56, h: bz.h - 74 };
    cv.roundRect(scr.x - 6, scr.y - 6, scr.w + 12, scr.h + 12, 6, '#1b1c16');
    cv.roundRect(scr.x, scr.y, scr.w, scr.h, 2, GREEN[0]);

    // power LED + label, top-left of the bezel
    cv.circle(bz.x + 26, bz.y + 14, 5, '#e0423a');
    cv.text('POWER', bz.x + 42, bz.y + 19, 14, withAlpha('#e7e6da', 0.8), { font: 'bold', spacing: 1.5 });
    // our own wordmark, bottom-left of the bezel (not any existing product's name)
    cv.text('M DASH POCKET', bz.x + 26, bz.y + bz.h - 14, 16, withAlpha('#e7e6da', 0.75), { font: 'bold', spacing: 2 });

    // D-pad, left of the bezel
    dpad(cv, 120, H / 2, 54, '#3a3b33');

    // Select / Start, centred under the screen
    pill(cv, scr.x + scr.w / 2 - 150, bz.y + bz.h - 40, 110, 22, '#716f5e', 'SELECT');
    pill(cv, scr.x + scr.w / 2 + 40, bz.y + bz.h - 40, 110, 22, '#716f5e', 'START');

    // A / B, right of the bezel
    roundButton(cv, 1440, H / 2 - 54, 44, '#c23a6b', 'A');
    roundButton(cv, 1370, H / 2 + 60, 44, '#c23a6b', 'B');

    return scr;
}

/** A dot-matrix bar (like the real hardware's segmented meters): `lit` of `segments` filled. */
function bar(cv, x, y, w, h, frac, segments) {
    segments = segments || 16;
    const gap = 3, segW = (w - gap * (segments - 1)) / segments, lit = Math.round(Math.max(0, Math.min(1, frac)) * segments);
    for (let i = 0; i < segments; i++) cv.fillRect(x + i * (segW + gap), y, segW, h, i < lit ? GREEN[3] : withAlpha(GREEN[3], 0.25));
}

module.exports = { GREEN, frame, bar };
