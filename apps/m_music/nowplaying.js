'use strict';
/**
 * nowplaying.js - works out what the head unit is playing (CarPlay, Bluetooth, USB, the car's own
 * apps) from its own SOME/IP interfaces, since BMW has never published which interface and field
 * carry it on a given car/HMI. Four interfaces are declared "*" in app.json (every instance, every
 * field - the installer's own generator does this the same way BMW's own apps are built), and this
 * module subscribes to all of them, keeps the latest value of every field it sees, and works the
 * current track out of whichever ones look right. Read-only: it only subscribes and reads.
 *
 * Two media sources are read, and the one actually playing wins:
 *   - MediaPlayer / DynamicMediaPlayer: one instance per source (USB, Bluetooth, CarPlay...), each
 *     with currentItemMetadata (a list of {type/key, value} pairs: TITLE, ARTIST, ALBUM...),
 *     currentItemTime ({elapsed, total}) and playerState (.*_PLAY / _PAUSE / _STOP).
 *   - HmiMediaState: what the car's own now-playing card shows (mainMenuMetadata: three text lines,
 *     title/artist/album) and trackProgress (elapsed/total) - the fallback for a source (a video app,
 *     the radio) that doesn't answer on the MediaPlayer interfaces the way a song does.
 *
 * Cover art: BMW's own media service writes the current source's artwork as a jpeg into a small
 * ramdisk folder (COVER_DIR). This module finds the newest one and reports its path - it does not
 * decode it (this kit has no jpeg decoder yet; see the Probe page's "cover file" row and main.js).
 *
 *   const np = new NowPlaying(ctx, IFACES);
 *   await np.start();
 *   np.track()   // { title, artist, album, duration, position, positionAt, playing, coverFile, from } or null
 *   np.probe()   // [{ iface, instance, available, fields, error }], for a diagnostics page
 *   np.stop()
 *
 * Node 8: no optional chaining, no nullish coalescing, no object spread, no optional catch binding.
 */
const fs = require('fs');

const COVER_DIR = '/tmp/mediaramdisk_hu/covers/';
const COVER_SCAN_MS = 2000;

function shortName(iface) { return iface.split('.').pop(); }

/** Every instance name a generated interface config lists (array or object), '1' if it names none. */
function instancesOf(cfg) {
    const ins = cfg && cfg.instances;
    let list = [];
    if (Array.isArray(ins)) list = ins.map((x) => (x && typeof x === 'object' ? (x.name || x.instance || x.id) : x));
    else if (ins && typeof ins === 'object') list = Object.keys(ins);
    else if (typeof ins === 'string' && ins !== '*') list = [ins];
    list = list.filter((x) => x !== undefined && x !== null && x !== '*').map(String);
    return list.length ? list : ['1'];
}

/** Every field name a generated interface config lists (fields or attributes, array or object). */
function fieldsOf(cfg) {
    const f = (cfg && (cfg.fields || cfg.attributes)) || {};
    const list = Array.isArray(f) ? f.map((x) => (x && x.name) || x) : Object.keys(f);
    return list.filter((x) => typeof x === 'string');
}

/**
 * A metadata value as BMW's players send it into one flat object: a list of {type/key/name, value}
 * (value itself sometimes a typed wrapper, {stringValue: 'x'}), turned into {TITLE: 'x', ARTIST: 'y', ...}.
 * Anything else comes back unchanged.
 */
function flatten(v) {
    if (!v || typeof v !== 'object') return v;
    const unwrap = (x) => {
        if (!x || typeof x !== 'object') return x;
        const ks = Object.keys(x).filter((k) => /value$/i.test(k) && x[k] !== null && x[k] !== undefined && x[k] !== '');
        return ks.length ? x[ks[0]] : x;
    };
    if (Array.isArray(v)) {
        const key = (x) => x && typeof x === 'object' && (x.type || x.key || x.name || x.attribute);
        if (v.length && v.every((x) => typeof key(x) === 'string')) {
            const o = {};
            v.forEach((x) => { const k = key(x); if (o[k] === undefined) o[k] = unwrap(x.value); });
            return o;
        }
        return v;
    }
    return v;
}

/** The field's text for a line of a string (never a URL, a long blob, or "Unknown ..."). */
function textField(m, re) {
    if (!m || typeof m !== 'object') return '';
    const k = Object.keys(m).filter((x) => re.test(x))[0];
    const v = k !== undefined ? m[k] : undefined;
    if (typeof v !== 'string') return '';
    const s = v.trim();
    return s && s.length < 200 && !/^unknown( (artist|album|title))?$/i.test(s) ? s : '';
}

class NowPlaying {
    constructor(ctx, ifaces) {
        this.ctx = ctx;
        this.ifaces = ifaces;
        this.store = new Map();     // "Iface/instance.field" -> { value, at }
        this.probes = [];
        this.timer = null;
        this.cover = { file: null, mtime: 0, scanAt: 0 };
    }

