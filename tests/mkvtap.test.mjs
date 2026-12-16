// node tests/mkvtap.test.mjs <file.mkv>   (test file: one subtitle every 4 s starting at 2 s, 300 s long)
// Feeds byte ranges the way Chrome's media loader does and checks the subtitles that come out.
import fs from "node:fs";
import { MkvTap } from "../js/mkvtap.js";

const path = process.argv[2];
const fd = fs.openSync(path, "r");
const size = fs.fstatSync(fd).size;
const read = (s, n) => {
  const b = Buffer.alloc(Math.min(n, size - s));
  fs.readSync(fd, b, 0, b.length, s);
  return new Uint8Array(b.buffer, b.byteOffset, b.length);
};

let tracks = null;
const tap = new MkvTap({ onTracks: (t) => { tracks = t; } });
const feedRange = (start, len, chunk = 65536) => {
  for (let p = start; p < Math.min(size, start + len); p += chunk) {
    const bytes = read(p, chunk);
    tap.feed(p, bytes);
    bytes.fill(0); // simulate the caller transferring/reusing its buffer
  }
};

let failures = 0;
const check = (name, ok, extra = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
};
const sub = () => tracks.subtitles[0].number;
const between = (a, b) => tap.getCues(sub()).filter((c) => c.startMs >= a && c.startMs < b);
const gapFree = (cues) => cues.every((c, i) => i === 0 || c.startMs - cues[i - 1].startMs === 4000);

console.log(path);
// 1. header + first ~10 MB, like initial playback
feedRange(0, 10 * 1024 * 1024);
check("tracks parsed", tracks && tracks.subtitles.length === 1 && tracks.audio.length === 1,
  JSON.stringify(tracks?.subtitles.map((t) => [t.number, t.codecId, t.lang])));
const first = between(0, 8000);
check("first cues from start", first.length === 2 && first[0].text === "Line 1 at 00:02", `(${first.map((c) => c.text)})`);

// 2. jump to ~60% at a 32 KB-aligned offset (mid-cluster), read 30 MB
const jump = Math.floor((size * 0.6) / 32768) * 32768;
feedRange(jump, 30 * 1024 * 1024);
const cues = tap.getCues(sub()).filter((c) => c.startMs > 100000);
check("cues after mid-file jump", cues.length >= 6 && gapFree(cues), `(${cues.length} cues, ${cues[0]?.text} .. ${cues.at(-1)?.text})`);

// 3. continue the first range with an overlap (block-aligned restart before where it stopped)
const before = between(8000, 40000).length;
feedRange(10 * 1024 * 1024 - 20000, 20 * 1024 * 1024);
const after = between(0, 40000);
check("resume with overlap keeps going, no dups", after.length >= 6 && gapFree(after) && before < after.length, `(${after.length} cues)`);

// 4. odd chunk sizes
const tap2 = new MkvTap({ onTracks: (t) => { tracks = t; } });
for (let p = 0, n = 1; p < 40 * 1024 * 1024; p += n, n = (n * 7 + 13) % 9000 + 1) tap2.feed(p, read(p, n));
const c2 = tap2.getCues(sub());
check("tiny/odd chunk sizes", c2.length >= 8 && gapFree(c2), `(${c2.length} cues)`);

console.log(failures ? `${failures} FAILED` : "ALL PASSED");
process.exit(failures ? 1 : 0);
