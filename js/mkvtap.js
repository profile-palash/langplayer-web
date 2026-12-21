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
const ID_SEEKHEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEKID = 0x53ab;
const ID_SEEKPOSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CUES = 0x1c53bb6b;
const ID_CUEPOINT = 0xbb;
const ID_CUETIME = 0xb3;
const ID_CUETRACKPOSITIONS = 0xb7;
const ID_CUETRACK = 0xf7;
const ID_CUECLUSTERPOSITION = 0xf1;
const ID_CUERELATIVEPOSITION = 0xf0;
const ID_CUEDURATION = 0xb2;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMESTAMP = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCKDURATION = 0x9b;
const PRE_TIMESTAMP_IDS = new Set([0xa7, 0xab, 0x5854, 0xec, 0xbf]);

const MAX_HEADER_ELEMENT = 4 * 1024 * 1024; // Info / Tracks larger than this are not real
const MAX_SUB_BLOCK = 1024 * 1024;
const MAX_CUES = 64 * 1024 * 1024;
const MAX_CURSORS = 24;
const SCAN_PARALLEL = 8;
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
    this._pendingInflates = new Set();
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

  _addBlockGroup(buf, start, end, clusterTc, absTicks = null, fallbackDur = 0) {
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
    if (blockOff >= 0) this._addBlock(buf, blockOff, blockLen, clusterTc, durTicks || fallbackDur, absTicks);
  }

  _addBlock(buf, off, len, clusterTc, durTicks, absTicks = null) {
    if (clusterTc == null && absTicks == null) return;
    const tr = readVint(buf, off, false);
    const track = tr && this.textTracks.get(tr.val);
    if (!track || tr.len + 3 > len) return;

    const tickMs = this.timecodeScale / 1e6;
    const relRaw = (buf[off + tr.len] << 8) | buf[off + tr.len + 1];
    const relTc = relRaw > 0x7fff ? relRaw - 0x10000 : relRaw;
    const startTicks = absTicks != null ? absTicks : clusterTc + relTc;
    const startMs = Math.max(0, startTicks * tickMs);
    const durMs = durTicks > 0 ? durTicks * tickMs : 0;
    let payload = buf.slice(off + tr.len + 3, off + len);

    const comp = track.compression;
    if (comp && comp.algo === 3) {
      const merged = new Uint8Array(comp.settings.length + payload.length);
      merged.set(comp.settings, 0);
      merged.set(payload, comp.settings.length);
      payload = merged;
    } else if (comp && comp.algo === 0) {
      const p = inflate(payload)
        .then((raw) => this._addCue(track, startMs, durMs, raw))
        .catch(() => {})
        .finally(() => this._pendingInflates.delete(p));
      this._pendingInflates.add(p);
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
        this._flushNotify();
      }, NOTIFY_MS);
    }
  }

  _flushNotify() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._dirty.size) return;
    const changed = Array.from(this._dirty);
    this._dirty.clear();
    this.onCues(changed);
  }

  // ── Background scan through the Cues index (desktop MkvTap::scan parity) ──

  async scan(byteSource, { allowWalk = false, signal } = {}) {
    if (!byteSource || signal?.aborted) return "cancelled";
    const totalSize = byteSource.totalSize || 0;
    const readAt = async (pos, len) => {
      if (signal?.aborted || len <= 0) return new Uint8Array(0);
      const end = totalSize > 0 ? Math.min(totalSize, pos + len) : pos + len;
      if (end <= pos) return new Uint8Array(0);
      return byteSource.readRange(pos, end);
    };
    const readMany = async (ranges) => {
      const out = new Array(ranges.length).fill(null);
      let next = 0;
      const worker = async () => {
        while (next < ranges.length && !signal?.aborted) {
          const i = next++;
          const r = ranges[i];
          try {
            out[i] = await readAt(r.pos, r.len);
          } catch {
            out[i] = new Uint8Array(0);
          }
        }
      };
      const workers = [];
      for (let i = 0; i < Math.min(SCAN_PARALLEL, ranges.length); i++) workers.push(worker());
      await Promise.all(workers);
      return out;
    };

    const head = await readAt(0, 64 * 1024);
    if (signal?.aborted) return "cancelled";
    if (head.length < 4) return "failed";
    if (head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) {
      this.isMatroska = false;
      return "not-matroska";
    }
    this.isMatroska = true;

    const ebmlH = readHeader(head, 0);
    if (!ebmlH || ebmlH.unknown) return "failed";
    let pos = ebmlH.hdr + ebmlH.size;
    const segH = readHeader(head, pos);
    if (!segH || segH.id !== ID_SEGMENT) return "failed";
    const segData = pos + segH.hdr;
    const segEnd = segH.unknown || !totalSize ? (totalSize || Number.MAX_SAFE_INTEGER) : segData + segH.size;

    const readElement = async (at, eh) => {
      const total = eh.hdr + eh.size;
      if (at + total <= head.length) return head.subarray(at, at + total);
      return readAt(at, total);
    };
    const headerAt = async (at) => {
      if (at + 12 <= head.length) return readHeader(head, at);
      const hb = await readAt(at, 16);
      return readHeader(hb, 0);
    };
    const parseTopLevel = async (at, eh) => {
      if (eh.size > MAX_HEADER_ELEMENT) return;
      const el = await readElement(at, eh);
      if (el.length < eh.hdr + eh.size) return;
      if (eh.id === ID_INFO) this._parseInfo(el, eh.hdr, el.length);
      else if (eh.id === ID_TRACKS && !this.tracks) this._parseTracks(el, eh.hdr, el.length, at);
    };

    const seeks = new Map();
    let cuesPos = -1;
    let firstCluster = -1;
    let haveInfo = false;
    let haveTracks = false;

    pos = segData;
    for (let count = 0; count < 64 && pos < segEnd && !signal?.aborted; count++) {
      const eh = await headerAt(pos);
      if (!eh || eh.unknown) break;
      if (eh.id === ID_CLUSTER) {
        firstCluster = pos;
        break;
      }
      if (eh.id === ID_SEEKHEAD && eh.size <= MAX_HEADER_ELEMENT) {
        const el = await readElement(pos, eh);
        for (const s of children(el, eh.hdr, el.length)) {
          if (s.id !== ID_SEEK) continue;
          let target = 0;
          let where = -1;
          for (const c of children(el, s.body, s.next)) {
            if (c.id === ID_SEEKID) target = readUint(el, c.body, c.size);
            else if (c.id === ID_SEEKPOSITION) where = readUint(el, c.body, c.size);
          }
          if (target && where >= 0 && !seeks.has(target)) seeks.set(target, segData + where);
        }
      } else if (eh.id === ID_INFO) {
        await parseTopLevel(pos, eh);
        haveInfo = true;
      } else if (eh.id === ID_TRACKS) {
        await parseTopLevel(pos, eh);
        haveTracks = true;
      } else if (eh.id === ID_CUES) {
        cuesPos = pos;
      }
      pos += eh.hdr + eh.size;
    }
    if (signal?.aborted) return "cancelled";

    for (const [id, at] of seeks) {
      if ((id === ID_INFO && !haveInfo) || (id === ID_TRACKS && !haveTracks)) {
        const eh = await headerAt(at);
        if (eh && eh.id === id) await parseTopLevel(at, eh);
      } else if (id === ID_CUES && cuesPos < 0) {
        cuesPos = at;
      } else if (id === ID_CLUSTER && firstCluster < 0) {
        firstCluster = at;
      }
    }
    if (signal?.aborted) return "cancelled";
    if (!this.textTracks.size) return "no-text-tracks";

    const entries = [];
    if (cuesPos >= 0) {
      const ch = await headerAt(cuesPos);
      if (ch && ch.id === ID_CUES && !ch.unknown && ch.size <= MAX_CUES) {
        const el = await readAt(cuesPos, ch.hdr + ch.size);
        for (const cp of children(el, ch.hdr, el.length)) {
          if (cp.id !== ID_CUEPOINT) continue;
          let time = -1;
          for (const c of children(el, cp.body, cp.next)) {
            if (c.id === ID_CUETIME) {
              time = readUint(el, c.body, c.size);
            } else if (c.id === ID_CUETRACKPOSITIONS) {
              let track = 0;
              let cluster = -1;
              let relative = -1;
              let duration = 0;
              for (const p of children(el, c.body, c.next)) {
                if (p.id === ID_CUETRACK) track = readUint(el, p.body, p.size);
                else if (p.id === ID_CUECLUSTERPOSITION) cluster = readUint(el, p.body, p.size);
                else if (p.id === ID_CUERELATIVEPOSITION) relative = readUint(el, p.body, p.size);
                else if (p.id === ID_CUEDURATION) duration = readUint(el, p.body, p.size);
              }
              if (time >= 0 && cluster >= 0 && this.textTracks.has(track)) {
                entries.push({ time, duration, cluster, relative });
              }
            }
          }
        }
      }
    }
    if (signal?.aborted) return "cancelled";

    if (!entries.length) {
      if (allowWalk && firstCluster >= 0 && totalSize > 0) {
        return this._walkClusters(readAt, firstCluster, Math.min(totalSize, segEnd), signal);
      }
      return "no-index";
    }

    const clusterSet = new Set(entries.map((e) => segData + e.cluster));
    const clusters = Array.from(clusterSet).sort((a, b) => a - b);
    const headers = await readMany(clusters.map((c) => ({ pos: c, len: 16 })));
    if (signal?.aborted) return "cancelled";

    const clusterHeaders = new Map();
    for (let i = 0; i < clusters.length; i++) {
      const ch = headers[i]?.length ? readHeader(headers[i], 0) : null;
      if (ch && ch.id === ID_CLUSTER) clusterHeaders.set(clusters[i], ch);
    }

    const blockRanges = [];
    const blockEntries = [];
    const walkWhole = new Set();
    for (const e of entries) {
      const c = segData + e.cluster;
      const ch = clusterHeaders.get(c);
      if (!ch) continue;
      if (e.relative >= 0) {
        blockRanges.push({ pos: c + ch.hdr + e.relative, len: 4096 });
        blockEntries.push(e);
      } else if (allowWalk) {
        walkWhole.add(c);
      }
    }

    const blocks = await readMany(blockRanges);
    if (signal?.aborted) return "cancelled";

    const retryRanges = [];
    const retryIndex = [];
    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      if (!blk?.length) continue;
      const bh = readHeader(blk, 0);
      if (!bh || bh.unknown || bh.size > MAX_SUB_BLOCK) continue;
      if (bh.hdr + bh.size > blk.length) {
        retryRanges.push({ pos: blockRanges[i].pos, len: bh.hdr + bh.size });
        retryIndex.push(i);
      }
    }
    if (retryRanges.length) {
      const again = await readMany(retryRanges);
      if (signal?.aborted) return "cancelled";
      for (let k = 0; k < retryIndex.length; k++) blocks[retryIndex[k]] = again[k];
    }

    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      if (!blk?.length) continue;
      const bh = readHeader(blk, 0);
      if (!bh || bh.hdr + bh.size > blk.length) continue;
      const e = blockEntries[i];
      const end = bh.hdr + bh.size;
      if (bh.id === ID_SIMPLEBLOCK) this._addBlock(blk, bh.hdr, bh.size, null, e.duration, e.time);
      else if (bh.id === ID_BLOCKGROUP) this._addBlockGroup(blk, bh.hdr, end, null, e.time, e.duration);
    }

    for (const c of walkWhole) {
      if (signal?.aborted) return "cancelled";
      const ch = clusterHeaders.get(c);
      if (!ch || ch.unknown || ch.size > 64 * 1024 * 1024) continue;
      await this._walkClusters(readAt, c, c + ch.hdr + ch.size, signal);
    }
    if (this._pendingInflates.size) await Promise.allSettled(this._pendingInflates);
    this._flushNotify();
    return signal?.aborted ? "cancelled" : "index-complete";
  }

  async _walkClusters(readAt, startPos, endPos, signal) {
    let pos = startPos;
    let clusterTc = null;
    while (pos < endPos && !signal?.aborted) {
      const hb = await readAt(pos, 32);
      const h = hb.length ? readHeader(hb, 0) : null;
      if (!h) break;
      const body = pos + h.hdr;
      if (h.id === ID_CLUSTER) {
        clusterTc = null;
        pos = body;
        continue;
      }
      if (h.unknown) {
        pos = body;
        continue;
      }
      if (h.id === ID_TIMESTAMP && h.size >= 1 && h.size <= 8) {
        clusterTc = readUint(hb, h.hdr, h.size);
      } else if (h.id === ID_SIMPLEBLOCK && h.size <= MAX_SUB_BLOCK) {
        const trk = readVint(hb, h.hdr, false);
        if (trk && this.textTracks.has(trk.val)) {
          const blk = await readAt(body, h.size);
          if (blk.length === h.size) this._addBlock(blk, 0, blk.length, clusterTc, 0);
        }
      } else if (h.id === ID_BLOCKGROUP && h.size <= MAX_SUB_BLOCK) {
        const first = readHeader(hb, h.hdr);
        const trk = first && first.id === ID_BLOCK ? readVint(hb, h.hdr + first.hdr, false) : null;
        if (trk && this.textTracks.has(trk.val)) {
          const grp = await readAt(body, h.size);
          if (grp.length === h.size) this._addBlockGroup(grp, 0, grp.length, clusterTc);
        }
      }
      pos = body + h.size;
    }
    if (this._pendingInflates.size) await Promise.allSettled(this._pendingInflates);
    this._flushNotify();
    return signal?.aborted ? "cancelled" : "walk-complete";
  }
}
