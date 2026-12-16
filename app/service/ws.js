'use strict';
// Minimal RFC 6455 WebSocket, client and server, for the TV's Node.js 4.4 (no npm packages on the TV, no Buffer.alloc/from
// guarantees). Handles text/binary, fragmentation, ping/pong and close; no extensions.

var crypto = require('crypto');
var net = require('net');
var EventEmitter = require('events').EventEmitter;
var util = require('util');

var GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
var MAX_MESSAGE = 16 * 1024 * 1024;

function alloc(n) {
    if (typeof Buffer.alloc === 'function') return Buffer.alloc(n);
    var b = new Buffer(n); b.fill(0); return b;
}
function fromString(s, enc) {
    try {
        if (typeof Buffer.from === 'function' && Buffer.from !== Uint8Array.from) return Buffer.from(s, enc);
    } catch (e) { /* old runtime: fall through */ }
    return new Buffer(s, enc);
}

function acceptKey(key) {
    return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function Conn(socket, masked) {
    EventEmitter.call(this);
    this.socket = socket;
    this.masked = masked;      // clients mask what they send
    this.buf = alloc(0);
    this.parts = [];
    this.partOpcode = 0;
    this.partLength = 0;
    this.closed = false;
    var self = this;
    socket.setNoDelay(true);
    socket.on('data', function (d) { self.onData(d); });
    socket.on('close', function () { self.finish(); });
    socket.on('error', function (e) { self.emit('error', e); self.finish(); });
}
util.inherits(Conn, EventEmitter);

Conn.prototype.finish = function () {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch (e) { /* already gone */ }
    this.emit('close');
};

Conn.prototype.onData = function (d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed) {
        var b = this.buf;
        if (b.length < 2) return;
        var fin = (b[0] & 0x80) !== 0, opcode = b[0] & 0x0f, isMasked = (b[1] & 0x80) !== 0, len = b[1] & 0x7f, off = 2;
        if (len === 126) {
            if (b.length < 4) return;
            len = b.readUInt16BE(2); off = 4;
        } else if (len === 127) {
            if (b.length < 10) return;
            len = b.readUInt32BE(2) * 4294967296 + b.readUInt32BE(6); off = 10;
        }
        if (len > MAX_MESSAGE) { this.close(1009); return; }
        var mask = null;
        if (isMasked) {
            if (b.length < off + 4) return;
            mask = b.slice(off, off + 4); off += 4;
        }
        if (b.length < off + len) return;
        var payload = b.slice(off, off + len);
        if (mask) {
            var copy = alloc(len);
            for (var i = 0; i < len; i++) copy[i] = payload[i] ^ mask[i & 3];
            payload = copy;
        }
        this.buf = b.slice(off + len);
        this.onFrame(fin, opcode, payload);
    }
};

Conn.prototype.onFrame = function (fin, opcode, payload) {
    if (opcode === 0x8) { this.sendFrame(0x8, payload.slice(0, 2)); this.finish(); return; }
    if (opcode === 0x9) { this.sendFrame(0xA, payload); return; }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) {
        if (fin) { this.deliver(opcode, payload); return; }
        this.partOpcode = opcode; this.parts = [payload]; this.partLength = payload.length;
        return;
    }
    if (opcode === 0x0 && this.partOpcode) {
        this.parts.push(payload); this.partLength += payload.length;
        if (this.partLength > MAX_MESSAGE) { this.close(1009); return; }
        if (fin) {
            var op = this.partOpcode, all = Buffer.concat(this.parts);
            this.partOpcode = 0; this.parts = []; this.partLength = 0;
            this.deliver(op, all);
        }
    }
};

Conn.prototype.deliver = function (opcode, payload) {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'), false);
    else this.emit('message', payload, true);
};

Conn.prototype.sendFrame = function (opcode, payload) {
    if (this.closed) return false;
    var len = payload.length, headLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
    var head = alloc(headLen + (this.masked ? 4 : 0));
    head[0] = 0x80 | opcode;
    if (len < 126) head[1] = len;
    else if (len < 65536) { head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head[1] = 127; head.writeUInt32BE(Math.floor(len / 4294967296), 2); head.writeUInt32BE(len >>> 0, 6); }
    var body = payload;
    if (this.masked) {
        head[1] |= 0x80;
        var mask = crypto.randomBytes(4);
        mask.copy(head, headLen);
        body = alloc(len);
        for (var i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
    }
    try {
        this.socket.write(head);
        return this.socket.write(body);
    } catch (e) {
        this.finish();
        return false;
    }
};

Conn.prototype.send = function (data) {
    if (typeof data === 'string') return this.sendFrame(0x1, fromString(data, 'utf8'));
    return this.sendFrame(0x2, data);
};

Conn.prototype.sendJson = function (obj) { return this.send(JSON.stringify(obj)); };

// Bytes queued in the socket, to notice a reader that does not keep up.
Conn.prototype.buffered = function () { return this.socket.bufferSize || 0; };

Conn.prototype.close = function (code) {
    var p = alloc(2);
    p.writeUInt16BE(code || 1000, 0);
    this.sendFrame(0x8, p);
    var self = this;
    setTimeout(function () { self.finish(); }, 500);
};

// Server side: call from an http server's 'upgrade' event.
function accept(req, socket, head) {
    var key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return null;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
    var conn = new Conn(socket, false);
    if (head && head.length) conn.onData(head);
    return conn;
}

// Client side: connect('ws://host:port/path', function (err, conn) {}).
function connect(url, callback, timeoutMs) {
    var m = /^ws:\/\/([^/:]+)(?::(\d+))?(\/.*)?$/.exec(url);
    if (!m) { callback(new Error('Bad WebSocket URL: ' + url)); return; }
    var host = m[1], port = Number(m[2] || 80), path = m[3] || '/';
    var key = crypto.randomBytes(16).toString('base64'), done = false, got = alloc(0);
    var socket = net.connect(port, host);
    var timer = setTimeout(function () { fail(new Error('WebSocket connect timed out')); }, timeoutMs || 8000);
    function fail(e) {
        if (done) return;
        done = true; clearTimeout(timer);
        try { socket.destroy(); } catch (x) { /* ignore */ }
        callback(e);
    }
    socket.on('connect', function () {
        socket.write('GET ' + path + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + key + '\r\n\r\n');
    });
    socket.on('error', fail);
    socket.on('close', function () { fail(new Error('Connection closed during handshake')); });
    socket.on('data', function onData(d) {
        if (done) return;
        got = Buffer.concat([got, d]);
        var end = got.indexOf('\r\n\r\n');
        if (end < 0) { if (got.length > 16384) fail(new Error('Handshake too long')); return; }
        var headText = got.slice(0, end).toString('utf8'), rest = got.slice(end + 4);
        if (!/^HTTP\/1\.1 101/.test(headText)) { fail(new Error('Handshake refused: ' + headText.split('\r\n')[0])); return; }
        var acc = /sec-websocket-accept:\s*(\S+)/i.exec(headText);
        if (!acc || acc[1] !== acceptKey(key)) { fail(new Error('Bad Sec-WebSocket-Accept')); return; }
        done = true; clearTimeout(timer);
        socket.removeListener('data', onData);
        socket.removeListener('error', fail);
        socket.removeAllListeners('close');
        var conn = new Conn(socket, true);
        callback(null, conn);
        if (rest.length) conn.onData(rest);
    });
}

module.exports = {accept: accept, connect: connect, Conn: Conn, alloc: alloc, fromString: fromString};
