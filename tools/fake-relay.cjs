// Stand-in for the TV service when working on the screen on a PC: serves app/ on http://127.0.0.1:8929 and plays a
// made-up track (chords with a beat) with a cover, title and timeline, the way service/main.js would relay one.
// Usage: node tools/fake-relay.cjs [cover.jpg|png]   then open http://127.0.0.1:8929/?debug and click once (audio start).
// The default cover is docs/demo-cover.png (tools/make-demo-cover.cjs); the track and artist are made up.
'use strict';
const fs = require('fs');
const path = require('path');
const {Relay} = require('../app/service/relay.js');
const {nowUs} = require('../app/service/clock.js');

const RATE = 48000, CHUNK_FRAMES = 1200, LEAD_US = 1200000, DUR_MS = 200000;
const coverPath = process.argv[2] || path.join(__dirname, '..', 'docs', 'demo-cover.png');
const relay = new Relay({port: 8929, staticDir: path.join(__dirname, '..', 'app'), clock: nowUs});
relay.setArt({data: fs.readFileSync(coverPath), type: /\.png$/i.test(coverPath) ? 'image/png' : 'image/jpeg'});

const startUs = nowUs() + LEAD_US;
const state = () => ({type: 'state', mode: 'playing', title: 'Low Sun Over Static', artist: 'The Demo Tones', album: 'Fake Relay Sessions',
    source: 'AirPlay', progress: {pos_ms: 30000, dur_ms: DUR_MS, rate: 1, at_us: startUs}, artVer: 1, hasArt: true,
    player: 'Samsung TV', connected: true});

relay.on('connect', conn => { conn.sendJson(state()); conn.sendJson({type: 'volume', volume: 40, muted: false}); });
relay.on('message', (m, conn) => {
    if (m.type === 'ready') conn.sendJson({type: 'stream', format: {codec: 'pcm', sample_rate: RATE, channels: 2, bit_depth: 16}});
    if (m.type === 'stats') console.log('stats', JSON.stringify(m));
});

// Music-ish signal: a bright chord (a few harmonics each) that changes every 2 s, a kick on every beat, an open hi-hat
// on the off-beats and a little air on top, so every band of the spectrum has something to show.
const CHORDS = [[220, 277.2, 329.6], [196, 246.9, 293.7], [174.6, 220, 261.6], [196, 246.9, 329.6]];
let frame = 0, nextUs = startUs;
function chunk() {
    const buf = Buffer.alloc(CHUNK_FRAMES * 4);
    for (let i = 0; i < CHUNK_FRAMES; i++, frame++) {
        const t = frame / RATE, beat = t % 0.5, chord = CHORDS[Math.floor(t / 2) % CHORDS.length];
        let v = 0;
        for (const f of chord) for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f * h * t) * 0.1 / h;
        v += Math.sin(2 * Math.PI * (50 + 80 * Math.exp(-beat * 30)) * beat) * Math.exp(-beat * 9) * 0.5;
        v += (Math.random() * 2 - 1) * (Math.exp(-((t + 0.25) % 0.5) * 12) * 0.3 + 0.03);
        const s = Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
        buf.writeInt16LE(s, i * 4); buf.writeInt16LE(s, i * 4 + 2);
    }
    return buf;
}
relay.start(() => {
    console.log('fake relay on http://127.0.0.1:8929/?debug');
    setInterval(() => {
        while (nextUs < nowUs() + LEAD_US) {
            relay.audio(nextUs, chunk());
            nextUs += CHUNK_FRAMES / RATE * 1e6;
        }
    }, 20);
});
