<p align="center">
  <img src="app/icon.png" alt="Sendspin TV icon" width="112">
</p>
<h1 align="center">Sendspin TV</h1>
<p align="center">Turns a Samsung Tizen TV into a <a href="https://www.sendspin-audio.com">Sendspin</a> speaker for
<a href="https://music-assistant.io">Music Assistant</a>: AirPlay from an iPhone, in sync, with the cover, the timeline
and a spectrum that moves at the screen's own frame rate.</p>

<p align="center">
  <img src="docs/screenshot.png" alt="The now-playing screen: cover, title, artist, timeline and spectrum bars" width="860">
</p>

> [!NOTE]
> **Tested on one TV.** Built and tuned on a Samsung `UE50TU7020KXXU` (TU7000, 2020, Tizen 5.5, Chromium 69 and
> Node.js 4.4) with Music Assistant 2.10. Other Tizen TVs should work, since the app uses no model-specific API, but
> they have not been tried.

## What it does

The TV joins Music Assistant as a Sendspin player called **Samsung TV**. With Music Assistant's AirPlay Receiver
plugin pointed at it, an iPhone sees **Samsung TV | Music Assistant** in its AirPlay list. Anything played there
(Apple Music, Spotify, podcasts, a browser tab) comes out of the TV with:

- **a full-screen now-playing view**: the cover, a backdrop blurred from it, title, artist, album, a live timeline and
  a 28-band spectrum, plus a soft glow behind the cover in the cover's own colour that breathes with the music;
- **sample-accurate playback**: every buffer starts when Music Assistant's clock says it should, which is how Sendspin
  keeps speakers in sync (playing in a group with other speakers has not been tried yet);
- **no remote needed**: the screen opens by itself when music starts and closes two minutes after it stops or pauses,
  so the TV goes back to what was on;
- **remote keys while it plays**: OK or ⏯ pauses and resumes, ◀ ▶ skip, Back closes the screen. Pause and skip reach
  sources that allow them; an AirPlay sender does not take commands back. ▲ ▼ switch between the two ways of
  drawing the spectrum (see below), for comparing them on a TV;
- **Music Assistant's volume, mute and static delay**, kept across restarts.

The on-screen labels (pause, connection hints) are in Russian; they are a handful of strings in `app/app.js` and
`app/index.html`.

## How it works

```mermaid
flowchart LR
    phone["iPhone<br/>AirPlay"] --> rx["Music Assistant<br/>AirPlay Receiver plugin"]
    rx --> ss["Music Assistant<br/>Sendspin server"]
    subgraph tv ["Samsung TV"]
        svc["service<br/>(Node.js 4.4, starts with the TV)"]
        ui["screen<br/>(web app, Chromium 69)"]
        svc -- "local WebSocket<br/>PCM, state, cover" --> ui
    end
    ss -- "Sendspin over WebSocket<br/>PCM, metadata, artwork, clock" --> svc
```

- **The service** (`app/service/`) starts with the TV and keeps the Sendspin connection open, so the TV stays a player
  in Music Assistant while the screen is closed. It:
  - finds the server over mDNS, with the last server found and a build-time default as fallbacks;
  - keeps a clock in sync with the server (NTP-style bursts and a drift fit);
  - turns every PCM chunk's timestamp into local time;
  - relays everything to the screen, and opens the screen when a stream starts.
- **The screen** (`app/`) plays the PCM through Web Audio:
  - each buffer starts at the moment its timestamp says;
  - a `playbackRate` trim of at most 0.2 % absorbs drift between the TV's audio clock and the server's;
  - it asks Music Assistant for its own output rate (44.1 kHz on the TU7000), so nothing is resampled on the TV.
- **The wire** is the Sendspin protocol as it was before 1.0: unencrypted, with `client/hello` / `server/hello`.
  Music Assistant 2.7 to 2.11 still accepts these clients ("allow legacy clients", on by default). Sendspin 1.0's
  Noise encryption needs crypto that the TV's Node.js 4.4 does not have.

### Smooth on a 2020 TV

The TU7000's browser shares a few slow ARM cores and little memory with the rest of the TV, and its page thread stalls
for a third of a second now and then. Its compositor, the GPU path that moves finished layers, does keep up. So the
screen never draws frame by frame from JavaScript:

- **no CSS filters**: the blurred backdrop is made once per cover on a 128×72 canvas, and the glow is a radial gradient;
- **the timeline** is one linear CSS transition to the end of the track, re-anchored when the position changes;
- **the spectrum and the glow** are worked out ahead of time. The audio reaches the TV about a second before it is
  heard, so `app/viz.js` runs its own FFT over that PCM (30 frames per second of audio). It hands each half second
  to the compositor as Web Animations, starting at the moment the audio plays. The compositor interpolates them at the
  screen's frame rate, whatever the page thread is doing;
