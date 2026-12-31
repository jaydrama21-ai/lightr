'use strict';
/** Synthetic now-playing data: three tracks on a loop, each a few minutes "long", so the position bar,
 *  marquee and track-change pulse all have something to show without a car. */
const TRACKS = [
    { title: 'Autobahn', artist: 'Kraftwerk', album: 'Autobahn', duration: 290000 },
    { title: 'Redline', artist: 'M Division', album: 'Shift Points', duration: 221000 },
    { title: 'Night Drive', artist: 'The Midnight', album: 'Endless Summer', duration: 256000 },
];
class Demo {
    constructor() { this.t0 = Date.now(); this.i = -1; this.at = 0; this.pick(); }
    pick() { this.i = (this.i + 1) % TRACKS.length; this.at = Date.now(); }
    track() {
        const now = Date.now();
        let elapsed = now - this.at;
        if (elapsed >= TRACKS[this.i].duration) { this.pick(); elapsed = 0; }
        const tr = TRACKS[this.i];
        return { title: tr.title, artist: tr.artist, album: tr.album, duration: tr.duration, position: elapsed, positionAt: now, playing: true, coverFile: null, from: 'demo', score: 99 };
    }
}
module.exports = Demo;
