#!/usr/bin/env node
// Draws a made-up album cover (640x640 PNG) for the fake relay and the README screenshot: a dusk sky, a low sun and
// layered hills. Usage: node tools/make-demo-cover.cjs [out.png]   (default: docs/demo-cover.png)
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 640;
const out = path.resolve(process.argv[2] || path.join(__dirname, '..', 'docs', 'demo-cover.png'));
const px = Buffer.alloc(S * S * 3);

const mix = (a, b, t) => a + (b - a) * t;
const mixRgb = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const smooth = (e0, e1, x) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

// sky: deep blue at the top, through violet and rose to a warm horizon
const SKY = [[18, 16, 52], [64, 30, 96], [176, 64, 112], [246, 140, 96], [255, 206, 140]];
function sky(y) {
    const t = Math.min(1, y / (S * 0.62)) * (SKY.length - 1), i = Math.min(SKY.length - 2, Math.floor(t));
    return mixRgb(SKY[i], SKY[i + 1], t - i);
}
// hills: back to front, each darker and closer to the bottom
const HILLS = [
    {base: 0.60, amp: 0.035, freq: 2.1, phase: 0.4, rgb: [120, 52, 104]},
    {base: 0.68, amp: 0.045, freq: 1.6, phase: 2.2, rgb: [74, 34, 86]},
    {base: 0.77, amp: 0.05, freq: 2.7, phase: 4.1, rgb: [40, 22, 62]},
    {base: 0.87, amp: 0.04, freq: 1.3, phase: 1.1, rgb: [20, 12, 36]}
];
const sun = {x: S * 0.56, y: S * 0.57, r: S * 0.16};

for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
        let c = sky(y);
        // the sun, with a soft halo and a few horizontal bands cut out of its lower half
        const d = Math.hypot(x - sun.x, y - sun.y);
        const halo = Math.exp(-Math.max(0, d - sun.r) / (S * 0.12)) * 0.55;
        c = mixRgb(c, [255, 190, 130], halo);
        const band = y > sun.y && Math.sin((y - sun.y) / (S * 0.012)) > 0.55 - (y - sun.y) / (S * 0.2);
        const disc = (1 - smooth(sun.r - 1.5, sun.r + 1.5, d)) * (band ? 0 : 1);
        c = mixRgb(c, mixRgb([255, 236, 170], [255, 132, 108], smooth(sun.y - sun.r, sun.y + sun.r, y)), disc);
        // hills over everything
        for (const h of HILLS) {
            const top = S * (h.base + h.amp * Math.sin(x / S * Math.PI * h.freq + h.phase) + h.amp * 0.4 * Math.sin(x / S * Math.PI * h.freq * 3.1 + h.phase * 2));
            const cover = smooth(top - 1, top + 1, y);
            if (cover > 0) c = mixRgb(c, mixRgb(h.rgb, [12, 8, 24], smooth(top, S, y) * 0.5), cover);
        }
        // a little grain, so it looks printed rather than rendered
        const n = ((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1) * 6;
        const i = (y * S + x) * 3;
        px[i] = Math.max(0, Math.min(255, Math.round(c[0] + n)));
        px[i + 1] = Math.max(0, Math.min(255, Math.round(c[1] + n)));
        px[i + 2] = Math.max(0, Math.min(255, Math.round(c[2] + n)));
    }
}

// PNG: 8-bit RGB, filter 0 on every row
function crc32(buf) {
    let c, crc = 0xffffffff;
    for (let n = 0; n < buf.length; n++) {
        c = (crc ^ buf[n]) & 0xff;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4), crc = Buffer.alloc(4), td = Buffer.concat([Buffer.from(type), data]);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
const raw = Buffer.alloc(S * (S * 3 + 1));
for (let y = 0; y < S; y++) px.copy(raw, y * (S * 3 + 1) + 1, y * S * 3, (y + 1) * S * 3);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 2;
fs.mkdirSync(path.dirname(out), {recursive: true});
fs.writeFileSync(out, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, {level: 9})), chunk('IEND', Buffer.alloc(0))]));
console.log('wrote ' + out);
