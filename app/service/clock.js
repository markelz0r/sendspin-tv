'use strict';
// Server clock estimate from NTP-style exchanges (four timestamps, microseconds). Keeps the recent samples, trusts the ones
// with the shortest round trip (least queueing on the TV's Wi-Fi), and fits offset + drift through them, so the estimate
// moves smoothly between exchanges instead of jumping with every sample.

var KEEP = 48;
var MIN_FIT_SPAN_US = 20e6;   // fit drift only once the samples cover this long

function nowUs() {
    var t = process.hrtime();
    return t[0] * 1e6 + t[1] / 1e3;
}

function ClockSync() {
    this.samples = [];
    this.base = 0;       // offset at local time `ref`
    this.ref = 0;
    this.drift = 0;      // offset change per local microsecond
    this.ready = false;
    this.lastRtt = null;
}

// t1 client sent, t2 server received, t3 server sent, t4 client received.
ClockSync.prototype.add = function (t1, t2, t3, t4) {
    var rtt = (t4 - t1) - (t3 - t2);
    if (!(rtt >= 0) || rtt > 2e6) return;
    this.lastRtt = rtt;
    this.samples.push({local: (t1 + t4) / 2, offset: ((t2 - t1) + (t3 - t4)) / 2, rtt: rtt});
    if (this.samples.length > KEEP) this.samples.shift();
    this.fit();
};

ClockSync.prototype.fit = function () {
    var s = this.samples.slice().sort(function (a, b) { return a.rtt - b.rtt; });
    var limit = s[0].rtt * 1.5 + 2000;
    var good = this.samples.filter(function (x) { return x.rtt <= limit; });
    if (good.length > 1 && good[good.length - 1].local - good[0].local >= MIN_FIT_SPAN_US) {
        var n = good.length, mx = 0, my = 0, sxx = 0, sxy = 0, i;
        for (i = 0; i < n; i++) { mx += good[i].local; my += good[i].offset; }
        mx /= n; my /= n;
        for (i = 0; i < n; i++) {
            var dx = good[i].local - mx;
            sxx += dx * dx; sxy += dx * (good[i].offset - my);
        }
        this.drift = sxx > 0 ? Math.max(-500e-6, Math.min(500e-6, sxy / sxx)) : 0;
        this.ref = mx; this.base = my;
    } else {
        var best = s[0];
        this.drift = 0; this.ref = best.local; this.base = best.offset;
    }
    this.ready = true;
};

ClockSync.prototype.offsetAt = function (local) { return this.base + this.drift * (local - this.ref); };
ClockSync.prototype.toServer = function (local) { return local + this.offsetAt(local); };
ClockSync.prototype.toLocal = function (server) {
    var guess = server - this.base;
    return server - this.offsetAt(guess);
};
ClockSync.prototype.serverNow = function () { return this.toServer(nowUs()); };
ClockSync.prototype.reset = function () { this.samples = []; this.ready = false; this.drift = 0; };
ClockSync.prototype.info = function () {
    return {ready: this.ready, samples: this.samples.length, rttUs: this.lastRtt, driftPpm: this.drift * 1e6};
};

module.exports = {ClockSync: ClockSync, nowUs: nowUs};
