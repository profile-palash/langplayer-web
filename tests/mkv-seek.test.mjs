// Node harness for js/mkv.js: node tests/mkv-seek.test.mjs <file.mkv> [expectedCueIntervalMs=4000] [firstCueMs=2000]
// Simulates a player: start at 0, then seek around, and checks the scanner produces a gap-free run of cues
// starting at the seek target, while reporting how many bytes it had to read.
import fs from "node:fs";
import { MediaByteSource, MkvStreamExtractor } from "../js/mkv.js";

const path = process.argv[2];
const STEP = Number(process.argv[3] || 4000);
const DURATION_MS = Number(process.argv[5] || 300500); // what <video>.duration would report
const FIRST = Number(process.argv[4] || 2000);
if (!path) {
  console.error("usage: node tests/mkv-seek.test.mjs <file.mkv> [stepMs] [firstMs]");
  process.exit(2);
}

const fd = fs.openSync(path, "r");
const size = fs.fstatSync(fd).size;
let bytesRead = 0;
let requests = 0;
const fakeFile = {
  size,
  slice(s, e) {
    return {
      async arrayBuffer() {
        const n = Math.max(0, Math.min(e, size) - s);
        const b = Buffer.alloc(n);
        fs.readSync(fd, b, 0, n, s);
        bytesRead += n;
        requests++;
        return b.buffer.slice(b.byteOffset, b.byteOffset + n);
      }
    };
  }
};

const ex = new MkvStreamExtractor(new MediaByteSource({ type: "file", file: fakeFile, totalSize: size }));
const info = await ex.analyzeHeader();
if (!ex.durationMs) ex.durationMs = DURATION_MS; // app.js fills this from <video> on loadedmetadata
console.log(`${path}: ${(size / 1e6).toFixed(0)} MB, duration ${(info.durationMs / 1000).toFixed(1)}s, subs=${info.subtitleTracks.length}, cues=${ex.seekCues.length}`);

let latest = { cues: [], info: {} };
const callbacks = {
  onUpdate: (cues, i) => { latest = { cues, info: i }; },
  onError: (e) => console.log("  ERROR", e.message)
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return Date.now() - t0;
    await sleep(20);
  }
  return -1;
}

let failures = 0;
function check(name, ok, extra = "") {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
}

function expectedCueAt(ms) {
  // the cue that should be on screen at ms (cues last 2.5s every STEP)
  const k = Math.floor((ms - FIRST) / STEP);
  if (k < 0) return null;
  const start = FIRST + k * STEP;
  return ms < start + 2500 ? start : null;
}

async function scenario(label, targetMs, { viaSeek }) {
  bytesRead = 0; requests = 0;
  ex.playbackMs = targetMs;
  const t0 = Date.now();
  if (viaSeek) await ex.seekToTime(targetMs);
  else await ex.startProgressiveExtraction(info.subtitleTracks[0].trackNumber, callbacks);

  // Should have cues covering [target, target+60s] quickly.
  const want = Math.min(targetMs + 60000, DURATION_MS - 2000);
  const took = await waitFor(() => latest.info.frontierMs >= want && latest.cues.length > 0);
  const cues = latest.cues;
  const inRange = cues.filter((c) => c.startMs >= targetMs && c.startMs <= want);
  const expectedCount = Math.floor((want - Math.max(targetMs, FIRST)) / STEP);
  check(`${label}: reached +60s`, took >= 0, `(${took}ms, ${(bytesRead / 1e6).toFixed(2)} MB, ${requests} reqs)`);
  check(`${label}: no gaps`, inRange.length >= expectedCount - 1 && inRange.every((c, i) => i === 0 || c.startMs - inRange[i - 1].startMs === STEP),
    `(${inRange.length} cues in range, expected ~${expectedCount})`);
  const exp = expectedCueAt(targetMs);
  if (exp != null) {
    const present = cues.some((c) => c.startMs === exp);
    check(`${label}: cue active at target is present`, present, `(start ${exp})`);
  }
  console.log(`    first cue: ${cues[0]?.startMs}ms "${cues[0]?.text}", frontier ${(latest.info.frontierMs / 1000).toFixed(1)}s`);
}

ex.playbackMs = 0;
await scenario("start@0", 0, { viaSeek: false });
await scenario("seek@250s", 250000, { viaSeek: true });
await scenario("seek@120.5s", 120500, { viaSeek: true });
await scenario("seek@290s", 290000, { viaSeek: true });
await scenario("seek@3s", 3000, { viaSeek: true });

// Continuous playback: advance playback in steps and check the scanner keeps the lookahead filled and parks.
latest.info = {};
await ex.seekToTime(40000);
await waitFor(() => latest.info.state === "idle", 15000);
await sleep(200);
const parkedBytes = bytesRead;
check("parks at lookahead", latest.info.state === "idle", `(frontier ${(latest.info.frontierMs / 1000).toFixed(0)}s for playback 40s)`);
await sleep(300);
check("no reads while parked", bytesRead === parkedBytes);
ex.updatePlaybackTime(130000);
await waitFor(() => bytesRead > parkedBytes, 3000);
check("resumes as playback advances", bytesRead > parkedBytes);

ex.abort();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
