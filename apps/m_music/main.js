'use strict';
/**
 * M Music - full-screen now playing. Clean-room build: no code or art from any other project, written
 * against BMW's own SOME/IP interfaces (see nowplaying.js) the same way several other community apps
 * for this head unit independently do (MIT-licensed references credited there; none of this is derived
 * from them).
 *
 * v0.1 scope (agreed before building): track / artist / album + a position bar, a generated art tile
 * (not the real album art yet - this kit has no jpeg decoder; nowplaying.js finds and reports the real
 * cover file's path so a decoder can be wired in next without redoing the discovery), and a stylised
 * backdrop that reacts to track changes and playback position - never real audio: the head unit doesn't
 * expose raw sound to a third-party app, only metadata and position.
 *
 * Probe page: every SOME/IP interface/instance this app subscribed to, live - the same kind of page
 * that made the g05 output work (#identifyOff) worth keeping here, since nobody has published which of
 * these four interfaces actually carries a track on a G20 ID7.
 */
const mgu = require('./kit/mgu');
const { withAlpha, mix } = require('./kit/canvas');
const G = require('./kit/gauges');
const { t: translate } = require('./kit/i18n');
const { NowPlaying } = require('./nowplaying');
const Demo = require('./demo');

const W = 1600, H = 520;
const IFACES = [
    'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',
    'de.bmw.infotainment.entertainment.dynamicmediaplayer.DynamicMediaPlayer',
    'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState',
    'de.bmw.infotainment.a4a.carplay.CarPlayManager',
];

/** A short, stable hash of a string (art tile colour + monogram pick). */
function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }

/** hue (0-360), saturation / lightness (0-1) -> '#rrggbb' (this canvas kit's colours are hex only). */
function hsl(hDeg, s, l) {
    const h = ((hDeg % 360) + 360) % 360 / 360;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const hue2rgb = (t) => { if (t < 0) t += 1; if (t > 1) t -= 1; if (t < 1 / 6) return p + (q - p) * 6 * t; if (t < 1 / 2) return q; if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6; return p; };
    const toHex = (v) => Math.round(v * 255).toString(16).padStart(2, '0');
    return '#' + toHex(hue2rgb(h + 1 / 3)) + toHex(hue2rgb(h)) + toHex(hue2rgb(h - 1 / 3));
}

/** str, truncated with an ellipsis so it fits maxW at this size (no clipping in this canvas kit). */
function fitText(cv, str, size, maxW, opts) {
    if (!str) return '';
    if (cv.textWidth(str, size, opts) <= maxW) return str;
    let lo = 0, hi = str.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cv.textWidth(str.slice(0, mid) + '…', size, opts) <= maxW) lo = mid; else hi = mid - 1;
    }
    return lo > 0 ? str.slice(0, lo) + '…' : '';
}

