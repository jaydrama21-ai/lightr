'use strict';
// Crash-safe recovery marker for Strobe's _runFn, modelled on Light Show's recovery journal
// (NamelsMissing/mgu-apps, apps/light_show/journal.js) but scoped down to what strobe.js
// actually needs: it only covers the seq-based fn patterns in _runFn (Strobe/Chase/Tails/Police,
// and the parkL/parkR hold) - _runPolice's own headlight-channel control already has its own
// release path (_giveBack) and isn't touched here.
//
// Written BEFORE the first fn write of a run (every function name the pattern might use, known
// upfront from seq), removed only once _runFn's own finally block has sent the off request for
// everything it used and tried to restore the default session. If the process dies in between
// (crash, OOM kill, head-unit restart) the marker survives on disk; the next Strobe construction
// reads it and fires a best-effort recovery (same off + default-session requests _runFn's finally
// already sends) instead of leaving an output stuck until someone happens to power-cycle the car -
// the manual fix that was needed for the one fault-latch case this is meant to catch automatically.
const fs = require('fs');
const path = require('path');

class Journal {
    constructor(dataDir, log) {
        this.file = dataDir ? path.join(dataDir, 'strobe_recovery.json') : null;
        this.log = log || console;
        this.value = null;
        if (this.file) {
            try { this.value = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
            catch (e) {
                if (e.code !== 'ENOENT') { this.log.warn('strobe: recovery marker unreadable: ' + (e.message || e)); this.value = { corrupted: true }; }
            }
        }
    }
    pending() { return !!this.value; }
    /** What to release, or null if there's nothing (or the marker can't be read). */
    control() {
        if (!this.value || this.value.corrupted) return null;
        const names = Array.isArray(this.value.names) ? this.value.names.filter((n) => typeof n === 'string') : null;
        if (!names || !names.length) return null;
        return { names };
    }
    /** Write BEFORE the first fn write of a run. names: every function this run might use (parkL/parkR included when held). */
    mark(names) {
        if (!this.file) return;
        const value = { names: Array.from(new Set(names)), at: new Date().toISOString() };
        try {
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(value));
            fs.renameSync(this.file + '.tmp', this.file);
            this.value = value;
        } catch (e) { this.log.warn('strobe: could not write recovery marker: ' + (e.message || e)); }
    }
    /** Remove once every touched function has had its off request sent and the default session restore was attempted. */
    clear() {
        if (this.file) {
            try { fs.unlinkSync(this.file); } catch (e) { if (e.code !== 'ENOENT') this.log.warn('strobe: could not clear recovery marker: ' + (e.message || e)); }
        }
        this.value = null;
    }
}
module.exports = Journal;
