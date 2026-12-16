// js/mkv.js — Progressive MKV/WebM container & subtitle extractor
// Works with local Files, CORS HTTP Range URLs, or the companion Chrome extension bridge.

import { cleanSubtitleText } from "./subtitles.js";

// Tuning
const CHUNK_SIZE = 256 * 1024; // Range request size. Small enough that big video frames get skipped, not downloaded.
const LOOKAHEAD_MS = 3 * 60 * 1000; // Scan this far ahead of playback, then park.
const RESUME_AT_MS = 100 * 1000; // Un-park when the scanned frontier is closer than this to playback.
const SEEK_BACKOFF_MS = 8000; // Start scanning this much before the seek target (cues that started earlier but still show).
const CATCH_UP_MS = 60 * 1000; // If the scanner trails playback by more than this, jump it to the playhead.
const COVERED_MARGIN_MS = 3000; // Seeks this close to the start of the scanned range are still "covered".
const BACKWARD_KEEP_MS = 10 * 60 * 1000; // Keep this much history behind playback for the transcript sidebar.
const MAX_SUB_BLOCK = 1024 * 1024; // Subtitle blocks are tiny; anything bigger is not a subtitle.
const MAX_PROBE_BYTES = 8 * 1024 * 1024; // How far we search for the next Cluster header when syncing.
const NOTIFY_INTERVAL_MS = 250;

const ID_SEGMENT = 0x18538067;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMESTAMP = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCKDURATION = 0x9b;
// Elements that may legally precede the Timestamp inside a Cluster
const PRE_TIMESTAMP_IDS = new Set([0xa7, 0xab, 0x5854, 0xec, 0xbf]);

export class MediaByteSource {
  constructor({ type, file, url, bridge, streamId, totalSize }) {
    this.type = type; // "file" | "fetch" | "bridge"
    this.file = file || null;
    this.url = url || null; // for "bridge" this is the final URL (lets the extension survive a service-worker restart)
    this.bridge = bridge || null;
    this.streamId = streamId || null;
    this.totalSize = totalSize || (file ? file.size : 0);
  }

