// Add-on registry, installed state, and offline dictionary packs for the
// static browser build. No server is involved: the registry and dictionary
// packs are plain files fetched over HTTPS, installed state lives in
// localStorage, and dictionary databases live in IndexedDB.

export const REGISTRY_URL =
  'https://raw.githubusercontent.com/profile-palash/langplayer-plugins/main/registry.json';

export const ADDONS_STATE_KEY = 'langplayer_addons_v1';
export const DICTIONARY_DB_NAME = 'langplayer_addons_v1';
export const DICTIONARY_STORE_NAME = 'dictionaryPacks';

const ALLOWED_PACK_FILES = new Set(['pack.json', 'dictionary.db', 'ATTRIBUTION.md']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function asString(value) {
  return value == null ? '' : String(value);
}

function normalizeLanguage(language) {
  return asString(language).trim().toLowerCase();
}

function stripDiacritics(value) {
  return asString(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected bytes (Uint8Array or ArrayBuffer).');
}

async function blobToBytes(input) {
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return toBytes(input);
  }
  if (input && typeof input.arrayBuffer === 'function') {
    return new Uint8Array(await input.arrayBuffer());
  }
  throw new TypeError('Expected a File, Blob, Uint8Array, or ArrayBuffer.');
}

function resolveFetch(fetchImpl) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== 'function') throw new Error('fetch is not available in this environment.');
  return fn;
}

function checkResponse(response, what) {
  if (!response || typeof response !== 'object') throw new Error(`Could not load ${what}.`);
  const status = typeof response.status === 'number' ? response.status : null;
  if (response.ok === false || (status !== null && (status < 200 || status >= 300))) {
    throw new Error(`Could not load ${what}${status ? ` (HTTP ${status})` : ''}.`);
  }
  return response;
}

async function fetchJson(url, fetchImpl, what) {
  const response = checkResponse(await resolveFetch(fetchImpl)(url), what || url);
  if (typeof response.json === 'function') return response.json();
  return JSON.parse(await response.text());
}

async function fetchBytes(url, fetchImpl, onProgress) {
  const response = checkResponse(await resolveFetch(fetchImpl)(url), url);
  const totalHeader =
    response.headers && typeof response.headers.get === 'function'
      ? Number(response.headers.get('content-length'))
      : NaN;
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) {
        chunks.push(value);
        loaded += value.length;
        if (onProgress) {
          onProgress({
            loaded,
            total,
            percent: total ? Math.min(100, Math.round((loaded / total) * 100)) : null,
          });
        }
      }
    }
    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (onProgress) {
    onProgress({ loaded: bytes.length, total: total ?? bytes.length, percent: 100 });
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export function normalizeAddon(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = asString(entry.id).trim();
  if (!id) return null;
  return {
    id,
    name: asString(entry.name).trim() || id,
    help: asString(entry.help ?? entry.description ?? entry.summary).trim(),
    author: asString(entry.author).trim(),
    kind: asString(entry.kind).trim().toLowerCase() || 'plugin',
    official: Boolean(entry.official),
    latestUrl: asString(entry.latestUrl ?? entry.latest_url).trim(),
  };
}

export function normalizeRegistry(data) {
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.plugins)
      ? data.plugins
      : Array.isArray(data?.addons)
        ? data.addons
        : Array.isArray(data?.items)
          ? data.items
          : [];
  const seen = new Set();
  const plugins = [];
  for (const entry of list) {
    const plugin = normalizeAddon(entry);
    if (!plugin || seen.has(plugin.id)) continue;
    seen.add(plugin.id);
    plugins.push(plugin);
  }
  return plugins;
}

/**
 * Fetch and normalize the add-on registry.
 * Accepts fetchRegistry(), fetchRegistry(url), fetchRegistry(url, fetchImpl),
 * or fetchRegistry({ url, fetchImpl }).
 */
export async function fetchRegistry(urlOrOptions, fetchImplArg) {
  let url = REGISTRY_URL;
  let fetchImpl = fetchImplArg;
  if (typeof urlOrOptions === 'string' && urlOrOptions) {
    url = urlOrOptions;
  } else if (urlOrOptions && typeof urlOrOptions === 'object') {
    url = urlOrOptions.url || url;
    fetchImpl = urlOrOptions.fetchImpl || urlOrOptions.fetch || fetchImpl;
  } else if (typeof urlOrOptions === 'function') {
    fetchImpl = urlOrOptions;
  }
  const data = await fetchJson(url, fetchImpl, 'the add-on list');
  return normalizeRegistry(data);
}

/** Fetch a plugin's latest.json (by registry entry or by URL). */
export async function fetchAddonLatest(entryOrUrl, fetchImpl) {
  const url = typeof entryOrUrl === 'string' ? entryOrUrl : entryOrUrl?.latestUrl;
  if (!url) throw new Error('This add-on has no latest-version address.');
  return fetchJson(url, fetchImpl, 'the latest version information');
}

const SPEECH_PATTERN =
  /\b(whisper|speech|asr|transcri\w*|voice recognition|speech recognition)\b/;
const DICTIONARY_PATTERN = /\b(dictionary|dictionaries)\b/;

/**
 * Which settings group an add-on belongs to. Registry entries only carry a
 * coarse kind ("plugin" or "dictionary"), so video-source and speech
 * add-ons are told apart from their id, name, and help text. Anything that
 * is neither speech nor a dictionary is treated as a video source.
 */
export function addonGroupKey(plugin) {
  const kind = asString(plugin?.kind).trim().toLowerCase();
  if (kind === 'dictionary' || kind === 'dict') return 'dictionary';
  if (kind === 'speech' || kind === 'asr' || kind === 'transcription') return 'speech';
  if (kind === 'source' || kind === 'video-source' || kind === 'video' || kind === 'stream') {
    return 'source';
  }
  const haystack = [plugin?.id, plugin?.name, plugin?.help, plugin?.latestUrl]
    .map((part) => asString(part).toLowerCase())
    .join(' ');
  if (SPEECH_PATTERN.test(haystack)) return 'speech';
  if (DICTIONARY_PATTERN.test(haystack)) return 'dictionary';
  return 'source';
}

