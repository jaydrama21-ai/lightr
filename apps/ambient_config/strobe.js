'use strict';
/**
 * strobe.js - the high beams flashed, and the light show, for use on private property only. Three ways to the lamps,
 * the first the car answers wins (reads only to tell):
 *
 * The body controller's light functions (kind 'fn', BDC / BDC_G11 / BDC_G05 alike): LEUCHTEN_FUNKTION
 *   2E D542 <function, 2 bytes> <time in 10 ms, 2 bytes> switches one of the car's own light functions on (high beam,
 *   cornering light left / right, front fog, indicators, brake, reverse ...) and the body controller switches it off
 *   again by itself after the time. One request is one flash, as bright as the car makes that light, timed by the car:
 *   the flash stays short however slowly the requests come (one about every 200 ms). Read with 22 D542.
 *
 * The headlight units (left 0x43, right 0x44): on LED headlights the high beam is theirs, the body controller's lamp
 * output does nothing. _LEUCHTEN_AUSSENLICHT_KANAL 31 01 3000 <current/10 mA, PWM %> for every LED channel sets the
 * whole headlight at once; the live channels are read first (the low beam stays as it is) and the high beam's
 * channels are added for "on" (lights 'high'), or every fitted LED at full against all dark (lights 'all': the
 * fitted channels and their currents from BMW's lamp test for all LEDs, 31 01 A543 FF, read back once). Both
 * headlights are written at once. Leaving the extended session (10 01) gives the headlight back to the car.
 *   kind 'flm' (FLM01): channels read with 22 D667, 12 channels; high beam on channels 1 and 9 (seen on a car with
 *                       the stalk: 1 at 1000 mA 75 %, 9 at 1000 mA 41 %)
 *   kind 'fle' (FLE):   channels read with 22 D631, 7 channels; which are the high beam is learned (learn())
 *   Learn: the channels that light up while the high beam is switched on with the stalk.
 *
 * The body controller (BDC 0x40), on cars whose high beams hang on its lamp outputs:
 *   kind 'bdc' (BDC, BDC_G11): STATUS_LEUCHTENAUSGANG_DIGITAL  22 4500 -> 62 4500 <a spare byte, then one per output>
 *                              STEUERN_LEUCHTENAUSGANG_DIGITAL 2F 4501 <control> <element> <state>
 *   kind 'g05' (BDC_G05):      LICHT_AUSGANG_DIGITAL           22 E3B9 -> 62 E3B9 <a spare byte, then one per output>
 *                              LICHT_AUSGANG_DIGITAL_STEUERN   2F E3B5 <control> <element> <state> <enable mask>
 *   control 03 shortTermAdjustment (state 01 on, 00 off, PLUS a trailing C0 enable-mask byte on g05 - without it,
 *   NRC 13; confirmed against NamelsMissing/mgu-apps' apps/light_show/protocol-evidence.json, bytecode captured
 *   from the real BDC_G05.prg rev 36.001, not a guess - this file went without it until #263), 00 returnControlToECU
 *   (g05: DID 00 FF, global, no element byte at all - also from that same capture; bdc's own release format is
 *   unconfirmed either way and kept as it was).
 *   Outputs 07 FL_L, 08 FL_R, 09 POL_L, 0A POL_R, the status in that order (AL_L AL_R TFL_L TFL_R SML_L SML_R FL_L
 *   FL_R POL_L POL_R ...; SML is "side marker, if fitted", not the position/parking light - POL is, per the same
 *   source's TAB_LICHT_AUSGANG_DIGITAL_ARG, the real term for what parkL/parkR most likely are).
 *   The first flash is checked against the status: outputs that do not follow (or a refusal) stop it all.
 *
 * Light show: BDC_G11 / BDC_G05 run their own (_LICHT_DISCO_PWM 2E 4530 <pwm 1 %> <pwm 2 %> <cycle> <mode> <ms hi>
 * <ms lo> 00 00, every discrete lamp output); on the headlight units every lit channel at full against all dark,
 * the two sides in turn.
 *
 * The head unit's transport takes one request at a time (~200 ms each), so a flash is as fast as two writes. The
 * session is kept with 3E 00 (with its reply: 3E 80 holds the transport for seconds waiting for one), and the units
 * drop it by themselves a few seconds after the last request, so an app that dies mid-flash leaves the lamps to the car.
 *
 * Nothing else of the app talks to the body controller meanwhile: hold(true) (the ambient lights' writes, Lights.hold)
 * before a strobe, light show or learn starts, hold(false) once it has ended.
 *
 *   const s = new Strobe({ diag, log, allowed, channels, hold });  await s.find();   s.kind -> 'flm' | 'fle' | 'bdc' | 'g05' | null
 *   s.start({ lights: 'all' | 'high' | 'reverse' | 'tails' | 'ind', pattern: 'police' | 'both' | 'alternate' | 'chase',
 *             rate: 'fast' | 'normal' | 'slow' })   s.show()   s.learn()   s.off()   s.stop()
 *   s.running -> 'strobe' | 'show' | 'learn' | 'off' | null       s.note       s.on('change', fn)   s.on('learned', fn(channels))
 */
const EventEmitter = require('events');
const Journal = require('./journal');

const BDC = 0x40;
const SIDES = [0x43, 0x44];                         // left, right headlight unit
const HEAD = {
    flm: { name: 'FLM01 headlights', read: [0xD6, 0x67], n: 12, high: [{ ch: 1, cur: 0x64, pwm: 0x4B }, { ch: 9, cur: 0x64, pwm: 0x29 }] },
    fle: { name: 'FLE headlights', read: [0xD6, 0x31], n: 7, high: null },
};
const KINDS = {
    bdc: { name: 'BDC', status: [0x45, 0x00], control: [0x45, 0x01], first: 1 },
    g05: { name: 'BDC_G05', status: [0xE3, 0xB9], control: [0xE3, 0xB5], first: 1 },
};
const CHANNELS = [0x30, 0x00];
// the body controller's light functions (TAB_LAMPEN_FUNKTION, the same numbers in BDC, BDC_G11, BDC_G05)
const FN = [0xD5, 0x42];
const F = { high: 0x05, indL: 0x06, indR: 0x07, fog: 0x08, cornL: 0x09, cornR: 0x0A, brake: 0x0C, ess: 0x0D, rearFog: 0x0E,
    reverse: 0x0F, parkL: 0x10, parkR: 0x11 };
