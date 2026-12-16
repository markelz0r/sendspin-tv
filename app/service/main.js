'use strict';
// Background service: starts with the TV, keeps the Sendspin connection to Music Assistant so the TV stays a player there,
// relays the stream to the now-playing screen on 127.0.0.1 and opens that screen when music starts.
// Runs on the TV's Node.js 4.4 (ES5 plus what V8 4.5 has; no npm packages) and on a PC's modern Node for testing.

var fs = require('fs');
var path = require('path');
var clockMod = require('./clock.js');
var Relay = require('./relay.js').Relay;
var Sendspin = require('./sendspin.js').Sendspin;
var Config = require('./config.js');

var nowUs = clockMod.nowUs;
var APP_ID = 'sendspintv.app';
var RELAY_PORT = 8929;
var LAUNCH_RETRY_MS = 15000;
var DISMISS_GAP_MS = 20000;       // after Back, the screen is not reopened until no audio came for this long
var BACKLOG_MAX_BYTES = 8 * 192000;

var config = Config.load();
var log = makeLog();
var defaults = readDefaults();

var state = {
    mode: 'idle',                  // idle | playing | paused
    title: '', artist: '', album: '', source: '',
    progress: null,                // {pos_ms, dur_ms, rate, at_us} on the service clock
    artVer: 0, hasArt: false,
    player: config.name,
    connected: false
};
var stream = null;                 // current format while a stream runs
var backlog = [], backlogBytes = 0; // audio not yet due, for a screen that connects late
var dismissed = false, lastAudioAt = 0, lastLaunch = 0;
var leadMinMs = null, lateSeen = 0;     // how far ahead of its play time audio reached us, for the screen's stats line

var relay = new Relay({
    port: RELAY_PORT,
    staticDir: process.env.SENDSPIN_STATIC || null,
    clock: nowUs,
    status: function () {
        return {state: state, stream: stream, dismissed: dismissed, backlog: {chunks: backlog.length, bytes: backlogBytes},
            config: Config.publicView(config), sendspin: client.info(), relay: {clients: relay.clients.length, dropped: relay.dropped},
            node: process.version, log: log.tail()};
    }
});

var client = new Sendspin({config: config, log: log.add, nowUs: nowUs, defaultServer: process.env.SENDSPIN_DEFAULT_SERVER || defaults.server});

// ---------- Sendspin -> screen ----------
client.on('connected', function (info) {
    state.connected = true;
    state.server = info.name;
    pushState();
});
client.on('stream-start', function (format) {
    stream = format;
    clearBacklog();
    relay.broadcast({type: 'stream', format: format});
    if (dismissed && nowUs() / 1000 - lastAudioAt > DISMISS_GAP_MS) dismissed = false;
    openScreen('stream start');
});
client.on('audio', function (localUs, pcm) {
    var t = nowUs() / 1000;
    if (dismissed && t - lastAudioAt > DISMISS_GAP_MS) dismissed = false;
    lastAudioAt = t;
    var lead = localUs / 1000 - t;
    if (leadMinMs === null || lead < leadMinMs) leadMinMs = lead;
    keepBacklog(localUs, pcm);
    if (!relay.hasClients()) { openScreen('audio without a screen'); return; }
    relay.audio(localUs, pcm);
});
client.on('stream-clear', function () {
    clearBacklog();
    relay.broadcast({type: 'clear'});
});
client.on('stream-end', function () {
    stream = null;
    clearBacklog();
    relay.broadcast({type: 'end'});
});
client.on('metadata', function (m) {
    state.title = m.title; state.artist = m.artist; state.album = m.album; state.source = m.source;
    state.progress = m.progress; state.mode = m.mode;
    pushState();
});
client.on('artwork', function (data, type) {
    relay.setArt(data && data.length ? {data: data, type: type || 'image/jpeg'} : null);
    state.artVer++;
    state.hasArt = !!(data && data.length);
    pushState();
});
client.on('volume', function (volume, muted) { relay.broadcast({type: 'volume', volume: volume, muted: muted}); });
client.on('unsupported', function (name) {
    relay.broadcast({type: 'toast', text: name === 'pause' || name === 'play' ? 'Пауза — на iPhone' : 'Этот источник так не умеет'});
});
client.on('disconnected', function () {
    stream = null;
    clearBacklog();
    state.connected = false;
    state.mode = 'idle';
    relay.broadcast({type: 'end'});
    pushState();
});

