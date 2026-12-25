import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseSubtitles,
  parseSrtOrVtt,
  parseAssOrSsa,
  cleanSubtitleText,
  parseTimestampToMs,
  formatMs,
  tokenizeText
} from "../js/subtitles.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("subtitles: parseTimestampToMs and formatMs", () => {
  assert.equal(parseTimestampToMs("00:01:02,500"), 62500);
  assert.equal(parseTimestampToMs("01:02.250"), 62250);
  assert.equal(parseTimestampToMs("1:00:00.00"), 3600000);
  assert.equal(parseTimestampToMs("invalid"), 0);

  assert.equal(formatMs(0), "00:00");
  assert.equal(formatMs(-500), "00:00");
  assert.equal(formatMs(62500), "01:02");
  assert.equal(formatMs(3661000), "01:01:01");
});

test("subtitles: cleanSubtitleText strips HTML and ASS tags", () => {
  assert.equal(cleanSubtitleText("<i>Hello</i> <b>world</b>", false), "Hello world");
  assert.equal(cleanSubtitleText("{\\an8\\i1}Line 1\\NLine 2\\hhere", true), "Line 1\nLine 2 here");
  assert.equal(cleanSubtitleText("  trailing\u0000\u0000", false), "trailing");
  assert.equal(cleanSubtitleText("", false), "");
});

test("subtitles: parses SRT, VTT, and ASS/SSA", () => {
  const srt = [
    "1",
    "00:00:01,000 --> 00:00:03,000",
    "<i>Hello</i> there",
    "",
    "2",
    "00:00:04,500 --> 00:00:06,000",
    "General Kenobi"
  ].join("\n");
  const srtCues = parseSrtOrVtt(srt);
  assert.equal(srtCues.length, 2);
  assert.deepEqual(srtCues[0], { id: 1, startMs: 1000, endMs: 3000, text: "Hello there" });
  assert.deepEqual(srtCues[1], { id: 2, startMs: 4500, endMs: 6000, text: "General Kenobi" });

  const vtt = [
    "WEBVTT",
    "",
    "NOTE comment",
    "",
    "00:00:02.000 --> 00:00:03.500 align:start",
    "Bonjour le monde"
  ].join("\n");
  const vttCues = parseSubtitles(vtt, "sample.vtt");
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].startMs, 2000);
  assert.equal(vttCues[0].endMs, 3500);
  assert.equal(vttCues[0].text, "Bonjour le monde");

  const ass = [
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:05.00,0:00:07.50,Default,,0,0,0,,{\\b1}First\\NSecond"
  ].join("\n");
  const assCues = parseAssOrSsa(ass);
  assert.equal(assCues.length, 1);
  assert.equal(assCues[0].startMs, 5000);
  assert.equal(assCues[0].endMs, 7500);
  assert.equal(assCues[0].text, "First\nSecond");

  assert.equal(parseSubtitles(ass, "sample.ass").length, 1);
});

test("subtitles: tokenizeText splits words and punctuation", () => {
  const tokens = tokenizeText("Hello, world!", "en");
  const words = tokens.filter((t) => t.isWord).map((t) => t.text);
  assert.deepEqual(words, ["Hello", "world"]);
  assert.deepEqual(tokenizeText("", "en"), []);
});

test("wordstore: computeNextWordState SRS transitions", async () => {
  const { computeNextWordState } = await import("../js/wordstore.js");
  assert.equal(typeof computeNextWordState, "function");

  let state = { correctCount: 0, wrongCount: 0, consecutiveCorrect: 0, status: "new" };

  // new -> learning on first correct answer
  state = computeNextWordState(state, true);
  assert.deepEqual(state, { correctCount: 1, wrongCount: 0, consecutiveCorrect: 1, status: "learning" });

  // stays learning on 2nd consecutive correct answer
  state = computeNextWordState(state, true);
  assert.deepEqual(state, { correctCount: 2, wrongCount: 0, consecutiveCorrect: 2, status: "learning" });

  // learning -> mastered on 3rd consecutive correct answer
  state = computeNextWordState(state, true);
  assert.deepEqual(state, { correctCount: 3, wrongCount: 0, consecutiveCorrect: 3, status: "mastered" });

  // wrong answer resets streak and demotes mastered -> learning
  state = computeNextWordState(state, false);
  assert.deepEqual(state, { correctCount: 3, wrongCount: 1, consecutiveCorrect: 0, status: "learning" });

  // wrong answer on learning keeps status learning
  state = computeNextWordState(state, false);
  assert.deepEqual(state, { correctCount: 3, wrongCount: 2, consecutiveCorrect: 0, status: "learning" });

  // wrong answer on new keeps streak 0
  const fromNewWrong = computeNextWordState(
    { correctCount: 0, wrongCount: 0, consecutiveCorrect: 0, status: "new" },
    false
  );
  assert.equal(fromNewWrong.wrongCount, 1);
  assert.equal(fromNewWrong.consecutiveCorrect, 0);
  assert.notEqual(fromNewWrong.status, "mastered");
});