export function groupAddons(plugins) {
  const groups = [
    { key: 'source', label: 'Video sources', items: [] },
    { key: 'speech', label: 'Speech', items: [] },
    { key: 'dictionary', label: 'Dictionaries (offline)', items: [] },
  ];
  const byKey = new Map(groups.map((group) => [group.key, group]));
  for (const plugin of plugins || []) {
    if (!plugin) continue;
    byKey.get(addonGroupKey(plugin)).items.push(plugin);
  }
  return groups;
}

export function searchAddons(plugins, query) {
  const list = [...(plugins || [])].filter(Boolean);
  const tokens = stripDiacritics(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return list;
  const groupLabels = { source: 'video sources', speech: 'speech', dictionary: 'dictionaries offline' };
  return list.filter((plugin) => {
    const haystack = stripDiacritics(
      [plugin.id, plugin.name, plugin.help, plugin.author, plugin.kind, groupLabels[addonGroupKey(plugin)]]
        .map(asString)
        .join(' '),
    ).toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

// ---------------------------------------------------------------------------
// Installed state (localStorage, with an in-memory fallback for tests)
// ---------------------------------------------------------------------------

const memoryState = new Map();

function readStateRaw() {
  try {
    const storage = globalThis.localStorage;
    if (storage && typeof storage.getItem === 'function') {
      return storage.getItem(ADDONS_STATE_KEY);
    }
  } catch {
    // Storage can throw in some browser contexts; fall through to memory.
  }
  return memoryState.has(ADDONS_STATE_KEY) ? memoryState.get(ADDONS_STATE_KEY) : null;
}

function writeStateRaw(value) {
  try {
    const storage = globalThis.localStorage;
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(ADDONS_STATE_KEY, value);
      return;
    }
  } catch {
    // Fall through to memory.
  }
  memoryState.set(ADDONS_STATE_KEY, value);
}

/**
 * Installed add-on state as a map of id -> state. State fields are
 * version, enabled, language, installedAt, entryCount, and size.
 */
export function getInstalledAddons() {
  const raw = readStateRaw();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result = {};
    for (const [id, state] of Object.entries(parsed)) {
      if (state && typeof state === 'object') result[id] = { ...state };
    }
    return result;
  } catch {
    return {};
  }
}

export function setAddonState(id, patch) {
  const key = asString(id).trim();
  if (!key) throw new TypeError('An add-on id is required.');
  if (!patch || typeof patch !== 'object') throw new TypeError('A state patch object is required.');
  const all = getInstalledAddons();
  const next = { ...(all[key] || {}) };
  for (const [field, value] of Object.entries(patch)) {
    if (value !== undefined) next[field] = value;
  }
  if (next.enabled === undefined) next.enabled = true;
  if (!next.installedAt) next.installedAt = new Date().toISOString();
  all[key] = next;
  writeStateRaw(JSON.stringify(all));
  return { ...next };
}

export function removeAddonState(id) {
  const key = asString(id).trim();
  const all = getInstalledAddons();
  if (!key || !(key in all)) return false;
  delete all[key];
  writeStateRaw(JSON.stringify(all));
  return true;
}

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------

export async function sha256Hex(bytesInput) {
  const bytes = typeof bytesInput === 'string' ? textEncoder.encode(bytesInput) : toBytes(bytesInput);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const digest = await subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256HexPure(bytes);
}

// Compact SHA-256 for contexts without WebCrypto (for example file:// pages).
function sha256HexPure(bytes) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map((word) => word.toString(16).padStart(8, '0')).join('');
}

// ---------------------------------------------------------------------------
// ZIP reading (central directory only; stored and deflated entries)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUint64(view, offset) {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('ZIP file is too large.');
  return Number(value);
}

function parseZip64Extra(extra, entry) {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const tag = extra[offset] | (extra[offset + 1] << 8);
    const size = extra[offset + 2] | (extra[offset + 3] << 8);
    const data = extra.subarray(offset + 4, offset + 4 + size);
    if (tag === 0x0001) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      let cursor = 0;
      const take = () => {
        const value = readUint64(view, cursor);
        cursor += 8;
        return value;
      };
      if (entry.uncompressedSize === 0xffffffff) entry.uncompressedSize = take();
      if (entry.compressedSize === 0xffffffff) entry.compressedSize = take();
      if (entry.localHeaderOffset === 0xffffffff) entry.localHeaderOffset = take();
    }
    offset += 4 + size;
  }
}

/**
 * Parse a ZIP file's central directory. Returns one object per entry with
 * name, method, compressedSize, uncompressedSize (also size),
 * localHeaderOffset (also offset), crc32, and isDirectory.
 */
