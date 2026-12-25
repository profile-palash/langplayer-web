// js/offline-dictionary.js — built-in offline dictionary (no plugins, no server).
//
// The user picks a language in Settings → Word help and downloads that
// dictionary once. It is kept in this browser (IndexedDB) and word lookups
// use it first, so meanings work with no internet. Nothing is downloaded
// until the user asks, and each language can be removed again.
//
// Dictionaries are the same data-only packs the desktop app uses
// (pack.json + dictionary.db + ATTRIBUTION.md in a zip, SHA-256 checked
// against the published latest.json before anything is stored).

export const OFFLINE_DICTIONARIES = [
  ["en", "English"], ["es", "Spanish"], ["bn", "Bangla"], ["hi", "Hindi"],
  ["ur", "Urdu"], ["ja", "Japanese"], ["de", "German"], ["zh", "Chinese"],
  ["ar", "Arabic"]
];

const LATEST_BASE =
  "https://raw.githubusercontent.com/profile-palash/langplayer-dictionary-packs/main/packs";
const ALLOWED_FILES = new Set(["pack.json", "dictionary.db", "ATTRIBUTION.md"]);

export function normalizeDictLang(lang) {
  return String(lang || "").trim().toLowerCase().split("-")[0];
}

export function isOfflineDictionaryLanguage(lang) {
  return OFFLINE_DICTIONARIES.some(([code]) => code === normalizeDictLang(lang));
}

export function offlineDictionaryName(lang) {
  const code = normalizeDictLang(lang);
  return OFFLINE_DICTIONARIES.find(([c]) => c === code)?.[1] || code;
}

export function latestUrlFor(lang) {
  return `${LATEST_BASE}/${normalizeDictLang(lang)}/latest.json`;
}

// ── Download + verify + unpack ──────────────────────────────────────────────

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Minimal zip reader: central directory, stored + deflate entries only.
export async function unzipPack(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("That dictionary download was not readable.");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("That dictionary download was not readable.");
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    if (!ALLOWED_FILES.has(name)) throw new Error("That dictionary download contained unexpected files.");
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = compressed.slice();
    else if (method === 8) data = await inflateRaw(compressed);
    else throw new Error("That dictionary download used an unsupported format.");
    files.set(name, data);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  if (!files.has("pack.json") || !files.has("dictionary.db")) {
    throw new Error("That dictionary download was incomplete.");
  }
  return files;
}

async function fetchWithProgress(url, { fetchFn, signal, onProgress } = {}) {
  const res = await fetchFn(url, { signal });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
  const total = Number(res.headers?.get?.("content-length")) || 0;
  if (!res.body?.getReader) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress?.(total ? received / total : null, received, total);
  }
  const out = new Uint8Array(received);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out.buffer;
}

// Downloads one language on demand. Returns { meta, dbBlob } — caller stores it.
// The pack files live in GitHub releases, which send no CORS header, so a plain
// browser fetch is blocked. When the companion extension is connected the caller
// passes prepareDownload (bridge.prepare), which lets this page read the download
// host first. Without it the download fails with a plain message, not "Failed to fetch".
export async function downloadOfflineDictionary(lang, { fetchFn = fetch, signal, onProgress, prepareDownload } = {}) {
  const code = normalizeDictLang(lang);
  if (!isOfflineDictionaryLanguage(code)) throw new Error("No offline dictionary for that language yet.");
  const latestRes = await fetchFn(latestUrlFor(code), { signal });
  if (!latestRes.ok) throw new Error("Could not check the dictionary download. Try again when online.");
  const latest = await latestRes.json();
  if (!latest?.downloadUrl || !latest?.sha256) throw new Error("Dictionary download information was incomplete.");
  if (prepareDownload) await prepareDownload(latest.downloadUrl).catch(() => {});
  let buffer;
  try {
    buffer = await fetchWithProgress(latest.downloadUrl, { fetchFn, signal, onProgress });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    if (!prepareDownload) {
      throw new Error("Your browser blocked this download. Connect the LangPlayer extension (home screen), then try again. Online meanings still work.");
    }
    throw err;
  }
  const hash = await sha256Hex(buffer);
  if (hash.toLowerCase() !== String(latest.sha256).toLowerCase()) {
    throw new Error("The download did not match its checksum, so it was not kept.");
  }
  const files = await unzipPack(buffer);
  const pack = JSON.parse(new TextDecoder().decode(files.get("pack.json")));
  if (normalizeDictLang(pack.language) !== code) throw new Error("That dictionary was for a different language.");
  const meta = {
    code,
    name: pack.name || `${offlineDictionaryName(code)} dictionary`,
    version: String(pack.version || latest.version || ""),
    entryCount: Number(pack.entryCount) || 0,
    license: pack.license || latest.license || "",
    attribution: pack.attribution || "",
    sizeBytes: buffer.byteLength,
    downloadedAt: new Date().toISOString()
  };
  return { meta, dbBlob: new Blob([files.get("dictionary.db")], { type: "application/octet-stream" }) };
}

