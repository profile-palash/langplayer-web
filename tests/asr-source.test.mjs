// Pure-helper tests for js/asr.js + js/source.js.
// No network and no model download: the only async cases use in-memory stubs
// for fetch/bridge, so nothing leaves the machine.
import test from "node:test";
import assert from "node:assert/strict";

import {
  ASR_MODELS,
  TRANSFORMERS_CDN_URL,
  resolveAsrModel,
  normalizeAsrLanguage,
  mixDownToMono,
  resampleLinear,
  normalizeAsrChunks
} from "../js/asr.js";
import {
  QUALITY_OPTIONS,
  parseSourceUrl,
  pickQuality,
  extractPlayerResponse,
  chooseCaptionTrack,
  normalizeCaptionTracks,
  timedTextUrl,
  parseTimedTextJson3,
  fetchSourceCaptions
} from "../js/source.js";

// ── ASR: models / language ──────────────────────────────────────────────────

test("asr: model catalogue and resolution", () => {
  assert.deepEqual(ASR_MODELS.map((m) => m.id), ["tiny", "base", "small"]);
  assert.deepEqual(ASR_MODELS.map((m) => m.model), [
    "Xenova/whisper-tiny",
    "Xenova/whisper-base",
    "Xenova/whisper-small"
  ]);
  for (const m of ASR_MODELS) {
    assert.ok(m.label.length > 0);
    assert.ok(m.sizeHint.length > 0);
  }
  assert.match(TRANSFORMERS_CDN_URL, /@huggingface\/transformers@3\.7\.2$/);
  assert.equal(resolveAsrModel().id, "tiny");
  assert.equal(resolveAsrModel("base").model, "Xenova/whisper-base");
  assert.equal(resolveAsrModel("Xenova/whisper-small").id, "small");
  assert.equal(resolveAsrModel("someone/custom-model").model, "someone/custom-model");
  assert.throws(() => resolveAsrModel("huge"), /Unknown speech model/);
});

test("asr: language normalization", () => {
  assert.equal(normalizeAsrLanguage("en-US"), "en");
  assert.equal(normalizeAsrLanguage("BN_bd"), "bn");
  assert.equal(normalizeAsrLanguage("auto"), undefined);
  assert.equal(normalizeAsrLanguage(""), undefined);
  assert.equal(normalizeAsrLanguage(undefined), undefined);
});

// ── ASR: audio helpers ──────────────────────────────────────────────────────

test("asr: mixDownToMono averages channels", () => {
  assert.deepEqual([...mixDownToMono([new Float32Array([1, 0, -1])])], [1, 0, -1]);
  const stereo = mixDownToMono([
    new Float32Array([1, 0.5, -1]),
    new Float32Array([-1, 0.5, 1])
  ]);
  assert.deepEqual([...stereo], [0, 0.5, 0]);
  assert.deepEqual([...mixDownToMono([0.25, -0.25])], [0.25, -0.25]);
  assert.equal(mixDownToMono([]).length, 0);
  assert.equal(mixDownToMono(null).length, 0);
});

test("asr: resampleLinear converts sample rates", () => {
  const at48k = new Float32Array(4800).fill(0.5);
  const at16k = resampleLinear(at48k, 48000, 16000);
  assert.equal(at16k.length, 1600);
  assert.ok([...at16k].every((v) => Math.abs(v - 0.5) < 1e-6));

  const ramp = resampleLinear(new Float32Array([0, 1]), 16000, 32000);
  assert.equal(ramp.length, 4);
  assert.ok(ramp[1] > 0 && ramp[1] < 1);

  assert.deepEqual([...resampleLinear(new Float32Array([0.1]), 16000, 16000)], [
    Math.fround(0.1)
  ]);
  assert.equal(resampleLinear(new Float32Array(0), 44100).length, 0);
});

// ── ASR: chunk normalization ────────────────────────────────────────────────

test("asr: normalizeAsrChunks sorts, offsets, fills ends, drops empties", () => {
  const cues = normalizeAsrChunks(
    [
      { text: " second ", timestamp: [4, 6] },
      { text: "first", timestamp: [1, null] },
      { text: "   ", timestamp: [2, 3] },
      { text: "no time" },
      null
    ],
    500
  );
  assert.deepEqual(cues, [
    { startMs: 1500, endMs: 4500, text: "first" },
    { startMs: 4500, endMs: 6500, text: "second" }
  ]);
  assert.deepEqual(normalizeAsrChunks(null), []);
  assert.deepEqual(normalizeAsrChunks([]), []);
});

