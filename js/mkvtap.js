// js/mkvtap.js — Push-mode Matroska demuxer for subtitles.
//
// The <video> element is the only thing that downloads the file. Every byte range it loads is pushed in
// here via feed(offset, bytes) — like mpv's demuxer, subtitles come out of the same bytes as the video,
// so a seek costs nothing extra and nothing is ever downloaded twice.
//
// The browser may read several byte ranges (header, Cues at the end, then from a seek point, ...). Each
// contiguous run is parsed by a "cursor". A new range that continues where an old cursor stopped resumes
// it; otherwise the new cursor syncs to the next Cluster header.

import { cleanSubtitleText } from "./subtitles.js";

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMESTAMP = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCKDURATION = 0x9b;
const PRE_TIMESTAMP_IDS = new Set([0xa7, 0xab, 0x5854, 0xec, 0xbf]);

const MAX_HEADER_ELEMENT = 4 * 1024 * 1024; // Info / Tracks larger than this are not real
const MAX_SUB_BLOCK = 1024 * 1024;
const MAX_CURSORS = 24;
const NOTIFY_MS = 200;

const TEXT_CODEC = /^S_(TEXT|ASS|SSA|KATE)/i;

export function readVint(buf, pos, keepMarker = false) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || pos + len > buf.length) return null;
  let val = keepMarker ? first : first & ~mask;
  let unknown = !keepMarker && (first & ~mask) === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i];
    val = val * 256 + b;
    if (b !== 0xff) unknown = false;
  }
  return { val, len, unknown };
}

function readUint(buf, pos, size) {
  let val = 0;
  for (let i = 0; i < size && pos + i < buf.length; i++) val = val * 256 + buf[pos + i];
  return val;
}

function readFloat(buf, pos, size) {
  if (pos + size > buf.length) return 0;
  const dv = new DataView(buf.buffer, buf.byteOffset + pos, size);
  if (size === 4) return dv.getFloat32(0, false);
  if (size === 8) return dv.getFloat64(0, false);
  return 0;
}

/** EBML element header at buf[off]: { id, hdr, size, unknown } or null (invalid OR not enough bytes). */
function readHeader(buf, off) {
  const id = readVint(buf, off, true);
  if (!id || id.len > 4) return null;
  const sz = readVint(buf, off + id.len, false);
  if (!sz) return null;
  return { id: id.val, hdr: id.len + sz.len, size: sz.unknown ? 0 : sz.val, unknown: sz.unknown };
}

/** Iterate child elements of buf[start..end). */
function* children(buf, start, end) {
  let p = start;
  while (p < end) {
    const h = readHeader(buf, p);
    if (!h || h.unknown) return;
    const body = p + h.hdr;
    yield { id: h.id, body, size: h.size, next: Math.min(end, body + h.size), at: p };
    p = body + h.size;
  }
}