export function parseZipEntries(bytesInput) {
  const bytes = toBytes(bytesInput);
  if (bytes.length < 22) throw new Error('This file is not a ZIP archive.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Find the end-of-central-directory record, allowing a trailing comment.
  let eocd = -1;
  const searchStart = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLength = view.getUint16(i + 20, true);
      if (i + 22 + commentLength === bytes.length) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error('This file is not a ZIP archive.');

  let totalEntries = view.getUint16(eocd + 10, true);
  let directorySize = view.getUint32(eocd + 12, true);
  let directoryOffset = view.getUint32(eocd + 16, true);
  const diskNumber = view.getUint16(eocd + 4, true);
  const directoryDisk = view.getUint16(eocd + 6, true);
  if (diskNumber !== 0 || directoryDisk !== 0) {
    throw new Error('Multi-part ZIP archives are not supported.');
  }

  if (totalEntries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    // ZIP64: locator sits immediately before the standard end record.
    const locator = eocd - 20;
    if (locator < 0 || view.getUint32(locator, true) !== 0x07064b50) {
      throw new Error('This ZIP64 archive is missing its locator record.');
    }
    const zip64Offset = readUint64(view, locator + 8);
    if (zip64Offset + 56 > bytes.length || view.getUint32(zip64Offset, true) !== 0x06064b50) {
      throw new Error('This ZIP64 archive is damaged.');
    }
    totalEntries = readUint64(view, zip64Offset + 32);
    directorySize = readUint64(view, zip64Offset + 40);
    directoryOffset = readUint64(view, zip64Offset + 48);
  }

  if (directoryOffset + directorySize > bytes.length) {
    throw new Error('This ZIP archive is truncated.');
  }

  const entries = [];
  const names = new Set();
  let offset = directoryOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('This ZIP archive has a damaged directory.');
    }
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const entry = {
      name: '',
      method,
      compressionMethod: method,
      crc32: view.getUint32(offset + 16, true),
      compressedSize: view.getUint32(offset + 20, true),
      uncompressedSize: view.getUint32(offset + 24, true),
      size: 0,
      localHeaderOffset: view.getUint32(offset + 42, true),
      offset: 0,
      flags,
      isDirectory: false,
    };
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + 46;
    const extraStart = nameStart + nameLength;
    const nextOffset = extraStart + extraLength + commentLength;
    if (nextOffset > bytes.length) throw new Error('This ZIP archive is truncated.');
    entry.name = textDecoder.decode(bytes.subarray(nameStart, extraStart));
    parseZip64Extra(bytes.subarray(extraStart, extraStart + extraLength), entry);
    entry.size = entry.uncompressedSize;
    entry.offset = entry.localHeaderOffset;
    entry.isDirectory = entry.name.endsWith('/');
    if (names.has(entry.name)) throw new Error(`This ZIP archive contains "${entry.name}" twice.`);
    names.add(entry.name);
    entries.push(entry);
    offset = nextOffset;
  }
  return entries;
}