    async start() {
        const signals = this.ctx.signals, log = this.ctx.log;
        for (const iface of this.ifaces) {
            let cfg = null, err = null;
            try { cfg = signals.loadConfig(iface); } catch (e) { err = String(e.message || e); }
            if (!cfg) { this.probes.push({ iface, instance: '-', available: false, fields: 0, error: err || 'no config' }); continue; }
            const fields = fieldsOf(cfg), insts = instancesOf(cfg);
            if (!fields.length) continue;
            for (const inst of insts) {
                const row = { iface, instance: inst, available: false, fields: fields.length, error: '' };
                this.probes.push(row);
                const handlers = {};
                fields.forEach((f) => {
                    handlers[f] = (v) => { this.store.set(shortName(iface) + '/' + inst + '.' + f, { value: v, at: Date.now() }); };
                });
                try {
                    const sub = await signals.watch(iface, inst, handlers, log, { pollMs: 20000 });
                    row.sub = sub;
                    row.error = sub && sub.error ? sub.error : '';
                } catch (e) { row.error = String(e.message || e); }
            }
        }
        this.timer = setInterval(() => { this.probes.forEach((r) => { if (r.sub) r.available = !!r.sub.available; }); }, 1000);
        if (this.timer.unref) this.timer.unref();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.probes.forEach((r) => { if (r.sub && r.sub.shutdown) r.sub.shutdown(); });
    }

    /** { iface, instance, available, fields, error }, for a diagnostics page. */
    probe() { return this.probes; }

    /** The current candidate from a MediaPlayer-style group ("Iface/instance"), or null. */
    _fromPlayer(group) {
        const meta = this.store.get(group + '.currentItemMetadata');
        const time = this.store.get(group + '.currentItemTime');
        const state = this.store.get(group + '.playerState');
        const speed = this.store.get(group + '.playbackSpeed');
        const m = meta && flatten(meta.value);
        const title = textField(m, /^title$/i);
        if (!title) return null;
        const t = time && time.value && typeof time.value === 'object' ? time.value : null;
        const playing = !!(state && /PLAY$/.test(String(state.value))) && !(speed && Number(speed.value) === 0);
        return {
            title, artist: textField(m, /^artist$/i), album: textField(m, /^album$/i),
            duration: t && t.total > 0 ? Number(t.total) * (t.total < 36000 ? 1000 : 1) : null,
            position: t && t.elapsed >= 0 ? Number(t.elapsed) * (t.elapsed < 36000 && t.total < 36000 ? 1000 : 1) : null,
            positionAt: Math.max(meta ? meta.at : 0, time ? time.at : 0), playing,
            score: 2 + (playing ? 20 : 0) + (/carplay|apple|iap|projected/i.test(group) ? 2 : /bluetooth|bt|a2dp/i.test(group) ? 1 : 0),
            from: group,
        };
    }

    /** The fallback candidate from HmiMediaState (what the car's own now-playing card shows). */
    _fromHmi() {
        let menu = null, prog = null;
        this.store.forEach((e, key) => { if (/HmiMediaState\//.test(key)) { if (/\.mainMenuMetadata$/.test(key)) menu = e; else if (/\.trackProgress$/.test(key)) prog = e; } });
        const v = menu && menu.value;
        const title = textField(v, /^firstLineText$/i);
        if (!title) return null;
        const g = prog && prog.value, has = g && typeof g === 'object' && g.hasProgress !== false && Number(g.total) > 0;
        return {
            title, artist: textField(v, /^secondLineText$/i), album: textField(v, /^thirdLineText$/i),
            duration: has ? Number(g.total) * 1000 : null, position: has && g.elapsed >= 0 ? Number(g.elapsed) * 1000 : null,
            positionAt: prog ? prog.at : menu.at, playing: false,    // HmiMediaState doesn't say transport state; see main.js
            score: 1, from: 'HmiMediaState',
        };
    }

    /** The newest cover jpeg BMW's media service has written, re-scanned every COVER_SCAN_MS. */
    _coverFile() {
        const now = Date.now();
        if (now - this.cover.scanAt < COVER_SCAN_MS) return this.cover.file;
        this.cover.scanAt = now;
        try {
            fs.readdirSync(COVER_DIR).filter((n) => /\.jpe?g$/i.test(n)).forEach((n) => {
                const mt = fs.statSync(COVER_DIR + n).mtime.getTime();
                if (mt > this.cover.mtime) { this.cover.mtime = mt; this.cover.file = COVER_DIR + n; }
            });
        } catch (e) { /* no folder on this car / nothing played yet */ }
        return this.cover.file;
    }

    /** The best current track, or null when nothing in the store looks like one yet. */
    track() {
        const groups = new Set();
        this.store.forEach((e, key) => { groups.add(key.slice(0, key.lastIndexOf('.'))); });
        let best = null;
        groups.forEach((g) => {
            if (/HmiMediaState\//.test(g)) return;
            const c = this._fromPlayer(g);
            if (c && (!best || c.score > best.score)) best = c;
        });
        if (!best || !best.playing) {
            const h = this._fromHmi();
            if (h && (!best || h.title !== best.title)) best = h;
        }
        if (!best) return null;
        best.coverFile = this._coverFile();
        return best;
    }
}

module.exports = { NowPlaying, flatten, textField };