// FLM_FUNKTION_LICHTVERTEILUNG: 0x2E on 0xD6DC, a light function in ONE headlight module itself (0x43/0x44) for a
// time in seconds (0: off) - unlike F.high above (LEUCHTEN_FUNKTION, 0xD542), which only reaches the body controller
// and, per this car's own log (#246: no mask found, so no real per-channel headlight control either), may not be
// driving the headlight's own high-beam mode at all. Candidates borrowed from eroobeeroo/idrive7-apps' Light Show
// app (apps/light_show/lamps.js, a different platform - a G05, not this G20 - so unconfirmed here): on their car,
// Fernlichtblinken (0x45) was taken by the module but lit nothing, while Fernlicht Modus 1a/2a/3a (0x0F/0x11/0x13)
// all did - skip the known dead end, try the three that worked there
const LV_DID = [0xD6, 0xDC];
const HIGH_BEAM_TRIES = [0x0F, 0x11, 0x13];
const LV_SECS = 3;               // each candidate held this long, then the module turns it off by itself
// a flash's length (10 ms) and the least time from one flash to the next, by rate; never more than 150 ms lit, so
// nothing stays on if the app goes
const FLASH = { fast: { on: 8, gap: 0 }, normal: { on: 12, gap: 120 }, slow: { on: 15, gap: 350 } };
// police: this many high beam flashes on one side, then on the other (the other headlight held at its own lights)
const POLICE_BURST = 4;
// the order of the bursts, round and round
const POLICE_ORDERS = {
    lrb: ['left', 'right', 'both', 'right', 'left', 'both'],
    lr: ['left', 'right'],
    lbr: ['left', 'both', 'right', 'both'],
};
/** A flash of ms milliseconds in the body controller's 10 ms steps: 30 to 150 ms. */
const flashTicks = (ms) => Math.max(3, Math.min(15, Math.round((+ms || 100) / 10)));
// which lamp functions a pattern runs over - picked on screen as "Lights": every lamp (bar park/running, see
// SHOW_ORDER's own comment), just the high beam, just reverse, reverse + brake together ("Tails"), or the
// indicators. Indicators are their own choice because, unlike brake/reverse, some aftermarket tails run a
// sequential "flowing" animation off that circuit specifically (#226) - picking it here is how to see that
// animation without also flashing the headlights/fog/cornering
const LIGHTS_KEYS = ['all', 'high', 'reverse', 'tails', 'ind'];
// the patterns, one function a request; police and in turn only ever one side at a time (the high beam is both).
// Each is filled in for every key in LIGHTS_KEYS so any pattern can run over any of them (#226) - "both"/"alternate"/
// "chase" only really differ once more than one light's selected (Tails, Indicators), since a single light has
// nothing to alternate or chase between.
//   Tails on Police/Chase used to reach for parkL/parkR for a left-right feel (#231), with a brief brake pulse
// standing in for "the middle light" (brake is the only address for that third/center light). Dropped (#238):
// parkL/parkR are the running lights, already steady on once the car's started - flashing them doesn't blink
// anything, it just re-asserts "on" to a bulb that was never off, and on this aftermarket tail that re-assert is
// read as a fresh power-up, so the lens replays its own startup/"welcome" animation instead of doing anything the
// pattern intended (confirmed on video: Police and Chase both just looked like the running lights switching on).
// Tails is reverse + brake only now, every pattern, same as "both"/"alternate" always were - no real left/right
// exists without parkL/parkR, so this is the two full-width colours, not a sweep, but at least every flash is a
// real, visible transition instead of a silent no-op or an unwanted startup replay.
//   Leaving parkL/parkR out of the pattern entirely (#238) traded that bug for a new one (#243): holding the
// extended diagnostic session open for the whole run of brake/reverse flashes, with nothing ever asserting
// parkL/parkR, leaves the running lights with no active "on" of their own for that whole stretch, and on this
// car they read as off for the whole Strobe run instead of just going back to the car's own control - confirmed
// on video (brake/reverse flashing fine, running lights dark throughout, not just between flashes). Fixed by
// _runFn's holdPark: one request each for parkL and parkR, held on for PARK_HOLD_TICKS (comfortably longer than
// any Strobe run) right when the session opens, not repeated per step - a single "on" rather than the flashed
// re-assert that caused #238, so the lens settles once at the start and then just stays lit under the brake/
// reverse flashing instead of blinking or going dark
const FN_PATTERNS = {
    // police: four flashes then a pause, on whichever light(s) are picked; two lights (Indicators) bursts one,
    // then the other, same four-and-pause rhythm each; Tails bursts brake, then reverse, then the pause
    police: {
        all: ['high', 'high', 'high', 'high', 'pause', 'pause'], high: ['high', 'high', 'high', 'high', 'pause', 'pause'],
        reverse: ['reverse', 'reverse', 'reverse', 'reverse', 'pause', 'pause'],
        tails: ['brake', 'brake', 'brake', 'brake', 'reverse', 'reverse', 'reverse', 'reverse', 'pause', 'pause'],
        ind: ['indL', 'indL', 'indL', 'indL', 'indR', 'indR', 'indR', 'indR', 'pause', 'pause'],
    },
    both: { all: ['high', 'fog'], high: ['high'], reverse: ['reverse'], tails: ['reverse', 'brake'], ind: ['indL', 'indR'] },
    alternate: { all: ['cornL', 'cornR'], high: ['cornL', 'cornR'], reverse: ['reverse'], tails: ['reverse', 'brake'], ind: ['indL', 'indR'] },
    // chase: every light picked, one after another, no pause at all - the closest thing to lights "moving" that a
    // one-function-at-a-time body controller can do; on "All lights" that's a tight loop around the car (compare
    // SHOW_ORDER, the light show's own slower, pausing-between-passes version of the same idea). Tails is the same
    // reverse/brake toggle as "both"/"alternate", just with no pause between laps, same as every other Chase entry
    // here
    chase: {
        all: ['high', 'cornL', 'indL', 'brake', 'reverse', 'rearFog', 'indR', 'cornR', 'fog'],
        high: ['high'], reverse: ['reverse'], tails: ['reverse', 'brake'], ind: ['indL', 'indR'],
    },
    // Park (parkL/parkR left and right in turn) dropped (#244): same root problem as #238 - every flash of
    // parkL/parkR replays the tail's own startup animation, so this pattern could never get past "turning on"
    // and settle into an actual left/right blink. No fallback left in its place: there's no other independent
    // per-side address to flash without parkL/parkR, so there's nothing this pattern could do instead.
};
// every outside light flashes in turn, except parkL/parkR (the running lights / main tails) - left out so
// aftermarket tails with their own power-on animation don't replay it on every pass through the show
const SHOW_ORDER = ['high', 'cornL', 'cornR', 'fog', 'indL', 'indR', 'brake', 'reverse', 'rearFog', 'ess'];
const FL_L = 0x07, FL_R = 0x08;
// the digital-output table's other elements (offKind only). Numbering corrected (#263) against
// NamelsMissing/mgu-apps' apps/light_show/diagnostic-outputs.js, itself TAB_LICHT_AUSGANG_DIGITAL_ARG disassembled
// from the real BDC_G05.prg (rev 36.001) - real ECU argument IDs, not a guess. That table's own names clear up
// what this file previously mislabeled: SML (0x05/06) is "side marker, if fitted" (not position/parking light as
// first assumed here), and the real position/parking-light pair - the actual likely match for F.parkL/F.parkR -
// is POL_L/POL_R (0x09/0x0A), two elements past where this file's search used to stop at 8.
const TFL_L = 0x03, TFL_R = 0x04, SML_L = 0x05, SML_R = 0x06;
const POL_L = 0x09, POL_R = 0x0A;  // Position light - the real term for "the running/position lights", per the
                                     // same source; tried first below now that it's known to exist
const AL_L = 0x01, AL_R = 0x02;   // Abblendlicht/low beam - kept as a last resort; SML/TFL came up negative on the
                                   // real car before POL was known about
// Standlicht ("parking lights") on a BMW is usually one relay/circuit covering the front position lights AND the
// rear tail lights (plus the number-plate lamp) together, not the front pair alone - so parkL/parkR (one function
// in the body controller's own TAB_LAMPEN_FUNKTION) plausibly needs more than one element on this table to go
// fully dark. Added (#264) alongside POL: the rear tail lights and the plate light, same source
// (NamelsMissing/mgu-apps' diagnostic-outputs.js, OUTPUT_REAR / OUTPUT_REAR_EXTRA groups) - real ECU elements, not
// a guess, same as POL/SML/TFL/AL above.
const SL_L = 0x14, SL_R = 0x15, KZL = 0x22;
// identifyOff()'s candidates: POL (the real "position light" term) tried first, then the rear tail/plate lights
// that a Standlicht circuit usually also covers, then the rest in the order they were already tried
const OFF_CANDIDATES = [
    { el: POL_L, label: 'the position light, left (POL_L)' },
    { el: POL_R, label: 'the position light, right (POL_R)' },
    { el: SL_L, label: 'the tail light, left (SL_L) - Standlicht usually covers the rear lights too, not just the front' },
    { el: SL_R, label: 'the tail light, right (SL_R) - Standlicht usually covers the rear lights too, not just the front' },
    { el: KZL, label: 'the number-plate light (KZL) - often on the same Standlicht circuit as the parking lights' },
    { el: SML_L, label: 'the side marker, left (SML_L, if fitted)' },
    { el: SML_R, label: 'the side marker, right (SML_R, if fitted)' },
    { el: TFL_L, label: 'the daytime running light, left (Tagfahrlicht/TFL)' },
    { el: TFL_R, label: 'the daytime running light, right (Tagfahrlicht/TFL)' },
    { el: AL_L, label: 'the low beam, left (Abblendlicht/AL) - a long shot, every other candidate came up negative' },
    { el: AL_R, label: 'the low beam, right (Abblendlicht/AL) - a long shot, every other candidate came up negative' },
];
const IDENTIFY_SECS = 3;        // each candidate held off this long before being given back
// off()'s real hold (#264): confirmed changed (1 -> 0) by the body controller's own status read in identifyOff()
// on the real car, on this.offKind ('g05') - SL_L/SL_R (rear tail lights) and KZL (number-plate light). POL_L/
// POL_R were tried in that same run and did not change, so they're left out here even though POL is still the
// best-evidenced guess at the *name* "parkL/parkR" - this list is what identifyOff() actually found moving on
// this car, which is what "Lights off" needs, not the name match.
const OFF_ELS = [SL_L, SL_R, KZL];
const STA = 0x03, RCTECU = 0x00;
// the g05 IOControl write's trailing "control-enable mask" byte (#263): captured straight from the real
// BDC_G05.prg bytecode by NamelsMissing/mgu-apps (apps/light_show/protocol-evidence.json, STA write "uds":
// [0x2F,0xE3,0xB5,0x03,<el>,<on>,0xC0]) - this file's _set() was missing it entirely, which is almost certainly
// why every identifyOff() write has come back NRC 13 (incorrectMessageLengthOrInvalidFormat) rather than a real
// accept/refuse on the lamp itself. Only confirmed for g05 (BDC_G05); 'bdc' (BDC/BDC_G11, a different DID,
// 4501 not E3B5) has no equivalent evidence, so it gets no enable byte here - unconfirmed, not guessed at.
const G05_ENABLE = 0xC0;
const DISCO = [0x45, 0x30];
// at least this long for half a flash (on, or off), by rate; the writes take what they take (~200 ms each)
const HALF_MS = { fast: 0, normal: 200, slow: 500 };
const MAX_MS = 30000;            // one press: at most this long
// parkL/parkR held "on" for this many ticks (10 ms each) in one request, covering a whole Strobe run (MAX_MS) with
// margin - see the long comment by FN_PATTERNS for why this is one request, not a flash repeated in the pattern
const PARK_HOLD_TICKS = 3500;
// Forced breathing gap for _runFn's loop, independent of the pattern's own pauses and of MAX_MS/unlimited: an
// unbroken run of rapid fn flashes (Chase/Tails in particular, held open-ended via strobeLeverDriving's
// o.unlimited) was long enough once to trip the body controller's own per-output overcurrent/fault-latch
// protection, not any real bulb/current damage - the one time it happened (chase, tails, held through a roller in
// the driveway, several minutes), the output just latched off until the car was power-cycled. unlimited's original
// reasoning only ruled out LED thermal damage; it didn't account for the BDC's own protection tripping under
// sustained rapid switching with no break at all. So: every BREATH_EVERY_MS of continuous flashing (pattern pauses
// don't reset this - only this forced one does), force a BREATH_MS pause - long enough that the BDC's own
// protection, which trips on a long unbroken run, never sees one. Short enough (under a second, every 20s) that it
// still reads as continuous to anyone watching, not a visible interruption.
const BREATH_EVERY_MS = 20000;
const BREATH_MS = 750;
const SHOW_MS = 60000;           // the light show's longest length (the on-screen Length buttons pick less than this)
const KEEP_MS = 2000;            // 3E 00 this often when nothing else is sent
const LEARN_MS = 15000;          // how long learn() waits for the high beam
// the LEDs' safety: never more current than the car's own coding gives a channel (its lamp test), never a channel it
// does not have; after a run, rest at least as long (REST_MS at the least); FLM01's calculated LED temperatures
// (22 D630, the last 12 bytes, value - 40 °C) at or above HOT_C stop it, read at the start and every HOT_EVERY_MS
const MAX_CUR = 150;             // 1500 mA, the most the description allows any channel
const REST_MS = 10000;
// and over time: at most BUDGET_MS of flashing in any BUDGET_WINDOW_MS
const BUDGET_MS = 120000;
const BUDGET_WINDOW_MS = 600000;
const HOT_FN_EVERY_MS = 10000;   // the headlights' temperatures while the body controller flashes (police)
const HOT_C = 90;
const HOT_EVERY_MS = 5000;
const statusIndex = (kind, el) => KINDS[kind].first + el - 1;   // the output's byte after 62 <did>

