'use strict';
// Sendspin client on the unencrypted wire (the protocol text before 2026-06-29, the one ESPHome's sendspin-cpp speaks).
// Music Assistant 2.7 to 2.11 accept it by default ("allow legacy clients"); the encrypted 1.0 wire needs Noise/X25519,
// which the TV's Node 4.4 does not have. The client connects to the server (client-initiated), so it reconnects by itself
// after the TV wakes from standby.
//
// Roles: player@v1 (PCM only: nothing to decode on the TV), controller@v1 (remote keys), metadata@v1 (title, timeline),
// artwork@v1 (one JPEG channel for the cover).
//
// Events: connected(serverInfo), disconnected, stream-start(format), audio(localPlayUs, pcm), stream-clear, stream-end,
//         metadata(view), artwork(buffer|null, mime), volume(volume, muted).

var EventEmitter = require('events').EventEmitter;
var util = require('util');
var ws = require('./ws.js');
var mdns = require('./mdns.js');
var ClockSync = require('./clock.js').ClockSync;
var Config = require('./config.js');

var VERSION = '0.1.4';
var PCM_BYTES_PER_S = 48000 * 2 * 2;
var BUFFER_CAPACITY = PCM_BYTES_PER_S * 8;     // MA would send up to 30 s ahead; 8 s of PCM is plenty and keeps memory low
var LEAD_SCREEN_UP_MS = 600;                    // relay + decode + Web Audio start
var LEAD_SCREEN_DOWN_MS = 4000;                 // the screen has to be opened first (about 2-3 s on the TU7000)
var MIN_BUFFER_MS = 800;                        // Wi-Fi jitter on the TV
var SYNC_BURST = 8, SYNC_BURST_GAP_MS = 120, SYNC_EVERY_MS = 10000;
var SILENT_LIMIT_MS = 25000;                    // no server/time answer for this long: the link is dead (e.g. after standby)
var HELLO_TIMEOUT_MS = 10000;

function Sendspin(opts) {
    EventEmitter.call(this);
    this.config = opts.config;
    this.log = opts.log || function () {};
    this.nowUs = opts.nowUs;
    this.defaultServer = opts.defaultServer || '';
    this.clock = new ClockSync();
    this.conn = null;
    this.server = null;            // {host, port, path, via}
    this.serverInfo = null;
    this.running = false;
    this.backoff = 2000;
    this.format = null;
    this.meta = {};
    this.controller = {};
    this.group = {};
    this.screenUp = false;
    this.volume = typeof this.config.volume === 'number' ? this.config.volume : 60;
    this.muted = !!this.config.muted;
    this.lastTimeReply = 0;
    this.timers = [];
    this.artTimer = null;
    this.counters = {connects: 0, audioChunks: 0, audioBytes: 0, artwork: 0, lateAudio: 0};
}
util.inherits(Sendspin, EventEmitter);

Sendspin.prototype.start = function () {
    if (this.running) return;
    this.running = true;
    this.connectSoon(0);
};

Sendspin.prototype.stop = function () {
    this.running = false;
    if (this.conn) {
        this.sendMsg('client/goodbye', {reason: 'shutdown'});
        this.conn.close(1000);
    }
};

Sendspin.prototype.connectSoon = function (ms) {
    var self = this;
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(function () { self.connect(); }, ms);
};

Sendspin.prototype.resolveServer = function (callback) {
    var self = this, cfg = this.config;
    function fromString(s, via) {
        var m = /^\s*([^:\s/]+)(?::(\d+))?(\/\S*)?\s*$/.exec(s || '');
        return m ? {host: m[1], port: Number(m[2] || 8927), path: m[3] || '/sendspin', via: via} : null;
    }
    if (cfg.server) { callback(fromString(cfg.server, 'settings')); return; }
    mdns.discover(2500, function (err, list) {
        if (!err && list.length) {
            var s = list[0];
            if (cfg.lastServer !== s.host + ':' + s.port + s.path) { cfg.lastServer = s.host + ':' + s.port + s.path; Config.save(cfg); }
            callback({host: s.host, port: s.port, path: s.path || '/sendspin', via: 'mdns'});
            return;
        }
        self.log('mDNS: ' + (err ? err.message : 'nothing found') + '; using ' + (cfg.lastServer ? 'the last server' : 'the build default'));
        callback(fromString(cfg.lastServer, 'last') || fromString(self.defaultServer, 'default'));
    });
};

