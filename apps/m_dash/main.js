'use strict';
/**
 * M Dash - a themed home page: model badge, quick-glance tiles, a rough warm-up readout.
 *
 * Scope agreed before building: a standalone app you open from the app list, not a replacement for
 * the car's own home screen/launcher. This platform (see kit/platform/permissions.json; nothing in
 * this project or in BMW's own documented interfaces gives a third-party app a way to set what shows
 * at boot, or to switch the HMI to another app) has no "favourites that launch an app" the way a real
 * home screen does, so "favourites" here are live data tiles the user turns on/off in settings, not
 * shortcuts to other apps.
 *
 * The warm-up tile is a rough coolant/oil readout, not the Warm-Up app's calibrated time-to-ready
 * model (cold rev limits, turbo cool-down, a cold-start counter) - that stays its own dedicated app.
 */
const mgu = require('./kit/mgu');
const { withAlpha, mix } = require('./kit/canvas');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { Pet } = require('./pet');
const Pocket = require('./pocket');

const W = 1600, H = 520;
const MPH = 1.609344;
const MODELS = { m340i: 'M340i', m3: 'M3', m4: 'M4', m5: 'M5', '230i': '230i', m: 'M' };

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const car = new Car(ctx, ['rpm', 'speed', 'temps', 'gear']);
        // Custom sprite support: drop <app data dir>/pet_custom.json (see pet.js's header for the
        // format, and tools/sprite_editor.html to draw one) to swap out the built-in "Boost" companion
        // for art you supply yourself - we never ship any existing character's likeness by default.
        const customPet = Pet.loadCustom(ctx.dataDir, log);
        const pet = new Pet(customPet);
        if (customPet) log.info('pet: using custom sprite "' + customPet.name + '"');

        const mph = () => settings.get('speedUnit') === 'mph';
        const fTemp = () => settings.get('tempUnit') === 'f';
        const V = (kmh) => (mph() ? kmh / MPH : kmh);
        const T = (c) => (fTemp() ? c * 9 / 5 + 32 : c);

        /** The M-stripe wordmark badge: our own layout and type, not BMW's roundel or any model's own logo art. */
        function badge(cv, t, cx, cy) {
            const stripes = t.stripes && t.stripes.length ? t.stripes : [t.accent];
            const w = 86, h = 10, gap = 6, x0 = cx - (w * stripes.length + gap * (stripes.length - 1)) / 2;
            stripes.forEach((c, i) => { cv.roundRect(x0 + i * (w + gap), cy - h / 2, w, h, h / 2, c); });
            const label = MODELS[settings.get('model')] || 'M';
            cv.text(label, cx, cy + 92, 72, t.text, { align: 'center', font: 'bold', spacing: 2 });
            cv.text('DRIVE WELL', cx, cy + 130, 18, t.dim, { align: 'center', font: 'bold', spacing: 4 });
        }

        function tile(cv, t, x, y, w, h, label, value, unit, color) {
            cv.roundRect(x, y, w, h, 18, mix(t.panelTop, t.bg, 0.25));
            cv.strokeRoundRect(x, y, w, h, 18, 1, withAlpha(t.tick, 0.5));
            cv.text(label, x + 24, y + 36, 18, t.dim, { font: 'bold', spacing: 1.5 });
            const vw = cv.text(value, x + 24, y + h - 26, 52, color || t.text, { font: 'num' });
            if (unit) cv.text(unit, x + 24 + vw + 10, y + h - 26, 22, t.dim);
        }

        function warmupTile(cv, t, x, y, w, h) {
            const d = car.data(), warmAt = settings.get('warmAt'), cold = 20;
            cv.roundRect(x, y, w, h, 18, mix(t.panelTop, t.bg, 0.25));
            cv.strokeRoundRect(x, y, w, h, 18, 1, withAlpha(t.tick, 0.5));
            cv.text('WARM-UP', x + 24, y + 36, 18, t.dim, { font: 'bold', spacing: 1.5 });
            [['Coolant', d.coolant, t.cold], ['Oil', d.oil, t.oil]].forEach((row, i) => {
                const [name, v, col] = row, ry = y + 58 + i * 46, has = G.isNum(v);
                const frac = has ? Math.max(0, Math.min(1, (v - cold) / (warmAt - cold))) : 0;
                cv.text(name, x + 24, ry, 20, t.dim);
                cv.text(has ? T(v).toFixed(0) + (fTemp() ? '°F' : '°C') : '--', x + w - 24, ry, 20, has && v >= warmAt ? col : t.dim, { align: 'right', font: 'bold' });
                cv.roundRect(x + 24, ry + 10, w - 48, 8, 4, withAlpha(t.tick, 0.4));
                if (has) cv.roundRect(x + 24, ry + 10, Math.max(8, (w - 48) * frac), 8, 4, v >= warmAt ? col : withAlpha(col, 0.6));
            });
            cv.text('see Warm-Up for rev limits & cold-start count', x + 24, y + h - 14, 15, withAlpha(t.dim, 0.7));
        }

        /** The "Pocket" style: a handheld-console frame around a monochrome LCD screen with dot-matrix
         *  gauges and the "Boost" companion (apps/m_dash/pet.js - an original design, not any existing
         *  character). */
        function drawPocket(nowMs) {
            const cv = ctx.canvas(W, H).clear('#d7d6c6');
            const scr = Pocket.frame(cv, W, H);
            const G1 = Pocket.GREEN[1], G2 = Pocket.GREEN[2], G3 = Pocket.GREEN[3];
            const d = car.data(), pad = 20, colW = Math.round(scr.w * 0.5);

            const rows = [
                ['RPM', G.isNum(d.rpm) ? d.rpm / 7000 : 0, G.isNum(d.rpm) ? String(Math.round(d.rpm)) : '--', ''],
                ['OIL', G.isNum(d.oil) ? (d.oil - 20) / 100 : 0, G.isNum(d.oil) ? String(Math.round(T(d.oil))) : '--', fTemp() ? 'F' : 'C'],
                ['H2O', G.isNum(d.coolant) ? (d.coolant - 20) / 100 : 0, G.isNum(d.coolant) ? String(Math.round(T(d.coolant))) : '--', fTemp() ? 'F' : 'C'],
            ];
            const barH = 22, rowH = (scr.h - pad * 2 - barH) / (rows.length - 1 || 1);
            rows.forEach((r, i) => {
                const ry = scr.y + pad + i * rowH, barX = scr.x + pad + 78, barW = colW - pad * 2 - 78 - 86;
                cv.text(r[0], scr.x + pad, ry + barH - 5, 20, G3, { font: 'bold', spacing: 1 });
                Pocket.bar(cv, barX, ry, barW, barH, r[1], 14);
                cv.text(r[2] + r[3], scr.x + colW - pad, ry + barH - 5, 20, G3, { align: 'right', font: 'num' });
            });

            const rx = scr.x + colW + pad;
            const speedW = cv.text(G.fmt(V(d.speed), 0), rx, scr.y + 70, 72, G3, { font: 'num' });
            cv.text(mph() ? 'MPH' : 'KM/H', rx, scr.y + 96, 15, G2, { font: 'bold', spacing: 1.5 });
            const gearX = rx + speedW + 20, gearS = 68;
            cv.strokeRoundRect(gearX, scr.y + 14, gearS, gearS, 8, 2, G3);
            cv.text('GEAR', gearX + gearS / 2, scr.y + 30, 12, G2, { align: 'center', font: 'bold', spacing: 1 });
            cv.text(d.gear > 0 ? String(d.gear) : d.gear === -1 ? 'R' : (d.stage || '-'), gearX + gearS / 2, scr.y + 68, 34, G3, { align: 'center', font: 'bold' });

            const boxX = rx, boxY = scr.y + 112, boxW = scr.w - colW - pad * 2, boxH = scr.h - 112 - pad;
            cv.strokeRoundRect(boxX, boxY, boxW, boxH, 8, 2, withAlpha(G3, 0.5));
            const cell = Math.max(3, Math.floor(Math.min((boxW - 16) / 13, (boxH - 16) / 15)));
            pet.draw(cv, boxX + (boxW - cell * 13) / 2, boxY + (boxH - cell * 15) / 2, cell, {
                shades: [G1, G2, G3], rpm: d.rpm, awake: G.isNum(d.rpm) && d.rpm > 400, nowMs,
            });
            return cv;
        }

        function renderModern() {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            const d = car.data();
            badge(cv, t, W / 2, 150);
            if (d.demo) cv.text('DEMO', 24, 30, 18, t.warn, { font: 'bold', spacing: 1 });

            const tiles = [];
            if (settings.get('showSpeed')) tiles.push(['SPEED', G.fmt(V(d.speed), 0), mph() ? 'mph' : 'km/h', t.text]);
            if (settings.get('showRpm')) tiles.push(['REVS', G.fmt(d.rpm, 0), 'rpm', t.text]);
            if (settings.get('showGear')) tiles.push(['GEAR', d.gear > 0 ? String(d.gear) : d.gear === -1 ? 'R' : d.stage || '-', '', t.accent]);
            const tw = 300, th = 150, gap = 24, total = tiles.length * tw + Math.max(0, tiles.length - 1) * gap;
            let tx = (W - total) / 2, ty = 300;
            tiles.forEach((row) => { tile(cv, t, tx, ty, tw, th, row[0], row[1], row[2], row[3]); tx += tw + gap; });

            if (settings.get('showWarmup')) warmupTile(cv, t, W - 340, 24, 316, 180);
            return cv;
        }

        function render() {
            const cv = settings.get('style') === 'pocket' ? drawPocket(Date.now()) : renderModern();
            return ui.image('MAIN_GFX', cv);
        }

        ctx.loop('MAIN', 20, render);
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});
