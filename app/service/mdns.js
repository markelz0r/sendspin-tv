'use strict';
// Finds Music Assistant's Sendspin server (_sendspin-server._tcp.local) with a one-shot mDNS "legacy unicast" query: sent from
// an ordinary UDP port, so responders answer straight back to it and port 5353 (held by the TV's own mDNS daemon) is not needed.

var dgram = require('dgram');
var crypto = require('crypto');
var ws = require('./ws.js');

var SERVICE = '_sendspin-server._tcp.local';
var GROUP = '224.0.0.251';

function encodeName(name) {
    var parts = name.split('.'), bufs = [];
    parts.forEach(function (p) {
        if (!p) return;
        var b = ws.fromString(p, 'utf8'), len = ws.alloc(1);
        len[0] = b.length;
        bufs.push(len, b);
    });
    bufs.push(ws.alloc(1));
    return Buffer.concat(bufs);
}

function query(name, type) {
    var head = ws.alloc(12);
    head.writeUInt16BE(crypto.randomBytes(2).readUInt16BE(0), 0);
    head.writeUInt16BE(1, 4);                           // one question
    var tail = ws.alloc(4);
    tail.writeUInt16BE(type, 0);
    tail.writeUInt16BE(1, 2);                           // class IN
    return Buffer.concat([head, encodeName(name), tail]);
}

function readName(buf, off) {
    var labels = [], jumped = false, end = off, guard = 0;
    while (guard++ < 128) {
        var len = buf[off];
        if (len === undefined) throw new Error('truncated name');
        if ((len & 0xc0) === 0xc0) {
            if (!jumped) end = off + 2;
            off = ((len & 0x3f) << 8) | buf[off + 1];
            jumped = true;
            continue;
        }
        if (len === 0) { if (!jumped) end = off + 1; break; }
        labels.push(buf.toString('utf8', off + 1, off + 1 + len));
        off += 1 + len;
    }
    return {name: labels.join('.'), end: end};
}

function parse(buf) {
    var qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10), off = 12, records = [];
    for (var i = 0; i < qd; i++) off = readName(buf, off).end + 4;
    for (var j = 0; j < an; j++) {
        var n = readName(buf, off);
        off = n.end;
        var type = buf.readUInt16BE(off), rdlen = buf.readUInt16BE(off + 8), rd = off + 10, rec = {name: n.name, type: type};
        if (type === 12) rec.target = readName(buf, rd).name;
        else if (type === 33) { rec.port = buf.readUInt16BE(rd + 4); rec.target = readName(buf, rd + 6).name; }
        else if (type === 1) rec.address = [buf[rd], buf[rd + 1], buf[rd + 2], buf[rd + 3]].join('.');
        else if (type === 16) {
            rec.txt = {};
            var p = rd;
            while (p < rd + rdlen) {
                var l = buf[p], s = buf.toString('utf8', p + 1, p + 1 + l), eq = s.indexOf('=');
                if (eq > 0) rec.txt[s.slice(0, eq).toLowerCase()] = s.slice(eq + 1);
                p += 1 + l;
            }
        }
        records.push(rec);
        off = rd + rdlen;
    }
    return records;
}

// callback(err, [{host, port, path, name}]) after `waitMs`.
function discover(waitMs, callback) {
    var sock = dgram.createSocket('udp4'), found = {}, done = false;
    function finish(err) {
        if (done) return;
        done = true;
        try { sock.close(); } catch (e) { /* closed */ }
        var list = Object.keys(found).map(function (k) { return found[k]; }).filter(function (s) { return s.host && s.port; });
        callback(list.length ? null : err || new Error('no Sendspin server answered'), list);
    }
    sock.on('error', function (e) { finish(e); });
    sock.on('message', function (msg, rinfo) {
        var recs;
        try { recs = parse(msg); } catch (e) { return; }
        var addresses = {};
        recs.forEach(function (r) { if (r.type === 1) addresses[r.name.toLowerCase()] = r.address; });
        recs.forEach(function (r) {
            if (r.type === 12 && r.name.toLowerCase() === SERVICE) found[r.target] = found[r.target] || {instance: r.target};
        });
        recs.forEach(function (r) {
            var s = found[r.name];
            if (!s) return;
            if (r.type === 33) { s.port = r.port; s.host = addresses[r.target.toLowerCase()] || rinfo.address; }
            if (r.type === 16) { s.path = r.txt.path || '/sendspin'; if (r.txt.name) s.name = r.txt.name; }
        });
    });
    sock.bind(0, function () {
        var q = query(SERVICE, 12);
        sock.send(q, 0, q.length, 5353, GROUP);
        setTimeout(function () { sock.send(q, 0, q.length, 5353, GROUP); }, 400);
        setTimeout(finish, waitMs || 2000);
    });
}

module.exports = {discover: discover, parse: parse};
