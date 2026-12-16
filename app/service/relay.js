'use strict';
// Local bridge between the service and the now-playing screen: one HTTP server on 127.0.0.1 with
//   /ui          WebSocket: JSON state to the screen, binary audio frames, commands and pings back;
//   /art?v=N     the current cover (bytes as the server sent them);
//   /status      JSON for debugging;
//   other paths  the app's own files when STATIC_DIR is set (testing on a PC in a browser).
// Audio frame: byte 0 = 1, bytes 8..15 = float64 LE play time in service microseconds, then interleaved PCM.

var http = require('http');
var fs = require('fs');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var util = require('util');
var ws = require('./ws.js');

var FRAME_AUDIO = 1;
var MAX_BACKLOG = 4 * 1024 * 1024;   // a screen this far behind is not keeping up: drop audio for it, keep state
var TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json'};

function Relay(options) {
    EventEmitter.call(this);
    this.port = options.port;
    this.host = options.host || '127.0.0.1';
    this.staticDir = options.staticDir || null;
    this.clock = options.clock;           // () => service microseconds
    this.status = options.status || function () { return {}; };
    this.clients = [];
    this.art = null;                      // {data: Buffer, type: 'image/jpeg'}
    this.dropped = 0;
}
util.inherits(Relay, EventEmitter);

Relay.prototype.start = function (callback) {
    var self = this;
    this.server = http.createServer(function (req, res) { self.onRequest(req, res); });
    this.server.on('upgrade', function (req, socket, head) {
        if (req.url.split('?')[0] !== '/ui') { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
        var conn = ws.accept(req, socket, head);
        if (conn) self.addClient(conn);
    });
    this.server.on('error', function (e) { self.emit('error', e); });
    this.server.listen(this.port, this.host, callback);
};

Relay.prototype.addClient = function (conn) {
    var self = this;
    this.clients.push(conn);
    conn.on('message', function (text, binary) {
        if (binary) return;
        var m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (m.type === 'ping') { conn.sendJson({type: 'pong', t: m.t, s: self.clock()}); return; }
        if (m.type === 'ready') conn.ready = true;   // live audio only after the screen has its clock and the backlog
        self.emit('message', m, conn);
    });
    conn.on('error', function () { /* close follows */ });
    conn.on('close', function () {
        var i = self.clients.indexOf(conn);
        if (i >= 0) self.clients.splice(i, 1);
        self.emit('disconnect', conn);
    });
    this.emit('connect', conn);
};

Relay.prototype.hasClients = function () { return this.clients.length > 0; };

Relay.prototype.broadcast = function (obj) {
    var text = JSON.stringify(obj);
    this.clients.forEach(function (c) { c.send(text); });
};

function audioFrame(playAtUs, pcm) {
    var frame = ws.alloc(16 + pcm.length);
    frame[0] = FRAME_AUDIO;
    frame.writeDoubleLE(playAtUs, 8);
    pcm.copy(frame, 16);
    return frame;
}

Relay.prototype.audio = function (playAtUs, pcm) {
    if (!this.clients.length) return;
    var frame = audioFrame(playAtUs, pcm), self = this;
    this.clients.forEach(function (c) {
        if (!c.ready) return;
        if (c.buffered() > MAX_BACKLOG) { self.dropped++; return; }
        c.send(frame);
    });
};

// One screen only: the backlog for a screen that just became ready.
Relay.prototype.audioTo = function (conn, playAtUs, pcm) { conn.send(audioFrame(playAtUs, pcm)); };

Relay.prototype.setArt = function (art) { this.art = art; };

Relay.prototype.onRequest = function (req, res) {
    var url = req.url.split('?')[0];
    var cors = {'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'};
    if (url === '/art') {
        if (!this.art) { res.writeHead(404, cors); res.end(); return; }
        cors['Content-Type'] = this.art.type;
        cors['Content-Length'] = this.art.data.length;
        res.writeHead(200, cors);
        res.end(this.art.data);
        return;
    }
    if (url === '/status') {
        cors['Content-Type'] = 'application/json';
        res.writeHead(200, cors);
        res.end(JSON.stringify(this.status(), null, 2));
        return;
    }
    if (!this.staticDir) { res.writeHead(404, cors); res.end(); return; }
    var rel = url === '/' ? 'index.html' : decodeURIComponent(url.slice(1));
    var file = path.resolve(this.staticDir, rel);
    if (file.indexOf(path.resolve(this.staticDir)) !== 0) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, function (err, data) {
        if (err) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, {'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store'});
        res.end(data);
    });
};

module.exports = {Relay: Relay};