/** A play triangle or pause bars, drawn (not text: the baked-in font has no ▶/❚❚ glyphs - unknown codepoints fall back to '?'). cx, cy centred, r = half-height. */
function playGlyph(cv, cx, cy, r, playing, c) {
    if (playing) cv.fill([[cx - r * 0.7, cy - r], [cx - r * 0.7, cy + r], [cx + r, cy]], c);
    else { cv.fillRect(cx - r, cy - r, r * 0.6, r * 2, c); cv.fillRect(cx + r * 0.3, cy - r, r * 0.6, r * 2, c); }
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const np = new NowPlaying(ctx, IFACES);
        await np.start();
        const demo = new Demo();

        let page = 0;
        let last = null;             // last track(), to notice a change
        let changedAt = 0;           // ms: for the track-change pulse

        function current() {
            const mode = settings.get('demo');
            const real = np.track();
            const useDemo = mode === 'on' || (mode !== 'off' && !real);
            const tr = useDemo ? demo.track() : real;
            if (tr && (!last || last.title !== tr.title || last.artist !== tr.artist)) changedAt = Date.now();
            last = tr;
            return tr;
        }

        /** The live position in ms, extrapolated since the car last told us (it only pushes now and then). */
        function liveMs(tr) {
            if (!tr || tr.position === null || tr.position === undefined) return null;
            const extra = tr.playing ? Date.now() - (tr.positionAt || Date.now()) : 0;
            return Math.max(0, Math.min(tr.duration || Infinity, tr.position + extra));
        }

        function timeText(ms) {
            if (ms === null || ms === undefined || !isFinite(ms)) return '--:--';
            const s = Math.floor(ms / 1000);
            return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        }

        /** A generated art tile (real album art needs a jpeg decoder this kit doesn't have yet - see nowplaying.js). */
        function artTile(cv, t, x, y, size, tr) {
            const key = (tr.title || '') + '|' + (tr.artist || ''), h = hash(key);
            const hue = h % 360, c1 = hsl(hue, 0.62, 0.42), c2 = hsl(hue + 48, 0.62, 0.22);
            cv.roundRect(x, y, size, size, 24, mix(t.panelTop, t.bg, 0.3));
            cv.gradientRect(x + 6, y + 6, size - 12, size - 12, [[0, c1], [1, c2]]);
            const letter = ((tr.title || tr.artist || '?').trim()[0] || '?').toUpperCase();
            cv.text(letter, x + size / 2, y + size / 2 + size * 0.17, size * 0.46, withAlpha('#ffffff', 0.85), { align: 'center', font: 'bold' });
            cv.strokeRoundRect(x, y, size, size, 24, 2, withAlpha(t.tick, 0.5));
            if (!tr.coverFile) cv.text('NO ART DECODER YET', x + size / 2, y + size - 20, 16, withAlpha('#ffffff', 0.55), { align: 'center', font: 'bold', spacing: 1 });
        }

        /** Decorative backdrop: reacts to the track changing and to playback position, never to real audio. */
        function backdrop(cv, t, tr, nowMs) {
            if (settings.get('backdrop') === 'still' || !tr) return;
            const pulse = Math.max(0, 1 - (Date.now() - changedAt) / 900);                 // a short "pop" on track change
            const breathe = tr.playing ? 0.5 + 0.5 * Math.sin(nowMs / 1400) : 0;           // a slow idle breathing while playing
            const bars = 28, cx = W - 230, cy = H / 2;
            for (let i = 0; i < bars; i++) {
                const a = (i / bars) * 360, rad = Math.PI * a / 180;
                const amp = 40 + 90 * breathe * (0.4 + 0.6 * Math.abs(Math.sin(nowMs / 500 + i))) + 140 * pulse;
                const r0 = 70, r1 = r0 + amp;
                cv.line(cx + Math.cos(rad) * r0, cy + Math.sin(rad) * r0, cx + Math.cos(rad) * r1, cy + Math.sin(rad) * r1, 4, withAlpha(t.accent, 0.10 + 0.10 * breathe));
            }
        }

        function drawNow(cv, t) {
            const tr = current(), nowMs = Date.now();
            backdrop(cv, t, tr, nowMs);
            if (!tr) {
                cv.text(translate('NOTHING PLAYING'), W / 2, H / 2, 32, t.dim, { align: 'center', font: 'bold', spacing: 1.5 });
                cv.text('CarPlay, Bluetooth or USB audio shows here once the car sends it', W / 2, H / 2 + 44, 20, t.dim, { align: 'center' });
                return;
            }
            const artX = 56, artY = (H - 408) / 2, artSize = 408;
            artTile(cv, t, artX, artY, artSize, tr);
            const tx = artX + artSize + 56, tw = W - tx - 56;
            let y = 118;
            cv.text(fitText(cv, tr.title, 46, tw, { font: 'bold' }), tx, y, 46, t.text, { font: 'bold' }); y += 54;
            cv.text(fitText(cv, tr.artist || '-', 28, tw), tx, y, 28, t.dim); y += 38;
            if (tr.album) { cv.text(fitText(cv, tr.album, 22, tw), tx, y, 22, t.dim); y += 32; }
            y += 24;
            const pos = liveMs(tr), dur = tr.duration;
            const frac = dur && pos !== null ? Math.max(0, Math.min(1, pos / dur)) : 0;
            cv.roundRect(tx, y, tw, 10, 5, withAlpha(t.tick, 0.4));
            if (dur) cv.roundRect(tx, y, Math.max(10, tw * frac), 10, 5, t.accent);
            y += 30;
            cv.text(timeText(pos), tx, y, 20, t.dim, { font: 'num' });
            cv.text(dur ? timeText(dur) : '', tx + tw, y, 20, t.dim, { align: 'right', font: 'num' });
            playGlyph(cv, tx + 13, y + 44, 13, tr.playing, t.accent);
            cv.text((tr.from || '').split('/')[0], tx + 44, y + 54, 18, withAlpha(t.dim, 0.7), { font: 'bold', spacing: 1 });
        }

        function drawProbe(cv, t) {
            G.panel(cv, t, 24, 44, 1552, 468, 'Probe - what this app sees on the car');
            const rows = np.probe().map((r) => [r.iface.split('.').pop() + ' / ' + r.instance, r.available ? 'yes' : 'no', String(r.fields), r.error || '']);
            const cols = [{ label: 'Interface / instance', w: 520 }, { label: 'Available', w: 160 }, { label: 'Fields', w: 120, align: 'right' }, { label: 'Error', w: 704 }];
            G.table(cv, t, 48, 110, 1504, cols, rows, { rowH: 34, size: 20, empty: 'Not started yet' });
            const tr = last;
            cv.text('Current pick: ' + (tr ? tr.from + '  "' + tr.title + '"' + (tr.coverFile ? '  (cover: ' + tr.coverFile + ')' : '  (no cover file found)') : 'none'),
                48, 430 + G.toMargin(0, 0), 20, t.dim);
        }

        function header(cv, t) { G.frame(cv, t, ['Now Playing', 'Probe'], page, []); }

        async function render() {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            (page === 0 ? drawNow : drawProbe)(cv, t);
            header(cv, t);
            await ui.image('MAIN_GFX', cv);
        }

        const flip = () => { page = 1 - page; return render(); };
        ui.onClick('BTN_PAGE', flip);
        ctx.onTab((i) => i !== page && flip());
        ctx.loop('MAIN', 20, render);
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});