Sendspin.prototype.connect = function () {
    var self = this;
    if (!this.running || this.conn) return;
    this.resolveServer(function (server) {
        if (!server) {
            self.log('no Music Assistant server known yet; retrying');
            self.retry();
            return;
        }
        self.server = server;
        var url = 'ws://' + server.host + ':' + server.port + server.path;
        ws.connect(url, function (err, conn) {
            if (err) {
                self.log('connect ' + url + ' failed: ' + err.message);
                self.retry();
                return;
            }
            self.log('connected to ' + url + ' (' + server.via + ')');
            self.attach(conn);
        });
    });
};

Sendspin.prototype.retry = function () {
    if (!this.running) return;
    var wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.connectSoon(wait);
};

Sendspin.prototype.attach = function (conn) {
    var self = this;
    this.conn = conn;
    this.serverInfo = null;
    this.clock.reset();
    this.lastTimeReply = Date.now();
    conn.on('message', function (data, binary) {
        if (binary) self.onBinary(data);
        else self.onText(data);
    });
    conn.on('error', function (e) { self.log('socket: ' + e.message); });
    conn.on('close', function () { self.detach(); });
    this.sendMsg('client/hello', this.hello());
    this.helloTimer = setTimeout(function () {
        if (!self.serverInfo) { self.log('no server/hello in time'); conn.close(1002); }
    }, HELLO_TIMEOUT_MS);
};

Sendspin.prototype.detach = function () {
    var wasUp = !!this.serverInfo;
    this.conn = null;
    this.serverInfo = null;
    clearTimeout(this.helloTimer);
    this.timers.forEach(clearInterval);
    this.timers = [];
    clearTimeout(this.artTimer);
    this.format = null;
    this.formatAsked = false;
    this.meta = {};
    this.group = {};
    this.controller = {};
    this.log('disconnected');
    this.emit('disconnected');
    if (wasUp) this.backoff = 2000;
    this.retry();
};

// The rate the screen's audio output runs at goes first, so nothing is resampled on the TV (Web Audio resamples each buffer
// with plain linear interpolation, and an AirPlay source is 44.1 kHz to begin with).
var RATES = [48000, 44100];
Sendspin.prototype.formats = function () {
    var first = this.config.outputRate;
    var rates = RATES.indexOf(first) >= 0 ? [first].concat(RATES.filter(function (r) { return r !== first; })) : RATES;
    return rates.map(function (r) { return {codec: 'pcm', channels: 2, sample_rate: r, bit_depth: 16}; });
};

// The screen reports its output rate: remember it for the next hello, and ask for it now if the stream runs at another one
// (once per stream, so a server that keeps its own choice is not asked again and again).
Sendspin.prototype.setOutputRate = function (rate) {
    if (RATES.indexOf(rate) < 0) return;
    if (this.config.outputRate !== rate) { this.config.outputRate = rate; Config.save(this.config); }
    if (this.format && this.format.sample_rate !== rate && !this.formatAsked && this.ws) {
        this.formatAsked = true;
        this.log('asking for ' + rate + ' Hz, the screen\'s output rate');
        this.sendMsg('stream/request-format', {player: {codec: 'pcm', sample_rate: rate, channels: 2, bit_depth: 16}});
    }
};

Sendspin.prototype.hello = function () {
    return {
        client_id: this.config.clientId,
        name: this.config.name,
        version: 1,
        device_info: {product_name: 'Samsung TV', manufacturer: 'Samsung', software_version: 'sendspin-tv ' + VERSION},
        supported_roles: ['player@v1', 'controller@v1', 'metadata@v1', 'artwork@v1'],
        'player@v1_support': {
            supported_formats: this.formats(),
            buffer_capacity: BUFFER_CAPACITY,
            supported_commands: ['volume', 'mute']
        },
        'artwork@v1_support': {
            channels: [{source: 'album', format: 'jpeg', media_width: 800, media_height: 800}]
        }
    };
};