- **one animation per bar**: Chrome hands an animation to the compositor only when it is the element's one running
  animation of that property. So each new half second replaces a bar's animation with one that carries on from the
  same frames, rather than adding a second one. Laying pieces on top of each other looks the same, but the page thread
  then draws every frame, and its stalls show as hitches. That older way is kept behind ▼ on the remote, ▲ is the
  default.

The service logs one line every 5 seconds while music plays, with the network lead, late chunks, animation pieces (and
how much time was left before each arrived) and the CPU of each of the screen's threads. This is what showed where the time went.

## Install

You need:

- **a Samsung Tizen TV** where you can install your own apps: Developer Mode with a Samsung certificate, or a tool that
  signs for you;
- **Music Assistant 2.7 to 2.11** with its Sendspin player provider enabled;
- **Node.js 18 or newer** on the machine you build on (22 or newer for `tools/screenshot.cjs`).

1. **Build** the unsigned widget. `SENDSPIN_DEFAULT_SERVER` is optional: a fallback for networks where mDNS does not
   get through. The host and port are those of Music Assistant's Sendspin server, `8927` by default.

   ```sh
   SENDSPIN_DEFAULT_SERVER=192.168.1.10:8927 node build.cjs dist/sendspin-tv.wgt
   ```

2. **Sign and install** `dist/sendspin-tv.wgt` your usual way: Apps2Samsung signs it at install, and Tizen Studio's CLI
   re-signs it with `tizen package -t wgt -s <your-profile> -- dist/sendspin-tv.wgt`, then installs it with
   `tizen install`.
3. **Wait a few seconds**, or open Sendspin once from the TV's apps. The service starts and **Samsung TV** appears
   among Music Assistant's players. From then on it starts with the TV.
4. In Music Assistant, open **Settings → Plugins → AirPlay Receiver** and add **Samsung TV** to its players. The iPhone
   now lists **Samsung TV | Music Assistant**.

> [!TIP]
> Music Assistant's AirPlay Receiver is still alpha. If its player disappears mid-song (the TV is switched off, or the
> app is reinstalled), it can stop forwarding while the iPhone still shows the music playing. **Reload provider** in
> the plugin's menu and pick the speaker on the iPhone again.

## Settings

The service keeps its settings in the app's data folder
(`/opt/usr/home/owner/apps_rw/sendspintv/data/sendspin-tv.json`), and they survive reinstalls:

| Key | Meaning |
| --- | --- |
| `name` | player name in Music Assistant; the AirPlay name follows it |
| `server` | `host:port` of the Sendspin server; empty means find it with mDNS |
| `staticDelayMs` | extra delay for sound that leaves the TV late (soundbar, receiver); Music Assistant can set it too |
| `volume`, `muted` | the player's volume, set from Music Assistant |
| `outputRate` | the screen's Web Audio rate, asked of Music Assistant first; filled in by the service |
| `clientId` | the Sendspin client id, made from the TV's MAC address |

The log is `sendspin-tv.log` next to it, rotated at 512 KB.

## Development

| | |
| --- | --- |
| `node tools/fake-relay.cjs` | serves `app/` on `http://127.0.0.1:8929` and plays a made-up track to it, as the TV's service would. Open `/?debug` and click once for sound |
| `node tools/screenshot.cjs` | takes `docs/screenshot.png` with headless Chrome or Edge at the TV's 1920×1080 |
| `node tools/make-demo-cover.cjs` | draws the made-up cover in `docs/demo-cover.png` |
| `node tools/make-icon.cjs` | draws `app/icon.png` |
| `SENDSPIN_STATIC=app node app/service/main.js` | runs the real service on a PC against your Music Assistant, with the screen at `http://127.0.0.1:8929/`. `SENDSPIN_SERVER`, `SENDSPIN_NAME`, `SENDSPIN_CLIENT_ID` and `SENDSPIN_DATA` override the settings |

The code is written for the TV's engines: ES5-style Node.js 4.4 in the service, which has no npm dependencies and its
own small WebSocket client and server, and Chromium 69 in the screen.

## Related

- [samsung-tu7000-vetro](https://github.com/markelz0r/samsung-tu7000-vetro): launcher, remapper and debloater for the
  same TV.
- [Sendspin](https://www.sendspin-audio.com) and [Music Assistant](https://music-assistant.io), both from the Open
  Home Foundation. This project is not affiliated with them or with Samsung.

## License

[MIT](LICENSE)