const hex = (b) => (b || []).map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join(' ');

class Strobe extends EventEmitter {
    constructor(o) {
        super();
        this.diag = o.diag; this.log = o.log;
        this.allowed = o.allowed || (() => 'not set up');        // allowed('strobe' | 'show' | 'learn'): null, may run; else why not
        this.now = o.now || Date.now;
        this.sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.learned = Array.isArray(o.channels) && o.channels.length ? o.channels : null;   // [{ ch, cur, pwm }]
        this.kind = null; this.sides = [];
        this.running = null; this.note = null; this.noteType = 'dim'; this._stop = false;
        this.hold = o.hold || null;              // hold(on) -> Promise: the app's other writes to the body controller
        this._starting = false;
        // whether the car's on (parkL/parkR actually powered); starts true so a reading that never arrives doesn't
        // silently break the common case (#231)
        this.carOn = o.carOn || (() => true);
        // crash-safe recovery marker for _runFn (see journal.js) - o.dataDir is the app's own data folder, same as
        // the learned-channels file above; without one (tests, or no data dir given) the journal just no-ops
        this.journal = new Journal(o.dataDir, this.log);
        if (this.journal.pending()) this.recover().catch((e) => this.log.warn('strobe: recovery: ' + (e && e.message || e)));
    }

    /**
     * Best-effort release of whatever a previous run's recovery marker left on - the same off + default-session
     * requests _runFn's own finally block sends, run once at startup when the marker says a previous run never got
     * to its finally (a crash, an OOM kill, a head-unit restart mid-flash). Not gated behind allowed()/hold(): an
     * output stuck on from a run that's already gone is worth releasing even if a new run couldn't start right now.
     */
    async recover() {
        const control = this.journal.control();
        if (!control) { this.journal.clear(); return; }
        this._say('Releasing lights left on from an earlier run…', 'dim');
        try {
            const r = await this._ask(BDC, 0x10, [0x03]);
            if (r && r[0] === 0x50) {
                for (const name of control.names) await this._fn(name, 0);
                // io (#264): off()'s own IOControl hold (SL_L/SL_R/KZL, or whatever offKind table this car uses)
                // released the same way off()'s own finally would - _giveBack closes the session itself, so skip
                // this function's own close below when it ran
                if (control.io) { await this._giveBack(control.io.els, control.io.kind); }
                else await this._ask(BDC, 0x10, [0x01]);
            } else {
                this.log.warn('strobe: recovery: body controller refused the diagnostic session, leaving the marker for next time');
                return;   // don't clear - try again next start
            }
        } finally { /* nothing to clean up on failure beyond leaving the marker in place, above */ }
        this.journal.clear();
        this._say('Ready', 'dim');
        this.log.info('strobe: recovered ' + control.names.concat(control.io ? ['Lights off hold'] : []).join(', ') + ' from an earlier run');
    }

    /** fn() run with the app's other writes to the body controller held (hold), let go when it has ended. */
    async _held(fn) {
        if (this.running || this._starting) return null;
        if (!this.hold) return fn();
        this._starting = true;
        try { await this.hold(true); } catch (e) { this.log.warn('strobe: hold: ' + (e && e.message || e)); }
        this._starting = false;
        try { return await fn(); } finally {
            try { await this.hold(false); } catch (e) { this.log.warn('strobe: hold: ' + (e && e.message || e)); }
        }
    }

    // no-op on a repeat of the exact same note: without this, a 'change' handler that calls back into something
    // that ends in the same _say() (tryParkOff() -> off() -> the same "not possible yet" note, in particular)
    // would re-trigger itself on every emit, forever - nothing visible changes on a repeat anyway
    _say(note, type) {
        type = type || 'dim';
        if (note === this.note && type === this.noteType) return;
        this.note = note; this.noteType = type; this.emit('change');
    }

    async _ask(target, sid, data, timeoutMs) {
        try {
            const did = sid === 0x10 || sid === 0x3E ? null : sid === 0x31 ? data.slice(0, 3) : data.slice(0, 2);
            const ok = (u) => (u[0] === sid + 0x40 && (!did || did.every((b, i) => u[i + 1] === b))) || (u[0] === 0x7F && u[1] === sid);
            this.failed = null;
            return await this.diag.physical(target, sid, data, timeoutMs || 1500, ok, { retryBaseMs: 20, maxRetries: 6 });
        } catch (e) { this.failed = String(e && e.message || e); return null; }
    }

    /**
     * A read for find(): the transport refusing (busy at the head unit's start) is asked again, no answer is not.
     * retries/sleepMs: how patient to be (the generic light-function probe gets a longer budget - see find() - since
     * right after a cold boot other diagnostic consumers (lights, analytics, ...) can hold the same transport for
     * several seconds, and giving up on it too soon falls through to a less capable kind needlessly).
     */
    async _probe(target, sid, data, timeoutMs, retries, sleepMs) {
        const tries = retries || 12, wait = sleepMs || 500;
        for (let i = 0; i < tries; i++) {
            const r = await this._ask(target, sid, data, timeoutMs);
            // DIAG (temporary, for G20 strobe/NRC13 investigation): every find() probe's full raw reply
            this.log.info('strobe: DIAG probe ' + hex([target]) + ' 22 ' + hex(data) + ' -> '
                + (r ? r.map((x) => (x < 16 ? '0' : '') + x.toString(16)).join(' ') : 'no answer'));
            if (r || !this.failed) return r;
            await this.sleep(wait);
        }
        this.log.info('strobe: ' + hex([target]) + ' not asked (' + this.failed + ')');
        return null;
    }

    get head() { return HEAD[this.kind] || null; }
    /** The high beam's channels on the headlight units: learned, or the kind's own. */
    get high() { return this.head ? this.learned || this.head.high : null; }
    get kindName() { return this.kind === 'fn' ? 'body controller light functions' : this.head ? this.head.name : this.kind ? KINDS[this.kind].name : null; }
    /** Police, all lights / high beam: what this way to the lamps can do. */
    get patterns() { return this.kind === 'fn' || this.head; }

    /** Which way to the lamps (reads only): the headlight units first, then the body controller. */
    async find() {
        // at the head unit's start the transport is not there yet: every read would fail and the body controller,
        // asked last, would win on a car whose headlights do the high beam
        if (this.diag.available === false && typeof this.diag.on === 'function') {
            await new Promise((resolve) => {
                const done = () => { clearTimeout(tm); this.diag.removeListener('available', onA); resolve(); };
                const onA = (a) => { if (a) done(); };
                const tm = setTimeout(done, 20000);
                this.diag.on('available', onA);
            });
        }
        {
            // extra patience here: right after a cold boot other diagnostic consumers (lights, analytics, ...) can
            // hold the transport for several seconds, and this is the one worth waiting out - it answers cleanly
            // once the bus is free, and is the most capable kind when it does
            const r = await this._probe(BDC, 0x22, FN, 4000, 30, 500);
            if (r && r[0] === 0x62) {
                this.kind = 'fn'; this.sides = [BDC];
                // the headlight units, to hold one side while the other flashes (police); reads only
                this.mask = null;
                for (const k of ['flm', 'fle']) {
                    const sides = [];
                    for (const a of SIDES) {
                        const h = await this._probe(a, 0x22, HEAD[k].read, 3000);
                        if (h && h[0] === 0x62 && h.length >= 3 + 2 * HEAD[k].n) sides.push(a);
                    }
                    if (sides.length === 2) { this.mask = { head: HEAD[k], sides }; break; }
                }
                // not awaited (#261): with its now-longer retry budget this can take up to ~70s worst case on a
                // car that doesn't actually have it, and there's no reason find() itself - and whatever awaits
                // it - should sit through that for a bonus, best-effort discovery. It emits its own 'change' when
                // (if) it resolves, which is what actually shows the Identify button once offKind is known
                this._findOffKind().catch((e) => this.log.warn('strobe: findOffKind: ' + e));
                this.log.info('strobe: body controller light functions (22 D542 ' + hex(r.slice(3, 9)) + ')'
                    + (this.mask ? ', police with the ' + this.mask.head.name : ''));
                this.emit('change');
                return 'fn';
            }
        }
        for (const kind of ['flm', 'fle']) {
            const sides = [];
            for (const a of SIDES) {
                const r = await this._probe(a, 0x22, HEAD[kind].read, 3000);
                if (r && r[0] === 0x62 && r.length >= 3 + 2 * HEAD[kind].n) sides.push(a);
            }
            if (sides.length) {
                this.kind = kind; this.sides = sides;
                this.log.info('strobe: ' + HEAD[kind].name + ' at ' + sides.map((a) => hex([a])).join(', ')
                    + (this.high ? ', high beam on channels ' + this.high.map((c) => c.ch).join(', ') : ', high beam channels to learn'));
                this.emit('change');
                return kind;
            }
        }
        for (const kind of ['bdc', 'g05']) {
            const r = await this._probe(BDC, 0x22, KINDS[kind].status, 4000);
            if (r && r[0] === 0x62) {
                // before settling for this fallback: by now several seconds and several other probes have gone by,
                // so the bus that was refusing the light-function probe above may well be free now - a short second
                // try there is cheap, and landing on 'fn' instead gives Police and the patterns that need it
                const again = await this._probe(BDC, 0x22, FN, 2000, 4, 400);
                if (again && again[0] === 0x62) {
                    this.kind = 'fn'; this.sides = [BDC];
                    this.mask = null;
                    for (const k of ['flm', 'fle']) {
                        const sides = [];
                        for (const a of SIDES) {
                            const h = await this._probe(a, 0x22, HEAD[k].read, 3000);
                            if (h && h[0] === 0x62 && h.length >= 3 + 2 * HEAD[k].n) sides.push(a);
                        }
                        if (sides.length === 2) { this.mask = { head: HEAD[k], sides }; break; }
                    }
                    // this iteration's own probe already answered KINDS[kind].status - no need to ask again
                    this.offKind = kind;
                    this.log.info('strobe: lights off: also has ' + KINDS[kind].name + ' (' + kind + '), so a real force-off may be possible');
                    this.log.info('strobe: body controller light functions (22 D542 ' + hex(again.slice(3, 9)) + '), found on a second try'
                        + (this.mask ? ', police with the ' + this.mask.head.name : ''));
                    this.emit('change');
                    return 'fn';
                }
                this.kind = kind; this.sides = [BDC];
                this.log.info('strobe: body controller ' + KINDS[kind].name + ' (high beam ' + this._lamp(r, FL_L) + ' / ' + this._lamp(r, FL_R) + ')');
                this.emit('change');
                return kind;
            }
        }
        this.kind = null; this.sides = [];
        this.log.info('strobe: no headlight or lamp output control found');
        this.emit('change');
        return null;
    }

