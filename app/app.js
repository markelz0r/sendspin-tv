// The now-playing screen. The service (service/main.js) holds the Sendspin connection to Music Assistant and relays it here
// over a local WebSocket: JSON for state, binary frames for audio. This page draws the cover, title and timeline and plays
// the audio through player.js. Chromium 69: ES2017 is fine, no optional chaining or class fields.
(function () {
    'use strict';

    var RELAY_HOST = '127.0.0.1:8929';
    var RELAY = 'ws://' + RELAY_HOST + '/ui';
    var HTTP = 'http://' + RELAY_HOST;
    var IDLE_EXIT_MS = 2 * 60 * 1000;   // nothing playing for this long: close the screen (the TV goes back to what was on)
    var FRAME_AUDIO = 1;

    var $ = function (id) { return document.getElementById(id); };
    var onTv = typeof tizen !== 'undefined';

    var st = {mode: 'idle'}, artVer = -1, frontImg = 'A', frontBg = 'A';
    var idleSince = Date.now(), lastMode = '', ws = null, toastTimer = null;

    // ---------- clock sync with the service (same machine: the round trip is ~1 ms) ----------
    var samples = [], offsetUs = null, readySent = false;   // offset: service_us - perf_ms * 1000
    function onPong(m) {
        var now = performance.now(), rtt = now - m.t;
        samples.push({rtt: rtt, off: m.s - (m.t + rtt / 2) * 1000});
        if (samples.length > 16) samples.shift();
        var best = samples[0];
        for (var i = 1; i < samples.length; i++) if (samples[i].rtt < best.rtt) best = samples[i];
        offsetUs = best.off;
        if (!readySent && samples.length >= 3) { readySent = true; send({type: 'ready'}); }
    }
    function toPerf(us) { return (us - (offsetUs || 0)) / 1000; }
    function serviceNowUs() { return performance.now() * 1000 + (offsetUs || 0); }

    var audio = new window.AudioOut({toPerf: toPerf});

    // ---------- relay connection ----------
    var pingTimer = null, pings = 0;
    function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
    function ping() { send({type: 'ping', t: performance.now()}); pings++; }

    function connect() {
        ws = new WebSocket(RELAY);
        ws.binaryType = 'arraybuffer';
        ws.onopen = function () {
            samples = []; pings = 0; readySent = false; offsetUs = null;
            send({type: 'hello'});
            for (var i = 0; i < 5; i++) setTimeout(ping, i * 60);
            clearInterval(pingTimer);
            pingTimer = setInterval(ping, 2000);
        };
        ws.onmessage = function (ev) {
            if (typeof ev.data !== 'string') return onBinary(ev.data);
            var m;
            try { m = JSON.parse(ev.data); } catch (e) { return; }
            onMessage(m);
        };
        ws.onclose = function () {
            clearInterval(pingTimer);
            audio.stop();
            viz.clear();
            setMode('idle');
            setTimeout(connect, 1000);
        };
    }

    function onBinary(buf) {
        var dv = new DataView(buf);
        if (dv.getUint8(0) !== FRAME_AUDIO || offsetUs === null) return;
        var at = dv.getFloat64(8, true), pcm = new Uint8Array(buf, 16);
        audio.push(at, pcm);
        viz.push(at, pcm);
    }

    function onMessage(m) {
        switch (m.type) {
        case 'pong': onPong(m); break;
        case 'stream': audio.start(m.format); viz.start(m.format); break;
        case 'clear': audio.clear(); viz.clear(); break;
        case 'end': audio.stop(); viz.clear(); break;
        case 'volume': audio.setVolume(m.volume, m.muted); break;
        case 'state': st = m; apply(); break;
        case 'toast': toast(m.text); break;
        case 'exit': quit(); break;
        }
    }

    // ---------- drawing ----------
    function fmt(ms) {
        var s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = s % 60;
        var mm = h ? (m < 10 ? '0' : '') + m : String(m);
        return (h ? h + ':' : '') + mm + ':' + (r < 10 ? '0' : '') + r;
    }
    function setText(id, v) { var el = $(id); if (el.textContent !== v) el.textContent = v; }

    function hashHue(str) { var h = 0; for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0; return h % 360; }
    function hslToRgb(h) {
        var s = 0.6, l = 0.6, a = s * Math.min(l, 1 - l);
        var f = function (n) { var k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
        return f(0) + ', ' + f(8) + ', ' + f(4);
    }
    function accentFrom(img) {
        try {
            var c = document.createElement('canvas'); c.width = c.height = 24;
            var g = c.getContext('2d'); g.drawImage(img, 0, 0, 24, 24);
            var d = g.getImageData(0, 0, 24, 24).data, r = 0, gg = 0, b = 0, w = 0;
            for (var i = 0; i < d.length; i += 4) {
                var R = d[i], G = d[i + 1], B = d[i + 2];
                var wt = (Math.max(R, G, B) - Math.min(R, G, B)) / 255 + 0.05;   // favour saturated pixels
                r += R * wt; gg += G * wt; b += B * wt; w += wt;
            }
            r /= w; gg /= w; b /= w;
            var k = 235 / (Math.max(r, gg, b) || 1);                            // lift to a bright accent
            document.documentElement.style.setProperty('--accent', Math.round(r * k) + ', ' + Math.round(gg * k) + ', ' + Math.round(b * k));
        } catch (e) { /* tainted canvas: keep the accent */ }
    }

    // The backdrop: the cover blurred and darkened once, on a small canvas, then stretched by CSS. A CSS filter on a
    // full-screen layer is redrawn by the TV on every frame and starved the audio.
    function backdrop(img) {
        var W = 128, H = 72, c = document.createElement('canvas');
        c.width = W; c.height = H;
        var iw = img.naturalWidth || W, ih = img.naturalHeight || H, g = c.getContext('2d');
        var sw = Math.min(iw, ih * W / H), sh = sw * H / W, sx = (iw - sw) / 2, sy = (ih - sh) / 2;
        if ('filter' in g) {
            g.filter = 'blur(4px) saturate(1.25) brightness(.42)';
            g.drawImage(img, sx, sy, sw, sh, -12, -12, W + 24, H + 24);
        } else {
            var t = document.createElement('canvas'); t.width = 12; t.height = 7;      // the downscale itself blurs
            t.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, 12, 7);
            g.drawImage(t, 0, 0, W, H);
            g.fillStyle = 'rgba(0,0,0,.58)'; g.fillRect(0, 0, W, H);
        }
        g.filter = 'none';
        var v = g.createRadialGradient(W * 0.3, H * 0.5, 0, W * 0.3, H * 0.5, W * 0.75);
        v.addColorStop(0, 'rgba(0,0,0,0)'); v.addColorStop(1, 'rgba(0,0,0,.45)');
        g.fillStyle = v; g.fillRect(0, 0, W, H);
        var l = g.createLinearGradient(0, 0, 0, H);
        l.addColorStop(0, 'rgba(0,0,0,.15)'); l.addColorStop(1, 'rgba(0,0,0,.55)');
        g.fillStyle = l; g.fillRect(0, 0, W, H);
        try { return c.toDataURL('image/png'); } catch (e) { return null; }
    }

    function showArt(ver, has) {
        if (!has) {
            ['imgA', 'imgB', 'bgA', 'bgB'].forEach(function (id) { $(id).classList.remove('show'); });
            $('ph').style.opacity = 1;
            document.documentElement.style.setProperty('--accent', hslToRgb(hashHue((st.title || '') + (st.artist || '') || 'x')));
            return;
        }
        var url = HTTP + '/art?v=' + ver, back = frontImg === 'A' ? 'B' : 'A', img = $('img' + back);
        img.crossOrigin = 'anonymous';
        img.onload = function () {
            if (ver !== artVer) return;
            img.classList.add('show'); $('img' + frontImg).classList.remove('show'); frontImg = back;
            var bgBack = frontBg === 'A' ? 'B' : 'A';
            var blurred = backdrop(img);
            $('bg' + bgBack).style.backgroundImage = 'url("' + (blurred || url) + '")';
            $('bg' + bgBack).classList.add('show'); $('bg' + frontBg).classList.remove('show'); frontBg = bgBack;
            $('ph').style.opacity = 0;
            accentFrom(img);
        };
        img.src = url;
    }

    function setMode(mode) {
        st.mode = mode;
        apply();
    }

    function apply() {
        var mode = st.mode || 'idle';
        $('np').classList.toggle('on', mode !== 'idle');
        $('idle').classList.toggle('on', mode === 'idle');
        $('np').classList.toggle('paused', mode === 'paused');
        $('np').classList.toggle('noprog', !(st.progress && st.progress.dur_ms > 0));
        if (mode !== lastMode) { idleSince = Date.now(); setScreenSaver(mode === 'idle'); }
        lastMode = mode;
        setText('source', st.source || '');
        setText('title', st.title || (st.artist ? '' : 'Music Assistant'));
        setText('artist', st.artist || '');
        setText('album', st.album || '');
        setText('playerName', st.player || 'Samsung TV');
        setText('hintLead', st.connected === false ? 'Нет связи с Music Assistant · ' : 'Music Assistant → ');
        if (st.artVer !== artVer) { artVer = st.artVer; showArt(artVer, !!st.hasArt); }
        syncProgress(false);
    }

    // ---------- timeline, clocks, spectrum, glow ----------
    // Nothing is drawn frame by frame from here: the TV's page thread manages ~20 frames a second at best and stalls now
    // and then. The page says where things go and the compositor (its own thread and the GPU) moves them there smoothly:
    // the timeline is one linear transition to the end of the track, and the bars and the glow are Web Animations worked
    // out ahead from the audio itself (viz.js).
    var drift = -1, lastMinute = -1, progKey = '', progSyncedAt = 0;

    function progressNow() {
        var p = st.progress;
        if (!p || !(p.dur_ms > 0) || offsetUs === null) return null;
        var rate = p.rate || 1, running = st.mode === 'playing', pos = p.pos_ms;
        if (running) pos += (serviceNowUs() - p.at_us) / 1000 * rate;
        return {pos: Math.max(0, Math.min(pos, p.dur_ms)), dur: p.dur_ms, running: running, rate: rate};
    }

    // Jump to where the track is, then one linear transition to its end (none while paused). Done again when the progress
    // changes and every 15 s, so the bar cannot wander from the clock.
    function syncProgress(force) {
        var q = progressNow(), fill = $('fill');
        if (!q) { progKey = ''; return; }
        var key = st.progress.pos_ms + '|' + st.progress.at_us + '|' + q.dur + '|' + q.running + '|' + q.rate;
        if (key === progKey && !force) return;
        progKey = key;
        progSyncedAt = Date.now();
        fill.style.transition = 'none';
        fill.style.transform = 'scaleX(' + (q.pos / q.dur).toFixed(5) + ')';
        void fill.offsetWidth;                                     // let the jump land before the transition starts
        if (q.running && q.pos < q.dur) {
            fill.style.transition = 'transform ' + Math.round((q.dur - q.pos) / q.rate) + 'ms linear';
            fill.style.transform = 'scaleX(1)';
        }
    }

    function everyQuarter() {
        var q = progressNow();
        if (q) {
            setText('cur', fmt(q.pos));
            setText('rem', '-' + fmt(q.dur - q.pos));
        }
        syncProgress(Date.now() - progSyncedAt > 15000);

        var now = new Date();
        var hm = (now.getHours() < 10 ? '0' : '') + now.getHours() + ':' + (now.getMinutes() < 10 ? '0' : '') + now.getMinutes();
        setText('cornerClock', hm);
        setText('bigclock', hm);
        var minute = Math.floor(Date.now() / 60000);
        if (minute !== lastMinute) {
            lastMinute = minute;
            setText('date', now.toLocaleDateString('ru-RU', {weekday: 'long', day: 'numeric', month: 'long'}));
        }
        // keep the idle clock wandering a little and dim it after a while (no burn-in)
        if (minute !== drift) {
            drift = minute;
            $('clockwrap').style.transform = 'translate(' + (Math.sin(minute * 1.7) * 7).toFixed(2) + 'vw, ' + (Math.cos(minute * 1.3) * 9).toFixed(2) + 'vh)';
        }
        document.body.classList.toggle('sleepy', lastMode === 'idle' && Date.now() - idleSince > 30 * 60000);
        if (onTv && lastMode !== 'playing' && Date.now() - idleSince > IDLE_EXIT_MS) quit();
    }

    var BANDS = 28, STEP_MS = 250, bars = [];
    (function () {
        var spec = $('spec');
        for (var i = 0; i < BANDS; i++) { var b = document.createElement('i'); spec.appendChild(b); bars.push(b); }
    })();
    // Two ways of handing the bars to the compositor (viz.js), switched with up/down on the remote and remembered.
    var VIZ_KEY = 'sendspin-tv.viz';
    function savedVizMode() { try { return localStorage.getItem(VIZ_KEY) || 'solo'; } catch (e) { return 'solo'; } }
    var viz = new window.Viz({bars: bars, glow: $('glow'), toPerf: toPerf, delayMs: audio.delayMs, mode: savedVizMode()});
    function setVizMode(mode) {
        viz.setMode(mode);
        try { localStorage.setItem(VIZ_KEY, viz.mode); } catch (e) { /* not kept: fine */ }
        toast(viz.mode === 'solo' ? 'Полоски: новый способ' : 'Полоски: прежний способ');
    }

    // How late the page's timer runs: the page thread's own stalls, for the stats line.
    var steps = 0, stepGap = 0, lastStep = 0;
    function tick() {
        var t = performance.now();
        if (lastStep) stepGap = Math.max(stepGap, t - lastStep);
        lastStep = t;
        steps++;
        viz.tick();
    }

    // ---------- remote ----------
    function toast(text) {
        setText('toast', text);
        $('toast').classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { $('toast').classList.remove('show'); }, 1500);
    }
    function command(name, label) { send({type: 'command', command: name}); if (label) toast(label); }

    var KEYS = {};
    function registerKeys() {
        var names = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaTrackNext', 'MediaTrackPrevious',
            'MediaFastForward', 'MediaRewind', 'ChannelUp', 'ChannelDown'];
        if (!onTv || !tizen.tvinputdevice) return;
        names.forEach(function (n) {
            try { tizen.tvinputdevice.registerKey(n); KEYS[tizen.tvinputdevice.getKey(n).code] = n; } catch (e) { /* key not on this remote */ }
        });
    }
    // A desktop browser starts audio only after a gesture; the TV does not need this.
    function wake() { if (audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume(); }
    document.addEventListener('click', wake);
    document.addEventListener('keydown', wake, true);
    document.addEventListener('keydown', function (e) {
        var name = KEYS[e.keyCode] || ({13: 'Enter', 37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 10009: 'Back', 8: 'Back', 27: 'Back',
            32: 'Enter'})[e.keyCode];
        switch (name) {
        case 'Enter': case 'MediaPlayPause':
            command(st.mode === 'playing' ? 'pause' : 'play', st.mode === 'playing' ? 'Пауза' : 'Играть'); break;
        case 'MediaPlay': command('play', 'Играть'); break;
        case 'MediaPause': case 'MediaStop': command('pause', 'Пауза'); break;
        case 'Right': case 'MediaTrackNext': case 'MediaFastForward': case 'ChannelUp': command('next', 'Дальше'); break;
        case 'Left': case 'MediaTrackPrevious': case 'MediaRewind': case 'ChannelDown': command('previous', 'Назад'); break;
        case 'Up': setVizMode('solo'); break;
        case 'Down': setVizMode('pieces'); break;
        case 'Back': send({type: 'dismiss'}); quit(); break;
        default: return;
        }
        e.preventDefault();
    });

    function setScreenSaver(on) {
        try {
            if (window.webapis && webapis.appcommon) {
                webapis.appcommon.setScreenSaver(on ? webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_ON
                    : webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_OFF);
            }
        } catch (e) { /* not on a TV */ }
    }

    function quit() {
        audio.stop();
        if (onTv) {
            try { tizen.application.getCurrentApplication().exit(); } catch (e) { /* nothing to do */ }
        }
    }

    // Debug overlay for testing on a PC: ?debug shows sync numbers.
    if (/[?&]debug\b/.test(location.search)) {
        var dbg = document.createElement('pre');
        dbg.style.cssText = 'position:fixed;left:2vw;bottom:2vh;font:14px monospace;color:#9f9;z-index:9;white-space:pre';
        document.body.appendChild(dbg);
        setInterval(function () {
            var s = audio.stats;
            dbg.textContent = 'offset ' + (offsetUs === null ? '-' : (offsetUs / 1e6).toFixed(3) + ' s') + '  rtt ' +
                (samples.length ? Math.min.apply(null, samples.map(function (x) { return x.rtt; })).toFixed(2) : '-') + ' ms\n' +
                'chunks ' + s.chunks + '  late ' + s.late + '  resyncs ' + s.resyncs + '  err ' + s.errMs.toFixed(2) + ' ms  rate ' + s.rate.toFixed(4) +
                '\nctx ' + (audio.ctx ? audio.ctx.state + ' ' + audio.ctx.sampleRate + ' Hz base ' + ((audio.ctx.baseLatency || 0) * 1000).toFixed(1) + ' ms' : '-');
        }, 500);
    }

    // Every 5 s while audio flows: how the page and the schedule are doing, into the service's log.
    var statsAt = performance.now();
    setInterval(function () {
        var t = performance.now(), m = audio.takeStats();
        m.type = 'stats';
        m.fps = Math.round(steps * 1000 / (t - statsAt));
        m.gapMs = Math.round(stepGap);
        var v = viz.takeStats();
        m.pieces = v.segments; m.piecesLate = v.late; m.slackMs = v.slack === null ? null : Math.round(v.slack); m.viz = viz.mode;
        m.view = window.innerWidth + 'x' + window.innerHeight + '@' + (window.devicePixelRatio || 1);
        if (audio.ctx) m.rate_hz = audio.ctx.sampleRate;
        steps = 0; stepGap = 0; statsAt = t;
        if (m.chunks || m.late) send(m);
    }, 5000);

    registerKeys();
    apply();
    connect();
    setInterval(tick, STEP_MS);
    setInterval(everyQuarter, 250);
    everyQuarter();
})();
