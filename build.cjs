#!/usr/bin/env node
// Builds the unsigned WGT from app/. Apps2Samsung signs it at install (see README).
// Usage: node build.cjs [out.wgt]   (default: dist/sendspin-tv.wgt)
'use strict';
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, 'app');
const SKIP = /(^|\/)(\.|tests?\/|node_modules\/)/;

function listFiles(dir, base) {
    let out = [];
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const rel = base ? base + '/' + entry.name : entry.name;
        if (SKIP.test(rel + (entry.isDirectory() ? '/' : ''))) continue;
        if (entry.isDirectory()) out = out.concat(listFiles(path.join(dir, entry.name), rel));
        else out.push(rel);
    }
    return out.sort();
}

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(data) {
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

// Stored (uncompressed) zip, the same layout Vetro's builder writes.
function zip(files) {
    const chunks = [], directory = [];
    let offset = 0;
    for (const file of files) {
        const name = Buffer.from(file.name), data = file.data, crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
        central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
        chunks.push(local, name, data);
        directory.push(central, name);
        offset += local.length + name.length + data.length;
    }
    const table = Buffer.concat(directory), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(table.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat(chunks.concat([table, end]));
}

function build(out) {
    const files = listFiles(APP, '').filter(name => name !== 'service/defaults.json')
        .map(name => ({name, data: fs.readFileSync(path.join(APP, name))}));
    if (!files.some(f => f.name === 'config.xml')) throw new Error('app/config.xml is missing');
    // The server to use when mDNS finds nothing (host:port), baked in at build time so no address lives in the repo.
    const server = process.env.SENDSPIN_DEFAULT_SERVER || '';
    if (server && !/^[\w.-]+(:\d+)?(\/\S*)?$/.test(server)) throw new Error('SENDSPIN_DEFAULT_SERVER must be host[:port][/path]: ' + server);
    files.push({name: 'service/defaults.json', data: Buffer.from(JSON.stringify({server}) + '\n')});
    files.sort((a, b) => a.name < b.name ? -1 : 1);
    const output = path.resolve(out || path.join(__dirname, 'dist', 'sendspin-tv.wgt'));
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.writeFileSync(output, zip(files));
    console.log(files.length + ' files -> ' + output);
    return output;
}

if (require.main === module) build(process.argv[2]);
module.exports = {build, zip, listFiles};