// ── Browser storage (IndexedDB, memory fallback for tests) ─────────────────

const memoryStore = new Map();
let dbPromise = null;

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("langplayer-offline-dictionary", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("dictionaries", { keyPath: "code" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function idbRequest(makeRequest) {
  return openDb().then((db) => {
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const req = makeRequest(db.transaction("dictionaries", "readwrite").objectStore("dictionaries"));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  });
}

export async function saveOfflineDictionary(meta, dbBlob) {
  const record = { ...meta, dbBlob };
  if (!(await openDb())) { memoryStore.set(meta.code, record); return; }
  await idbRequest((store) => store.put(record));
}

export async function getOfflineDictionary(lang) {
  const code = normalizeDictLang(lang);
  if (!(await openDb())) return memoryStore.get(code) || null;
  return (await idbRequest((store) => store.get(code))) || null;
}

export async function listOfflineDictionaries() {
  if (!(await openDb())) return [...memoryStore.values()].map(({ dbBlob, ...meta }) => meta);
  const all = (await idbRequest((store) => store.getAll())) || [];
  return all.map(({ dbBlob, ...meta }) => meta);
}

export async function removeOfflineDictionary(lang) {
  const code = normalizeDictLang(lang);
  memoryStore.delete(code);
  if (await openDb()) await idbRequest((store) => store.delete(code));
}

// ── SQLite lookup (read-only, Blob slices, page cache) ─────────────────────
// The pack database is one table: entries(word, phonetic, entries_json)
// with a unique index on word. We walk the index B-tree to the rowid, then
// the table B-tree to the record — the whole file is never loaded.

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function readVarint(bytes, offset) {
  let value = 0n;
  for (let i = 0; i < 9; i++) {
    const byte = bytes[offset + i];
    if (i === 8) { value = (value << 8n) | BigInt(byte); return [value, offset + 9]; }
    value = (value << 7n) | BigInt(byte & 0x7f);
    if (!(byte & 0x80)) return [value, offset + i + 1];
  }
  return [value, offset + 9];
}

function serialSize(type) {
  if (type === 0) return 0;
  if (type >= 1 && type <= 4) return type;
  if (type === 5) return 6;
  if (type === 6 || type === 7) return 8;
  if (type === 8 || type === 9) return 0;
  if (type >= 12) return Math.floor((type - 12) / 2);
  return 0;
}

function parseRecord(bytes, offset) {
  const [headerLenBig, afterLen] = readVarint(bytes, offset);
  const headerLen = Number(headerLenBig);
  const types = [];
  let at = afterLen;
  while (at < offset + headerLen) {
    const [type, next] = readVarint(bytes, at);
    types.push(Number(type));
    at = next;
  }
  const values = [];
  let body = offset + headerLen;
  for (const type of types) {
    const size = serialSize(type);
    const slice = bytes.subarray(body, body + size);
    if (type === 0) values.push(null);
    else if (type >= 1 && type <= 6) {
      let v = 0n;
      for (const b of slice) v = (v << 8n) | BigInt(b);
      if (slice.length && slice[0] & 0x80) v -= 1n << BigInt(slice.length * 8);
      values.push(Number(v));
    } else if (type === 8) values.push(0);
    else if (type === 9) values.push(1);
    else if (type >= 13 && type % 2 === 1) values.push(textDecoder.decode(slice));
    else values.push(slice);
    body += size;
  }
  return values;
}

class SqliteDb {
  constructor(blob) {
    this.blob = blob;
    this.pages = new Map();
    this.roots = null;
  }

  async page(number) {
    if (this.pages.has(number)) return this.pages.get(number);
    if (!this.pageSize) {
      const head = new Uint8Array(await this.blob.slice(0, 100).arrayBuffer());
      if (textDecoder.decode(head.subarray(0, 15)) !== "SQLite format 3") {
        throw new Error("Dictionary data was not readable.");
      }
      const size = (head[16] << 8) | head[17];
      this.pageSize = size === 1 ? 65536 : size;
      this.reserved = head[20] || 0;
    }
    const start = (number - 1) * this.pageSize;
    const bytes = new Uint8Array(await this.blob.slice(start, start + this.pageSize).arrayBuffer());
    if (this.pages.size > 64) this.pages.clear();
    this.pages.set(number, bytes);
    return bytes;
  }

  async payload(pageBytes, offset, payloadLen, isIndex) {
    const usable = this.pageSize - this.reserved;
    const maxLocal = isIndex ? Math.floor(((usable - 12) * 64) / 255) - 23 : usable - 35;
    if (payloadLen <= maxLocal) return pageBytes.subarray(offset, offset + payloadLen);
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    const k = minLocal + ((payloadLen - minLocal) % (usable - 4));
    const local = k <= maxLocal ? k : minLocal;
    const parts = [pageBytes.subarray(offset, offset + local)];
    let overflowPage = new DataView(pageBytes.buffer, pageBytes.byteOffset + offset + local, 4).getUint32(0);
    let remaining = payloadLen - local;
    while (overflowPage && remaining > 0) {
      const page = await this.page(overflowPage);
      const take = Math.min(remaining, usable - 4);
      parts.push(page.subarray(0, take));
      remaining -= take;
      overflowPage = remaining > 0 ? new DataView(page.buffer, page.byteOffset, 4).getUint32(0) : 0;
    }
    const out = new Uint8Array(payloadLen);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
  }

  cells(pageBytes, pageNumber) {
    const base = pageNumber === 1 ? 100 : 0;
    const type = pageBytes[base];
    const count = (pageBytes[base + 3] << 8) | pageBytes[base + 4];
    const headerSize = type === 0x02 || type === 0x05 ? 12 : 8;
    const pointers = [];
    for (let i = 0; i < count; i++) {
      const at = base + headerSize + i * 2;
      pointers.push((pageBytes[at] << 8) | pageBytes[at + 1]);
    }
    const rightmost = headerSize === 12
      ? new DataView(pageBytes.buffer, pageBytes.byteOffset + base + 8, 4).getUint32(0)
      : 0;
    return { type, pointers, rightmost };
  }

  async tableCell(pageBytes, offset) {
    const [payloadLen, afterLen] = readVarint(pageBytes, offset);
    const [rowid, afterRowid] = readVarint(pageBytes, afterLen);
    const payload = await this.payload(pageBytes, afterRowid, Number(payloadLen), false);
    return { rowid: Number(rowid), values: parseRecord(payload, 0) };
  }

  async indexCell(pageBytes, offset, interior) {
    let at = offset;
    let child = 0;
    if (interior) {
      child = new DataView(pageBytes.buffer, pageBytes.byteOffset + at, 4).getUint32(0);
      at += 4;
    }
    const [payloadLen, afterLen] = readVarint(pageBytes, at);
    const payload = await this.payload(pageBytes, afterLen, Number(payloadLen), true);
    return { child, values: parseRecord(payload, 0) };
  }

  async findRoots() {
    if (this.roots) return this.roots;
    let tableRoot = 0;
    let indexRoot = 0;
    const walk = async (pageNumber) => {
      const pageBytes = await this.page(pageNumber);
      const { type, pointers, rightmost } = this.cells(pageBytes, pageNumber);
      if (type === 0x05) {
        for (const ptr of pointers) {
          const child = new DataView(pageBytes.buffer, pageBytes.byteOffset + ptr, 4).getUint32(0);
          await walk(child);
        }
        if (rightmost) await walk(rightmost);
      } else if (type === 0x0d) {
        for (const ptr of pointers) {
          const { values } = await this.tableCell(pageBytes, ptr);
          const [kind, name, , root] = values;
          if (kind === "table" && name === "entries") tableRoot = root;
          if (kind === "index" && String(name).includes("entries")) indexRoot = root;
        }
      }
    };
    await walk(1);
    this.roots = { tableRoot, indexRoot };
    return this.roots;
  }

  compareText(a, b) {
    const aa = textEncoder.encode(a);
    const bb = textEncoder.encode(b);
    const len = Math.min(aa.length, bb.length);
    for (let i = 0; i < len; i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
    return aa.length - bb.length;
  }

  async rowidForWord(word) {
    const { indexRoot } = await this.findRoots();
    if (!indexRoot) return null;
    let pageNumber = indexRoot;
    for (;;) {
      const pageBytes = await this.page(pageNumber);
      const { type, pointers, rightmost } = this.cells(pageBytes, pageNumber);
      if (type === 0x02) {
        let next = rightmost;
        for (const ptr of pointers) {
          const cell = await this.indexCell(pageBytes, ptr, true);
          if (this.compareText(word, String(cell.values[0] ?? "")) < 0) { next = cell.child; break; }
          if (String(cell.values[0]) === word) return Number(cell.values[1]);
        }
        if (!next) return null;
        pageNumber = next;
      } else if (type === 0x0a) {
        for (const ptr of pointers) {
          const cell = await this.indexCell(pageBytes, ptr, false);
          if (String(cell.values[0]) === word) return Number(cell.values[1]);
          if (this.compareText(word, String(cell.values[0] ?? "")) < 0) return null;
        }
        return null;
      } else return null;
    }
  }

  async rowById(rowid) {
    const { tableRoot } = await this.findRoots();
    let pageNumber = tableRoot;
    for (;;) {
      const pageBytes = await this.page(pageNumber);
      const { type, pointers, rightmost } = this.cells(pageBytes, pageNumber);
      if (type === 0x05) {
        let next = rightmost;
        for (const ptr of pointers) {
          const child = new DataView(pageBytes.buffer, pageBytes.byteOffset + ptr, 4).getUint32(0);
          const [key] = readVarint(pageBytes, ptr + 4);
          if (rowid <= Number(key)) { next = child; break; }
        }
        if (!next) return null;
        pageNumber = next;
      } else if (type === 0x0d) {
        for (const ptr of pointers) {
          const cell = await this.tableCell(pageBytes, ptr);
          if (cell.rowid === rowid) return cell.values;
          if (cell.rowid > rowid) return null;
        }
        return null;
      } else return null;
    }
  }

  async lookup(word) {
    const rowid = await this.rowidForWord(word);
    if (rowid == null) return null;
    const values = await this.rowById(rowid);
    if (!values) return null;
    let entries = [];
    try { entries = JSON.parse(values[2] || "[]"); } catch { entries = []; }
    entries = (Array.isArray(entries) ? entries : [])
      .map((e) => ({
        pos: e.pos || "",
        defs: Array.isArray(e.defs) ? e.defs.filter(Boolean) : [],
        examples: Array.isArray(e.examples) ? e.examples : []
      }))
      .filter((e) => e.defs.length);
    if (!entries.length) return null;
    return { phonetic: values[1] || "", entries, offline: true };
  }
}

const dbCache = new WeakMap();

export async function lookupInDictionaryDb(dbBlob, word) {
  const clean = String(word || "").trim().toLowerCase();
  if (!clean || !dbBlob) return null;
  let db = dbCache.get(dbBlob);
  if (!db) { db = new SqliteDb(dbBlob); dbCache.set(dbBlob, db); }
  return db.lookup(clean);
}

// Offline-first lookup for the UI. Returns null when that language has not
// been downloaded (or the word is not in it) so the caller can go online.
export async function lookupOfflineDictionary(word, lang) {
  try {
    const record = await getOfflineDictionary(lang);
    if (!record?.dbBlob) return null;
    return await lookupInDictionaryDb(record.dbBlob, word);
  } catch {
    return null;
  }
}