    /**
     * Read-only, asked once right after find() settles on kind 'fn': whether this BDC also answers
     * STATUS_LEUCHTENAUSGANG_DIGITAL (kind 'bdc') or LICHT_AUSGANG_DIGITAL (kind 'g05') - the IOControl route
     * (_set/_giveBack, 2F ..., a real on/off state byte) that can actually hold an output off, unlike
     * LEUCHTEN_FUNKTION (F['fn']'s _fn(), 2E D542) which only ever pulses a function on for a timed interval and
     * is let go by the body controller itself afterward (see the file header) - the reason "Lights off" (_off())
     * does nothing on a car that only has kind 'fn': it never actually holds anything off, it just never asks for
     * an "on" pulse, so the running lights stay under the car's own normal control (lit, engine running) the whole
     * time. No write here, only the same 0x22 status read find() already tries for kind 'bdc'/'g05' on their own -
     * this just also tries it on a car that found 'fn' first and would otherwise never ask.
     */
    async _findOffKind() {
        this.offKind = null;
        for (const kind of ['bdc', 'g05']) {
            // was 2 retries/400ms/2000ms timeout - far stingier than the 'fn' probe right above this call in
            // find() (30/500/4000), even though the same cold-boot bus-contention reasoning applies here just as
            // much: confirmed on the car once (offKind came back 'g05'), then gone after a restart with nothing
            // else changed - this probe was almost certainly just giving up before the bus freed up. Bumped to
            // 10/500/3000 (#261) - a real wait, not the 'fn' probe's full 30, since this is best-effort background
            // discovery (see the fire-and-forget call site below) rather than something the rest of the screen
            // waits on
            const r = await this._probe(BDC, 0x22, KINDS[kind].status, 3000, 10, 500);
            if (r && r[0] === 0x62) {
                this.offKind = kind;
                this.log.info('strobe: lights off: also has ' + KINDS[kind].name + ' (' + kind + '), so a real force-off may be possible');
                this.emit('change'); // find()'s caller doesn't await this (see call site) - its own emit already
                // fired before this resolves, so this one is what actually shows the Identify button once it's
                // known
                return;
            }
        }
        this.log.info('strobe: lights off: no separate digital-output control found - LEUCHTEN_FUNKTION only pulses a function on, '
            + 'so "Lights off" has no way to hold parkL/parkR off on this car');
    }

    // --- headlight units ---

    /** A side's channels now: [{ cur, pwm }] x n, or null. */
    async _channels(a) {
        const r = await this._ask(a, 0x22, this.head.read, 1500);
        if (!r || r[0] !== 0x62 || r.length < 3 + 2 * this.head.n) return null;
        const out = [];
        for (let i = 0; i < this.head.n; i++) out.push({ cur: r[3 + 2 * i], pwm: r[4 + 2 * i] });
        return out;
    }

    async _setChannels(a, chans) {
        const data = CHANNELS.slice();
        chans.forEach((c) => data.push(Math.min(c.cur, MAX_CUR) & 0xFF, Math.min(c.pwm, 100) & 0xFF));
        const r = await this._ask(a, 0x31, [0x01].concat(data));
        return r && r[0] === 0x71 ? true : r ? 'NRC ' + hex([r[2]]) : 'no answer';
    }

    /**
     * Every fitted LED channel of each side at its own current: BMW's lamp test for all LEDs (31 01 A543 FF) lights
     * each at its coded current, read back, then ended by leaving the session. Asked once, then kept.
     * Leaves the sides in the extended session. { side: [{ cur, pwm }] }, pwm 100 where fitted.
     */
    async _fitted() {
        if (this.fitted) return this.fitted;
        const out = {};
        await Promise.all(this.sides.map((a) => this._ask(a, 0x31, [0x01, 0xA5, 0x43, 0xFF])));
        for (const a of this.sides) {
            const now = await this._channels(a);
            if (!now) return null;
            out[a] = now.map((c) => (c.cur > 0 ? { cur: c.cur, pwm: 100 } : { cur: 0, pwm: 0 }));
        }
        await this._sessions(0x01);
        await this._sessions(0x03);
        // a lamp test that lit nothing: no limits known, so nothing is driven
        if (this.sides.every((a) => out[a].every((c) => !c.cur))) return null;
        this.log.info('strobe: fitted channels ' + this.sides.map((a) => hex([a]) + ': ' + out[a].map((c, i) => (c.cur ? (i + 1) + '@' + c.cur * 10 + 'mA' : null)).filter(Boolean).join(' ')).join(' / '));
        this.fitted = out;
        return out;
    }

    /**
     * lights 'all': on every fitted channel at full, off all dark. 'high': off the channels as they are with the
     * high beam's dark, on the high beam's added at full.
     */
    _states(now, a, lights) {
        const lim = this.fitted[a];          // the car's own current per channel; 0: not fitted, never driven
        if (lights === 'all') return { on: lim, off: now.map(() => ({ cur: 0, pwm: 0 })) };
        const off = now.map((c) => ({ cur: c.cur, pwm: c.pwm })), on = now.map((c) => ({ cur: c.cur, pwm: c.pwm }));
        for (const h of this.high) {
            if (h.ch < 1 || h.ch > now.length || !lim[h.ch - 1].cur) continue;
            off[h.ch - 1] = { cur: 0, pwm: 0 };
            on[h.ch - 1] = { cur: Math.min(h.cur, lim[h.ch - 1].cur), pwm: 100 };
        }
        return { on, off };
    }

    /** FLM01: the hottest calculated LED temperature of the sides (°C), or null where not known. */
    async _hottest() {
        // FLM01 headlight units: their own (strobe on the channels) or held for police
        const sides = this.kind === 'flm' ? this.sides : this.kind === 'fn' && this.mask && this.mask.head === HEAD.flm ? this.mask.sides : null;
        if (!sides) return null;
        let max = null;
        for (const a of sides) {
            const r = await this._ask(a, 0x22, [0xD6, 0x30], 1500);
            if (!r || r[0] !== 0x62 || r.length < 23) continue;
            for (const b of r.slice(11, 23)) if (b > 0 && b < 0xFF) max = Math.max(max === null ? -99 : max, b - 40);
        }
        return max;
    }

    async _sessions(n) {
        let ok = true;
        for (const a of this.sides) {
            const r = await this._ask(a, 0x10, [n]);
            ok = ok && !!(r && r[0] === 0x50);
        }
        return ok;
    }

    async _keep(t) {
        if (this.now() - t.keep < KEEP_MS) return;
        for (const a of this.sides) await this._ask(a, 0x3E, [0x00]);
        t.keep = this.now();
    }

    // --- body controller ---

    // kind: defaults to this.kind (every existing call site); explicit for offKind, same reason as _set()/_giveBack()
    _lamp(r, el, kind) { const v = r && r[3 + statusIndex(kind || this.kind, el)]; return v === undefined ? null : v; }

    async _status(kind) {
        kind = kind || this.kind;
        const r = await this._ask(BDC, 0x22, KINDS[kind].status, 1500);
        return r && r[0] === 0x62 ? r : null;
    }

    // kind: defaults to this.kind (every existing call site, where kind IS 'bdc'/'g05' directly) - explicit
    // for offKind, which is a secondary IOControl capability found alongside a primary kind of 'fn'
    async _set(el, on, kind) {
        kind = kind || this.kind;
        // g05's write needs a trailing control-enable mask byte (G05_ENABLE, see its own comment) that this file
        // went without for every identifyOff() run until now - 'bdc' is left at the old 3-parameter shape, since
        // there's no equivalent evidence it needs one (#263)
        const data = KINDS[kind].control.concat([STA, el, on ? 1 : 0]).concat(kind === 'g05' ? [G05_ENABLE] : []);
        const r = await this._ask(BDC, 0x2F, data);
        return r && r[0] === 0x6F ? true : r ? 'NRC ' + hex([r[2]]) : 'no answer';
    }

    /** Every output back to the car, whatever happened before. */
    async _giveBack(els, kind) {
        kind = kind || this.kind;
        for (const el of els) await this._set(el, false, kind);
        // RCTECU release (#263): the real captured format is DID 00 FF, global - no element byte at all, and FF
        // not 00 - confirmed against the same BDC_G05.prg capture as _set()'s enable byte above. 'bdc' kept at
        // its old per-element shape, unconfirmed either way
        if (kind === 'g05') await this._ask(BDC, 0x2F, KINDS[kind].control.concat([RCTECU, 0xFF]));
        else for (const el of els) await this._ask(BDC, 0x2F, KINDS[kind].control.concat([RCTECU, el, 0x00]));
        await this._ask(BDC, 0x10, [0x01]);
    }

