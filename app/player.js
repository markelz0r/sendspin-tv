// Web Audio output for the Sendspin stream: PCM chunks stamped with the time they must be heard (on the service's clock)
// are turned into AudioBuffers and scheduled back to back. Written for the TV's Chromium 69 (no WebCodecs, no AudioWorklet
// needed). Small clock drift between the service and the audio hardware is absorbed by nudging playbackRate by at most
// 0.2 % (about 3 cents, inaudible); a jump larger than RESYNC_S restarts the schedule at the right place.
//
// The TV's CPU is small and busy, so the audio thread is spared work: Music Assistant sends seconds ahead, but only the next
// HORIZON_S is handed to Web Audio (every scheduled node costs the audio thread something on every render quantum until it
// has played), and consecutive chunks are joined into buffers of about MERGE_S.
(function (root) {
    'use strict';

    var RESYNC_S = 0.050;      // further off than this: drop the schedule and start again at the stamped time
    var DEADBAND_S = 0.001;    // closer than this: play at rate 1
    var MAX_RATE_DELTA = 0.002;
    var GAIN_PER_S = 0.2;      // rate change per second of smoothed error
    var LEAD_S = 0.005;        // never schedule closer to "now" than this
    var HORIZON_S = 1.5;       // schedule this far ahead; the rest waits in `queue`
    var MERGE_S = 0.2;         // join consecutive chunks into buffers this long
    var PUMP_MS = 100;
    var MAP_DECAY_S = 0.001;   // per second: how fast the context/performance mapping may slide down (see mapOffset)

    function AudioOut(options) {
        this.toPerf = options.toPerf;      // service microseconds -> performance.now() milliseconds
        this.delayMs = options.delayMs || 0;
        this.ctx = null;
        this.format = null;
        this.next = null;
        this.errEma = 0;
        this.sources = [];
        this.queue = [];
        this.map = null;
        this.volume = 100;
        this.muted = false;
        this.stats = {chunks: 0, late: 0, resyncs: 0, rate: 1, errMs: 0};
        this.win = null;
        this.resetWindow();
        var self = this;
        setInterval(function () { self.pump(); }, PUMP_MS);
    }

    AudioOut.prototype.ensureContext = function () {
        if (this.ctx) return this.ctx;
        var Ctx = root.AudioContext || root.webkitAudioContext;
        try { this.ctx = new Ctx({latencyHint: 'playback'}); } catch (e) { this.ctx = new Ctx(); }
        this.gain = this.ctx.createGain();
        this.gain.connect(this.ctx.destination);        // no AnalyserNode: viz.js reads the PCM itself, ahead of time
        this.applyVolume(true);
        return this.ctx;
    };

    // format: {codec: 'pcm', sample_rate, channels, bit_depth}
    AudioOut.prototype.start = function (format) {
        this.ensureContext();
        if (this.ctx.state === 'suspended' && this.ctx.resume) this.ctx.resume();
        this.clear();
        this.format = format;
    };

    AudioOut.prototype.stop = function () {
        this.clear();
        this.format = null;
    };

    AudioOut.prototype.clear = function () {
        for (var i = 0; i < this.sources.length; i++) {
            try { this.sources[i].stop(); } catch (e) { /* already ended */ }
        }
        this.sources = [];
        this.queue = [];
        this.next = null;
        this.errEma = 0;
    };

    // Context time minus performance time, in seconds. currentTime moves once per audio callback (tens of ms with the
    // 'playback' hint), so a raw reading saws downwards between callbacks; getOutputTimestamp pairs are steadier but
    // still noisy. The highest recent reading is the freshest one: keep it, let it slide down slowly for real drift,
    // and start over on a real jump (the context was suspended, or the device changed).
    AudioOut.prototype.mapOffset = function () {
        var ctx = this.ctx, pair = null, t = root.performance.now();
        if (ctx.getOutputTimestamp) {
            var ts = ctx.getOutputTimestamp();
            if (ts && ts.contextTime > 0 && ts.performanceTime > 0) pair = ts;
        }
        if (!pair) {
            var latency = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
            pair = {contextTime: ctx.currentTime, performanceTime: t + latency * 1000};
        }
        var raw = pair.contextTime - pair.performanceTime / 1000;
        var m = this.map;
        if (!m || raw > m.off || raw < m.off - 0.15) this.map = m = {off: raw, at: t};
        else { m.off -= MAP_DECAY_S * (t - m.at) / 1000; m.at = t; if (raw > m.off) m.off = raw; }
        return m.off;
    };

    // The context time at which a sample is heard when it must be heard at performance time `perf`.
    AudioOut.prototype.ctxTimeFor = function (perf) {
        return perf / 1000 + this.mapOffset();
    };

    function bytesPerFrame(f) { return f.bit_depth / 8 * f.channels; }

    // Interleaved PCM of `views` (one after the other) into one AudioBuffer.
    AudioOut.prototype.decode = function (views) {
        var f = this.format, ch = f.channels, bpf = bytesPerFrame(f), total = 0, n;
        for (n = 0; n < views.length; n++) total += Math.floor(views[n].byteLength / bpf);
        if (total <= 0) return null;
        var buffer = this.ctx.createBuffer(ch, total, f.sample_rate), outs = [], c;
        for (c = 0; c < ch; c++) outs.push(buffer.getChannelData(c));
        var at = 0;
        for (n = 0; n < views.length; n++) {
            var view = views[n], frames = Math.floor(view.byteLength / bpf), i, out;
            if (f.bit_depth === 16 && view.byteOffset % 2 === 0) {
                var s16 = new Int16Array(view.buffer, view.byteOffset, frames * ch);
                for (c = 0; c < ch; c++) { out = outs[c]; for (i = 0; i < frames; i++) out[at + i] = s16[i * ch + c] / 32768; }
            } else if (f.bit_depth === 24) {
                var u8 = new Uint8Array(view.buffer, view.byteOffset, frames * ch * 3);
                for (c = 0; c < ch; c++) {
                    out = outs[c];
                    for (i = 0; i < frames; i++) {
                        var p = (i * ch + c) * 3, v = u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16);
                        if (v & 0x800000) v |= ~0xffffff;
                        out[at + i] = v / 8388608;
                    }
                }
            } else if (f.bit_depth === 32) {
                var dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
                for (c = 0; c < ch; c++) { out = outs[c]; for (i = 0; i < frames; i++) out[at + i] = dv.getInt32((i * ch + c) * 4, true) / 2147483648; }
            } else {
                var d16 = new DataView(view.buffer, view.byteOffset, view.byteLength);
                for (c = 0; c < ch; c++) { out = outs[c]; for (i = 0; i < frames; i++) out[at + i] = d16.getInt16((i * ch + c) * 2, true) / 32768; }
            }
            at += frames;
        }
        return buffer;
    };

    // timeUs: when the first sample must be heard, in service microseconds. view: Uint8Array of interleaved PCM.
    AudioOut.prototype.push = function (timeUs, view) {
        if (!this.format || !this.ctx) return;
        this.stats.chunks++;
        this.win.chunks++;
        var lead = this.ctxTimeFor(this.toPerf(timeUs) + this.delayMs) - this.ctx.currentTime;
        if (this.win.leadS === null || lead < this.win.leadS) this.win.leadS = lead;
        this.queue.push({us: timeUs, view: view});
        this.pump();
    };

    // Hand Web Audio what is due within HORIZON_S, joined into buffers of up to MERGE_S where the stamps run on.
    AudioOut.prototype.pump = function () {
        if (!this.format || !this.ctx || !this.queue.length) return;
        var f = this.format, bpf = bytesPerFrame(f), q = this.queue;
        var horizon = this.ctx.currentTime + HORIZON_S;
        while (q.length) {
            var first = q[0];
            var ideal = this.ctxTimeFor(this.toPerf(first.us) + this.delayMs);
            if (ideal > horizon) break;
            var views = [first.view], dur = first.view.byteLength / bpf / f.sample_rate, endUs = first.us + dur * 1e6, k = 1;
            while (k < q.length && dur < MERGE_S && Math.abs(q[k].us - endUs) < 500) {
                var d = q[k].view.byteLength / bpf / f.sample_rate;
                views.push(q[k].view); dur += d; endUs += d * 1e6; k++;
            }
            // Wait for the rest of a short run unless it is due soon.
            if (k === q.length && dur < MERGE_S && ideal > this.ctx.currentTime + 0.5) break;
            q.splice(0, k);
            this.schedule(ideal, views);
        }
    };

    AudioOut.prototype.schedule = function (ideal, views) {
        var ctx = this.ctx, now = ctx.currentTime;
        var buffer = this.decode(views);
        if (!buffer) return;
        if (ideal + buffer.duration < now + LEAD_S) { this.stats.late++; this.win.late++; this.next = null; return; }

        var when, offset = 0, rate = 1;
        if (this.next === null || Math.abs(this.next - ideal) > RESYNC_S) {
            if (this.next !== null) { this.stats.resyncs++; this.win.resyncs++; }
            when = Math.max(ideal, now + LEAD_S);
            offset = when - ideal;            // started late: skip the part that is already past
            this.errEma = 0;
        } else {
            when = this.next;
            var err = this.next - ideal;      // > 0: running behind the stamps, speed up a little
            this.errEma = this.errEma * 0.8 + err * 0.2;
            if (Math.abs(this.errEma) > DEADBAND_S) {
                rate = 1 + Math.max(-MAX_RATE_DELTA, Math.min(MAX_RATE_DELTA, this.errEma * GAIN_PER_S));
            }
        }
        this.stats.rate = rate;
        this.stats.errMs = this.errEma * 1000;

        var src = ctx.createBufferSource(), self = this;
        src.buffer = buffer;
        src.playbackRate.value = rate;
        src.connect(this.gain);
        src.onended = function () {
            var k = self.sources.indexOf(src);
            if (k >= 0) self.sources.splice(k, 1);
            src.disconnect();
        };
        src.start(when, offset);
        this.sources.push(src);
        this.next = when + (buffer.duration - offset) / rate;
    };

    AudioOut.prototype.resetWindow = function () {
        this.win = {chunks: 0, late: 0, resyncs: 0, leadS: null};
    };

    // Numbers since the last call, for the service log.
    AudioOut.prototype.takeStats = function () {
        var w = this.win, ctx = this.ctx;
        this.resetWindow();
        return {
            chunks: w.chunks, late: w.late, resyncs: w.resyncs,
            leadMs: w.leadS === null ? '-' : Math.round(w.leadS * 1000),
            errMs: this.stats.errMs.toFixed(1), rate: this.stats.rate.toFixed(4),
            queued: this.queue.length, nodes: this.sources.length,
            ctx: ctx ? ctx.state + ' ' + ctx.sampleRate + ' Hz, base ' + Math.round((ctx.baseLatency || 0) * 1000) + ' ms, out ' +
                Math.round((ctx.outputLatency || 0) * 1000) + ' ms, ' + (ctx.getOutputTimestamp ? 'ots' : 'no ots') : '-'
        };
    };

    // Music Assistant volume 0..100 -> gain on a square curve (closer to how loud it sounds than linear).
    AudioOut.prototype.setVolume = function (volume, muted) {
        if (typeof volume === 'number') this.volume = Math.max(0, Math.min(100, volume));
        if (typeof muted === 'boolean') this.muted = muted;
        this.applyVolume(false);
    };

    AudioOut.prototype.applyVolume = function (instant) {
        if (!this.ctx) return;
        var v = this.muted ? 0 : this.volume / 100, g = v * v;
        if (instant) this.gain.gain.value = g;
        else this.gain.gain.setTargetAtTime(g, this.ctx.currentTime, 0.05);
    };

    root.AudioOut = AudioOut;
})(this);