test("asr: normalizeAsrChunks merges neighbours, dedupes, clamps overlaps", () => {
  const merged = normalizeAsrChunks([
    { text: "Hello", timestamp: [0, 1] },
    { text: "there", timestamp: [1.1, 2] }, // short fragment, 100ms gap -> merged
    { text: "a different sentence", timestamp: [1.8, 5] }, // overlaps: clamped, not merged
    { text: "later", timestamp: [10, 10.1] } // too short -> minimum duration
  ]);
  assert.equal(merged[0].text, "Hello there");
  assert.equal(merged[0].startMs, 0);
  // Overlap clamped to the next cue's start.
  assert.equal(merged[0].endMs, 1800);
  assert.equal(merged[1].text, "a different sentence");
  assert.deepEqual(merged[merged.length - 1], {
    startMs: 10000,
    endMs: 10400,
    text: "later"
  });

  const deduped = normalizeAsrChunks([
    { text: "same words", timestamp: [0, 2] },
    { text: "same words", timestamp: [1, 3] }
  ]);
  assert.deepEqual(deduped, [{ startMs: 0, endMs: 3000, text: "same words" }]);
});

test("asr: normalizeAsrChunks splits long cues proportionally", () => {
  const longText = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
  const cues = normalizeAsrChunks([{ text: longText, timestamp: [0, 21] }]);
  assert.ok(cues.length >= 3);
  assert.equal(cues[0].startMs, 0);
  assert.equal(cues[cues.length - 1].endMs, 21000);
  for (let i = 0; i < cues.length; i++) {
    assert.ok(cues[i].endMs > cues[i].startMs);
    assert.ok(cues[i].endMs - cues[i].startMs <= 7500);
    if (i > 0) assert.equal(cues[i].startMs, cues[i - 1].endMs);
  }
  assert.equal(cues.map((c) => c.text).join(" "), longText);

  // startMs/endMs chunk shape is accepted too.
  assert.deepEqual(
    normalizeAsrChunks([{ text: "hi", startMs: 100, endMs: 900 }]),
    [{ startMs: 100, endMs: 900, text: "hi" }]
  );
});

// ── Source: link parsing ────────────────────────────────────────────────────

test("source: parseSourceUrl recognises hosted-video links", () => {
  const id = "dQw4w9WgXcQ";
  const cases = [
    `https://www.youtube.com/watch?v=${id}`,
    `https://www.youtube.com/watch?v=${id}&list=PL123&t=1m30s`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?t=90`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?si=abc`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    `youtube.com/watch?v=${id}`,
    `www.youtube.com/watch?v=${id}`
  ];
  for (const url of cases) {
    const parsed = parseSourceUrl(url);
    assert.equal(parsed.kind, "youtube", url);
    assert.equal(parsed.id, id, url);
    assert.equal(parsed.watchUrl, `https://www.youtube.com/watch?v=${id}`);
    assert.ok(parsed.embedUrl.startsWith(`https://www.youtube.com/embed/${id}?`), url);
    assert.ok(parsed.titleUrl.includes("/oembed?"), url);
  }
  assert.equal(parseSourceUrl(`https://youtu.be/${id}?t=1h2m3s`).startSeconds, 3723);
  assert.equal(parseSourceUrl(`https://youtu.be/${id}?t=90`).startSeconds, 90);
  assert.ok(
    parseSourceUrl(`https://youtu.be/${id}?t=90`).embedUrl.includes("start=90")
  );
});

test("source: parseSourceUrl leaves other links direct", () => {
  for (const url of [
    "https://example.com/movie.mp4",
    "https://www.youtube.com/watch", // no video id
    "https://www.youtube.com/feed/subscriptions",
    "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
    "not a url at all :::",
    ""
  ]) {
    assert.equal(parseSourceUrl(url).kind, "direct", url);
  }
  assert.deepEqual(parseSourceUrl(" https://example.com/a.webm "), {
    kind: "direct",
    url: "https://example.com/a.webm"
  });
});