async function inflateRaw(compressed) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot unpack compressed dictionary packs.');
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function extractZipEntry(bytes, entry) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > bytes.length || view.getUint32(offset, true) !== 0x04034b50) {
    throw new Error(`This pack is damaged (missing "${entry.name}").`);
  }
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const nameStart = offset + 30;
  const dataStart = nameStart + nameLength + extraLength;
  const localName = textDecoder.decode(bytes.subarray(nameStart, nameStart + nameLength));
  if (localName !== entry.name) {
    throw new Error('This pack is damaged (file names do not match).');
  }
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) throw new Error('This pack is truncated.');
  const compressed = bytes.subarray(dataStart, dataEnd);

  let data;
  if (entry.method === 0) {
    data = new Uint8Array(compressed);
  } else if (entry.method === 8) {
    data = await inflateRaw(compressed);
  } else {
    throw new Error(`This pack uses an unsupported compression method (${entry.method}).`);
  }
  if (data.length !== entry.uncompressedSize) {
    throw new Error(`This pack is damaged ("${entry.name}" has the wrong size).`);
  }
  if (crc32(data) !== entry.crc32) {
    throw new Error(`This pack is damaged ("${entry.name}" failed its checksum).`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Dictionary pack storage (IndexedDB, with an in-memory fallback for tests)
// ---------------------------------------------------------------------------

const memoryPacks = new Map();
let idbPromise = null;

function hasIndexedDb() {
  return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
}

function openDictionaryDb() {
  if (!idbPromise) {
    idbPromise = new Promise((resolve, reject) => {
      const request = globalThis.indexedDB.open(DICTIONARY_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DICTIONARY_STORE_NAME)) {
          db.createObjectStore(DICTIONARY_STORE_NAME, { keyPath: 'language' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open dictionary storage.'));
    });
    // Do not cache a failed open forever.
    idbPromise.catch(() => {
      idbPromise = null;
    });
  }
  return idbPromise;
}

async function idbRequest(mode, run) {
  const db = await openDictionaryDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(DICTIONARY_STORE_NAME, mode);
    const store = transaction.objectStore(DICTIONARY_STORE_NAME);
    const request = run(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Dictionary storage failed.'));
    transaction.onerror = () => reject(transaction.error || new Error('Dictionary storage failed.'));
  });
}

async function putPackRecord(record) {
  if (!hasIndexedDb()) {
    memoryPacks.set(record.language, record);
    return;
  }
  await idbRequest('readwrite', (store) => store.put(record));
}

async function getPackRecord(language) {
  const key = normalizeLanguage(language);
  if (!key) return null;
  if (!hasIndexedDb()) return memoryPacks.get(key) || null;
  return (await idbRequest('readonly', (store) => store.get(key))) || null;
}

async function deletePackRecord(language) {
  const key = normalizeLanguage(language);
  if (!hasIndexedDb()) return memoryPacks.delete(key);
  const existing = await getPackRecord(key);
  if (!existing) return false;
  await idbRequest('readwrite', (store) => store.delete(key));
  return true;
}

async function listPackRecords() {
  if (!hasIndexedDb()) return [...memoryPacks.values()];
  return (await idbRequest('readonly', (store) => store.getAll())) || [];
}

function packMetadata(record) {
  if (!record) return null;
  const { blob, ...metadata } = record;
  return { ...metadata, size: record.size ?? blob?.size ?? null };
}

/** Metadata for every installed dictionary pack (without the database). */
export async function listDictionaryPacks() {
  const records = await listPackRecords();
  return records
    .map(packMetadata)
    .sort((a, b) => asString(a.language).localeCompare(asString(b.language)));
}

export async function hasOfflineDictionary(language) {
  return Boolean(await getPackRecord(language));
}

export async function removeDictionaryPack(language) {
  const key = normalizeLanguage(language);
  if (!key) return false;
  const record = await getPackRecord(key);
  const removed = await deletePackRecord(key);
  invalidateReader(key);
  if (record?.stateId) {
    const state = getInstalledAddons()[record.stateId];
    if (state && normalizeLanguage(state.language) === key) removeAddonState(record.stateId);
  } else if (removed) {
    for (const [id, state] of Object.entries(getInstalledAddons())) {
      if (normalizeLanguage(state.language) === key) removeAddonState(id);
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Installing a dictionary pack
// ---------------------------------------------------------------------------

/**
 * Install an offline dictionary pack from a download or a local file.
 *
 * installDictionaryPack({ entry, latest, file, fetchImpl, onProgress })
 * - entry: registry entry for the pack (id, kind, latestUrl).
 * - latest: parsed latest.json ({ version, downloadUrl, sha256, language });
 *   fetched from entry.latestUrl when downloading and not supplied.
 * - file: a .lpdpack File/Blob (or bytes) chosen by the user; when given,
 *   nothing is downloaded. If latest.sha256 is supplied it is still checked
 *   against the file bytes.
 * - onProgress({ loaded, total, percent }) during download.
 *
 * A pack may contain only pack.json, dictionary.db, and ATTRIBUTION.md.
 * Anything else (in particular executable code) is rejected.
 */
export async function installDictionaryPack(options = {}) {
  if (
    options instanceof Uint8Array ||
    options instanceof ArrayBuffer ||
    ArrayBuffer.isView(options) ||
    (options && typeof options.arrayBuffer === 'function')
  ) {
    options = { file: options };
  }
  const entry = options.entry || options.plugin || null;
  let latest = options.latest || null;
  const file = options.file || null;
  const fetchImpl = options.fetchImpl || options.fetch;
  const onProgress = options.onProgress;

  let bytes;
  if (file) {
    bytes = await blobToBytes(file);
    if (onProgress) onProgress({ loaded: bytes.length, total: bytes.length, percent: 100 });
  } else {
    if (!latest && entry?.latestUrl) latest = await fetchAddonLatest(entry, fetchImpl);
    const downloadUrl =
      options.downloadUrl || latest?.downloadUrl || latest?.download_url || latest?.url || entry?.downloadUrl;
    if (!downloadUrl) {
      throw new Error('No dictionary pack file or download address was provided.');
    }
    bytes = await fetchBytes(downloadUrl, fetchImpl, onProgress);
  }

  const expectedSha = asString(options.sha256 || latest?.sha256 || latest?.checksum)
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
  if (expectedSha) {
    const actualSha = await sha256Hex(bytes);
    if (actualSha !== expectedSha) {
      throw new Error('This dictionary pack failed its SHA-256 check and was not installed.');
    }
  }

  const zipEntries = parseZipEntries(bytes);
  for (const zipEntry of zipEntries) {
    if (!ALLOWED_PACK_FILES.has(zipEntry.name)) {
      throw new Error(
        `This dictionary pack contains an unexpected file ("${zipEntry.name}") and was not installed.`,
      );
    }
  }
  const byName = new Map(zipEntries.map((zipEntry) => [zipEntry.name, zipEntry]));
  if (!byName.has('pack.json') || !byName.has('dictionary.db')) {
    throw new Error('This file is not a dictionary pack (pack.json or dictionary.db is missing).');
  }

  const packBytes = await extractZipEntry(bytes, byName.get('pack.json'));
  let pack;
  try {
    pack = JSON.parse(textDecoder.decode(packBytes));
  } catch {
    throw new Error('This dictionary pack has an unreadable pack.json.');
  }
  if (!pack || typeof pack !== 'object') throw new Error('This dictionary pack has an invalid pack.json.');
  const apiVersion = pack.apiVersion ?? pack.api_version;
  if (!(apiVersion === 1 || apiVersion === '1' || apiVersion === '1.0')) {
    throw new Error('This dictionary pack needs a newer version of LangPlayer.');
  }
  const packId = asString(pack.id).trim();
  const language = normalizeLanguage(pack.language ?? pack.lang);
  if (!packId || !language) {
    throw new Error('This dictionary pack does not say which language it is for.');
  }

  const expectedLanguage = normalizeLanguage(
    options.language ||
      latest?.language ||
      entry?.language ||
      (entry && asString(entry.kind).toLowerCase() === 'dictionary' &&
      /^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(asString(entry.id).trim())
        ? entry.id
        : ''),
  );
  if (expectedLanguage && expectedLanguage !== language) {
    throw new Error(
      `This pack is for "${language}", not the selected language "${expectedLanguage}".`,
    );
  }

  const expectedIds = [latest?.id, entry?.id].map((id) => asString(id).trim()).filter(Boolean);
  if (
    expectedIds.length &&
    !expectedIds.includes(packId) &&
    packId !== `langplayer.dictionary.${language}` &&
    !packId.endsWith(`.${language}`)
  ) {
    throw new Error('This dictionary pack does not match the selected add-on.');
  }

  const dbBytes = await extractZipEntry(bytes, byName.get('dictionary.db'));
  const blob = new Blob([dbBytes], { type: 'application/vnd.sqlite3' });
  // Reject a pack whose database header is not readable before storing it.
  await readSqliteHeader(blob);

  const attribution = byName.has('ATTRIBUTION.md')
    ? textDecoder.decode(await extractZipEntry(bytes, byName.get('ATTRIBUTION.md')))
    : '';

  const version = asString(latest?.version ?? pack.version ?? entry?.version).trim() || null;
  const rawEntryCount = pack.entryCount ?? pack.entries ?? latest?.entryCount ?? latest?.entries;
  const entryCount =
    (typeof rawEntryCount === 'number' || typeof rawEntryCount === 'string') &&
    Number.isFinite(Number(rawEntryCount))
      ? Number(rawEntryCount)
      : null;
  const installedAt = new Date().toISOString();
  const stateId = asString(entry?.id).trim() || asString(latest?.id).trim() || packId;

  const record = {
    language,
    id: packId,
    stateId,
    name: asString(pack.name || latest?.name || entry?.name).trim() || null,
    version,
    entryCount,
    size: blob.size,
    packSize: bytes.length,
    installedAt,
    pack,
    attribution,
    blob,
  };
  await putPackRecord(record);
  invalidateReader(language);

  const previous = getInstalledAddons()[stateId];
  const state = setAddonState(stateId, {
    version,
    enabled: previous?.enabled ?? true,
    language,
    installedAt,
    entryCount,
    size: blob.size,
  });

  return { ...packMetadata(record), enabled: state.enabled };
}

// ---------------------------------------------------------------------------
// Read-only SQLite lookup over a Blob (page reads only, never the whole DB)
// ---------------------------------------------------------------------------

/**
 * Compare two strings the way SQLite's BINARY collation does for UTF-8
 * text: byte by byte over the UTF-8 encoding.
 */
export function compareSqliteText(a, b) {
  return compareEncodedText(asString(a), asString(b), 1);
}

function encodeForComparison(value, encoding) {
  if (encoding === 2 || encoding === 3) {
    // UTF-16LE / UTF-16BE byte order, as stored.
    const bytes = new Uint8Array(value.length * 2);
    for (let i = 0; i < value.length; i++) {
      const unit = value.charCodeAt(i);
      if (encoding === 2) {
        bytes[i * 2] = unit & 0xff;
        bytes[i * 2 + 1] = unit >> 8;
      } else {
        bytes[i * 2] = unit >> 8;
        bytes[i * 2 + 1] = unit & 0xff;
      }
    }
    return bytes;
  }
  return textEncoder.encode(value);
}

function compareEncodedText(a, b, encoding) {
  const left = encodeForComparison(a, encoding);
  const right = encodeForComparison(b, encoding);
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

function readVarint(bytes, offset) {
  let value = 0n;
  for (let i = 0; i < 9; i++) {
    if (offset + i >= bytes.length) throw new Error('This dictionary database is damaged.');
    const byte = bytes[offset + i];
    if (i === 8) {
      value = (value << 8n) | BigInt(byte);
      return { value: bigintToNumber(value), next: offset + 9 };
    }
    value = (value << 7n) | BigInt(byte & 0x7f);
    if (!(byte & 0x80)) return { value: bigintToNumber(value), next: offset + i + 1 };
  }
  throw new Error('This dictionary database is damaged.');
}

function bigintToNumber(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : value;
}

function serialTypeLength(serialType) {
  switch (serialType) {
    case 0: return 0;
    case 1: return 1;
    case 2: return 2;
    case 3: return 3;
    case 4: return 4;
    case 5: return 6;
    case 6: return 8;
    case 7: return 8;
    case 8: return 0;
    case 9: return 0;
    case 10:
    case 11:
      throw new Error('This dictionary database uses a reserved value type.');
    default:
      return serialType % 2 === 0 ? (serialType - 12) / 2 : (serialType - 13) / 2;
  }
}

function decodeSerialValue(bytes, offset, serialType, encoding) {
  const length = serialTypeLength(serialType);
  const slice = bytes.subarray(offset, offset + length);
  if (slice.length < length) throw new Error('This dictionary database is damaged.');
  if (serialType === 0) return null;
  if (serialType === 8) return 0;
  if (serialType === 9) return 1;
  if (serialType >= 1 && serialType <= 6) {
    let value = 0n;
    for (const byte of slice) value = (value << 8n) | BigInt(byte);
    const bits = BigInt(length * 8);
    if (slice[0] & 0x80) value -= 1n << bits;
    return bigintToNumber(value);
  }
  if (serialType === 7) {
    return new DataView(slice.buffer, slice.byteOffset, 8).getFloat64(0, false);
  }
  if (serialType % 2 === 0) return new Uint8Array(slice);
  const label = encoding === 2 ? 'utf-16le' : encoding === 3 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(label).decode(slice);
}

/** Parse one SQLite record payload into an array of column values. */
export function parseSqliteRecord(payload, encoding = 1) {
  const bytes = toBytes(payload);
  const header = readVarint(bytes, 0);
  const headerLength = Number(header.value);
  if (headerLength < header.next || headerLength > bytes.length) {
    throw new Error('This dictionary database is damaged.');
  }
  const serialTypes = [];
  let cursor = header.next;
  while (cursor < headerLength) {
    const item = readVarint(bytes, cursor);
    serialTypes.push(Number(item.value));
    cursor = item.next;
  }
  const values = [];
  let offset = headerLength;
  for (const serialType of serialTypes) {
    values.push(decodeSerialValue(bytes, offset, serialType, encoding));
    offset += serialTypeLength(serialType);
  }
  return values;
}

// First column of a record, when it fits in the locally stored payload.
// Lets binary search compare keys without reading overflow pages.
function parseRecordFirstColumn(localPayload, encoding) {
  try {
    const header = readVarint(localPayload, 0);
    const headerLength = Number(header.value);
    if (headerLength > localPayload.length) return { complete: false, value: undefined };
    const first = readVarint(localPayload, header.next);
    const serialType = Number(first.value);
    const length = serialTypeLength(serialType);
    if (headerLength + length > localPayload.length) return { complete: false, value: undefined };
    return { complete: true, value: decodeSerialValue(localPayload, headerLength, serialType, encoding) };
  } catch {
    return { complete: false, value: undefined };
  }
}

async function readSqliteHeader(blob) {
  if (!blob || typeof blob.slice !== 'function' || typeof blob.size !== 'number') {
    throw new TypeError('A dictionary database Blob is required.');
  }
  if (blob.size < 100) throw new Error('This dictionary database is too small to be valid.');
  const header = new Uint8Array(await blob.slice(0, 100).arrayBuffer());
  const magic = 'SQLite format 3\0';
  for (let i = 0; i < magic.length; i++) {
    if (header[i] !== magic.charCodeAt(i)) {
      throw new Error('This dictionary pack does not contain a valid dictionary database.');
    }
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  let pageSize = view.getUint16(16, false);
  if (pageSize === 1) pageSize = 65536;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    throw new Error('This dictionary database has an invalid page size.');
  }
  const reserved = header[20];
  if (reserved >= pageSize) throw new Error('This dictionary database is damaged.');
  const encoding = view.getUint32(56, false) || 1;
  if (![1, 2, 3].includes(encoding)) throw new Error('This dictionary database has an unknown text encoding.');
  return { pageSize, reserved, encoding, usableSize: pageSize - reserved };
}

const PAGE_CACHE_LIMIT = 48;

class SqliteDictionaryReader {
  constructor(blob) {
    this.blob = blob;
    this.pages = new Map();
    this.header = null;
    this.schema = null;
    this.initPromise = null;
  }

  async init() {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.header = await readSqliteHeader(this.blob);
        this.schema = await this.readSchema();
        return this;
      })();
      this.initPromise.catch(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  async readPage(pageNumber) {
    const cached = this.pages.get(pageNumber);
    if (cached) {
      this.pages.delete(pageNumber);
      this.pages.set(pageNumber, cached);
      return cached;
    }
    const { pageSize } = this.header;
    const start = (pageNumber - 1) * pageSize;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || start >= this.blob.size) {
      throw new Error('This dictionary database is damaged (bad page reference).');
    }
    const bytes = new Uint8Array(
      await this.blob.slice(start, Math.min(start + pageSize, this.blob.size)).arrayBuffer(),
    );
    if (bytes.length < pageSize) {
      const padded = new Uint8Array(pageSize);
      padded.set(bytes);
      this.cachePage(pageNumber, padded);
      return padded;
    }
    this.cachePage(pageNumber, bytes);
    return bytes;
  }

  cachePage(pageNumber, bytes) {
    this.pages.set(pageNumber, bytes);
    while (this.pages.size > PAGE_CACHE_LIMIT) {
      this.pages.delete(this.pages.keys().next().value);
    }
  }

  pageLayout(pageNumber, page) {
    const base = pageNumber === 1 ? 100 : 0;
    const type = page[base];
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const cellCount = view.getUint16(base + 3, false);
    const interior = type === 0x02 || type === 0x05;
    const headerSize = interior ? 12 : 8;
    return {
      base,
      type,
      interior,
      cellCount,
      rightmost: interior ? view.getUint32(base + 8, false) : null,
      cellPointerOffset: base + headerSize,
      view,
    };
  }

  cellOffset(layout, page, index) {
    return layout.view.getUint16(layout.cellPointerOffset + index * 2, false);
  }

  // How much of a payload is stored on the b-tree page itself.
  localPayloadLength(payloadLength, isIndex) {
    const usable = this.header.usableSize;
    const threshold = isIndex ? Math.floor(((usable - 12) * 64) / 255) - 23 : usable - 35;
    if (payloadLength <= threshold) return payloadLength;
    const minimum = Math.floor(((usable - 12) * 32) / 255) - 23;
    const candidate = minimum + ((payloadLength - minimum) % (usable - 4));
    return candidate <= threshold ? candidate : minimum;
  }

  splitPayload(page, offset, payloadLength, isIndex) {
    const localLength = this.localPayloadLength(payloadLength, isIndex);
    if (offset + localLength > page.length) throw new Error('This dictionary database is damaged.');
    const local = page.subarray(offset, offset + localLength);
    let overflowPage = null;
    if (localLength < payloadLength) {
      if (offset + localLength + 4 > page.length) throw new Error('This dictionary database is damaged.');
      const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
      overflowPage = view.getUint32(offset + localLength, false);
    }
    return { local, overflowPage, payloadLength };
  }

  async assemblePayload(split) {
    if (!split.overflowPage) return new Uint8Array(split.local);
    const usable = this.header.usableSize;
    const payload = new Uint8Array(split.payloadLength);
    payload.set(split.local);
    let written = split.local.length;
    let pageNumber = split.overflowPage;
    const visited = new Set();
    while (written < split.payloadLength) {
      if (!pageNumber || visited.has(pageNumber)) {
        throw new Error('This dictionary database is damaged (bad overflow page).');
      }
      visited.add(pageNumber);
      const page = await this.readPage(pageNumber);
      const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
      const nextPage = view.getUint32(0, false);
      const take = Math.min(usable - 4, split.payloadLength - written);
      payload.set(page.subarray(4, 4 + take), written);
      written += take;
      pageNumber = nextPage;
    }
    return payload;
  }

  // Parse an index-b-tree cell (also used for WITHOUT ROWID tables).
  parseIndexCell(layout, page, index) {
    let offset = this.cellOffset(layout, page, index);
    let child = null;
    if (layout.interior) {
      child = layout.view.getUint32(offset, false);
      offset += 4;
    }
    const length = readVarint(page, offset);
    const split = this.splitPayload(page, length.next, Number(length.value), true);
    return { child, split };
  }

  async indexCellKey(cell) {
    const first = parseRecordFirstColumn(cell.split.local, this.header.encoding);
    if (first.complete) return first.value;
    const record = parseSqliteRecord(await this.assemblePayload(cell.split), this.header.encoding);
    return record[0];
  }

  async indexCellRecord(cell) {
    return parseSqliteRecord(await this.assemblePayload(cell.split), this.header.encoding);
  }

  parseTableLeafCell(layout, page, index) {
    let offset = this.cellOffset(layout, page, index);
    const length = readVarint(page, offset);
    const rowid = readVarint(page, length.next);
    const split = this.splitPayload(page, rowid.next, Number(length.value), false);
    return { rowid: rowid.value, split };
  }

  parseTableInteriorCell(layout, page, index) {
    const offset = this.cellOffset(layout, page, index);
    const child = layout.view.getUint32(offset, false);
    const rowid = readVarint(page, offset + 4);
    return { child, rowid: rowid.value };
  }

  async readSchema() {
    const rows = [];
    const visited = new Set();
    const walk = async (pageNumber) => {
      if (!pageNumber || visited.has(pageNumber)) return;
      visited.add(pageNumber);
      const page = await this.readPage(pageNumber);
      const layout = this.pageLayout(pageNumber, page);
      if (layout.type === 0x05) {
        for (let i = 0; i < layout.cellCount; i++) {
          await walk(this.parseTableInteriorCell(layout, page, i).child);
        }
        await walk(layout.rightmost);
      } else if (layout.type === 0x0d) {
        for (let i = 0; i < layout.cellCount; i++) {
          const cell = this.parseTableLeafCell(layout, page, i);
          const record = parseSqliteRecord(
            await this.assemblePayload(cell.split),
            this.header.encoding,
          );
          rows.push({
            type: asString(record[0]),
            name: asString(record[1]),
            tblName: asString(record[2]),
            rootPage: Number(record[3]),
            sql: record[4] == null ? null : asString(record[4]),
          });
        }
      } else {
        throw new Error('This dictionary database is damaged (bad schema page).');
      }
    };
    await walk(1);

    const table = rows.find((row) => row.type === 'table' && row.name === 'entries');
    if (!table || !table.rootPage) {
      throw new Error('This dictionary database has no entries table.');
    }
    const withoutRowid = /without\s+rowid/i.test(table.sql || '');
    const indexes = rows.filter(
      (row) => row.type === 'index' && row.tblName === 'entries' && row.rootPage,
    );
    // The automatic primary-key index has no SQL text; prefer it, then an
    // index whose definition mentions the word column.
    const index =
      indexes.find((row) => !row.sql) ||
      indexes.find((row) => /\(\s*"?word"?\b/i.test(row.sql || '')) ||
      indexes[0] ||
      null;
    return { tableRoot: table.rootPage, indexRoot: index?.rootPage || null, withoutRowid };
  }

  // Binary search an index b-tree by its first column. Returns the full
  // record, or null.
  async searchIndex(rootPage, word) {
    let pageNumber = rootPage;
    const visited = new Set();
    for (;;) {
      if (!pageNumber || visited.has(pageNumber)) {
        throw new Error('This dictionary database is damaged (bad index page).');
      }
      visited.add(pageNumber);
      const page = await this.readPage(pageNumber);
      const layout = this.pageLayout(pageNumber, page);
      if (layout.type !== 0x02 && layout.type !== 0x0a) {
        throw new Error('This dictionary database is damaged (bad index page).');
      }
      let low = 0;
      let high = layout.cellCount - 1;
      let childToVisit = layout.interior ? layout.rightmost : null;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const cell = this.parseIndexCell(layout, page, mid);
        const key = await this.indexCellKey(cell);
        const comparison = compareEncodedText(asString(key), word, this.header.encoding);
        if (comparison === 0) return this.indexCellRecord(cell);
        if (comparison > 0) {
          // Key is greater than the word: in an interior page the word, if
          // present, lives in this cell's child subtree.
          if (layout.interior) childToVisit = cell.child;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
      if (!layout.interior) return null;
      pageNumber = childToVisit;
    }
  }

  // Binary search a rowid table b-tree. Returns the full record, or null.
  async searchTableByRowid(rootPage, targetRowid) {
    const target = typeof targetRowid === 'bigint' ? targetRowid : BigInt(Math.trunc(Number(targetRowid)));
    let pageNumber = rootPage;
    const visited = new Set();
    for (;;) {
      if (!pageNumber || visited.has(pageNumber)) {
        throw new Error('This dictionary database is damaged (bad table page).');
      }
      visited.add(pageNumber);
      const page = await this.readPage(pageNumber);
      const layout = this.pageLayout(pageNumber, page);
      if (layout.type === 0x05) {
        // Interior keys are the largest rowid in each child subtree.
        let low = 0;
        let high = layout.cellCount - 1;
        let childToVisit = layout.rightmost;
        while (low <= high) {
          const mid = (low + high) >> 1;
          const cell = this.parseTableInteriorCell(layout, page, mid);
          const key = typeof cell.rowid === 'bigint' ? cell.rowid : BigInt(cell.rowid);
          if (key >= target) {
            childToVisit = cell.child;
            high = mid - 1;
          } else {
            low = mid + 1;
          }
        }
        pageNumber = childToVisit;
      } else if (layout.type === 0x0d) {
        let low = 0;
        let high = layout.cellCount - 1;
        while (low <= high) {
          const mid = (low + high) >> 1;
          const cell = this.parseTableLeafCell(layout, page, mid);
          const key = typeof cell.rowid === 'bigint' ? cell.rowid : BigInt(cell.rowid);
          if (key === target) {
            return parseSqliteRecord(await this.assemblePayload(cell.split), this.header.encoding);
          }
          if (key < target) low = mid + 1;
          else high = mid - 1;
        }
        return null;
      } else {
        throw new Error('This dictionary database is damaged (bad table page).');
      }
    }
  }

  // Last resort when there is no usable index: walk leaf pages in order.
  // Still one page at a time, never the whole database in memory.
  async scanTableByWord(rootPage, word) {
    const visited = new Set();
    const walk = async (pageNumber) => {
      if (!pageNumber || visited.has(pageNumber)) return null;
      visited.add(pageNumber);
      const page = await this.readPage(pageNumber);
      const layout = this.pageLayout(pageNumber, page);
      if (layout.type === 0x05) {
        for (let i = 0; i < layout.cellCount; i++) {
          const found = await walk(this.parseTableInteriorCell(layout, page, i).child);
          if (found) return found;
        }
        return walk(layout.rightmost);
      }
      if (layout.type === 0x0d) {
        for (let i = 0; i < layout.cellCount; i++) {
          const cell = this.parseTableLeafCell(layout, page, i);
          const first = parseRecordFirstColumn(cell.split.local, this.header.encoding);
          const key = first.complete
            ? first.value
            : parseSqliteRecord(await this.assemblePayload(cell.split), this.header.encoding)[0];
          if (compareEncodedText(asString(key), word, this.header.encoding) === 0) {
            return parseSqliteRecord(await this.assemblePayload(cell.split), this.header.encoding);
          }
        }
      }
      return null;
    };
    return walk(rootPage);
  }

  /** Exact-word lookup. Returns [word, phonetic, entries_json] or null. */
  async lookupExact(word) {
    await this.init();
    const { tableRoot, indexRoot, withoutRowid } = this.schema;
    if (withoutRowid) {
      const record = await this.searchIndex(tableRoot, word);
      return record ? record.slice(0, 3) : null;
    }
    if (indexRoot) {
      const indexRecord = await this.searchIndex(indexRoot, word);
      if (!indexRecord) return null;
      // A covering index may already carry the row; the usual automatic
      // index carries [word, rowid] and needs one table lookup.
      if (indexRecord.length >= 3 && typeof indexRecord[1] === 'string') {
        return indexRecord.slice(0, 3);
      }
      const rowid = indexRecord[indexRecord.length - 1];
      if (typeof rowid !== 'number' && typeof rowid !== 'bigint') return null;
      const record = await this.searchTableByRowid(tableRoot, rowid);
      if (!record) return null;
      if (compareEncodedText(asString(record[0]), word, this.header.encoding) !== 0) return null;
      return record.slice(0, 3);
    }
    const record = await this.scanTableByWord(tableRoot, word);
    return record ? record.slice(0, 3) : null;
  }
}

// Reader cache so repeated lookups reuse the schema and recently read pages.
const readersByLanguage = new Map();
const readersByBlob = new WeakMap();

function invalidateReader(language) {
  readersByLanguage.delete(normalizeLanguage(language));
}

function readerForRecord(record) {
  const key = normalizeLanguage(record.language);
  const identity = [record.version, record.installedAt, record.size].join('|');
  const cached = readersByLanguage.get(key);
  if (cached && cached.identity === identity) return cached.reader;
  const reader = new SqliteDictionaryReader(record.blob);
  readersByLanguage.set(key, { identity, reader });
  return reader;
}

function readerForBlob(blob) {
  if (blob && (typeof blob === 'object' || typeof blob === 'function')) {
    let reader = readersByBlob.get(blob);
    if (!reader) {
      reader = new SqliteDictionaryReader(blob);
      readersByBlob.set(blob, reader);
    }
    return reader;
  }
  return new SqliteDictionaryReader(blob);
}

function normalizeDictionaryEntries(parsed, rawText) {
  let list = null;
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && Array.isArray(parsed.entries)) list = parsed.entries;
  else if (parsed && typeof parsed === 'object') list = [parsed];
  if (!list) {
    const text = asString(rawText).trim();
    return text ? [{ pos: '', defs: [text], examples: [] }] : [];
  }
  const toTextList = (value) => {
    if (Array.isArray(value)) return value.map(asString).filter(Boolean);
    if (value == null || value === '') return [];
    return [asString(value)];
  };
  return list
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      pos: asString(item.pos ?? item.partOfSpeech ?? item.type ?? item.category),
      defs: toTextList(item.defs ?? item.definitions ?? item.definition ?? item.meanings ?? item.gloss),
      examples: toTextList(item.examples ?? item.example ?? item.exampleSentences),
    }))
    .filter((item) => item.pos || item.defs.length || item.examples.length);
}

function formatDictionaryRow(row) {
  if (!row) return null;
  const rawEntries = row[2];
  let parsed = null;
  if (typeof rawEntries === 'string' && rawEntries.trim()) {
    try {
      parsed = JSON.parse(rawEntries);
    } catch {
      parsed = null;
    }
  } else if (rawEntries && typeof rawEntries === 'object' && !(rawEntries instanceof Uint8Array)) {
    parsed = rawEntries;
  }
  const phonetic =
    asString(row[1]).trim() ||
    (parsed && !Array.isArray(parsed) ? asString(parsed.phonetic).trim() : '');
  const entries = normalizeDictionaryEntries(
    parsed,
    typeof rawEntries === 'string' ? rawEntries : '',
  );
  if (!entries.length && !phonetic) return null;
  return { phonetic, entries, source: 'offline' };
}

async function lookupWithReader(reader, word) {
  const cleaned = asString(word).trim();
  if (!cleaned) return null;
  const variants = [cleaned];
  const lower = cleaned.toLowerCase();
  if (lower !== cleaned) variants.push(lower);
  for (const variant of variants) {
    const row = await reader.lookupExact(variant);
    if (row) return formatDictionaryRow(row);
  }
  return null;
}

/**
 * Look a word up in an installed offline dictionary pack.
 * Returns { phonetic, entries: [{ pos, defs, examples }], source: 'offline' }
 * or null when the pack or the word is not there. Tries the word as given,
 * then lowercased.
 */
export async function lookupOfflineDictionary(word, language) {
  const record = await getPackRecord(language);
  if (!record?.blob) return null;
  return lookupWithReader(readerForRecord(record), word);
}

/**
 * The same lookup against a dictionary.db Blob directly. Useful for tests
 * and previews; reads only the pages on the search path.
 */
export async function lookupDictionaryDbBlob(blob, word) {
  return lookupWithReader(readerForBlob(blob), word);
}