test("translate: DEFAULT_CONTEXT_PROMPT and formatContextPrompt placeholder substitution", async () => {
  const { DEFAULT_CONTEXT_PROMPT, formatContextPrompt } = await import("../js/translate.js");
  assert.equal(typeof DEFAULT_CONTEXT_PROMPT, "string");
  assert.ok(DEFAULT_CONTEXT_PROMPT.length > 0);
  assert.equal(typeof formatContextPrompt, "function");

  const cues = ["Line A", "Line B", "Target line", "Line D", "Line E"];
  const template =
    "Word={word} Study={studyLang} Native={nativeLang} 1={line1} 2={line2} 3={line3} 4={line4} 5={line5}\n{cues}";
  const formatted = formatContextPrompt(template, "bank", cues, "en", "es");

  assert.ok(formatted.includes("Word=bank"));
  assert.ok(formatted.includes("Study=en"));
  assert.ok(formatted.includes("Native=es"));
  assert.ok(formatted.includes("1=Line A"));
  assert.ok(formatted.includes("2=Line B"));
  assert.ok(formatted.includes("3=Target line"));
  assert.ok(formatted.includes("4=Line D"));
  assert.ok(formatted.includes("5=Line E"));
  assert.ok(formatted.includes("Target line"));
  assert.ok(!/\{(word|cues|line[1-5]|studyLang|nativeLang)\}/.test(formatted));

  const defaultFormatted = formatContextPrompt(DEFAULT_CONTEXT_PROMPT, "bank", cues, "en", "es");
  assert.ok(defaultFormatted.includes("bank"));
  assert.ok(!/\{(word|cues|line[1-5]|studyLang|nativeLang)\}/.test(defaultFormatted));
});

test("manifest.webmanifest: valid JSON, required PWA fields, and existing icons", () => {
  const manifestPath = path.join(ROOT, "manifest.webmanifest");
  const raw = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(raw);

  assert.equal(manifest.id, "./");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.name && typeof manifest.name === "string");
  assert.ok(manifest.short_name && typeof manifest.short_name === "string");
  assert.ok(manifest.description && typeof manifest.description === "string");
  assert.equal(manifest.background_color, "#f4f4f5");
  assert.equal(manifest.theme_color, "#f4f4f5");
  assert.ok(Array.isArray(manifest.categories) && manifest.categories.length > 0);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  for (const icon of manifest.icons) {
    assert.ok(icon.src, "icon must have src");
    assert.ok(icon.type, "icon must have type");
    assert.ok(icon.sizes, "icon must have sizes");
    const iconFile = path.resolve(ROOT, icon.src);
    assert.ok(fs.existsSync(iconFile), `Missing icon file: ${icon.src}`);
  }
});