// ── Source: quality ─────────────────────────────────────────────────────────

test("source: pickQuality prefers 720, else nearest lower, else higher", () => {
  assert.deepEqual(QUALITY_OPTIONS, [144, 240, 360, 480, 720, 1080, 1440, 2160]);
  assert.equal(pickQuality([360, 720, 1080]), 720);
  assert.equal(pickQuality([360, 480, 1080]), 480); // lower beats closer higher
  assert.equal(pickQuality([1080, 1440]), 1080); // nothing lower -> smallest higher
  assert.equal(pickQuality([144, 240]), 240);
  assert.equal(pickQuality([360, 720], 1080), 720);
  assert.equal(pickQuality(["360p", "720p", "1080p"]), 720);
  assert.equal(pickQuality([{ height: 480 }, { height: 720 }]), 720);
  assert.equal(pickQuality([]), null);
  assert.equal(pickQuality(null), null);
  assert.equal(pickQuality(["junk"]), null);
});

// ── Source: page-data extraction ────────────────────────────────────────────

const playerFixture = {
  videoDetails: { videoId: "abc123XYZ_-", title: 'A "quoted" } title { here' },
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [
        {
          baseUrl: "https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr",
          languageCode: "en",
          kind: "asr",
          name: { simpleText: "English" }
        },
        {
          baseUrl: "https://www.youtube.com/api/timedtext?v=abc&lang=en",
          languageCode: "en",
          name: { runs: [{ text: "English" }] }
        },
        {
          baseUrl: "https://www.youtube.com/api/timedtext?v=abc&lang=bn",
          languageCode: "bn",
          name: { simpleText: "Bangla" }
        }
      ]
    }
  }
};

test("source: extractPlayerResponse pulls embedded JSON out of HTML", () => {
  const html =
    `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(playerFixture)};</script>` +
    `<script>var other = {"x":1};</script></html>`;
  const parsed = extractPlayerResponse(html);
  assert.equal(parsed.videoDetails.title, 'A "quoted" } title { here');
  assert.equal(
    parsed.captions.playerCaptionsTracklistRenderer.captionTracks.length,
    3
  );

  // A plain mention before the real assignment is skipped.
  const withDecoy =
    `<p>ytInitialPlayerResponse is a thing { not json }</p>` +
    `<script>ytInitialPlayerResponse = ${JSON.stringify(playerFixture)};</script>`;
  assert.equal(extractPlayerResponse(withDecoy).videoDetails.videoId, "abc123XYZ_-");

  assert.equal(extractPlayerResponse("<html>nothing here</html>"), null);
  assert.equal(extractPlayerResponse(""), null);
  assert.equal(extractPlayerResponse(null), null);
  assert.equal(extractPlayerResponse(playerFixture), playerFixture);
});

// ── Source: caption track choice ────────────────────────────────────────────

test("source: chooseCaptionTrack prefers language, manual over auto", () => {
  const tracks =
    playerFixture.captions.playerCaptionsTracklistRenderer.captionTracks;
  // Exact language: manual English beats auto English even though auto is first.
  assert.equal(chooseCaptionTrack(tracks, "en").kind, undefined);
  assert.equal(chooseCaptionTrack(tracks, "bn").languageCode, "bn");
  // Primary-subtag match.
  assert.equal(chooseCaptionTrack(tracks, "en-US").languageCode, "en");
  assert.equal(chooseCaptionTrack(tracks, "en-US").kind, undefined);
  // Unknown language / no language: manual English first.
  assert.equal(chooseCaptionTrack(tracks, "fr").languageCode, "en");
  assert.equal(chooseCaptionTrack(tracks).languageCode, "en");
  assert.equal(chooseCaptionTrack([], "en"), null);
  assert.equal(chooseCaptionTrack(null, "en"), null);

  const onlyAuto = [tracks[0]];
  assert.equal(chooseCaptionTrack(onlyAuto, "en").kind, "asr");

  const normalized = normalizeCaptionTracks(tracks);
  assert.deepEqual(
    normalized.map((t) => [t.languageCode, t.kind, t.isAuto]),
    [
      ["en", "asr", true],
      ["en", "manual", false],
      ["bn", "manual", false]
    ]
  );
  assert.match(normalized[0].label, /auto-generated/);
  assert.equal(chooseCaptionTrack(normalized, "en"), normalized[1]);
});