Sendspin.prototype.playerState = function () {
    return {
        volume: Math.round(this.volume),
        muted: this.muted,
        static_delay_ms: Math.round(this.config.staticDelayMs || 0),
        required_lead_time_ms: this.screenUp ? LEAD_SCREEN_UP_MS : LEAD_SCREEN_DOWN_MS,
        min_buffer_ms: MIN_BUFFER_MS,
        supported_commands: ['set_static_delay']
    };
};

Sendspin.prototype.sendState = function () {
    if (this.serverInfo) this.sendMsg('client/state', {state: 'synchronized', player: this.playerState()});
};

Sendspin.prototype.sendMsg = function (type, payload) {
    if (this.conn) this.conn.send(JSON.stringify({type: type, payload: payload}));
};

// The screen being open or not changes how much lead time the server must give.
Sendspin.prototype.setScreenUp = function (up) {
    if (this.screenUp === up) return;
    this.screenUp = up;
    this.sendState();
};

// ---------- clock sync ----------
Sendspin.prototype.syncBurst = function () {
    var self = this;
    for (var i = 0; i < SYNC_BURST; i++) {
        setTimeout(function () { self.sendMsg('client/time', {client_transmitted: Math.round(self.nowUs())}); }, i * SYNC_BURST_GAP_MS);
    }
    if (this.conn && Date.now() - this.lastTimeReply > SILENT_LIMIT_MS) {
        this.log('server stopped answering time requests: reconnecting');
        this.conn.close(1001);
    }
};

// ---------- incoming ----------
Sendspin.prototype.onText = function (text) {
    var msg;
    try { msg = JSON.parse(text); } catch (e) { this.log('bad JSON from server'); return; }
    var p = msg.payload || {};
    switch (msg.type) {
    case 'server/hello': this.onHello(p); break;
    case 'server/time':
        this.lastTimeReply = Date.now();
        var wasReady = this.clock.ready;
        this.clock.add(p.client_transmitted, p.server_received, p.server_transmitted, this.nowUs());
        if (!wasReady && this.clock.ready) this.emitMetadata();
        break;
    case 'stream/start': this.onStreamStart(p); break;
    case 'stream/clear':
        if (!p.roles || p.roles.indexOf('player') >= 0) this.emit('stream-clear');
        break;
    case 'stream/end':
        if (!p.roles || p.roles.indexOf('player') >= 0) {
            this.format = null;
            this.formatAsked = false;
            this.emit('stream-end');
        }
        break;
    case 'server/state': this.onServerState(p); break;
    case 'server/command': this.onCommand(p.player || {}); break;
    case 'group/update':
        mergeInto(this.group, p);
        this.emitMetadata();
        break;
    default:
        this.log('ignored ' + msg.type);
    }
};

Sendspin.prototype.onHello = function (p) {
    var self = this;
    clearTimeout(this.helloTimer);
    this.serverInfo = {id: p.server_id, name: p.name, roles: p.active_roles, reason: p.connection_reason};
    this.counters.connects++;
    this.log('server/hello from ' + p.name + ' roles ' + JSON.stringify(p.active_roles));
    this.sendState();
    this.syncBurst();
    this.timers.push(setInterval(function () { self.syncBurst(); }, SYNC_EVERY_MS));
    this.emit('connected', this.serverInfo);
};

Sendspin.prototype.onStreamStart = function (p) {
    if (p.player) {
        var f = p.player;
        this.log('stream/start ' + f.codec + ' ' + f.sample_rate + ' Hz ' + f.channels + ' ch ' + f.bit_depth + ' bit');
        if (f.codec !== 'pcm') {
            this.log('asking for PCM instead of ' + f.codec);
            this.sendMsg('stream/request-format', {player: {codec: 'pcm', sample_rate: this.formats()[0].sample_rate, channels: 2, bit_depth: 16}});
            this.format = null;
            return;
        }
        this.format = {codec: 'pcm', sample_rate: f.sample_rate, channels: f.channels, bit_depth: f.bit_depth};
        this.emit('stream-start', this.format);
    }
    if (p.artwork) this.log('artwork stream ' + JSON.stringify(p.artwork.channels || []));
};

