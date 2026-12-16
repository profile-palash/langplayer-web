# LangPlayer

A static, installable (PWA) language-learning video player. Open a file or paste a direct link (MKV/MP4/WebM).
Embedded subtitles and audio tracks show up in the player and switch like in mpv. It also has a subtitle panel,
a cue strip, a transcript, word lookup and an optional translation line.

## Run
LangPlayer is plain static files with no build step and no backend. Serve the folder from any static host:
```bash
python3 -m http.server 8080      # then open http://localhost:8080 in Chrome
```
The stream engine is a service worker, so the page must be served from `localhost` or over `https`.
Opening `index.html` as a `file://` page doesn't work.
Install it as an app from Chrome's address bar (⊕ Install).

## How streaming works (the mpv way)
mpv and VLC download a file once, and one demuxer splits the bytes into video, audio and subtitle packets.
LangPlayer does the same thing:

- The `<video>` element plays a `__stream/…` URL that the service worker (`sw.js`) answers with Range responses.
- The worker gets the bytes from the server, the extension or the local file, and passes them to the video.
- A copy of those same bytes goes to `js/mkvtap.js`, which demuxes every text subtitle track at once.

Subtitles therefore always exist wherever the video has buffered, including after a seek, and nothing is
downloaded twice. That matters on slow 2–4 Mbit/s links. Switching audio reloads the stream with the other
tracks hidden from the decoder, so browsers that only play the first audio track can still switch.

If the service worker is unavailable, the video plays directly and a separate reader (`js/mkv.js`) scans for
subtitles around the playhead.

## Companion extension (LAN / non-CORS links)
Servers like `http://172.16.x.x/…` don't let web pages read their files. The extension in `extension/` grants
that access for the LangPlayer tab only:
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and pick the `extension/` folder. If an older version is installed, press **Reload**.
3. Refresh LangPlayer. The home screen shows **Extension: connected**.

If LangPlayer runs on `https` (e.g. GitHub Pages), `http` media links are mixed content. The extension then
relays the bytes for you, which works but uses more CPU than serving LangPlayer from `http://localhost`.

## Keys (mpv-like)
| Key | Action |
| --- | --- |
| `Space` / `K` | Play / pause |
| `←` `→` / `↑` `↓` | Seek ±5 s / ±60 s |
| `A` / `D` / `S` | Previous / next / repeat subtitle |
| `J` / `#` | Cycle subtitle / audio track |
| `V` | Show / hide subtitles |
| `T` | Translation on / off |
| `Z` / `X` | Subtitle delay −/+ 0.1 s |
| `[` / `]` | Slower / faster |
| `Q` | Auto-pause after each subtitle |
| `L` | Switch layout (Clean / Study / Cinema) |
| `F` / `M` | Fullscreen / mute |

## Tests
```bash
node tests/mkvtap.test.mjs path/to/video.mkv    # demuxer fed the way Chrome loads ranges
node tests/mkv-seek.test.mjs path/to/video.mkv  # fallback scanner
```
Both expect a 300 s MKV with one subtitle track and one audio track, with a cue every 4 s starting at 2 s.