test("source: timedTextUrl requests the JSON caption format", () => {
  const url = timedTextUrl({
    baseUrl: "https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=srv3"
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("fmt"), "json3");
  assert.equal(parsed.searchParams.get("lang"), "en");
  assert.equal(timedTextUrl(null), "");
});

// ── Source: caption parsing ─────────────────────────────────────────────────

test("source: parseTimedTextJson3 builds cues from events/segs", () => {
  const data = {
    events: [
      { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "\n" }] }, // blank: skipped
      { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
      { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: "Tom &amp; Jerry\nagain" }] },
      { tStartMs: 5000, segs: [{ utf8: "no duration" }] },
      { tStartMs: 8000, dDurationMs: 1000, segs: [{ utf8: "last" }] },
      { tStartMs: 9000, dDurationMs: 1000 } // window event, no segs: skipped
    ]
  };
  assert.deepEqual(parseTimedTextJson3(data), [
    { startMs: 1000, endMs: 3000, text: "Hello world" },
    { startMs: 3000, endMs: 5000, text: "Tom & Jerry again" },
    { startMs: 5000, endMs: 8000, text: "no duration" },
    { startMs: 8000, endMs: 9000, text: "last" }
  ]);
  // JSON-string input works too.
  assert.equal(parseTimedTextJson3(JSON.stringify(data)).length, 4);
  assert.deepEqual(parseTimedTextJson3("not json"), []);
  assert.deepEqual(parseTimedTextJson3({}), []);
});

test("source: parseTimedTextJson3 folds appends and rolling duplicates", () => {
  const cues = parseTimedTextJson3({
    events: [
      { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: "rolling" }] },
      { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: "rolling" }] },
      { tStartMs: 2000, dDurationMs: 4000, aAppend: 1, segs: [{ utf8: "captions" }] },
      { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: "next" }] }
    ]
  });
  assert.deepEqual(cues, [
    { startMs: 0, endMs: 6000, text: "rolling captions" },
    { startMs: 6000, endMs: 7000, text: "next" }
  ]);
});

// ── Source: fetch flow (offline stubs only) ─────────────────────────────────

test("source: fetchSourceCaptions via bridge stub", async () => {
  const requested = [];
  const bridgeFetchText = async (url) => {
    requested.push(url);
    if (url.includes("/watch?")) {
      return {
        text: `<script>var ytInitialPlayerResponse = ${JSON.stringify(playerFixture)};</script>`,
        filename: "watch"
      };
    }
    return {
      text: JSON.stringify({
        events: [{ tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: "Hi there" }] }]
      })
    };
  };

  const result = await fetchSourceCaptions({
    id: "https://youtu.be/abc123XYZ_-",
    language: "en",
    bridgeFetchText
  });
  assert.equal(result.id, "abc123XYZ_-");
  assert.equal(result.title, 'A "quoted" } title { here');
  assert.equal(result.tracks.length, 3);
  assert.equal(result.selected.kind, "manual");
  assert.equal(result.selected, result.tracks[1]);
  assert.deepEqual(result.cues, [{ startMs: 0, endMs: 1500, text: "Hi there" }]);
  assert.equal(requested.length, 2);
  assert.ok(requested[1].includes("fmt=json3"));
});

test("source: fetchSourceCaptions with no captions and via fetch stub", async () => {
  const noCaptions = {
    videoDetails: { videoId: "abc123XYZ_-", title: "Silent film" }
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      `<script>var ytInitialPlayerResponse = ${JSON.stringify(noCaptions)};</script>`
  });
  const result = await fetchSourceCaptions({ id: "abc123XYZ_-", fetchImpl });
  assert.equal(result.title, "Silent film");
  assert.deepEqual(result.cues, []);
  assert.deepEqual(result.tracks, []);
  assert.equal(result.selected, null);

  await assert.rejects(
    () => fetchSourceCaptions({ id: "abc123XYZ_-", fetchImpl: async () => { throw new Error("CORS"); } }),
    /companion bridge/
  );
  await assert.rejects(() => fetchSourceCaptions({}), /No video id/);
});