Sendspin.prototype.onServerState = function (p) {
    if (p.metadata) mergeInto(this.meta, p.metadata);
    if (p.controller) mergeInto(this.controller, p.controller);
    if (p.metadata || p.controller) this.emitMetadata();
};

Sendspin.prototype.onCommand = function (c) {
    if (c.command === 'volume' && typeof c.volume === 'number') this.volume = Math.max(0, Math.min(100, c.volume));
    else if (c.command === 'mute' && typeof c.mute === 'boolean') this.muted = c.mute;
    else if (c.command === 'set_static_delay' && typeof c.static_delay_ms === 'number') {
        this.config.staticDelayMs = Math.max(0, Math.min(5000, Math.round(c.static_delay_ms)));
        Config.save(this.config);
        this.log('static delay ' + this.config.staticDelayMs + ' ms');
        this.sendState();
        return;
    } else return;
    this.config.volume = this.volume;
    this.config.muted = this.muted;
    Config.save(this.config);
    this.emit('volume', this.volume, this.muted);
    this.sendState();
};

Sendspin.prototype.onBinary = function (buf) {
    if (buf.length < 9) return;
    var type = buf[0];
    var ts = buf.readInt32BE(1) * 4294967296 + buf.readUInt32BE(5);
    if (type === 4) {
        if (!this.format || !this.clock.ready) return;
        this.counters.audioChunks++;
        this.counters.audioBytes += buf.length - 9;
        var local = this.clock.toLocal(ts) - (this.config.staticDelayMs || 0) * 1000;
        if (local < this.nowUs()) { this.counters.lateAudio++; return; }
        this.emit('audio', local, buf.slice(9));
    } else if (type === 8) {
        this.counters.artwork++;
        this.showArtworkAt(ts, buf.length > 9 ? buf.slice(9) : null);
    }
};

Sendspin.prototype.showArtworkAt = function (ts, data) {
    var self = this, wait = 0;
    if (this.clock.ready) wait = (this.clock.toLocal(ts) - this.nowUs()) / 1000;
    clearTimeout(this.artTimer);
    var fire = function () { self.emit('artwork', data, 'image/jpeg'); };
    if (wait > 20 && wait < 30000) this.artTimer = setTimeout(fire, wait);
    else fire();
};

// A plain view of what the screen needs, with the progress reference moved to the service's clock.
Sendspin.prototype.emitMetadata = function () {
    var m = this.meta, view = {
        title: m.title || '', artist: m.artist || m.album_artist || '', album: m.album || '',
        source: this.group.group_name && this.group.group_name !== this.config.name ? this.group.group_name : '',
        progress: null, mode: 'idle'
    };
    var playing = this.group.playback_state === 'playing';
    var speed = m.progress ? m.progress.playback_speed : 1000;
    view.mode = !playing ? (m.title ? 'paused' : 'idle') : speed === 0 ? 'paused' : 'playing';
    if (this.group.playback_state === 'stopped') view.mode = 'idle';
    if (m.progress && this.clock.ready && typeof m.timestamp === 'number') {
        view.progress = {pos_ms: m.progress.track_progress || 0, dur_ms: m.progress.track_duration || 0,
            rate: (m.progress.playback_speed || 0) / 1000, at_us: this.clock.toLocal(m.timestamp)};
    }
    this.emit('metadata', view);
};

Sendspin.prototype.command = function (name) {
    var supported = this.controller.supported_commands || [];
    if (supported.indexOf(name) < 0) {
        this.log('command ' + name + ' not offered by the server for this source (' + supported.join(',') + ')');
        this.emit('unsupported', name);
        return false;
    }
    this.sendMsg('client/command', {controller: {command: name}});
    return true;
};

Sendspin.prototype.info = function () {
    return {
        server: this.server, serverInfo: this.serverInfo, connected: !!this.serverInfo, format: this.format,
        clock: this.clock.info(), player: this.playerState(), group: this.group, controller: this.controller,
        metadata: this.meta, counters: this.counters
    };
};

// Delta merge: fields present replace, null removes.
function mergeInto(target, delta) {
    for (var k in delta) {
        if (delta[k] === null) delete target[k];
        else target[k] = delta[k];
    }
}

module.exports = {Sendspin: Sendspin};
