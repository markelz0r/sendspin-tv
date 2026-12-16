#!/usr/bin/env node
// Takes docs/screenshot.png for the README: starts tools/fake-relay.cjs, opens the screen at 1920x1080 (the TV's page size)
// in headless Chrome or Edge over the DevTools protocol, lets the bars run for a few seconds, and saves the frame.
// Usage: node tools/screenshot.cjs [out.png]   (CHROME=<path to chrome.exe or msedge.exe> to pick the browser)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const {spawn} = require('child_process');

const out = path.resolve(process.argv[2] || path.join(__dirname, '..', 'docs', 'screenshot.png'));
const PORT = 9333;
const BROWSERS = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'];
const browser = BROWSERS.find(p => p && fs.existsSync(p));
if (!browser) throw Error('no Chrome or Edge found; set CHROME');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((resolve, reject) => {
    http.get(url, res => { let s = ''; res.on('data', d => s += d); res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } }); })
        .on('error', reject);
});

(async () => {
    const relay = spawn(process.execPath, [path.join(__dirname, 'fake-relay.cjs')], {stdio: 'ignore'});
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sendspin-shot-'));
    const chrome = spawn(browser, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
        '--window-size=1920,1080', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required', '--mute-audio',
        'about:blank'], {stdio: 'ignore'});
    try {
        let target = null;
        for (let i = 0; i < 50 && !target; i++) {
            await sleep(200);
            try { target = (await getJson('http://127.0.0.1:' + PORT + '/json')).find(t => t.type === 'page'); } catch (e) { /* not up yet */ }
        }
        if (!target) throw Error('the browser did not open its DevTools port');
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        let id = 0;
        const pending = new Map();
        ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
        const send = (method, params) => new Promise(resolve => { const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({id: n, method, params})); });

        await send('Emulation.setDeviceMetricsOverride', {width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false});
        await send('Page.navigate', {url: 'http://127.0.0.1:8929/'});
        await sleep(6000);                                        // clock sync, cover fade-in, a few seconds of bars
        const shot = await send('Page.captureScreenshot', {format: 'png'});
        if (!shot.result) throw Error('no screenshot: ' + JSON.stringify(shot.error));
        fs.mkdirSync(path.dirname(out), {recursive: true});
        fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
        console.log('wrote ' + out);
        ws.close();
    } finally {
        chrome.kill();
        relay.kill();
        await sleep(500);
        try { fs.rmSync(profile, {recursive: true, force: true}); } catch (e) { /* the browser may still hold it */ }
    }
})().catch(e => { console.error(e.message); process.exit(1); });
