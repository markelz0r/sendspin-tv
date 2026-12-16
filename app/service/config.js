'use strict';
// Settings kept in the app's own data folder (survives reboots; an install over the app keeps apps_rw/<pkg>/data).
//   name           player name in Music Assistant (the AirPlay name follows it)
//   server         "host:port" of Music Assistant's Sendspin server; empty = find it with mDNS
//   clientId       persistent Sendspin client id (Music Assistant uses it as the player id)
//   lastServer     the server found last time (used when mDNS finds nothing)
//   staticDelayMs  extra delay for sound that leaves the TV late (soundbar, receiver); MA can set it too
//   volume, muted  the player's own volume (Music Assistant sets it; applied as gain on the screen)
//   outputRate     the screen's Web Audio rate, offered to Music Assistant first (the service fills it in)

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var DATA_DIRS = [process.env.SENDSPIN_DATA, '/opt/usr/home/owner/apps_rw/sendspintv/data', path.join(__dirname, '..', '..', '.data')];
var DEFAULTS = {name: 'Samsung TV', server: '', lastServer: '', clientId: '', staticDelayMs: 0, volume: 60, muted: false, outputRate: 0};

function dataDir() {
    for (var i = 0; i < DATA_DIRS.length; i++) {
        var d = DATA_DIRS[i];
        if (!d) continue;
        try {
            if (!fs.existsSync(d)) fs.mkdirSync(d);
            fs.accessSync(d, fs.constants ? fs.constants.W_OK : fs.W_OK);
            return d;
        } catch (e) { /* next */ }
    }
    return null;
}

function file() { var d = dataDir(); return d ? path.join(d, 'sendspin-tv.json') : null; }
function logFile() { var d = dataDir(); return d ? path.join(d, 'sendspin-tv.log') : null; }

function macAddress() {
    var names = ['wlan0', 'eth0'];
    for (var i = 0; i < names.length; i++) {
        try {
            var mac = fs.readFileSync('/sys/class/net/' + names[i] + '/address', 'utf8').trim().toLowerCase();
            if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && mac !== '00:00:00:00:00:00') return mac;
        } catch (e) { /* next */ }
    }
    return null;
}

function load() {
    var cfg = {}, f = file(), k;
    for (k in DEFAULTS) cfg[k] = DEFAULTS[k];
    if (f) {
        try {
            var saved = JSON.parse(fs.readFileSync(f, 'utf8'));
            for (k in DEFAULTS) if (k in saved) cfg[k] = saved[k];
        } catch (e) { /* first start or unreadable: defaults */ }
    }
    if (process.env.SENDSPIN_SERVER) cfg.server = process.env.SENDSPIN_SERVER;
    if (process.env.SENDSPIN_NAME) cfg.name = process.env.SENDSPIN_NAME;
    if (process.env.SENDSPIN_CLIENT_ID) cfg.clientId = process.env.SENDSPIN_CLIENT_ID;
    if (!cfg.clientId) {
        var mac = macAddress();
        cfg.clientId = mac ? 'sendspin-tv-' + mac.replace(/:/g, '') : 'sendspin-tv-' + crypto.randomBytes(6).toString('hex');
        save(cfg);
    }
    return cfg;
}

function save(cfg) {
    var f = file();
    if (!f) return false;
    try {
        var tmp = f + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
        fs.renameSync(tmp, f);
        return true;
    } catch (e) {
        return false;
    }
}

function publicView(cfg) {
    return {name: cfg.name, server: cfg.server || '(mDNS)', clientId: cfg.clientId, staticDelayMs: cfg.staticDelayMs, file: file()};
}

module.exports = {load: load, save: save, publicView: publicView, logFile: logFile, dataDir: dataDir};
