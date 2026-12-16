#!/usr/bin/env node
// Draws app/icon.png (512x423, the Tizen TV icon size): a dark tile with a speaker dot and three sound arcs.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const W = 512, H = 423;
const px = Buffer.alloc(W * H * 4);

function blend(x, y, r, g, b, a) {
    if (x < 0 || y < 0 || x >= W || y >= H || a <= 0) return;
    const i = (y * W + x) * 4, k = Math.min(1, a), ia = 1 - k;
    px[i] = Math.round(r * k + px[i] * ia);
    px[i + 1] = Math.round(g * k + px[i + 1] * ia);
    px[i + 2] = Math.round(b * k + px[i + 2] * ia);
    px[i + 3] = Math.round(255 * k + px[i + 3] * ia);
}

// background: diagonal gradient, rounded corners
const R = 64;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const cx = Math.min(Math.max(x, R), W - 1 - R), cy = Math.min(Math.max(y, R), H - 1 - R);
    const d = Math.hypot(x - cx, y - cy), a = Math.max(0, Math.min(1, R - d + 0.5));
    const t = (x / W + y / H) / 2;
    blend(x, y, 24 + 30 * t, 22 + 10 * t, 40 + 50 * t, a);
}

const ox = 176, oy = H / 2;
// speaker dot
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = Math.hypot(x - ox, y - oy);
    blend(x, y, 255, 214, 170, Math.max(0, Math.min(1, 30 - d + 0.5)));
}
// arcs: right half rings, fading outwards
[[78, 1], [134, 0.78], [190, 0.56]].forEach(([radius, alpha]) => {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const dx = x - ox, dy = y - oy, d = Math.hypot(dx, dy);
        const ang = Math.atan2(dy, dx);
        if (Math.abs(ang) > 0.85) continue;
        const edge = Math.min(1, (0.85 - Math.abs(ang)) * d);
        const a = Math.max(0, Math.min(1, 13 - Math.abs(d - radius) + 0.5)) * alpha * edge;
        blend(x, y, 255, 226 - (radius - 78) * 0.3, 190 - (radius - 78) * 0.4, a);
    }
});

function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(td) : crc32(td));
    return Buffer.concat([len, td, crc]);
}
function crc32(buf) {
    let c = 0xffffffff;
    for (const byte of buf) { c ^= byte; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; }
    return (c ^ 0xffffffff) >>> 0;
}
const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) px.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, {level: 9})), chunk('IEND', Buffer.alloc(0))]);
const out = path.join(__dirname, '..', 'app', 'icon.png');
fs.writeFileSync(out, png);
console.log(out, png.length, 'bytes');