/** Matroska ASS blocks are "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text". Keep Text. */
function stripAssBlockPrefix(s) {
  let idx = -1;
  for (let n = 0; n < 8; n++) {
    idx = s.indexOf(",", idx + 1);
    if (idx < 0) return s;
  }
  return s.slice(idx + 1);
}

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class MkvTap {
  constructor({ onTracks, onCues } = {}) {
    this.onTracks = onTracks || (() => {});
    this.onCues = onCues || (() => {});
    this.isMatroska = null; // unknown until byte 0 is seen
    this.timecodeScale = 1000000;
    this.durationMs = 0;
    this.title = "";
    this.tracks = null; // { video:[], audio:[], subtitles:[] } once Tracks is parsed
    this.textTracks = new Map(); // trackNumber -> track
    this.cues = new Map(); // trackNumber -> Map(key -> cue)
    this.cursors = [];
    this.nextCueId = 1;
    this._dirty = new Set();
    this._timer = null;
    this._decoder = new TextDecoder("utf-8");
  }

  /** Push bytes [offset, offset + bytes.length) of the file. The caller may transfer `bytes` afterwards. */
  feed(offset, bytes) {
    if (!bytes || !bytes.length) return;
    const end = offset + bytes.length;

    let cur = null;
    for (const c of this.cursors) {
      // A gap that lands inside the element this cursor is skipping anyway is not a real gap.
      if (offset > c.expected && offset <= c.pos) c.expected = offset;
      if (offset <= c.expected && end > c.expected) {
        if (end <= c.pos) {
          c.expected = end; // entirely inside a skipped element (e.g. a video frame)
          return;
        }
        cur = c;
        break;
      }
      if (c.start <= offset && end <= c.expected) return; // already parsed these bytes
    }

    if (cur) {
      const need = Math.max(cur.expected, cur.pos);
      if (cur.pos >= cur.expected) {
        cur.buf = bytes.subarray(need - offset);
        cur.bufStart = need;
      } else {
        const add = bytes.subarray(need - offset);
        const merged = new Uint8Array(cur.buf.length + add.length);
        merged.set(cur.buf, 0);
        merged.set(add, cur.buf.length);
        cur.buf = merged;
      }
    } else {
      if (offset === 0 && bytes.length >= 4) {
        this.isMatroska = bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
      }
      if (this.isMatroska === false) return;
      cur = { start: offset, pos: offset, buf: bytes, bufStart: offset, expected: offset, mode: offset === 0 ? "walk" : "sync", clusterTc: null, used: 0 };
      this.cursors.push(cur);
    }
    cur.expected = end;
    cur.used = performance.now();
    this._run(cur);
    if (this.cursors.length > MAX_CURSORS) {
      this.cursors.sort((a, b) => b.used - a.used);
      this.cursors.length = MAX_CURSORS;
    }
  }

  getCues(trackNumber) {
    const m = this.cues.get(trackNumber);
    return m ? Array.from(m.values()).sort((a, b) => a.startMs - b.startMs) : [];
  }

  // ── Parser ────────────────────────────────────────────────────────────────

  _run(cur) {
    const buf = cur.buf;
    const base = cur.bufStart;

    for (;;) {
      const p = cur.pos - base;
      if (p >= buf.length) break;

      if (cur.mode === "sync") {
        const r = this._sync(buf, Math.max(0, p));
        if (r.found >= 0) {
          cur.pos = base + r.found;
          cur.mode = "walk";
          cur.clusterTc = null;
          continue;
        }
        cur.pos = base + r.keepFrom;
        break;
      }

      const h = readHeader(buf, p);
      if (!h) {
        if (buf.length - p >= 12) {
          cur.mode = "sync"; // garbage: resync on the next Cluster
          cur.pos += 1;
          continue;
        }
        break; // need more bytes for the header
      }
      if (!h.unknown && h.size > 2 ** 40) {
        cur.mode = "sync";
        cur.pos += 1;
        continue;
      }
      const body = p + h.hdr;
      const end = body + h.size;
      const have = buf.length;

      switch (h.id) {
        case ID_SEGMENT:
          cur.pos = base + body;
          continue;

        case ID_CLUSTER:
          cur.clusterTc = null;
          cur.pos = base + body;
          continue;

        case ID_EBML:
          break;

        case ID_INFO:
        case ID_TRACKS:
          if (h.size <= MAX_HEADER_ELEMENT && !(h.id === ID_TRACKS && this.tracks)) {
            if (end > have) {
              cur.pos = base + p;
              this._keep(cur, p);
              return;
            }
            if (h.id === ID_INFO) this._parseInfo(buf, body, end);
            else this._parseTracks(buf, body, end, base);
          }
          break;

        case ID_TIMESTAMP:
          if (end > have) {
            this._keep(cur, p);
            return;
          }
          if (h.size >= 1 && h.size <= 8) cur.clusterTc = readUint(buf, body, h.size);
          break;

        case ID_SIMPLEBLOCK: {
          if (body + 4 > have) {
            this._keep(cur, p);
            return;
          }
          const trk = readVint(buf, body, false);
          if (trk && this.textTracks.has(trk.val) && h.size <= MAX_SUB_BLOCK) {
            if (end > have) {
              this._keep(cur, p);
              return;
            }
            this._addBlock(buf, body, h.size, cur.clusterTc, 0);
          }
          break;
        }

        case ID_BLOCKGROUP: {
          if (body + 16 > have && end > have) {
            this._keep(cur, p);
            return;
          }
          const first = readHeader(buf, body);
          let wanted;
          if (first && first.id === ID_BLOCK) {
            const trk = readVint(buf, body + first.hdr, false);
            wanted = Boolean(trk && this.textTracks.has(trk.val));
          } else {
            wanted = h.size <= 64 * 1024;
          }
          if (wanted && h.size <= MAX_SUB_BLOCK) {
            if (end > have) {
              this._keep(cur, p);
              return;
            }
            this._addBlockGroup(buf, body, end, cur.clusterTc);
          }
          break;
        }

        default:
          if (h.unknown) {
            cur.pos = base + body; // unknown-size master: descend
            continue;
          }
      }
      cur.pos = base + end; // skip (possibly beyond what we have; later bytes are dropped until pos)
    }
    this._keep(cur, cur.pos - base);
  }

  /** Keep only unparsed bytes from index `from` (copied, so the caller can transfer its buffer). */
  _keep(cur, from) {
    if (from >= cur.buf.length) {
      cur.buf = new Uint8Array(0);
      cur.bufStart = cur.pos;
      return;
    }
    cur.buf = cur.buf.slice(Math.max(0, from));
    cur.bufStart = cur.pos = cur.bufStart + Math.max(0, from);
  }

  /** Find a real Cluster header in buf from index i. → { found } or { found:-1, keepFrom } */
  _sync(buf, i) {
    const last = buf.length - 4;
    for (; i <= last; i++) {
      if (buf[i] !== 0x1f || buf[i + 1] !== 0x43 || buf[i + 2] !== 0xb6 || buf[i + 3] !== 0x75) continue;
      const v = this._validateCluster(buf, i);
      if (v === true) return { found: i };
      if (v === "more") return { found: -1, keepFrom: i };
    }
    return { found: -1, keepFrom: Math.max(0, buf.length - 3) };
  }

  _validateCluster(buf, i) {
    if (buf.length - i < 48) return "more";
    const h = readHeader(buf, i);
    if (!h || h.id !== ID_CLUSTER) return false;
    let p = i + h.hdr;
    for (let n = 0; n < 5; n++) {
      const c = readHeader(buf, p);
      if (!c || c.unknown) return false;
      if (c.id === ID_TIMESTAMP) {
        if (c.size < 1 || c.size > 8) return false;
        const ms = readUint(buf, p + c.hdr, c.size) * (this.timecodeScale / 1e6);
        return !(this.durationMs > 0 && ms > this.durationMs + 120000);
      }
      if (!PRE_TIMESTAMP_IDS.has(c.id)) return false;
      p += c.hdr + c.size;
      if (p + 12 > buf.length) return "more";
    }
    return false;
  }

  _parseInfo(buf, start, end) {
    let rawDur = 0;
    for (const c of children(buf, start, end)) {
      if (c.id === 0x2ad7b1 && c.size <= 8) this.timecodeScale = readUint(buf, c.body, c.size) || 1000000;
      else if (c.id === 0x4489) rawDur = readFloat(buf, c.body, c.size);
      else if (c.id === 0x7ba9) this.title = this._decoder.decode(buf.subarray(c.body, c.next));
    }
    if (rawDur > 0) this.durationMs = rawDur * (this.timecodeScale / 1e6);
  }

  _parseTracks(buf, start, end, base) {
    const out = { video: [], audio: [], subtitles: [] };
    const str = (c) => this._decoder.decode(buf.subarray(c.body, c.next)).replace(/\0/g, "");
    for (const t of children(buf, start, end)) {
      if (t.id !== 0xae) continue;
      const tr = { number: 0, type: 0, codecId: "", lang: "", name: "", isDefault: true, isForced: false, typeOffset: -1, compression: null };
      let langBcp = "";
      for (const c of children(buf, t.body, t.next)) {
        if (c.id === 0xd7) tr.number = readUint(buf, c.body, c.size);
        else if (c.id === 0x83) {
          tr.type = readUint(buf, c.body, c.size);
          if (c.size === 1) tr.typeOffset = base + c.body;
        } else if (c.id === 0x86) tr.codecId = str(c);
        else if (c.id === 0x22b59c) tr.lang = str(c);
        else if (c.id === 0x22b59d) langBcp = str(c);
        else if (c.id === 0x536e) tr.name = str(c);
        else if (c.id === 0x88) tr.isDefault = readUint(buf, c.body, c.size) === 1;
        else if (c.id === 0x55aa) tr.isForced = readUint(buf, c.body, c.size) === 1;
        else if (c.id === 0x6d80) tr.compression = this._parseEncodings(buf, c.body, c.next);
      }
      if (langBcp) tr.lang = langBcp;
      if (tr.lang === "und") tr.lang = "";
      if (!tr.number) continue;
      if (tr.type === 1) out.video.push(tr);
      else if (tr.type === 2) out.audio.push(tr);
      else if (tr.type === 0x11) {
        tr.isText = TEXT_CODEC.test(tr.codecId) && !(tr.compression && tr.compression.encrypted);
        tr.isAss = /ass|ssa/i.test(tr.codecId);
        out.subtitles.push(tr);
        if (tr.isText) {
          this.textTracks.set(tr.number, tr);
          this.cues.set(tr.number, new Map());
        }
      }
    }
    this.tracks = out;
    this.onTracks(out);
  }

  _parseEncodings(buf, start, end) {
    for (const enc of children(buf, start, end)) {
      if (enc.id !== 0x6240) continue;
      let scope = 1;
      let comp = null;
      let encrypted = false;
      for (const c of children(buf, enc.body, enc.next)) {
        if (c.id === 0x5032) scope = readUint(buf, c.body, c.size);
        else if (c.id === 0x5035) encrypted = true;
        else if (c.id === 0x5034) {
          comp = { algo: 0, settings: new Uint8Array(0) };
          for (const k of children(buf, c.body, c.next)) {
            if (k.id === 0x4254) comp.algo = readUint(buf, k.body, k.size);
            else if (k.id === 0x4255) comp.settings = buf.slice(k.body, k.next);
          }
        }
      }
      if (encrypted) return { encrypted: true };
      if (comp && scope & 1) return comp;
    }
    return null;
  }

  _addBlockGroup(buf, start, end, clusterTc) {
    let blockOff = -1;
    let blockLen = 0;
    let durTicks = 0;
    for (const c of children(buf, start, end)) {
      if (c.id === ID_BLOCK) {
        blockOff = c.body;
        blockLen = c.next - c.body;
      } else if (c.id === ID_BLOCKDURATION) {
        durTicks = readUint(buf, c.body, c.size);
      }
    }
    if (blockOff >= 0) this._addBlock(buf, blockOff, blockLen, clusterTc, durTicks);
  }

  _addBlock(buf, off, len, clusterTc, durTicks) {
    if (clusterTc == null) return;
    const tr = readVint(buf, off, false);
    const track = tr && this.textTracks.get(tr.val);
    if (!track || tr.len + 3 > len) return;

    const tickMs = this.timecodeScale / 1e6;
    const relRaw = (buf[off + tr.len] << 8) | buf[off + tr.len + 1];
    const relTc = relRaw > 0x7fff ? relRaw - 0x10000 : relRaw;
    const startMs = Math.max(0, (clusterTc + relTc) * tickMs);
    const durMs = durTicks > 0 ? durTicks * tickMs : 0;
    let payload = buf.slice(off + tr.len + 3, off + len);

    const comp = track.compression;
    if (comp && comp.algo === 3) {
      const merged = new Uint8Array(comp.settings.length + payload.length);
      merged.set(comp.settings, 0);
      merged.set(payload, comp.settings.length);
      payload = merged;
    } else if (comp && comp.algo === 0) {
      inflate(payload).then((raw) => this._addCue(track, startMs, durMs, raw)).catch(() => {});
      return;
    } else if (comp) {
      return; // bzlib / lzo1x: not supported
    }
    this._addCue(track, startMs, durMs, payload);
  }

  _addCue(track, startMs, durMs, payload) {
    let raw = this._decoder.decode(payload);
    if (track.isAss) raw = stripAssBlockPrefix(raw);
    const text = cleanSubtitleText(raw, track.isAss);
    if (!text) return;
    const dur = durMs > 0 ? durMs : Math.min(6000, 1500 + text.length * 60);
    const key = `${Math.round(startMs)}|${text}`;
    const store = this.cues.get(track.number);
    if (!store || store.has(key)) return;
    store.set(key, { id: this.nextCueId++, startMs, endMs: startMs + Math.max(400, dur), text });
    this._dirty.add(track.number);
    if (!this._timer) {
      this._timer = setTimeout(() => {
        this._timer = null;
        const changed = Array.from(this._dirty);
        this._dirty.clear();
        this.onCues(changed);
      }, NOTIFY_MS);
    }
  }
}
