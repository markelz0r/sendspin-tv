// The spectrum bars and the cover's glow, moved by the compositor at the screen's own frame rate.
//
// The TV's page thread manages only a few updates a second and stalls for a third of a second now and then, so nothing here
// is drawn from it frame by frame. The audio arrives about a second before it is heard, so the bars are worked out ahead:
// an FFT of the PCM itself 30 times a second of audio, handed over in half-second pieces as Web Animations (keyframes of
// transform/opacity, linear in between) whose start is the moment that audio is heard. The compositor plays them on its
// own thread at 60 fps; the page only has to keep half a second ahead. Chrome takes an animation to the compositor only
// while it is the element's one running animation of that property, hence the 'solo' way below.
(function (root) {
    'use strict';

    var FPS = 30;                 // spectrum frames per second of audio; the compositor interpolates between them
    var SEG_FRAMES = 15;          // frames per animation piece (0.5 s)
    var N = 2048;                 // FFT size, as the AnalyserNode had
    var RING = 1 << 18;           // samples kept (about 6 s)
    var MIN_HZ = 50, MAX_HZ = 14000;
    var SMOOTH = 0.55;            // the AnalyserNode's smoothingTimeConstant
    var RISE = 0.5, FALL = 0.12;  // bars: rise fast, fall slowly (per frame)
    var GLOW_RISE = 0.12, GLOW_FALL = 0.03;
    var REST = 0.04;              // a bar's height when silent
    var REST_MS = 700;            // how long the bars take to settle when the music stops

    // ---------- FFT (radix 2, in place) ----------
    var LOG2N = Math.round(Math.log(N) / Math.LN2);
    var rev = new Uint32Array(N), cosT = new Float32Array(N / 2), sinT = new Float32Array(N / 2), win = new Float32Array(N);
    (function () {
        for (var i = 0; i < N; i++) {
            var r = 0;
            for (var b = 0; b < LOG2N; b++) if (i & (1 << b)) r |= 1 << (LOG2N - 1 - b);
            rev[i] = r;
            var x = i / N;                                          // Blackman, as Web Audio's analyser
            win[i] = 0.42 - 0.5 * Math.cos(2 * Math.PI * x) + 0.08 * Math.cos(4 * Math.PI * x);
        }
        for (var k = 0; k < N / 2; k++) { cosT[k] = Math.cos(2 * Math.PI * k / N); sinT[k] = -Math.sin(2 * Math.PI * k / N); }
    })();
    var re = new Float32Array(N), im = new Float32Array(N);
    function fft() {
        var i, j, t;
        for (i = 0; i < N; i++) { j = rev[i]; if (j > i) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
        for (var size = 2; size <= N; size <<= 1) {
            var half = size >> 1, step = N / size;
            for (i = 0; i < N; i += size) {
                for (j = 0; j < half; j++) {
                    var k = j * step, wr = cosT[k], wi = sinT[k], a = i + j, b = a + half;
                    var xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - xr; im[b] = im[a] - xi;
                    re[a] += xr; im[a] += xi;
                }
            }
        }
    }

    function Viz(options) {
        this.bars = options.bars;             // elements, animated with transform: scaleY()
        this.glow = options.glow;             // element, animated with opacity
        this.toPerf = options.toPerf;         // service microseconds -> performance.now() milliseconds
        this.delayMs = options.delayMs || 0;
        this.n = this.bars.length;
        this.ring = new Float32Array(RING);
        this.mag = new Float32Array(N / 2);
        this.shown = new Float32Array(this.n);
        this.glowShown = 0;
        this.live = [];                       // pieces still needed: {start, end, keys, glowKeys, anims, rest, shown, glow}
        this.mode = options.mode === 'pieces' ? 'pieces' : 'solo';
        this.solo = [];                       // 'solo': the one animation each bar (and the glow) has
        this.stats = {segments: 0, late: 0, slack: null};
        this.format = null;
        this.reset();
    }

    Viz.prototype.reset = function () {
        this.write = 0;                       // absolute index of the next sample to arrive
        this.t0 = null;                       // performance time (ms) at which absolute sample 0 is heard
        this.seg = null;                      // absolute sample index where the next piece starts
        this.mag.fill(0);
        this.ring.fill(0);
    };

    Viz.prototype.start = function (format) {
        this.format = format;
        this.rate = format.sample_rate;
        this.hop = this.rate / FPS;
        this.edges = null;
        this.reset();
    };

    // Stream cleared or ended: the audio already handed over will not be heard, so its pieces go; the bars settle from
    // where the piece on screen leaves them, and the next audio starts a fresh timeline.
    Viz.prototype.clear = function () {
        var now = root.performance.now();
        var popped = false;
        while (this.live.length > 1 && this.live[this.live.length - 1].start > now) {
            var gone = this.live.pop();
            for (var i = 0; i < gone.anims.length; i++) gone.anims[i].cancel();
            popped = true;
        }
        var last = this.live[this.live.length - 1];
        if (last) { this.shown.set(last.shown); this.glowShown = last.glow; }
        if (popped && this.mode === 'solo') this.build();
        this.reset();
        this.settle();
    };

    Viz.prototype.push = function (timeUs, view) {
        var f = this.format;
        if (!f || f.bit_depth !== 16 || view.byteOffset % 2) return;
        var ch = f.channels, frames = Math.floor(view.byteLength / (2 * ch));
        var at = this.toPerf(timeUs) + this.delayMs, rate = this.rate;
        if (this.t0 === null || Math.abs(this.t0 + this.write / rate * 1000 - at) > 5) {
            // first audio, or a jump in the stamps: line the timeline up with this chunk and start pieces here
            this.t0 = at - this.write / rate * 1000;
            this.seg = this.write;
        }
        var s16 = new Int16Array(view.buffer, view.byteOffset, frames * ch), ring = this.ring, w = this.write;
        for (var i = 0; i < frames; i++, w++) {
            var v = 0;
            for (var c = 0; c < ch; c++) v += s16[i * ch + c];
            ring[w & (RING - 1)] = v / (32768 * ch);
        }
        this.write = w;
        this.produce();
    };

    // Band edges in FFT bins for `n` log-spaced bands, as the old AnalyserNode drawing had them.
    Viz.prototype.bandEdges = function () {
        if (this.edges) return this.edges;
        var binHz = this.rate / N, lo = Math.log(MIN_HZ), hi = Math.log(MAX_HZ), e = [];
        for (var i = 0; i < this.n; i++) {
            var a = Math.floor(Math.exp(lo + (hi - lo) * i / this.n) / binHz);
            e.push([a, Math.min(N / 2, Math.max(a + 1, Math.floor(Math.exp(lo + (hi - lo) * (i + 1) / this.n) / binHz)))]);
        }
        return (this.edges = e);
    };

    // One spectrum frame for the window that ends at absolute sample `end`: bar targets 0..1, into `out`.
    Viz.prototype.frame = function (end, out) {
        var ring = this.ring, mag = this.mag, i;
        for (i = 0; i < N; i++) {
            var idx = end - N + i;
            re[i] = idx >= 0 ? ring[idx & (RING - 1)] * win[i] : 0;
            im[i] = 0;
        }
        fft();
        for (i = 0; i < N / 2; i++) {
            var m = Math.sqrt(re[i] * re[i] + im[i] * im[i]) / N;
            mag[i] = SMOOTH * mag[i] + (1 - SMOOTH) * m;
        }
        var edges = this.bandEdges();
        for (var b = 0; b < this.n; b++) {
            var sum = 0, cnt = 0;
            for (var k = edges[b][0]; k < edges[b][1]; k++) { sum += mag[k] * mag[k]; cnt++; }
            var db = sum > 0 ? 10 * Math.log(sum / cnt) / Math.LN10 : -120;
            db += 1.5 * Math.log(b + 1) / Math.LN2;                 // gentle tilt: music has less energy up high
            var x = Math.max(0, Math.min(1, (db + 62) / 40));       // a -62..-22 dB window
            out[b] = x * x * (3 - 2 * x);                            // smoothstep: quiet bands stay low, loud ones reach the top
        }
    };

    function scale(v) { return 'scaleY(' + (REST + v * (1 - REST)).toFixed(3) + ')'; }
    function opacity(g) { return (Math.min(1, 0.15 + g * 1.4)).toFixed(3); }

    // Turn every full half second of audio that has arrived into one animation piece per bar and one for the glow.
    Viz.prototype.produce = function () {
        if (this.seg === null) return;
        var n = this.n, target = new Array(n);
        while (this.seg + SEG_FRAMES * this.hop <= this.write) {
            var start = this.t0 + this.seg / this.rate * 1000, dur = SEG_FRAMES * 1000 / FPS;
            var keys = [], glowKeys = [], b, k;
            for (b = 0; b < n; b++) keys.push([{transform: scale(this.shown[b])}]);
            glowKeys.push({opacity: opacity(this.glowShown)});
            for (k = 1; k <= SEG_FRAMES; k++) {
                this.frame(Math.round(this.seg + k * this.hop), target);
                var sum = 0;
                for (b = 0; b < n; b++) {
                    var v = this.shown[b];
                    v += (target[b] - v) * (target[b] > v ? RISE : FALL);
                    this.shown[b] = v;
                    sum += v;
                    keys[b].push({transform: scale(v)});
                }
                var loud = sum / n, g = this.glowShown;
                g += (loud - g) * (loud > g ? GLOW_RISE : GLOW_FALL);
                this.glowShown = g;
                glowKeys.push({opacity: opacity(g)});
            }
            this.play(start, dur, keys, glowKeys);
            this.seg += SEG_FRAMES * this.hop;
        }
    };

    Viz.prototype.play = function (start, dur, keys, glowKeys, rest) {
        var now = root.performance.now(), prev = this.live[this.live.length - 1];
        if (!rest) {
            this.stats.segments++;
            if (start < now) this.stats.late++;
            // how long the screen could have gone on without this piece
            if (prev && !prev.rest) this.stats.slack = Math.min(this.stats.slack === null ? 1e9 : this.stats.slack, prev.end - now);
        }
        var piece = {start: start, end: start + dur, keys: keys, glowKeys: glowKeys, anims: [], rest: !!rest,
            shown: new Float32Array(this.shown), glow: this.glowShown};
        this.live.push(piece);
        if (this.mode === 'pieces') this.animatePiece(piece);
        else this.build();
        this.prune();
    };

    // 'pieces': each piece is an animation of its own, laid on top of the one before. Two animations of one property on one
    // element at once is more than the compositor takes, so the page's thread draws these, every frame.
    Viz.prototype.animatePiece = function (piece) {
        var anims = [], opts = {duration: piece.end - piece.start, easing: 'linear', fill: 'forwards'};
        try {
            for (var b = 0; b < this.n; b++) anims.push(this.bars[b].animate(piece.keys[b], opts));
            anims.push(this.glow.animate(piece.glowKeys, opts));
        } catch (e) { return; }                                     // no Web Animations: the bars stay at rest
        for (var i = 0; i < anims.length; i++) anims[i].startTime = piece.start;
        piece.anims = anims;
    };

    // 'solo': each bar and the glow has just one animation, from the piece on screen to the last one worked out; a new
    // piece replaces it with one that carries on from the same frames. One animation at a time is what the compositor
    // takes, so it plays them on its own; the page's thread only has to come by twice a second, and has the rest of the
    // pieces already handed over (most of a second) to be late by.
    Viz.prototype.build = function () {
        var i, b, k, p;
        for (i = 0; i < this.solo.length; i++) this.solo[i].cancel();
        this.solo = [];
        // the frames' times, each piece taking over from its own start
        var times = [], from = [];
        for (p = 0; p < this.live.length; p++) {
            var pc = this.live[p], cnt = pc.glowKeys.length, step = (pc.end - pc.start) / (cnt - 1);
            while (times.length && times[times.length - 1] >= pc.start - 1) { times.pop(); from.pop(); }
            for (k = 0; k < cnt; k++) { times.push(pc.start + k * step); from.push(p * 1024 + k); }
        }
        if (times.length < 2) return;
        var t0 = times[0], span = times[times.length - 1] - t0;
        var opts = {duration: span, easing: 'linear', fill: 'forwards'}, anims = [];
        try {
            for (b = 0; b <= this.n; b++) {
                var frames = [];
                for (i = 0; i < times.length; i++) {
                    var src = this.live[from[i] >> 10], at = from[i] & 1023;
                    var offset = i === times.length - 1 ? 1 : (times[i] - t0) / span;
                    frames.push(b < this.n ? {offset: offset, transform: src.keys[b][at].transform}
                        : {offset: offset, opacity: src.glowKeys[at].opacity});
                }
                anims.push((b < this.n ? this.bars[b] : this.glow).animate(frames, opts));
            }
        } catch (e) {
            for (i = 0; i < anims.length; i++) anims[i].cancel();
            return;
        }
        for (i = 0; i < anims.length; i++) anims[i].startTime = t0;
        this.solo = anims;
    };

    // Switch the way the pieces are handed over, keeping those already worked out.
    Viz.prototype.setMode = function (mode) {
        mode = mode === 'pieces' ? 'pieces' : 'solo';
        if (mode === this.mode) return;
        this.cancelAll();
        this.mode = mode;
        if (mode === 'pieces') for (var p = 0; p < this.live.length; p++) this.animatePiece(this.live[p]);
        else this.build();
    };

    Viz.prototype.cancelAll = function () {
        var i;
        for (var p = 0; p < this.live.length; p++) {
            for (i = 0; i < this.live[p].anims.length; i++) this.live[p].anims[i].cancel();
            this.live[p].anims = [];
        }
        for (i = 0; i < this.solo.length; i++) this.solo[i].cancel();
        this.solo = [];
    };

    // A piece is done with once the next one has begun: cancel it (it holds its last frame until then).
    Viz.prototype.prune = function () {
        var now = root.performance.now();
        while (this.live.length > 1 && this.live[1].start <= now) {
            var old = this.live.shift();
            for (var i = 0; i < old.anims.length; i++) old.anims[i].cancel();
        }
    };

    // Let the bars and the glow fall back to rest from wherever the last piece left them.
    Viz.prototype.settle = function () {
        var last = this.live[this.live.length - 1];
        if (!last || last.rest) return;
        var now = root.performance.now(), start = Math.max(now, last.end), keys = [], b;
        for (b = 0; b < this.n; b++) keys.push([{transform: scale(this.shown[b])}, {transform: scale(0)}]);
        var glowKeys = [{opacity: opacity(this.glowShown)}, {opacity: opacity(0)}];
        for (b = 0; b < this.n; b++) this.shown[b] = 0;
        this.glowShown = 0;
        this.play(start, REST_MS, keys, glowKeys, true);
    };

    // A few times a second from the page: tidy up, and settle the bars when the audio has stopped coming.
    Viz.prototype.tick = function () {
        this.prune();
        var last = this.live[this.live.length - 1];
        if (last && !last.rest && root.performance.now() > last.end + 100) { this.reset(); this.settle(); }
    };

    Viz.prototype.takeStats = function () {
        var s = this.stats;
        this.stats = {segments: 0, late: 0, slack: null};
        return s;
    };

    root.Viz = Viz;
})(this);