    /** One light function on for ticks x 10 ms (0: off). */
    async _fn(name, ticks) {
        const r = await this._ask(BDC, 0x2E, FN.concat([0x00, F[name], (ticks >> 8) & 0xFF, ticks & 0xFF]));
        return r && r[0] === 0x6E ? true : r ? 'NRC ' + hex([r[2]]) : 'no answer';
    }

    /** One headlight module's own light function (fn, 2 bytes) on for secs seconds (0: off) - see LV_DID above. */
    async _lv(ecu, fn, secs) {
        const r = await this._ask(ecu, 0x2E, LV_DID.concat([(fn >> 8) & 0xFF, fn & 0xFF, secs & 0xFF]));
        return r && r[0] === 0x6E ? true : r ? 'NRC ' + hex([r[2]]) : 'no answer';
    }

    /**
     * Flash the functions in seq round and round until stop, ms, a refusal or allowed() saying no. holdPark: also
     * hold parkL/parkR on (one request each, not flashed) for as long as the session stays open, so the running
     * lights stay lit under the pattern instead of going dark for the whole run - see the long comment by
     * FN_PATTERNS (#243).
     */
    async _runFn(seq, flash, ms, what, holdPark) {
        const t0 = this.now(), used = {};
        let step = 0, end = null, parked = false, lastBreath = t0;
        try {
            const r = await this._ask(BDC, 0x10, [0x03]);
            if (!r || r[0] !== 0x50) { end = [what + ': the body controller refused the diagnostic session', 'warn']; return; }
            // recovery marker (journal.js), written before the first fn write below: every name this run might
            // touch, known upfront from seq, so a crash from here on leaves something recover() can release
            this.journal.mark(seq.filter((n) => n !== 'pause').concat(holdPark ? ['parkL', 'parkR'] : []));
            if (holdPark) {
                const rl = await this._fn('parkL', PARK_HOLD_TICKS), rr = await this._fn('parkR', PARK_HOLD_TICKS);
                parked = rl === true || rr === true;
                // a refusal here isn't fatal to the pattern itself - the flashing still runs, just without the
                // running lights held on, same as before this fix
            }
            while (!this._stop) {
                const stopWhy = this.allowed(this.running);
                if (stopWhy) { end = [what + ' stopped: ' + stopWhy, 'warn']; break; }
                if (this.now() - t0 > ms) { end = [what + ' done (' + Math.round(ms / 1000) + ' s)', 'dim']; break; }
                // forced breathing gap (see BREATH_EVERY_MS above) - independent of ms/unlimited and of the
                // pattern's own 'pause' entries, so a long open-ended hold (strobeLeverDriving) still gets one
                if (this.now() - lastBreath >= BREATH_EVERY_MS) {
                    await this.sleep(BREATH_MS);
                    lastBreath = this.now();
                    continue;
                }
                const at = this.now(), name = seq[step % seq.length];
                if (name === 'pause') { step++; await this.sleep(Math.max(200, flash.gap)); continue; }
                const res = await this._fn(name, flash.on);
                used[name] = true;
                if (res !== true) { end = [what + ' stopped: refused (' + res + ')', 'warn']; break; }
                if (step === 0) this._say(what + ' on');
                step++;
                const left = flash.gap - (this.now() - at);
                if (left > 0) await this.sleep(left);
            }
            if (!end) end = [what + ' stopped', 'dim'];
        } finally {
            for (const name of Object.keys(used)) await this._fn(name, 0);
            // let go of the hold explicitly rather than just letting it time out: hands parkL/parkR straight back
            // to the car's own control, which keeps them lit anyway while the engine's running - no gap, no replay
            if (parked) { await this._fn('parkL', 0); await this._fn('parkR', 0); }
            await this._ask(BDC, 0x10, [0x01]);
            // the marker's only purpose was covering the window between the write above and here - clear it
            // whether or not this run ever reached the marker (mark() is a no-op before the session opened)
            this.journal.clear();
            this.running = null;
            if (step > 0) this._rest(t0);
            this.log.info('strobe: ' + (end ? end[0] : 'ended') + ' after ' + step + ' flashes');
            this._say(end ? end[0] : what + ' stopped', end ? end[1] : 'dim');
        }
    }

    /**
     * Police on the high beam: one headlight held at its own lights (31 01 3000 with the channels as read: nothing
     * brighter than the car's own) while the body controller's timed high beam flashes show on the other side only,
     * POLICE_BURST flashes, then the other way round; a held side is let go with 31 02 3000.
     */
    async _runPolice(flash, ms, o) {
        const t0 = this.now(), m = this.mask, H = m.head;
        const phases = POLICE_ORDERS[o && o.order] || POLICE_ORDERS.lbr;
        const burst = Math.max(1, Math.min(4, +(o && o.burst) || POLICE_BURST));
        const base = {};
        let step = 0, end = null, held = null;
        try {
            for (const a of [BDC].concat(m.sides)) {
                const r = await this._ask(a, 0x10, [0x03]);
                if (!r || r[0] !== 0x50) { end = ['Strobe: ' + hex([a]) + ' refused the diagnostic session', 'warn']; return; }
            }
            const hot0 = await this._hottest();
            if (hot0 !== null && hot0 >= HOT_C) { end = ['Strobe not started: the headlights are hot (' + hot0 + ' °C)', 'warn']; return; }
            let hotT = this.now();
            for (const a of m.sides) {
                const r = await this._ask(a, 0x22, H.read, 1500);
                if (!r || r[0] !== 0x62 || r.length < 3 + 2 * H.n) { end = ['Strobe: no channel reading from the headlight ' + hex([a]), 'warn']; return; }
                base[a] = [];
                for (let i = 0; i < H.n; i++) base[a].push({ cur: r[3 + 2 * i], pwm: r[4 + 2 * i] });
            }
            for (let k = 0; !end && !this._stop; k++) {
                if (this.now() - hotT > HOT_FN_EVERY_MS) {
                    const hot = await this._hottest();
                    hotT = this.now();
                    if (hot !== null && hot >= HOT_C) { end = ['Strobe stopped: the headlights got hot (' + hot + ' °C)', 'warn']; break; }
                }
                // flashing the left side holds the right one, and the other way round; both: none held
                const phase = phases[k % phases.length];
                const hold = phase === 'left' ? m.sides[1] : phase === 'right' ? m.sides[0] : null;
                if (held !== hold) {
                    if (held !== null) await this._ask(held, 0x31, [0x02, 0x30, 0x00]);
                    held = null;
                    if (hold !== null) {
                        const r = await this._setChannels(hold, base[hold]);
                        if (r !== true) { end = ['Strobe stopped: refused (' + r + ')', 'warn']; break; }
                        held = hold;
                    }
                }
                for (let i = 0; i < burst; i++) {
                    if (this._stop) break;
                    const stopWhy = this.allowed(this.running);
                    if (stopWhy) { end = ['Strobe stopped: ' + stopWhy, 'warn']; break; }
                    if (this.now() - t0 > ms) { end = ['Strobe done (' + Math.round(ms / 1000) + ' s)', 'dim']; break; }
                    const at = this.now();
                    const r = await this._fn('high', flash.on);
                    if (r !== true) { end = ['Strobe stopped: refused (' + r + ')', 'warn']; break; }
                    if (step === 0) this._say('Strobe on · police');
                    step++;
                    const left = flash.gap - (this.now() - at);
                    if (left > 0) await this.sleep(left);
                }
            }
            if (!end) end = ['Strobe stopped', 'dim'];
        } finally {
            if (held !== null) await this._ask(held, 0x31, [0x02, 0x30, 0x00]);
            await this._fn('high', 0);
            for (const a of m.sides) await this._ask(a, 0x10, [0x01]);
            await this._ask(BDC, 0x10, [0x01]);
            this.running = null;
            if (step > 0) this._rest(t0);
            this.log.info('strobe: ' + (end ? end[0] : 'ended') + ' after ' + step + ' flashes (police)');
            this._say(end ? end[0] : 'Strobe stopped', end ? end[1] : 'dim');
        }
    }

    _why() {
        if (!this.kind) return 'no headlight or lamp output control found';
        if (this.head && !this.high) return 'the high beam\'s channels are not known yet (Learn)';
        return this._resting() || this.allowed('strobe');
    }

    _rest(t0) {
        const t1 = this.now();
        this.restUntil = t1 + Math.max(REST_MS, t1 - t0);
        this.runs = (this.runs || []).filter((r) => r[1] > t1 - BUDGET_WINDOW_MS).concat([[t0, t1]]);
    }

    /** Flashing time in the last BUDGET_WINDOW_MS, ms. */
    _flashedLately() {
        const from = this.now() - BUDGET_WINDOW_MS;
        return (this.runs || []).reduce((n, r) => n + Math.max(0, r[1] - Math.max(r[0], from)), 0);
    }

    /** Why the lights must rest, or null. */
    _resting() {
        if (this.restUntil && this.now() < this.restUntil) return 'the lights rest ' + Math.ceil((this.restUntil - this.now()) / 1000) + ' s more';
        if (this._flashedLately() >= BUDGET_MS) {
            // the oldest run leaves the window when enough has gone by
            let need = this._flashedLately() - BUDGET_MS + 1000, wait = 0;
            for (const r of this.runs) { wait = r[1] + BUDGET_WINDOW_MS - this.now(); need -= r[1] - r[0]; if (need <= 0) break; }
            return 'the lights have flashed ' + Math.round(BUDGET_MS / 60000) + ' min in the last ' + Math.round(BUDGET_WINDOW_MS / 60000) + ' min; rest ' + Math.ceil(Math.max(wait, 1000) / 60000) + ' min';
        }
        return null;
    }