  async readRange(start, end) {
    const s = Math.max(0, start);
    const e = Math.min(end, this.totalSize);
    if (e <= s) return new Uint8Array(0);

    if (this.type === "file") {
      const buf = await this.file.slice(s, e).arrayBuffer();
      return new Uint8Array(buf);
    }

    if (this.type === "bridge" && this.bridge) {
      const buf = await this.bridge.fetchRange(this.url, s, e - 1);
      return new Uint8Array(buf);
    }

    // Direct CORS fetch
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${s}-${e - 1}` }
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`HTTP ${res.status} reading bytes ${s}-${e - 1}`);
    }
    if (res.status === 200 && s > 0) {
      // Server ignored the Range header and would send the whole file.
      await res.body?.cancel();
      throw new Error("Server does not support HTTP Range requests");
    }
    return new Uint8Array(await res.arrayBuffer());
  }
}

function readVint(buf, pos, keepMarker = false) {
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
  for (let i = 0; i < size && pos + i < buf.length; i++) {
    val = val * 256 + buf[pos + i];
  }
  return val;
}

function readFloat(buf, pos, size) {
  if (pos + size > buf.length) return 0;
  const dv = new DataView(buf.buffer, buf.byteOffset + pos, size);
  if (size === 4) return dv.getFloat32(0, false);
  if (size === 8) return dv.getFloat64(0, false);
  return 0;
}

export class MkvStreamExtractor {
  constructor(byteSource) {
    this.source = byteSource;
    this.isMatroska = false;
    this.timecodeScale = 1000000;
    this.durationMs = 0;
    this.segmentDataOffset = 0;
    this.firstClusterOffset = 0;
    this.cuesOffset = 0;
    this.seekCues = []; // [{ timeMs, byteOffset }]
    this.cuesIndexChecked = false;
    this.audioTracks = [];
    this.subtitleTracks = [];
    this.bitmapSubtitleTracks = [];
    this.cuesMap = new Map();
    this.nextCueId = 1;
    this.cuesLoading = null;
    this.aborted = false;
    this.scanning = false;
    this.scanEpoch = 0;
    this.activeTrackMeta = null;
    this.activeCallbacks = null;
    this.playbackMs = 0;
    this.wakeScanner = null;

    // Scan state for the currently covered range of the file
    this.frontierMs = 0; // timestamp of the furthest Cluster parsed so far
    this.rangeStartMs = -1; // timestamp of the first Cluster parsed in this range
    this.resumeOffset = 0; // byte offset of the last Cluster started (for error recovery)
    this.lastError = null;
    this.errorAt = 0;
    this.finished = false; // scanner reached EOF
    this._lastPruneMs = 0;
    this._lastNotify = 0;
    this._notifyTimer = null;
    this._state = "idle";
    this._locating = false;
    this._startTargetMs = 0;
    this._decoder = new TextDecoder("utf-8");
  }

  /** Stop everything. The extractor can be re-armed with startProgressiveExtraction(). */
  abort() {
    this.aborted = true;
    this.scanEpoch++;
    this.activeTrackMeta = null;
    clearTimeout(this._notifyTimer);
    this._notifyTimer = null;
    this._wake();
  }

  _wake() {
    if (this.wakeScanner) {
      const fn = this.wakeScanner;
      this.wakeScanner = null;
      fn();
    }
  }

  async analyzeHeader() {
    const headLen = Math.min(this.source.totalSize, 512 * 1024);
    const buf = await this.source.readRange(0, headLen);
    if (buf.length < 16 || buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
      this.isMatroska = false;
      return { isMatroska: false, audioTracks: [], subtitleTracks: [], durationMs: 0 };
    }
    this.isMatroska = true;

    const decoder = new TextDecoder("utf-8");
    let pos = 0;
    let segBody = -1;
    while (pos < Math.min(buf.length, 4096)) {
      const id = readVint(buf, pos, true);
      if (!id) break;
      const sz = readVint(buf, pos + id.len, false);
      if (!sz) break;
      const body = pos + id.len + sz.len;
      if (id.val === 0x18538067) {
        segBody = body;
        break;
      }
      pos = body + sz.val;
    }

    if (segBody >= 0) {
      this.segmentDataOffset = segBody;
      let p = segBody;
      while (p < buf.length - 4) {
        const id = readVint(buf, p, true);
        if (!id) break;
        const sz = readVint(buf, p + id.len, false);
        if (!sz) break;
        const body = p + id.len + sz.len;
        const nextEl = sz.unknown ? buf.length : Math.min(buf.length, body + sz.val);
        if (id.val === 0x1f43b675) {
          this.firstClusterOffset = p;
          break; // First Cluster
        }

        if (id.val === 0x114d9b74) {
          // SeekHead
          this._parseSeekHead(buf, body, nextEl);
        } else if (id.val === 0x1c53bb6b && body + sz.val <= buf.length) {
          // Cues already in header buffer
          this._parseCuesElement(buf, body, nextEl);
          this.cuesIndexChecked = true;
        } else if (id.val === 0x1549a966) {
          // Info
          let q = body;
          let rawDur = 0;
          while (q < nextEl) {
            const sid = readVint(buf, q, true);
            if (!sid) break;
            const ssz = readVint(buf, q + sid.len, false);
            if (!ssz) break;
            const sbody = q + sid.len + ssz.len;
            if (sid.val === 0x2ad7b1 && ssz.val <= 8) {
              this.timecodeScale = readUint(buf, sbody, ssz.val) || 1000000;
            } else if (sid.val === 0x4489) {
              rawDur = readFloat(buf, sbody, ssz.val);
            }
            q = sbody + ssz.val;
          }
          if (rawDur > 0) {
            this.durationMs = rawDur * (this.timecodeScale / 1000000);
          }
        } else if (id.val === 0x1654ae6b) {
          // Tracks
          let q = body;
          while (q < nextEl) {
            const tid = readVint(buf, q, true);
            if (!tid) break;
            const tsz = readVint(buf, q + tid.len, false);
            if (!tsz) break;
            const tbody = q + tid.len + tsz.len;
            const tnext = Math.min(nextEl, tbody + tsz.val);
            if (tid.val === 0xae) {
              let trackNumber = 0, trackType = 0, codecId = "", lang = "", name = "";
              let k = tbody;
              while (k < tnext) {
                const cid = readVint(buf, k, true);
                if (!cid) break;
                const csz = readVint(buf, k + cid.len, false);
                if (!csz) break;
                const cbody = k + cid.len + csz.len;
                if (cid.val === 0xd7) trackNumber = readUint(buf, cbody, csz.val);
                else if (cid.val === 0x83) trackType = readUint(buf, cbody, csz.val);
                else if (cid.val === 0x86) codecId = decoder.decode(buf.subarray(cbody, cbody + csz.val)).replace(/\0/g, "");
                else if (cid.val === 0x22b59c) lang = decoder.decode(buf.subarray(cbody, cbody + csz.val)).replace(/\0/g, "");
                else if (cid.val === 0x536e) name = decoder.decode(buf.subarray(cbody, cbody + csz.val)).replace(/\0/g, "");
                k = cbody + csz.val;
              }
              if (trackType === 2 && trackNumber > 0) {
                this.audioTracks.push({ trackNumber, codecId, lang, name });
              } else if (trackType === 0x11 && trackNumber > 0) {
                // Only text-based subtitle codecs can be shown; PGS / VobSub are bitmaps.
                if (/^S_(TEXT|ASS|SSA|KATE)/i.test(codecId)) {
                  this.subtitleTracks.push({ trackNumber, codecId, lang, name });
                } else {
                  this.bitmapSubtitleTracks.push({ trackNumber, codecId, lang, name });
                }
              }
            }
            q = tnext;
          }
        }
        p = nextEl;
      }
    }

    return {
      isMatroska: true,
      audioTracks: this.audioTracks,
      subtitleTracks: this.subtitleTracks,
      durationMs: this.durationMs
    };
  }

  _parseSeekHead(buf, start, end) {
    let q = start;
    while (q < end - 3) {
      const sid = readVint(buf, q, true);
      if (!sid) break;
      const ssz = readVint(buf, q + sid.len, false);
      if (!ssz) break;
      const sbody = q + sid.len + ssz.len;
      const snext = Math.min(end, sbody + ssz.val);
      if (sid.val === 0x4dbb) {
        let seekId = 0;
        let seekPos = -1;
        let k = sbody;
        while (k < snext - 2) {
          const cid = readVint(buf, k, true);
          if (!cid) break;
          const csz = readVint(buf, k + cid.len, false);
          if (!csz) break;
          const cbody = k + cid.len + csz.len;
          if (cid.val === 0x53ab) seekId = readUint(buf, cbody, csz.val);
          else if (cid.val === 0x53ac) seekPos = readUint(buf, cbody, csz.val);
          k = cbody + csz.val;
        }
        if (seekId === 0x1c53bb6b && seekPos >= 0) {
          this.cuesOffset = this.segmentDataOffset + seekPos;
        }
      }
      q = snext;
    }
  }

  _parseCuesElement(buf, start, end) {
    const tickMs = this.timecodeScale / 1000000;
    const pts = [];
    let q = start;
    while (q < end - 3) {
      const cid = readVint(buf, q, true);
      if (!cid) break;
      const csz = readVint(buf, q + cid.len, false);
      if (!csz) break;
      const cbody = q + cid.len + csz.len;
      const cnext = Math.min(end, cbody + csz.val);
      if (cid.val === 0xbb) {
        let cueTime = -1;
        let clusterPos = -1;
        let k = cbody;
        while (k < cnext - 2) {
          const pid = readVint(buf, k, true);
          if (!pid) break;
          const psz = readVint(buf, k + pid.len, false);
          if (!psz) break;
          const pbody = k + pid.len + psz.len;
          const pnext = Math.min(cnext, pbody + psz.val);
          if (pid.val === 0xb3) {
            cueTime = readUint(buf, pbody, psz.val);
          } else if (pid.val === 0xb7) {
            let m = pbody;
            while (m < pnext - 2) {
              const tid = readVint(buf, m, true);
              if (!tid) break;
              const tsz = readVint(buf, m + tid.len, false);
              if (!tsz) break;
              const tbody = m + tid.len + tsz.len;
              if (tid.val === 0xf1) {
                clusterPos = readUint(buf, tbody, tsz.val);
              }
              m = tbody + tsz.val;
            }
          }
          k = pnext;
        }
        if (cueTime >= 0 && clusterPos >= 0) {
          pts.push({
            timeMs: cueTime * tickMs,
            byteOffset: this.segmentDataOffset + clusterPos
          });
        }
      }
      q = cnext;
    }
    if (pts.length > 0) {
      pts.sort((a, b) => a.timeMs - b.timeMs);
      this.seekCues = pts;
    }
  }

  /** Loads the Cues (seek index) once; safe to call repeatedly / concurrently. */
  ensureCuesLoaded() {
    if (this.cuesIndexChecked || this.source.totalSize <= 0) return Promise.resolve();
    if (!this.cuesLoading) {
      this.cuesLoading = this._loadCues().finally(() => {
        this.cuesIndexChecked = true;
      });
    }
    return this.cuesLoading;
  }

  async _loadCues() {
    try {
      if (this.cuesOffset > 0 && this.cuesOffset < this.source.totalSize) {
        const hdr = await this.source.readRange(this.cuesOffset, Math.min(this.source.totalSize, this.cuesOffset + 32));
        const id = readVint(hdr, 0, true);
        const sz = id ? readVint(hdr, id.len, false) : null;
        if (id?.val === 0x1c53bb6b && sz) {
          const bodyOff = this.cuesOffset + id.len + sz.len;
          const cuesLen = sz.unknown ? 2 * 1024 * 1024 : Math.min(sz.val, 4 * 1024 * 1024);
          const buf = await this.source.readRange(bodyOff, Math.min(this.source.totalSize, bodyOff + cuesLen));
          this._parseCuesElement(buf, 0, buf.length);
          return;
        }
      }

      // Fallback: check tail of file for Cues element if SeekHead didn't point to it
      const tailStart = Math.max(0, this.source.totalSize - 1024 * 1024);
      const tail = await this.source.readRange(tailStart, this.source.totalSize);
      for (let i = 0; i < tail.length - 6; i++) {
        if (tail[i] === 0x1c && tail[i + 1] === 0x53 && tail[i + 2] === 0xbb && tail[i + 3] === 0x6b) {
          const sz = readVint(tail, i + 4, false);
          if (sz && sz.val > 0) {
            const body = i + 4 + sz.len;
            const end = Math.min(tail.length, body + sz.val);
            this._parseCuesElement(tail, body, end);
            if (this.seekCues.length > 0) break;
          }
        }
      }
    } catch {
      // Fall back to proportional byte estimation if Cues fetch fails
    }
  }


  // ── Cluster discovery ─────────────────────────────────────────────────────

  _stale(epoch) {
    return this.aborted || epoch !== this.scanEpoch;
  }

  async _readRangeWithRetry(start, end, epoch) {
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this._stale(epoch)) return new Uint8Array(0);
      try {
        return await this.source.readRange(start, end);
      } catch (err) {
        lastErr = err;
        await sleep(300 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  /** If `buf[i..]` starts a plausible Cluster, returns { ms } (its timestamp). Rejects random byte matches. */
  _validateClusterAt(buf, i) {
    const h = readHeader(buf, i);
    if (!h || h.id !== ID_CLUSTER) return null;
    const tickMs = this.timecodeScale / 1000000;
    let p = i + h.hdr;
    for (let n = 0; n < 5; n++) {
      const c = readHeader(buf, p);
      if (!c || c.unknown) return null;
      if (c.id === ID_TIMESTAMP) {
        if (c.size < 1 || c.size > 8 || p + c.hdr + c.size > buf.length) return null;
        const ms = readUint(buf, p + c.hdr, c.size) * tickMs;
        if (this.durationMs > 0 && ms > this.durationMs + 120000) return null;
        return { ms };
      }
      if (!PRE_TIMESTAMP_IDS.has(c.id)) return null;
      p += c.hdr + c.size;
    }
    return null;
  }

  /** First valid Cluster at or after byte `from` (searching at most `limitBytes`). → { off, ms } | null */
  async _findCluster(from, limitBytes, epoch) {
    const total = this.source.totalSize;
    const stop = Math.min(total, from + limitBytes);
    const READ = 512 * 1024;
    const OVERLAP = 64;
    let p = from;
    while (p < stop) {
      if (this._stale(epoch)) return null;
      const buf = await this._readRangeWithRetry(p, Math.min(total, p + READ), epoch);
      if (buf.length < 16) return null;
      const last = buf.length - OVERLAP;
      for (let i = 0; i < Math.max(1, last); i++) {
        if (buf[i] === 0x1f && buf[i + 1] === 0x43 && buf[i + 2] === 0xb6 && buf[i + 3] === 0x75) {
          const c = this._validateClusterAt(buf, i);
          if (c) return { off: p + i, ms: c.ms };
        }
      }
      if (p + buf.length >= total) return null;
      p += Math.max(1, last);
    }
    return null;
  }

  /**
   * Byte offset of a Cluster that starts at or before `targetMs`.
   * With Cues: exact. Without: interpolation/bisection search over Cluster timestamps.
   */
  async _locateOffset(targetMs, epoch) {
    const total = this.source.totalSize;
    const floor = this.firstClusterOffset > 0 ? this.firstClusterOffset : 0;
    if (targetMs <= 1000) return floor;

    if (this.seekCues.length > 0) {
      let lo = 0;
      let hi = this.seekCues.length - 1;
      let best = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.seekCues[mid].timeMs <= targetMs) {
          best = this.seekCues[mid];
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best && best.byteOffset >= floor && best.byteOffset < total) return best.byteOffset;
      return floor;
    }

    if (!(this.durationMs > 0)) return floor;

    let lo = { off: floor, ms: 0 };
    let hi = { off: total, ms: this.durationMs };
    for (let iter = 0; iter < 24; iter++) {
      if (this._stale(epoch)) return floor;
      if (hi.off - lo.off < 2 * 1024 * 1024) break;
      const span = hi.ms - lo.ms;
      const ratio = span > 0 ? Math.min(0.9, Math.max(0.1, (targetMs - lo.ms) / span)) : 0.5;
      const guess = Math.floor(lo.off + (hi.off - lo.off) * ratio);
      const c = await this._findCluster(guess, Math.min(MAX_PROBE_BYTES, hi.off - guess), epoch);
      if (!c || c.off >= hi.off) {
        hi = { off: guess, ms: hi.ms };
      } else if (c.ms <= targetMs) {
        if (c.off <= lo.off) break;
        lo = c;
      } else {
        hi = c;
      }
    }
    return lo.off;
  }

  // ── Public control API ────────────────────────────────────────────────────

  /** Begin extracting `trackNumber` from wherever playback currently is. */
  async startProgressiveExtraction(trackNumber, callbacks) {
    const track = this.subtitleTracks.find((t) => t.trackNumber === trackNumber) || this.subtitleTracks[0];
    if (!track) return;
    this.aborted = false;
    this.activeTrackMeta = track;
    this.activeCallbacks = callbacks;
    await this._restartAt(this.playbackMs);
  }

  /** Called when the user seeks. Cheap if the target is already covered; otherwise jumps the scanner there. */
  seekToTime(targetMs) {
    if (!this.activeTrackMeta || !this.activeCallbacks) return Promise.resolve();
    const t = Math.max(0, targetMs);
    this.playbackMs = t;
    if (this.isCovered(t)) {
      this._wake();
      return Promise.resolve();
    }
    if (this._locating && Math.abs(t - this._startTargetMs) < 5000) return Promise.resolve();
    return this._restartAt(t);
  }

  /** Is `t` inside the range we've already scanned (or about to reach)? */
  isCovered(t) {
    if (this.rangeStartMs < 0 || !(this.scanning || this.finished)) return false;
    const lower = this.rangeStartMs <= 0 ? 0 : this.rangeStartMs + COVERED_MARGIN_MS;
    return t >= lower && t <= this.frontierMs + 20000;
  }

  /** Called on every <video> timeupdate. */
  updatePlaybackTime(playbackMs) {
    this.playbackMs = Math.max(0, playbackMs);
    if (!this.activeTrackMeta) return;

    if (Math.abs(this.playbackMs - this._lastPruneMs) > 30000) {
      this._lastPruneMs = this.playbackMs;
      if (this._pruneBefore(this.playbackMs - BACKWARD_KEEP_MS) > 0) this._emit(this._state, false);
    }
    if (this.wakeScanner && this.frontierMs < this.playbackMs + RESUME_AT_MS) this._wake();

    // Scanner fell hopelessly behind the playhead (slow link, or a seek we were never told about): jump to "now".
    if (this.scanning && !this._locating && !this.wakeScanner && this.rangeStartMs >= 0 &&
        this.frontierMs + CATCH_UP_MS < this.playbackMs) {
      this._restartAt(this.playbackMs);
      return;
    }

    // Self-heal after a transient network error: resume from the last Cluster.
    if (this.lastError && !this.scanning && Date.now() - this.errorAt > 4000) {
      this.lastError = null;
      const epoch = ++this.scanEpoch;
      this._scan(epoch, this.resumeOffset);
    }
  }

  _pruneBefore(cutoffMs) {
    if (cutoffMs <= 0) return 0;
    let removed = 0;
    for (const [key, cue] of this.cuesMap) {
      if (cue.endMs < cutoffMs) {
        this.cuesMap.delete(key);
        removed++;
      }
    }
    if (removed > 0 && this.rangeStartMs >= 0) this.rangeStartMs = Math.max(this.rangeStartMs, cutoffMs);
    return removed;
  }

  getSortedCues() {
    return Array.from(this.cuesMap.values()).sort((a, b) => a.startMs - b.startMs);
  }

  _emit(state, force = true) {
    this._state = state;
    if (!this.activeCallbacks?.onUpdate) return;
    const now = performance.now();
    if (!force && now - this._lastNotify < NOTIFY_INTERVAL_MS) {
      if (!this._notifyTimer) {
        this._notifyTimer = setTimeout(() => {
          this._notifyTimer = null;
          if (this.activeTrackMeta) this._emit(this._state, true);
        }, NOTIFY_INTERVAL_MS);
      }
      return;
    }
    clearTimeout(this._notifyTimer);
    this._notifyTimer = null;
    this._lastNotify = now;
    this.activeCallbacks.onUpdate(this.getSortedCues(), {
      state,
      frontierMs: this.frontierMs,
      rangeStartMs: this.rangeStartMs
    });
  }

  // ── Scanner ───────────────────────────────────────────────────────────────

  /** Drop everything, jump to the Cluster containing (target - backoff), and scan forward from there. */
  async _restartAt(targetMs) {
    const epoch = ++this.scanEpoch;
    this.playbackMs = targetMs;
    this.cuesMap.clear();
    this.frontierMs = 0;
    this.rangeStartMs = -1;
    this.finished = false;
    this.lastError = null;
    this.scanning = false;
    this._lastPruneMs = targetMs;
    this._startTargetMs = targetMs;
    this._locating = true;
    clearTimeout(this._notifyTimer);
    this._notifyTimer = null;
    this._wake(); // release any scanner parked from the previous range

    this._emit("seeking", true);
    try {
      await this.ensureCuesLoaded();
      if (this._stale(epoch)) return;

      let offset = this.firstClusterOffset > 0 ? this.firstClusterOffset : 0;
      try {
        offset = await this._locateOffset(Math.max(0, targetMs - SEEK_BACKOFF_MS), epoch);
      } catch {
        // fall back to scanning from the beginning
      }
      if (this._stale(epoch)) return;
      this._locating = false;
      this._scan(epoch, offset);
    } finally {
      if (epoch === this.scanEpoch) this._locating = false;
    }
  }

  /**
   * Structure-aware streaming walk of the Matroska element tree, starting at `startPos`.
   *
   * Like mpv's demuxer it never assumes where blocks are: it reads each element header, descends into
   * Cluster/Segment, skips everything it doesn't need *by byte offset* (so big video frames are not even
   * downloaded when they're larger than a chunk), and decodes only blocks belonging to the subtitle track.
   * It parks itself LOOKAHEAD_MS ahead of playback and resumes as playback catches up.
   */
  async _scan(epoch, startPos) {
    const track = this.activeTrackMeta;
    if (!track) return;
    const total = this.source.totalSize;
    const tickMs = this.timecodeScale / 1000000;
    const win = new ByteWindow(this, epoch, CHUNK_SIZE);
    let pos = startPos;
    let clusterTc = null;
    let resyncs = 0;

    this.scanning = true;
    this.resumeOffset = startPos;
    this._emit("scanning", true);

    try {
      while (pos < total) {
        if (this._stale(epoch)) return;

        if (this.frontierMs >= this.playbackMs + LOOKAHEAD_MS) {
          this._emit("idle", true);
          await new Promise((resolve) => {
            this.wakeScanner = resolve;
          });
          if (this._stale(epoch)) return;
          this._state = "scanning";
          continue;
        }

        const v = await win.view(pos, 32);
        if (this._stale(epoch)) return;
        if (!v) break;
        const h = readHeader(v.buf, v.off);

        // Garbage (bad Cues offset, corrupt data, lost sync): find the next real Cluster.
        if (!h || (!h.unknown && h.size > total)) {
          if (++resyncs > 64) throw new Error("Lost sync in MKV data");
          const c = await this._findCluster(pos + 1, MAX_PROBE_BYTES, epoch);
          if (this._stale(epoch)) return;
          if (!c) break;
          pos = c.off;
          continue;
        }
        const next = h.unknown ? pos + h.hdr : pos + h.hdr + h.size;

        switch (h.id) {
          case ID_SEGMENT:
            pos += h.hdr;
            break;

          case ID_CLUSTER:
            clusterTc = null;
            this.resumeOffset = pos;
            pos += h.hdr;
            break;

          case ID_TIMESTAMP: {
            const w = await win.view(pos, h.hdr + h.size);
            if (this._stale(epoch)) return;
            if (w && h.size >= 1 && h.size <= 8) {
              clusterTc = readUint(w.buf, w.off + h.hdr, h.size);
              const ms = clusterTc * tickMs;
              if (!(this.durationMs > 0) || ms <= this.durationMs + 120000) {
                if (this.rangeStartMs < 0) this.rangeStartMs = ms;
                if (ms > this.frontierMs) this.frontierMs = ms;
              }
              this._emit("scanning", false);
            }
            pos = next;
            break;
          }

          case ID_SIMPLEBLOCK: {
            const trk = readVint(v.buf, v.off + h.hdr, false);
            if (trk && trk.val === track.trackNumber && h.size <= MAX_SUB_BLOCK) {
              const w = await win.view(pos, h.hdr + h.size);
              if (this._stale(epoch)) return;
              if (w && this._addBlock(w.buf, w.off + h.hdr, h.size, clusterTc, 0, track)) this._emit("scanning", false);
            }
            pos = next;
            break;
          }

          case ID_BLOCKGROUP: {
            // Peek at the first child; a Block tells us the track without reading the (possibly huge) payload.
            const first = readHeader(v.buf, v.off + h.hdr);
            let wanted;
            if (first && first.id === ID_BLOCK) {
              const trk = readVint(v.buf, v.off + h.hdr + first.hdr, false);
              wanted = Boolean(trk && trk.val === track.trackNumber);
            } else {
              wanted = h.size <= 64 * 1024; // unusual layout: only bother if it could be a subtitle
            }
            if (wanted && h.size <= MAX_SUB_BLOCK) {
              const w = await win.view(pos, h.hdr + h.size);
              if (this._stale(epoch)) return;
              if (w && this._addBlockGroup(w.buf, w.off + h.hdr, h.size, clusterTc, track)) this._emit("scanning", false);
            }
            pos = next;
            break;
          }

          default:
            // Skip by offset: Void, Position, PrevSize, Cues, Tags, etc. Unknown-size masters are descended.
            pos = next;
        }
      }

      if (this._stale(epoch)) return;
      this.finished = true;
      this.frontierMs = Math.max(this.frontierMs, this.durationMs);
      this._emit("done", true);
      this.activeCallbacks?.onDone?.(this.getSortedCues());
    } catch (err) {
      if (!this._stale(epoch)) {
        this.lastError = err;
        this.errorAt = Date.now();
        this._emit("error", true);
        this.activeCallbacks?.onError?.(err);
      }
    } finally {
      if (epoch === this.scanEpoch) this.scanning = false;
    }
  }

  _addBlockGroup(buf, bodyOff, bodyLen, clusterTc, track) {
    const end = bodyOff + bodyLen;
    let k = bodyOff;
    let blockOff = -1;
    let blockLen = 0;
    let durTicks = 0;
    while (k < end) {
      const c = readHeader(buf, k);
      if (!c || c.unknown) break;
      const b = k + c.hdr;
      if (c.id === ID_BLOCK) {
        blockOff = b;
        blockLen = Math.min(c.size, end - b);
      } else if (c.id === ID_BLOCKDURATION) {
        durTicks = readUint(buf, b, c.size);
      }
      k = b + c.size;
    }
    return blockOff >= 0 && this._addBlock(buf, blockOff, blockLen, clusterTc, durTicks, track);
  }

  /** Decode one (Simple)Block payload of the subtitle track into a cue. Returns true if a new cue was added. */
  _addBlock(buf, off, len, clusterTc, durTicks, track) {
    if (clusterTc == null) return false;
    const tr = readVint(buf, off, false);
    if (!tr || tr.val !== track.trackNumber || tr.len + 3 > len) return false;

    const tickMs = this.timecodeScale / 1000000;
    const relRaw = (buf[off + tr.len] << 8) | buf[off + tr.len + 1];
    const relTc = relRaw > 0x7fff ? relRaw - 0x10000 : relRaw;
    let raw = this._decoder.decode(buf.subarray(off + tr.len + 3, off + len));
    const isAss = /ass|ssa/i.test(track.codecId);
    if (isAss) raw = stripAssBlockPrefix(raw);
    const text = cleanSubtitleText(raw, isAss);
    if (!text) return false;

    const startMs = Math.max(0, (clusterTc + relTc) * tickMs);
    const durMs = durTicks > 0 ? durTicks * tickMs : Math.min(6000, 1500 + text.length * 60);
    const endMs = startMs + Math.max(400, durMs);
    const key = `${Math.round(startMs)}|${text}`;
    if (this.cuesMap.has(key)) return false;
    this.cuesMap.set(key, { id: this.nextCueId++, startMs, endMs, text });
    return true;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** EBML element header at buf[off]: { id, hdr (bytes), size, unknown } or null. */
function readHeader(buf, off) {
  const id = readVint(buf, off, true);
  if (!id || id.len > 4) return null;
  const sz = readVint(buf, off + id.len, false);
  if (!sz) return null;
  return { id: id.val, hdr: id.len + sz.len, size: sz.unknown ? 0 : sz.val, unknown: sz.unknown };
}

/** Matroska ASS blocks are "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text". Keep only Text. */
function stripAssBlockPrefix(s) {
  let idx = -1;
  for (let n = 0; n < 8; n++) {
    idx = s.indexOf(",", idx + 1);
    if (idx < 0) return s;
  }
  return s.slice(idx + 1);
}

/**
 * Random-access read window. view(pos, need) guarantees buf[off .. off+need) are bytes pos.. of the file
 * (clipped at EOF). A request outside the window refetches starting at `pos`, so jumping over a large
 * video frame costs no download for the bytes skipped.
 */
class ByteWindow {
  constructor(owner, epoch, chunkSize) {
    this.owner = owner;
    this.epoch = epoch;
    this.chunk = chunkSize;
    this.start = 0;
    this.data = new Uint8Array(0);
  }

  async view(pos, need) {
    const total = this.owner.source.totalSize;
    if (pos >= total) return null;
    need = Math.min(need, total - pos);
    if (pos < this.start || pos + need > this.start + this.data.length) {
      const len = Math.min(total - pos, Math.max(need, this.chunk));
      const data = await this.owner._readRangeWithRetry(pos, pos + len, this.epoch);
      if (this.owner._stale(this.epoch)) return null;
      if (data.length < need) throw new Error(`Short read at byte ${pos} (${data.length}/${need})`);
      this.start = pos;
      this.data = data;
    }
    return { buf: this.data, off: pos - this.start };
  }
}
