# LangPlayer Web

LangPlayer in your browser — free, no account, no server of ours. Open a video file or paste a
direct link, read subtitles in two languages, click any word for its meaning, save words, and
practice them in **Practice**.

## What it does

- **Play** — local files and direct links (MKV/MP4/WebM and more), embedded subtitle and audio
  tracks where the browser can read them, external subtitle files (SRT/VTT/ASS), transcript,
  subtitle strip, Clean / Study / Cinema layouts, speed, volume boost, fullscreen.
- **Learn while watching** — translation line you can switch on/off, click a word for dictionary,
  pronunciation and saving, hover a word for its meaning, previous/repeat/next subtitle
  keys, pause after each subtitle.
- **Practice** — Match Game (4 words, with the lines each word came from), Context Recall,
  Word List with search and a Weakest filter, and Stats. Game text size can be changed.
- **Watch history** — press **H** or the clock button. Search, replay, remove, clear.
- **Settings** — Languages, Look, Translation, Word help, Subtitles, Video, Backup, About.
  Everything is built in; there are no add-ons or plugins on the web.
- **Offline dictionary** — in Settings → Word help, choose a language (English, Spanish,
  Bangla, Hindi, Urdu, Japanese, German, Chinese, Arabic) and download its dictionary once.
  It is kept in your browser, word meanings then work without internet, and you can remove
  it any time. Nothing downloads until you ask.
- **Make subtitles from speech** — subtitles are made inside your
  browser. The speech model downloads once and is kept by the browser.
- **Subtitles search** — find subtitles on OpenSubtitles from the subtitles menu.
- **Backup** — optional Google Drive backup of saved words and settings. No LangPlayer account.
- **Installable app** — tap **Install app** on the home screen (or in Settings → About) and
  LangPlayer sits on your home screen / desktop like a normal app, opens offline, and can be
  chosen to open video files. On iPhone/iPad use Share → **Add to Home Screen**. Other apps can
  share a video link to LangPlayer, and the app icon offers Play / Practice / History shortcuts.
  When a new version is ready, LangPlayer asks before reloading — never in the middle of a video.

## Run it

Plain static files, no build step and no backend. Serve the folder from any static host:

```bash
python3 -m http.server 8080      # then open http://localhost:8080 in Chrome
```

It must be served from `localhost` or over `https` (the stream engine is a service worker).
Opening `index.html` as a `file://` page doesn't work.

## Companion extension (some links)

Some servers don't let web pages read their files. The optional extension in `extension/`
grants that access for the LangPlayer tab only. Its popup also accepts a video link
(paste one, or play the current tab) and shows your watch history, kept in your browser:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and pick the `extension/` folder. If an older version is installed,
   press **Reload**.
3. Refresh LangPlayer. The home screen shows **Extension: connected**.

## Honest browser limits

A browser cannot do everything the desktop app can:

- Some video formats/codecs only play if your browser supports them.
- Local files in history must be chosen again to replay (browsers don't let pages reopen them).
- Making subtitles works best with files your browser can decode (MP4/WebM/audio); it is slower
  than the desktop app and the model is a download.
- Hosted videos play in an embedded player, so quality choices are a preference the
  source may not always honour, and subtitles depend on what the source provides.
- Google Drive backup needs a Google web sign-in ID for your site address (Settings → Backup).
  It is not a secret and stays in your browser.

## Keys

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
| `H` | Watch history |
| `G` | Save word (dictionary open) |
| `F` / `M` | Fullscreen / mute |

## Tests

```bash
node tests/features.test.mjs
node tests/asr-source.test.mjs
node tests/practice.test.mjs
node tests/offline-dictionary.test.mjs
node tests/extension.test.mjs
node tests/pwa.test.mjs
node tests/mkvtap.test.mjs path/to/video.mkv    # demuxer fed the way Chrome loads ranges
node tests/mkv-seek.test.mjs path/to/video.mkv  # fallback scanner
```

© LangPlayer. Md Palash Hossain.