function pushState() { relay.broadcast(stateMessage()); }
function stateMessage() {
    var m = {type: 'state'};
    for (var k in state) m[k] = state[k];
    return m;
}

function keepBacklog(localUs, pcm) {
    backlog.push({at: localUs, pcm: pcm});
    backlogBytes += pcm.length;
    var now = nowUs();
    while (backlog.length && (backlog[0].at < now || backlogBytes > BACKLOG_MAX_BYTES)) backlogBytes -= backlog.shift().pcm.length;
}
function clearBacklog() { backlog = []; backlogBytes = 0; }

// ---------- screen -> Sendspin ----------
relay.on('connect', function (conn) {
    client.setScreenUp(true);
    conn.sendJson(stateMessage());
    conn.sendJson({type: 'volume', volume: client.volume, muted: client.muted});
});
relay.on('disconnect', function () { client.setScreenUp(relay.hasClients()); });
relay.on('message', function (m, conn) {
    if (m.type === 'ready') {
        // The screen has its clock: hand it the running stream and the audio already received that is still due.
        if (!stream) return;
        conn.sendJson({type: 'stream', format: stream});
        var now = nowUs();
        backlog.forEach(function (c) { if (c.at > now) relay.audioTo(conn, c.at, c.pcm); });
    } else if (m.type === 'stats') {
        logStats(m);
        if (m.rate_hz) client.setOutputRate(m.rate_hz);
    } else if (m.type === 'command') {
        client.command(m.command);
    } else if (m.type === 'dismiss') {
        dismissed = true;
        log.add('screen closed with Back: not reopened until the music stops');
        if (state.mode === 'playing') client.command('pause');
    }
});
// CPU used by the screen's threads since the last stats line, in % of one core, the busiest named: tells drawing
// (CompositorTileWorker: raster, Compositor, GPU) from the page's own thread (Chrome_InProcRendererThread). Read from /proc;
// where the TV does not let the service see the screen's process, the line just goes without it.
var cpuPrev = null, appPid = null;
function findAppPid() {
    if (appPid && fs.existsSync('/proc/' + appPid)) return appPid;
    appPid = null;
    var dirs;
    try { dirs = fs.readdirSync('/proc'); } catch (e) { return null; }
    for (var i = 0; i < dirs.length && !appPid; i++) {
        if (!/^\d+$/.test(dirs[i])) continue;
        try {
            if (/sendspintv\.app$/.test(fs.readFileSync('/proc/' + dirs[i] + '/cmdline', 'utf8').split('\0')[0])) appPid = dirs[i];
        } catch (e) { /* gone or not ours to read */ }
    }
    return appPid;
}
function cpuSnapshot() {
    var pid = findAppPid();
    if (!pid) return null;
    var snap = {total: 0, cores: 0, threads: {}};
    try {
        fs.readFileSync('/proc/stat', 'utf8').split('\n').forEach(function (l) {
            var m = /^cpu(\d*)\s+(.*)/.exec(l);
            if (!m) return;
            if (m[1] === '') snap.total = m[2].split(/\s+/).slice(0, 8).reduce(function (a, b) { return a + Number(b); }, 0);
            else snap.cores++;
        });
        fs.readdirSync('/proc/' + pid + '/task').forEach(function (tid) {
            try {
                var s = fs.readFileSync('/proc/' + pid + '/task/' + tid + '/stat', 'utf8'), close = s.lastIndexOf(')');
                var f = s.slice(close + 2).split(' ');
                snap.threads[tid] = {name: s.slice(s.indexOf('(') + 1, close), t: Number(f[11]) + Number(f[12])};
            } catch (e) { /* thread ended */ }
        });
    } catch (e) { return null; }
    return snap;
}
function cpuLine() {
    var now = cpuSnapshot(), prev = cpuPrev;
    cpuPrev = now;
    if (!now || !prev || now.total <= prev.total) return '';
    var perCore = (now.total - prev.total) / (now.cores || 1), by = {}, all = 0;
    Object.keys(now.threads).forEach(function (tid) {
        var p = prev.threads[tid], d = p ? now.threads[tid].t - p.t : 0;
        if (d <= 0) return;
        var name = now.threads[tid].name;
        by[name] = (by[name] || 0) + d;
        all += d;
    });
    var top = Object.keys(by).sort(function (a, b) { return by[b] - by[a]; }).slice(0, 5);
    return ', cpu ' + Math.round(all / perCore * 100) + '% (' +
        top.map(function (n) { return n + ' ' + Math.round(by[n] / perCore * 100) + '%'; }).join(', ') + ')';
}