    /** The high beams flashing until stop(), MAX_MS, a refusal or allowed() saying no. */
    start(o) { return this._held(() => this._start(o)); }
    async _start(o) {
        if (this.running) return;
        const why = this._why();
        if (why) { this._say('Strobe not started: ' + why, 'warn'); return; }
        if (this.kind === 'fn') {
            const pat = FN_PATTERNS[o && o.pattern] || FN_PATTERNS.police;
            this.running = 'strobe'; this._stop = false; this._say('Strobe starting...');
            const base = FLASH[o && o.rate] || FLASH.fast;
            // every: the time from one flash to the next (ms; 0 or less than a request takes: as fast as it goes)
            const flash = { on: o && o.flashMs ? flashTicks(o.flashMs) : base.on, gap: o && o.every != null ? Math.max(0, Math.min(2000, +o.every || 0)) : base.gap };
            const lightsKey = o && LIGHTS_KEYS.indexOf(o.lights) >= 0 ? o.lights : 'all';
            // _runPolice is the real headlight-LED-matrix routine (_setChannels + _fn('high', ...) every burst,
            // unconditionally) - it has no idea "Lights" was set to anything but the high beam, so routing into
            // it whenever this.mask exists regardless of lightsKey (every build before this one) meant Tails/
            // Reverse/Indicators still flashed the actual headlights on any car with real channel control learned,
            // silently ignoring the Lights row entirely (#265 - reported as "headlights still flash" on Tails).
            // Only all/high ever meant "the headlights are part of this show" in the first place (see LIGHTS_KEYS'
            // own comment above) - gated on that now, same as every other pattern already was via pat[lightsKey]
            if ((!o || !o.pattern || o.pattern === 'police') && this.mask && (lightsKey === 'all' || lightsKey === 'high')) {
                return this._runPolice(flash, MAX_MS, o);
            }
            const seq = pat[lightsKey] || pat.all;
            // no pattern here flashes parkL/parkR itself any more (Park's gone - #244), so this always holds them
            // on for a Tails run now; kept as a seq check anyway in case a future pattern reaches for them again
            const holdPark = lightsKey === 'tails' && !seq.includes('parkL') && !seq.includes('parkR');
            // unlimited (#245): no bulb/current risk flashing the body controller's own lamp functions this way
            // (unlike _runPolice's real LED-matrix current, there's nothing here to overheat), so o.unlimited just
            // skips the per-run time cap and runs until stop(), the settings toggle, or allowed() says no instead -
            // the budget/rest check (_resting(), above in _why()) still has to pass before a run can start, but
            // doesn't cut one short once it's going, so a long enough unlimited run can itself blow past it; the
            // next run after that waits out whatever _rest() sets from the run's real length, same as any other run
            const ms = o && o.unlimited ? Infinity : MAX_MS;
            return this._runFn(seq, flash, ms, 'Strobe', holdPark);
        }
        const head = !!this.head;
        // police: one headlight flashes, then the other, one write each (the fastest there is: ~200 ms a write)
        const pattern = o && (o.pattern === 'alternate' || o.pattern === 'police') ? (o.pattern === 'police' && !head ? 'alternate' : o.pattern) : 'both';
        const lights = o && o.lights === 'high' ? 'high' : 'all';
        const half = o && HALF_MS[o.rate] !== undefined ? HALF_MS[o.rate] : HALF_MS.normal;
        this.running = 'strobe'; this._stop = false; this._say('Strobe starting...');
        const t0 = this.now(), t = { keep: this.now() };
        let step = 0, end = null, states = null;
        try {
            if (head) {
                if (!(await this._sessions(0x03))) { end = ['Strobe: the headlights refused the diagnostic session', 'warn']; return; }
                const before = {};
                for (const a of this.sides) {
                    before[a] = await this._channels(a);
                    if (!before[a]) { end = ['Strobe: no channel reading from the headlight ' + hex([a]), 'warn']; return; }
                }
                if (!(await this._fitted())) { end = ['Strobe: the headlights\' lamp test did not answer', 'warn']; return; }
                if (lights === 'high' && !this.high.some((h) => this.fitted[this.sides[0]][h.ch - 1] && this.fitted[this.sides[0]][h.ch - 1].cur)) {
                    end = ['Strobe not started: the lamp test does not light the high beam\'s channels (Learn again)', 'warn']; return;
                }
                const hot = await this._hottest();
                if (hot !== null && hot >= HOT_C) { end = ['Strobe not started: the headlights are hot (' + hot + ' °C)', 'warn']; return; }
                t.hot = this.now();
                states = {};
                for (const a of this.sides) states[a] = this._states(before[a], a, lights);
                // back to the channels as they were at the end
                for (const a of this.sides) states[a].back = before[a];
                // police starts from dark
                if (pattern === 'police') {
                    const rs = await Promise.all(this.sides.map((a) => this._setChannels(a, states[a].off)));
                    if (rs.some((r) => r !== true)) { end = ['Strobe: refused (' + rs.find((r) => r !== true) + ')', 'warn']; return; }
                }
            } else {
                const r = await this._ask(BDC, 0x10, [0x03]);
                if (!r || r[0] !== 0x50) { end = ['Strobe: the body controller refused the diagnostic session', 'warn']; return; }
            }
            t.keep = this.now();
            const targets = head ? this.sides : [FL_L, FL_R];
            while (!this._stop) {
                const stopWhy = this.allowed(this.running);
                if (stopWhy) { end = ['Strobe stopped: ' + stopWhy, 'warn']; break; }
                if (this.now() - t0 > MAX_MS) { end = ['Strobe done (' + MAX_MS / 1000 + ' s)', 'dim']; break; }
                const on = step % 2 === 0, at = this.now();
                // both: both on, both off; alternate: left on right off, then the other way round
                const want = (i) => (pattern === 'both' ? on : (i === 0) === on);
                if (head && pattern === 'police') {
                    const a = this.sides[Math.floor(step / 2) % this.sides.length];
                    const r = await this._setChannels(a, states[a][on ? 'on' : 'off']);
                    if (r !== true) { end = ['Strobe stopped: refused (' + r + ')', 'warn']; break; }
                } else if (head) {
                    // both headlights at once
                    const rs = await Promise.all(targets.map((a, i) => this._setChannels(a, states[a][want(i) ? 'on' : 'off'])));
                    const bad = rs.find((r) => r !== true);
                    if (bad) { end = ['Strobe stopped: refused (' + bad + ')', 'warn']; break; }
                } else {
                    for (let i = 0; i < targets.length; i++) {
                        const r = await this._set(targets[i], want(i));
                        if (r !== true) { end = ['Strobe stopped: refused (' + r + ')', 'warn']; break; }
                    }
                }
                if (end) break;
                if (step === 0) {
                    // the first flash: the reading must say the high beams followed
                    let ok, seen = '';
                    if (head) {
                        // every channel lit or dark as written (the first side is "on" at the first step either way)
                        const now = await this._channels(this.sides[0]), want0 = states[this.sides[0]].on;
                        ok = !!now && now.every((c, i) => (c.cur > 0) === (want0[i].cur > 0));
                    } else {
                        const st = await this._status();
                        const v = targets.map((el) => this._lamp(st, el));
                        ok = !!st && v.every((x, i) => x === (pattern === 'both' || i === 0 ? 1 : 0));
                        seen = ' (status ' + v.join(' / ') + ')';
                    }
                    if (!ok) { end = ['Strobe stopped: the high beams did not follow' + seen, 'warn']; break; }
                    this._say('Strobe on · ' + (pattern === 'both' ? 'both together' : pattern === 'police' ? 'police' : 'left and right in turn'));
                }
                step++;
                if (head && this.now() - t.hot > HOT_EVERY_MS) {
                    const hot = await this._hottest();
                    t.hot = this.now();
                    if (hot !== null && hot >= HOT_C) { end = ['Strobe stopped: the headlights got hot (' + hot + ' °C)', 'warn']; break; }
                }
                if (half - (this.now() - at) > 0) {
                    await this._keep(t);
                    const left = half - (this.now() - at);
                    if (left > 0) await this.sleep(left);
                }
            }
            if (!end) end = ['Strobe stopped', 'dim'];
        } finally {
            if (head) {
                if (states) await Promise.all(this.sides.map((a) => this._setChannels(a, states[a].back)));
                await this._sessions(0x01);
            } else {
                await this._giveBack([FL_L, FL_R]);
            }
            this.running = null;
            if (step > 0) this._rest(t0);
            this.log.info('strobe: ' + (end ? end[0] : 'ended') + ' after ' + step + ' steps');
            this._say(end ? end[0] : 'Strobe stopped', end ? end[1] : 'dim');
        }
    }