test("sw.js: all SHELL precache assets exist on disk and cache version is langplayer-v10", () => {
  const swPath = path.join(ROOT, "sw.js");
  const swSource = fs.readFileSync(swPath, "utf8");

  assert.match(swSource, /const\s+VERSION\s*=\s*["']langplayer-v10["']/);
  assert.match(swSource, /"Cache-Control"\s*:\s*"no-store"/);

  const shellMatch = swSource.match(/const\s+SHELL\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(shellMatch, "SHELL array not found in sw.js");

  const entries = [...shellMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(entries.length > 0, "SHELL array should not be empty");
  assert.ok(entries.includes("./js/wordstore.js") || entries.includes("js/wordstore.js"));
  assert.ok(entries.includes("./js/learning.js") || entries.includes("js/learning.js"));

  for (const entry of entries) {
    const resolved = path.resolve(ROOT, entry);
    assert.ok(fs.existsSync(resolved), `Missing SHELL asset on disk: ${entry}`);
  }
});

test("mkvtap: scan() extracts tracks and cues via Cues index from a ByteSource", async () => {
  const { MkvTap } = await import("../js/mkvtap.js");

  const ebmlElem = (idBytes, body) => {
    const sz = body.length;
    let szBytes;
    if (sz < 0x7f) szBytes = [0x80 | sz];
    else if (sz < 0x3fff) szBytes = [0x40 | (sz >> 8), sz & 0xff];
    else throw new Error("size too big for test helper");
    return Buffer.concat([Buffer.from(idBytes), Buffer.from(szBytes), body]);
  };
  const uintBytes = (val, len) => {
    const b = Buffer.alloc(len);
    for (let i = len - 1; i >= 0; i--) { b[i] = val & 0xff; val >>= 8; }
    return b;
  };

  // EBML header
  const ebml = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], ebmlElem([0x42, 0x86], Buffer.from([1])));
  // Info: TimecodeScale = 1_000_000
  const info = ebmlElem([0x15, 0x49, 0xa9, 0x66], ebmlElem([0x2a, 0xd7, 0xb1], uintBytes(1000000, 4)));
  // Tracks: Track 2, type=0x11 (sub), S_TEXT/UTF8, lang=eng
  const trackEntry = ebmlElem([0xae], Buffer.concat([
    ebmlElem([0xd7], Buffer.from([2])),
    ebmlElem([0x83], Buffer.from([0x11])),
    ebmlElem([0x86], Buffer.from("S_TEXT/UTF8")),
    ebmlElem([0x22, 0xb5, 0x9c], Buffer.from("eng"))
  ]));
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);

  // Cluster at known offset inside Segment payload
  const subText = Buffer.from("Hello world");
  // SimpleBlock: track=2 (0x82), relTc=0 (0x00, 0x00), flags=0x00, payload
  const simpleBlockBody = Buffer.concat([Buffer.from([0x82, 0x00, 0x00, 0x00]), subText]);
  const simpleBlock = ebmlElem([0xa3], simpleBlockBody);
  const tsElem = ebmlElem([0xe7], uintBytes(2000, 2)); // 2000 ms
  const clusterBody = Buffer.concat([tsElem, simpleBlock]);
  const cluster = ebmlElem([0x1f, 0x43, 0xb6, 0x75], clusterBody);

  const cues = ebmlElem([0x1c, 0x53, 0xbb, 0x6b], ebmlElem([0xbb], Buffer.concat([
    ebmlElem([0xb3], uintBytes(2000, 2)),
    ebmlElem([0xb7], Buffer.concat([
      ebmlElem([0xf7], Buffer.from([2])),
      ebmlElem([0xf1], uintBytes(0, 2)),
      ebmlElem([0xf0], uintBytes(tsElem.length, 2))
    ]))
  ])));

  // Build SeekHead pointing to Cues (after info + tracks + cluster)
  // First compute SeekHead size with a dummy 2-byte SeekPosition
  const makeSeekHead = (cuesPosVal) => ebmlElem([0x11, 0x4d, 0x9b, 0x74], ebmlElem([0x4d, 0xbb], Buffer.concat([
    ebmlElem([0x53, 0xab], Buffer.from([0x1c, 0x53, 0xbb, 0x6b])),
    ebmlElem([0x53, 0xac], uintBytes(cuesPosVal, 2))
  ])));
  const dummySeekHead = makeSeekHead(0);
  const clusterPosInSeg = dummySeekHead.length + info.length + tracks.length;
  const cuesPosInSeg = clusterPosInSeg + cluster.length;
  const seekHead = makeSeekHead(cuesPosInSeg);

  // Rebuild cues with exact clusterPosInSeg
  const cuesFinal = ebmlElem([0x1c, 0x53, 0xbb, 0x6b], ebmlElem([0xbb], Buffer.concat([
    ebmlElem([0xb3], uintBytes(2000, 2)),
    ebmlElem([0xb7], Buffer.concat([
      ebmlElem([0xf7], Buffer.from([2])),
      ebmlElem([0xf1], uintBytes(clusterPosInSeg, 2)),
      ebmlElem([0xf0], uintBytes(tsElem.length, 2))
    ]))
  ])));

  const segPayload = Buffer.concat([seekHead, info, tracks, cluster, cuesFinal]);
  const segment = ebmlElem([0x18, 0x53, 0x80, 0x67], segPayload);
  const mkv = Buffer.concat([ebml, segment]);

  const byteSource = {
    totalSize: mkv.length,
    async readRange(start, end) {
      return new Uint8Array(mkv.subarray(start, Math.min(end, mkv.length)));
    }
  };

  let parsedTracks = null;
  const tap = new MkvTap({ onTracks: (t) => { parsedTracks = t; } });
  const result = await tap.scan(byteSource, { allowWalk: false });
  assert.equal(result, "index-complete");
  assert.ok(parsedTracks && parsedTracks.subtitles.length === 1);
  assert.equal(parsedTracks.subtitles[0].lang, "eng");
  const cuesOut = tap.getCues(2);
  assert.equal(cuesOut.length, 1);
  assert.equal(cuesOut[0].startMs, 2000);
  assert.equal(cuesOut[0].text, "Hello world");
});

test("opensubtitles: suggestOpenSubtitlesQuery and parseOpenSubtitlesResults", async () => {
  const { suggestOpenSubtitlesQuery, parseOpenSubtitlesResults } = await import("../js/opensubtitles.js");
  assert.equal(
    suggestOpenSubtitlesQuery("Friends.S01E02.1080p.WEBRip.x265.10bit-Joy.mkv"),
    "Friends S01E02 -Joy"
  );
  assert.equal(
    suggestOpenSubtitlesQuery("Movie.Name.2020.1080p.BluRay.x264.mkv"),
    "Movie Name 2020"
  );
  const rows = parseOpenSubtitlesResults({
    data: [{
      attributes: {
        language: "en",
        download_count: 4200,
        from_trusted: true,
        hearing_impaired: false,
        hd: true,
        files: [{ file_id: 12345, file_name: "movie.srt" }]
      }
    }]
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fileId, 12345);
  assert.equal(rows[0].trusted, true);
  assert.equal(rows[0].hd, true);
});

test("google: backupIntervalSeconds and isBackupDue schedule logic", async () => {
  const { backupIntervalSeconds, isBackupDue } = await import("../js/google.js");
  assert.equal(backupIntervalSeconds("off"), 0);
  assert.equal(backupIntervalSeconds("hourly"), 3600);
  assert.equal(backupIntervalSeconds("daily"), 86400);
  assert.equal(isBackupDue("", "off"), false);
  assert.equal(isBackupDue("", "daily"), true);
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  assert.equal(isBackupDue(new Date(now - 1000).toISOString(), "hourly", now), false);
  assert.equal(isBackupDue(new Date(now - 3601 * 1000).toISOString(), "hourly", now), true);
});

test("extension: blocked fetches prepare through the extension and retry", async () => {
  const { searchOpenSubtitles } = await import("../js/opensubtitles.js");
  const order = [];
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) throw new TypeError("Failed to fetch");
    order.push("fetch");
    return { ok: true, json: async () => ({ data: [] }) };
  };
  try {
    const rows = await searchOpenSubtitles({
      query: "Movie",
      prepareDownload: async (url) => { order.push(`prepare:${new URL(url).hostname}`); }
    });
    assert.deepEqual(rows, []);
    assert.deepEqual(order, ["prepare:api.opensubtitles.com", "fetch"]);
  } finally {
    globalThis.fetch = realFetch;
  }
  // Extension popup is liquid-glass monochrome, no colour accents.
  const popup = fs.readFileSync(path.join(ROOT, "extension/popup.html"), "utf8");
  assert.match(popup, /backdrop-filter: blur/);
  assert.doesNotMatch(popup, /#(?!111|18181b|27272a|3f3f46|71717a|fafafa|d4d4d8|e4e4e7|f4f4f5|09090b|a1a1aa)[0-9a-f]{6}/i);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension/manifest.json"), "utf8"));
  assert.equal(manifest.action.default_popup, "popup.html");
});