// The screen reports every few seconds while audio flows: one line in the log, so a choppy stream can be told apart from a
// late network (lead), a starved page (fps, gap) or a schedule that keeps jumping (late, resyncs).
function logStats(m) {
    var late = client.counters.lateAudio - lateSeen;
    lateSeen = client.counters.lateAudio;
    var lead = leadMinMs;
    leadMinMs = null;
    if (!m.chunks && !late) return;
    log.add('screen: timer ' + m.fps + '/s, longest gap ' + m.gapMs + ' ms, bars ' + (m.viz || '-') + ', pieces ' + m.pieces + ' (late ' + m.piecesLate +
        ', slack ' + (m.slackMs == null ? '-' : m.slackMs) + ' ms), chunks ' + m.chunks + ', late ' + m.late + ' (service ' + late +
        '), resyncs ' + m.resyncs + ', lead ' + (lead === null ? '-' : Math.round(lead)) + ' ms (screen ' + m.leadMs + '), err ' + m.errMs +
        ' ms, rate ' + m.rate + ', ctx ' + m.ctx + ', page ' + m.view + cpuLine());
}
relay.on('error', function (e) { log.add('relay: ' + e.message); });

function openScreen(why) {
    if (relay.hasClients() || dismissed) return;
    var t = nowUs() / 1000;
    if (t - lastLaunch < LAUNCH_RETRY_MS) return;
    lastLaunch = t;
    if (typeof tizen === 'undefined' || !tizen.application) { log.add('would open the screen (' + why + '), not on a TV'); return; }
    log.add('opening the screen: ' + why);
    try {
        tizen.application.launch(APP_ID, function () {}, function (e) { log.add('launch failed: ' + (e && e.message)); });
    } catch (e) {
        log.add('launch threw: ' + e.message);
    }
}

function readDefaults() {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'defaults.json'), 'utf8')); } catch (e) { return {}; }
}

function makeLog() {
    var lines = [], file = Config.logFile();
    try { if (file && fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + '.1'); } catch (e) { /* no log yet */ }
    function add(text) {
        var line = new Date().toISOString() + ' ' + text;
        lines.push(line);
        if (lines.length > 200) lines.shift();
        if (process.env.SENDSPIN_DEBUG) console.log(line);
        if (file) {
            try { fs.appendFileSync(file, line + '\n'); } catch (e) { /* no persistent log */ }
        }
    }
    function tail() { return lines.slice(-80); }
    return {add: add, tail: tail};
}

process.on('uncaughtException', function (e) {
    log.add('uncaught: ' + (e && e.stack || e));
});

log.add('sendspin-tv service starting, node ' + process.version + ', client ' + config.clientId);
relay.start(function () {
    log.add('relay on 127.0.0.1:' + RELAY_PORT + (relay.staticDir ? ', serving ' + relay.staticDir : ''));
    client.start();
});

// Tizen web services call these hooks; the work above already runs at load.
module.exports.onStart = function () {};
module.exports.onRequest = function () {};
module.exports.onExit = function () { client.stop(); };