    /** The light show for SHOW_MS: the body controller's own (BDC_G11, BDC_G05), or the headlights in turn. */
    show(o) { return this._held(() => this._show(o)); }
    async _show(o) {
        if (this.running) return;
        const why = !this.kind ? 'no headlight or lamp output control found' : this._resting() || this.allowed('show');
        if (why) { this._say('Light show not started: ' + why, 'warn'); return; }
        const s0 = this.now();
        if (this.kind === 'fn') {
            this.running = 'show'; this._stop = false; this._say('Light show starting...');
            const flash = o && o.rate === 'fast' ? { on: 10, gap: 0 } : { on: 15, gap: 150 };
            return this._runFn(SHOW_ORDER, flash, Math.min(SHOW_MS, o && o.ms || SHOW_MS), 'Light show');
        }
        const ms = Math.min(SHOW_MS, o && o.ms || SHOW_MS);
        const head = !!this.head;
        const cycle = o && o.rate === 'fast' ? 0x03 : 0x04;            // BDC: 50 or 100 ms between the two PWM values
        this.running = 'show'; this._stop = false; this._say('Light show starting...');
        let end = null, base = null;
        try {
            if (head) {
                if (!(await this._sessions(0x03))) { end = ['Light show: the headlights refused the diagnostic session', 'warn']; return; }
                base = {};
                for (const a of this.sides) {
                    const now = await this._channels(a);
                    if (!now) { base = null; end = ['Light show: no channel reading from the headlight ' + hex([a]), 'warn']; return; }
                    base[a] = { now, dark: now.map(() => ({ cur: 0, pwm: 0 })) };
                }
                if (!(await this._fitted())) { end = ['Light show: the headlights\' lamp test did not answer', 'warn']; return; }
                const hot = await this._hottest();
                if (hot !== null && hot >= HOT_C) { end = ['Light show not started: the headlights are hot (' + hot + ' °C)', 'warn']; return; }
                for (const a of this.sides) base[a].lit = this.fitted[a];
                this._say('Light show on');
                const t0 = this.now(), half = o && o.rate === 'fast' ? 0 : 200;
                let step = 0;
                while (!this._stop && this.now() - t0 < ms) {
                    const stopWhy = this.allowed(this.running);
                    if (stopWhy) { end = ['Light show stopped: ' + stopWhy, 'warn']; break; }
                    const at = this.now();
                    const rs = await Promise.all(this.sides.map((a, i) => this._setChannels(a, base[a][(step + i) % 2 === 0 ? 'lit' : 'dark'])));
                    const bad = rs.find((r) => r !== true);
                    if (bad) { end = ['Light show stopped: refused (' + bad + ')', 'warn']; break; }
                    step++;
                    const left = half - (this.now() - at);
                    if (left > 0) await this.sleep(left);
                }
            } else {
                const s = await this._ask(BDC, 0x10, [0x03]);
                if (!s || s[0] !== 0x50) { end = ['Light show: the body controller refused the diagnostic session', 'warn']; return; }
                const r = await this._ask(BDC, 0x2E, DISCO.concat([100, 0, cycle, 0, (ms >> 8) & 0xFF, ms & 0xFF, 0, 0]));
                if (!r || r[0] !== 0x6E) { end = ['Light show: the body controller refused (' + (r ? 'NRC ' + hex([r[2]]) : 'no answer') + ')', 'warn']; return; }
                this._say('Light show on');
                const t0 = this.now(), t = { keep: this.now() };
                while (!this._stop && this.now() - t0 < ms) {
                    const stopWhy = this.allowed(this.running);
                    if (stopWhy) { end = ['Light show stopped: ' + stopWhy, 'warn']; break; }
                    await this._keep(t);
                    await this.sleep(200);
                }
            }
            if (!end) end = [this._stop ? 'Light show stopped' : 'Light show done', 'dim'];
        } finally {
            if (head) {
                if (base) await Promise.all(this.sides.map((a) => this._setChannels(a, base[a].now)));
                await this._sessions(0x01);
            } else {
                // stopped early: a zero-length show ends it, and the default session drops it anyway
                if (end && !/done/.test(end[0])) await this._ask(BDC, 0x2E, DISCO.concat([0, 0, cycle, 0, 0, 0, 0, 0]));
                await this._ask(BDC, 0x10, [0x01]);
            }
            this.running = null;
            this._rest(s0);
            this.log.info('strobe: ' + (end ? end[0] : 'light show ended'));
            this._say(end ? end[0] : 'Light show stopped', end ? end[1] : 'dim');
        }
    }

    /**
     * OFF_ELS (SL_L/SL_R/KZL - the rear tail lights and number-plate light) held off via IOControl (_set/
     * _giveBack, kind offKind) until stop(), a refusal or allowed() saying no - the one function the car gives no
     * on-screen way to switch off itself, parked or not, and the piece LEUCHTEN_FUNKTION alone could never do
     * (see the file header). Wired up (#264) once identifyOff() confirmed these specific elements actually move
     * on the real car (CHANGED 1 -> 0, the body controller's own status read, not a guess). Unlike a strobe or
     * the light show, this is meant to run for as long as the person leaves it on, so it is not held to the "may
     * run" checks of start()/show() (no private-property warning, no parked-only rule) - just whether someone is
     * in the car, same as every other diagnostic session here (allowed('off'), gate('off') in main.js). Headlights,
     * brake and reverse stay out of reach of this toggle: forcing those off while actually driving would be
     * unsafe and illegal, and this one function code has no "off, but only while parked" variant to fall back to,
     * so it is left out rather than offered with a rule it can't enforce on its own (#226).
     */
    off() { return this._held(() => this._off()); }
    async _off() {
        if (this.running) return;
        if (this.kind !== 'fn') { this._say('Lights off: needs the body controller\'s light functions', 'warn'); return; }
        // LEUCHTEN_FUNKTION (_fn(), what every 'fn' write here uses) only ever pulses a function ON for a timed
        // interval and is let go by the body controller itself afterward (see the file header) - it has no "force
        // off" of its own. find()'s _findOffKind() checks, read-only, whether this BDC also answers the separate
        // digital-output control (kind 'bdc'/'g05', which does have a real on/off state) - without that, this
        // can't actually do anything yet, so say so and stop rather than spin.
        if (!this.offKind) {
            this._say('Lights off: not possible yet on this car - LEUCHTEN_FUNKTION can only flash a light on, not hold it off', 'warn');
            return;
        }
        // same rule as off()'s own doc comment: only checked against someone being in the car, not the "may run"
        // checks start()/show() use (gate('off') in main.js skips the private-property/parked-only rules for this
        // one) - this is meant to be left on indefinitely, not run for a timed session
        const why = this.allowed('off');
        if (why) { this._say('Lights off not started: ' + why, 'warn'); return; }
        this.running = 'off'; this._stop = false;
        let end = null;
        try {
            const r = await this._ask(BDC, 0x10, [0x03]);
            if (!r || r[0] !== 0x50) { end = ['Lights off: the body controller refused the diagnostic session', 'warn']; return; }
            // crash-safe recovery marker (journal.js, extended #264 to carry an IOControl hold, not just fn
            // names), written before the first off write - a crash/restart mid-hold leaves something recover()
            // can release with _giveBack instead of needing a manual power cycle, same idea as _runFn's own marker
            this.journal.mark([], { kind: this.offKind, els: OFF_ELS });
            // OFF_ELS (#264): SL_L/SL_R (rear tail lights) and KZL (number-plate light) - confirmed changed (1 ->
            // 0) by the body controller's own status read via identifyOff() on the real car, not a guess. POL
            // (front position light) was tried too and did not change on this car, so it's left out here even
            // though it's still the best-evidenced guess at the *name* "parkL/parkR" - what actually moves when
            // this car's own dash button or remote would switch Standlicht off is these three, and that's what
            // this toggle is for.
            let anyOk = false;
            for (const el of OFF_ELS) { if ((await this._set(el, false, this.offKind)) === true) anyOk = true; }
            if (!anyOk) { end = ['Lights off: every write was refused - nothing actually held off', 'warn']; return; }
            this._say('Lights off: on');
            const t = { keep: this.now() };
            while (!this._stop) {
                const stopWhy = this.allowed(this.running);
                if (stopWhy) { end = ['Lights off stopped: ' + stopWhy, 'warn']; break; }
                await this._keep(t);
                await this.sleep(500);
            }
            if (!end) end = ['Lights off stopped', 'dim'];
        } finally {
            // _giveBack closes the diagnostic session itself (RCTECU release + back to the default session) -
            // nothing else to tear down here even if the session was never actually opened (every _ask before
            // it would just come back "no answer", same as a refusal partway through a normal run)
            await this._giveBack(OFF_ELS, this.offKind);
            this.journal.clear();
            this.running = null;
            this.log.info('strobe: ' + (end ? end[0] : 'Lights off ended'));
            this._say(end ? end[0] : 'Lights off stopped', end ? end[1] : 'dim');
        }
    }

    /**
     * Which of offKind's elements is actually parkL/parkR, one at a time: hold a candidate off for
     * IDENTIFY_SECS, give it back, move to the next - watch the car and note which one (if any) actually made
     * the running/position lights go dark. POL (Position light) is the real term for "the running/position
     * lights" and is tried first (#263 - this file originally stopped its search at 8 elements and never knew
     * POL, at 09/0A, existed); SL (rear tail light) and KZL (number-plate light) follow (#264) - a BMW's
     * Standlicht/"parking lights" circuit usually covers the rear lights and plate lamp along with the front
     * position lights, not the front pair alone, so parkL/parkR plausibly needs more than one element here; SML
     * (side marker, if fitted) and TFL (Tagfahrlicht, daytime running light) come after as the next-most-plausible
     * pairs; AL (low beam) is a last resort tried after all of those came up negative on the real car (#249) -
     * though that negative result predates the g05 write-format fix (#263), so it may be worth another look now
     * that writes can actually reach the car instead of being refused outright. FL (high beam) is excluded
     * outright, not plausible at all. Checks, before writing anything, that at least one candidate reads "on" to
     * begin with (#264) - a car that isn't actually running has no accessory power to these lamps at all (see
     * d6b82b6's own finding for parkL/parkR specifically), so every candidate would read as "no change" regardless
     * of which one is right, and the run would tell you nothing. Same shape as _testHighBeam(): report back which
     * step (by number) did it, or none, and that gets wired into _off() next rather than guessed.
     */
    identifyOff() { return this._held(() => this._identifyOff()); }
    async _identifyOff() {
        if (this.running) return;
        if (!this.offKind) { this._say('Lights off: identify needs a car that answered the digital-output status read', 'warn'); return; }
        const why = this.allowed('strobe');
        if (why) { this._say('Lights off: identify not started: ' + why, 'warn'); return; }
        this.running = 'offid'; this._stop = false;
        let end = null, accepted = 0, refused = 0;
        const changed = [];   // candidates where the BDC's OWN status read shows the bit actually flipped - no
                               // need for anyone to watch the car at all, day or night, in person or on a phone:
                               // this is the body controller reporting its own state back to us (#253)
        try {
            const r = await this._ask(BDC, 0x10, [0x03]);
            if (!r || r[0] !== 0x50) { end = ['Lights off: identify - the body controller refused the diagnostic session', 'warn']; return; }
            // baseline check (#264): if every candidate this test can see already reads off before a single write
            // goes out, an "off" write to the real element would show no change either, same as a write to the
            // wrong element - this file's own history (#231/d6b82b6) already found that parkL/parkR specifically
            // "do nothing without the running lights' own accessory power" with the engine not running, and the
            // diagnostic write is still acknowledged either way, so there is no refusal to catch that. Saves
            // running the whole loop for a result that can't mean anything, and says plainly why
            const baseline = await this._status(this.offKind);
            if (baseline && !OFF_CANDIDATES.some((c) => this._lamp(baseline, c.el, this.offKind) !== 0)) {
                end = ['Lights off: identify needs these lights actually lit first - every one of them already reads off, so turning them off can\'t show a change either way. Start the engine (not just wake the screen) and run it again', 'warn'];
                return;
            }
            for (let i = 0; i < OFF_CANDIDATES.length; i++) {
                if (this._stop) break;
                const stopWhy = this.allowed(this.running);
                if (stopWhy) { end = ['Lights off: identify stopped: ' + stopWhy, 'warn']; break; }
                const c = OFF_CANDIDATES[i];
                this._say('Lights off: identify ' + (i + 1) + '/' + OFF_CANDIDATES.length + ' - ' + c.label
                    + ' off for ' + IDENTIFY_SECS + 's - watch the car if you want to, but it also self-checks now', 'dim');
                const before = await this._status(this.offKind);
                const beforeV = this._lamp(before, c.el, this.offKind);
                const res = await this._set(c.el, false, this.offKind);
                if (res !== true) {
                    refused++;
                    // shown on screen, not just logged: a refusal and "accepted but nothing visibly changed" look
                    // identical to someone watching the car unless this says which one happened (#252)
                    this._say('Lights off: identify ' + (i + 1) + '/' + OFF_CANDIDATES.length + ' - ' + c.label
                        + ' refused (' + res + '), skipping', 'warn');
                    this.log.info('strobe: identify ' + c.label + ' refused (' + res + ')');
                    await this.sleep(1200);   // long enough to actually read before the next candidate's note replaces it
                } else {
                    accepted++;
                    await this.sleep(250);   // give the BDC a moment to update its own status before reading it back
                    const after = await this._status(this.offKind);
                    const afterV = this._lamp(after, c.el, this.offKind);
                    if (beforeV !== null && afterV !== null && beforeV !== afterV) {
                        changed.push(c);
                        this._say('Lights off: identify ' + (i + 1) + '/' + OFF_CANDIDATES.length + ' - ' + c.label
                            + ': the body controller itself reports this one changed (' + beforeV + ' -> ' + afterV + ')!', 'warn');
                        this.log.info('strobe: identify ' + c.label + ' CHANGED (' + beforeV + ' -> ' + afterV + ')');
                        await this.sleep(1500);
                    }
                    const t0 = this.now();
                    while (!this._stop && this.now() - t0 < IDENTIFY_SECS * 1000) await this.sleep(200);
                    await this._giveBack([c.el], this.offKind);
                    await this.sleep(500);   // a clear gap before the next candidate, so two in a row aren't mistaken for one
                }
            }
            // the counts (and any confirmed change) make the final note self-contained - diagnosable from one
            // screenshot after the run, without having had to catch every step live or watch the car at all
            if (!end) {
                if (this._stop) end = ['Lights off: identify stopped', 'dim'];
                else if (changed.length) end = ['Lights off: identify done - ' + changed.map((c) => c.label).join('; ') + ' confirmed changed by the body controller\'s own status - this is probably it', 'warn'];
                else if (accepted === 0) end = ['Lights off: identify done - every candidate was refused (' + refused + '/' + OFF_CANDIDATES.length + '), none were actually tried on the car', 'warn'];
                else end = ['Lights off: identify done (' + accepted + ' accepted' + (refused ? ', ' + refused + ' refused' : '')
                    + ') - the body controller\'s own status read showed no change for any of them, and nobody needs to have watched the car for that to be the answer', 'dim'];
            }
        } finally {
            await this._ask(BDC, 0x10, [0x01]);
            this.running = null;
            this.log.info('strobe: ' + (end ? end[0] : 'identify ended'));
            this._say(end ? end[0] : 'Lights off: identify stopped', end ? end[1] : 'dim');
        }
    }

    /**
     * HIGH_BEAM_TRIES, one at a time in the left headlight module only (0x43), each held LV_SECS seconds then let
     * go by itself - watch the car and note which (if any) actually looked like a real full-bright high beam, same
     * as F.high already gives through _setChannels on a car where this.mask is found. Only makes sense where it
     * isn't: this car has no mask (#246), so F.high only ever reaches the body controller, which this app's own
     * log shows accepted every time but never confirms the lamp itself lit at all, let alone at full brightness.
     */
    testHighBeam() { return this._held(() => this._testHighBeam()); }
    async _testHighBeam() {
        if (this.running) return;
        if (this.kind !== 'fn') { this._say('Test high beam: needs the body controller\'s light functions', 'warn'); return; }
        if (this.mask) { this._say('Test high beam: this car already has real headlight channel control', 'warn'); return; }
        const why = this.allowed('strobe');
        if (why) { this._say('Test high beam not started: ' + why, 'warn'); return; }
        this.running = 'testhigh'; this._stop = false;
        const left = SIDES[0];
        let end = null, tried = 0;
        const lit = [];   // modes the headlight module actually accepted (logged, not just shown on screen)
        try {
            const r = await this._ask(left, 0x10, [0x03]);
            if (!r || r[0] !== 0x50) { end = ['Test high beam: the left headlight refused the diagnostic session', 'warn']; return; }
            for (const fn of HIGH_BEAM_TRIES) {
                if (this._stop) break;
                const stopWhy = this.allowed(this.running);
                if (stopWhy) { end = ['Test high beam stopped: ' + stopWhy, 'warn']; break; }
                this._say('Testing high beam mode ' + hex([fn]) + ' of ' + HIGH_BEAM_TRIES.map((x) => hex([x])).join('/')
                    + ' - watch the left headlight', 'dim');
                const res = await this._lv(left, fn, LV_SECS);
                tried++;
                if (res !== true) { this.log.info('strobe: test high beam ' + hex([fn]) + ' refused (' + res + ')'); continue; }
                lit.push(hex([fn]));
                this.log.info('strobe: test high beam ' + hex([fn]) + ' accepted - watch for which one lit up brightest');
                const t0 = this.now();
                while (!this._stop && this.now() - t0 < LV_SECS * 1000 + 500) await this.sleep(200);
            }
            if (!end) {
                end = [this._stop ? 'Test high beam stopped'
                    : lit.length ? 'Test high beam done - accepted: ' + lit.join(', ') + ' - which one looked brighter?'
                    : 'Test high beam: every mode refused', 'dim'];
            }
        } finally {
            await this._lv(left, 0, 0);
            await this._ask(left, 0x10, [0x01]);
            this.running = null;
            this.log.info('strobe: ' + (end ? end[0] : 'test high beam ended'));
            this._say(end ? end[0] : 'Test high beam stopped', end ? end[1] : 'dim');
        }
    }

    /** The high beam's channels: what lights up on the first headlight while the high beam is switched on (reads only). */
    learn() { return this.head ? this._held(() => this._learn()) : Promise.resolve(null); }
    async _learn() {
        if (this.running || !this.head) return null;
        this.running = 'learn'; this._stop = false;
        this._say('Learning: switch the high beam on with the stalk now (' + LEARN_MS / 1000 + ' s)', 'warn');
        const a = this.sides[0], t0 = this.now();
        let found = null, before = null;
        try {
            before = await this._channels(a);
            while (before && !this._stop && this.now() - t0 < LEARN_MS) {
                await this.sleep(300);
                const now = await this._channels(a);
                if (!now) continue;
                const lit = [];
                now.forEach((c, i) => { if (c.cur > 0 && c.pwm > 0 && before[i].cur === 0) lit.push(i); });
                if (lit.length) {
                    // a moment more for the channels to settle, then the brighter reading
                    await this.sleep(600);
                    const again = await this._channels(a) || now;
                    found = lit.map((i) => ({ ch: i + 1, cur: Math.max(now[i].cur, again[i].cur), pwm: Math.max(now[i].pwm, again[i].pwm) }));
                    break;
                }
            }
        } finally {
            this.running = null;
        }
        if (found) {
            this.learned = found;
            this.log.info('strobe: high beam learned on channels ' + found.map((c) => c.ch + ' (' + c.cur * 10 + ' mA ' + c.pwm + ' %)').join(', '));
            this.emit('learned', found);
            this._say('High beam learned: channel ' + found.map((c) => c.ch).join(', ') + '. Switch it off again.');
        } else {
            this._say(!before ? 'Learn: no channel reading from the headlight' : this._stop ? 'Learn stopped' : 'Learn: no high beam seen (was it on already?)', 'warn');
        }
        return found;
    }

    stop() { this._stop = true; }
}

/*
 * Whether the strobe and the light show may run now: switched on in the settings and someone in the car; the light show
 * (every headlight LED against all dark) also only with the car standing still. The high beam strobe may run while driving.
 *   gateChecks({ setting, away, moving }) -> [[label, ok, why, only], ...]   (only: the check is for that one alone)
 *   gateWhy(checks, what) -> null (what - 'strobe', 'show', 'learn' - may run) | why not
 * moving: kit/parked.js's moving() - a speed over 3 km/h, and quiet after driving counts as moving until a speed is read again.
 */
function gateChecks(o) {
    return [
        ['Switched on in the settings', o.setting === true],
        ['Someone in the car', !o.away],
        ['The car standing still (light show)', !o.moving, null, 'show'],
    ];
}
const gateWhy = (checks, what) => { const c = checks.find((x) => !x[1] && (!x[3] || x[3] === what)); return c ? c[0].toLowerCase() + ': no' : null; };

module.exports = { gateChecks, gateWhy, Strobe, KINDS, HEAD, F, FN_PATTERNS, LIGHTS_KEYS, FLASH, POLICE_ORDERS, flashTicks, SIDES, FL_L, FL_R, HALF_MS, MAX_MS, SHOW_MS, statusIndex };
