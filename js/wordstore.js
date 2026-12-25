// js/wordstore.js — Client-side IndexedDB word library mirroring desktop WordStore

const DB_NAME = "langplayer_words_v1";
const DB_VERSION = 1;
const STORE_NAME = "words";
const FALLBACK_STORAGE_KEY = "langplayer_words_fallback_v1";
export const ANSWER_LOG_STORAGE_KEY = "langplayer_answer_log_v1";
export const ANSWER_LOG_CAP = 5000;
const UNIT_SEP = "\x1f";

// In-memory answer log, used only where localStorage is unavailable
// (e.g. Node tests, or storage being blocked / full).
let memoryAnswerLog = null;

let dbPromise = null;
let useFallback = false;
let fallbackMap = null;

function nowIso() {
  return new Date().toISOString();
}

function normalizeWord(word) {
  return String(word || "").trim().toLowerCase();
}

function normalizeCues(cues) {
  const arr = Array.isArray(cues) ? cues : [];
  const out = [];
  for (let i = 0; i < 5; i++) {
    out.push(arr[i] == null ? "" : String(arr[i]));
  }
  return out;
}

// Deterministic fallback hash only used when crypto.subtle is unavailable (e.g. non-secure contexts).
function fallbackHashHex(str) {
  // Four independent 32-bit FNV-1a-like lanes to produce a 32-char hex digest.
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b];
  const out = [];
  for (let s = 0; s < seeds.length; s++) {
    let h = seeds[s] >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out.push(h.toString(16).padStart(8, "0"));
  }
  return out.join("");
}

async function computeContextId(normWord, cues) {
  const five = normalizeCues(cues);
  const raw = `${normWord}${UNIT_SEP}${five.join(UNIT_SEP)}`;
  if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function") {
    try {
      const bytes = new TextEncoder().encode(raw);
      const buf = await crypto.subtle.digest("SHA-256", bytes);
      const view = new Uint8Array(buf);
      let hex = "";
      for (let i = 0; i < view.length; i++) {
        hex += view[i].toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      // Fall through to deterministic JS hash
    }
  }
  return fallbackHashHex(raw);
}

function loadFallbackMap() {
  if (fallbackMap) return fallbackMap;
  fallbackMap = new Map();
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(FALLBACK_STORAGE_KEY);
      if (raw) {
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && item.id) fallbackMap.set(item.id, item);
          }
        }
      }
    }
  } catch {
    // Keep empty in-memory map
  }
  return fallbackMap;
}

function persistFallbackMap() {
  const map = loadFallbackMap();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(Array.from(map.values())));
    }
  } catch {
    // Ignore storage quota errors in fallback mode
  }
}

function openDb() {
  if (useFallback) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  if (typeof indexedDB === "undefined" || !indexedDB) {
    useFallback = true;
    return Promise.resolve(null);
  }

  dbPromise = new Promise((resolve) => {
    let settled = false;
    const failToFallback = () => {
      if (!settled) {
        settled = true;
        useFallback = true;
        resolve(null);
      }
    };

    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
          store.createIndex("normWord", "normWord", { unique: false });
          store.createIndex("status", "status", { unique: false });
          store.createIndex("updatedAt", "updatedAt", { unique: false });
        }
      };
      req.onsuccess = () => {
        if (!settled) {
          settled = true;
          resolve(req.result);
        }
      };
      req.onerror = failToFallback;
      req.onblocked = failToFallback;
    } catch {
      failToFallback();
    }
  });

  return dbPromise;
}

function idbReq(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function mergeRecord(existing, incoming, id, timestamp) {
  const pickStr = (next, prev) => {
    if (typeof next === "string" && next.trim() !== "") return next;
    return typeof prev === "string" ? prev : "";
  };

  const wordShown = pickStr(incoming.word, existing?.word).trim();
  const normWord = normalizeWord(wordShown || existing?.normWord || incoming.normWord);
  const cues = normalizeCues(Array.isArray(incoming.cues) ? incoming.cues : existing?.cues);
  const cueStartMs =
    typeof incoming.cueStartMs === "number" && Number.isFinite(incoming.cueStartMs)
      ? incoming.cueStartMs
      : typeof existing?.cueStartMs === "number"
        ? existing.cueStartMs
        : 0;

  return {
    id,
    word: wordShown,
    normWord,
    studyLang: pickStr(incoming.studyLang, existing?.studyLang),
    nativeLang: pickStr(incoming.nativeLang, existing?.nativeLang),
    cues,
    dictDef: pickStr(incoming.dictDef, existing?.dictDef),
    phonetic: pickStr(incoming.phonetic, existing?.phonetic),
    audioUrl: pickStr(incoming.audioUrl, existing?.audioUrl),
    contextDef: pickStr(incoming.contextDef, existing?.contextDef),
    translation: pickStr(incoming.translation, existing?.translation),
    sourceName: pickStr(incoming.sourceName, existing?.sourceName),
    cueStartMs,
    createdAt: existing?.createdAt || incoming.createdAt || timestamp,
    updatedAt: timestamp,
    correctCount: existing ? Number(existing.correctCount) || 0 : Number(incoming.correctCount) || 0,
    wrongCount: existing ? Number(existing.wrongCount) || 0 : Number(incoming.wrongCount) || 0,
    consecutiveCorrect: existing
      ? Number(existing.consecutiveCorrect) || 0
      : Number(incoming.consecutiveCorrect) || 0,
    status: existing?.status || incoming.status || "new"
  };
}

function sortNewestFirst(words) {
  return words.sort((a, b) => {
    const ta = a.updatedAt || a.createdAt || "";
    const tb = b.updatedAt || b.createdAt || "";
    if (tb > ta) return 1;
    if (tb < ta) return -1;
    return 0;
  });
}

export function computeNextWordState(word, isCorrect) {
  let correctCount = Math.max(0, Number(word?.correctCount) || 0);
  let wrongCount = Math.max(0, Number(word?.wrongCount) || 0);
  let consecutiveCorrect = Math.max(0, Number(word?.consecutiveCorrect) || 0);
  let status = word?.status || "new";

  if (isCorrect) {
    correctCount += 1;
    consecutiveCorrect += 1;
    if (status === "new") status = "learning";
    if (consecutiveCorrect >= 3) status = "mastered";
  } else {
    wrongCount += 1;
    consecutiveCorrect = 0;
    if (status === "mastered") status = "learning";
  }

  return { correctCount, wrongCount, consecutiveCorrect, status };
}

/**
 * Normalise an answer log to [{ at: ISO string, correct: boolean }],
 * oldest first, capped at the most recent ANSWER_LOG_CAP entries.
 * Accepts `at` as an ISO string or epoch milliseconds so logs written
 * by other builds still import cleanly.
 */
export function normalizeAnswerLog(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rawAt = entry.at;
    const ts =
      typeof rawAt === "number" ? rawAt : new Date(rawAt || 0).getTime();
    if (!Number.isFinite(ts) || ts <= 0) continue;
    out.push({ at: new Date(ts).toISOString(), correct: Boolean(entry.correct) });
  }
  out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return out.slice(-ANSWER_LOG_CAP);
}

/** Pure helper: append one answer to a log, returning the capped log. */
export function appendAnswerLog(entries, correct, at = nowIso()) {
  return normalizeAnswerLog([
    ...(Array.isArray(entries) ? entries : []),
    { at, correct: Boolean(correct) },
  ]);
}

/** Merge two logs (import), de-duplicating identical entries. */
export function mergeAnswerLogs(existing, incoming) {
  const seen = new Set();
  const merged = [];
  for (const entry of normalizeAnswerLog([
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : []),
  ])) {
    const key = `${entry.at}|${entry.correct ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged.slice(-ANSWER_LOG_CAP);
}

function persistAnswerLog(log) {
  const normalized = normalizeAnswerLog(log);
  memoryAnswerLog = normalized;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(ANSWER_LOG_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    // Keep the in-memory copy if storage is blocked or full.
  }
  return normalized;
}

/**
 * Answer history for Stats: [{ at: ISO string, correct: boolean }],
 * oldest first. Recording started when this log was introduced, so
 * answers from before then are not present.
 */
export function getAnswerLog() {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(ANSWER_LOG_STORAGE_KEY);
      if (raw) {
        const log = normalizeAnswerLog(JSON.parse(raw));
        memoryAnswerLog = log;
        return log.map((entry) => ({ ...entry }));
      }
      // Key absent: fall through to the in-memory copy (which is empty
      // unless a previous persist failed to reach storage).
    }
  } catch {
    // Corrupt / blocked storage: use the in-memory copy below.
  }
  return (memoryAnswerLog || []).map((entry) => ({ ...entry }));
}

function recordAnswerLogEntry(correct) {
  persistAnswerLog(appendAnswerLog(getAnswerLog(), correct));
}

export async function getWord(id) {
  if (!id) return null;
  const db = await openDb();
  if (!db) {
    const item = loadFallbackMap().get(id);
    return item ? { ...item, cues: normalizeCues(item.cues) } : null;
  }
  const tx = db.transaction(STORE_NAME, "readonly");
  const item = await idbReq(tx.objectStore(STORE_NAME).get(id));
  return item ? { ...item, cues: normalizeCues(item.cues) } : null;
}

export async function getAllWords() {
  const db = await openDb();
  if (!db) {
    const list = Array.from(loadFallbackMap().values()).map((item) => ({
      ...item,
      cues: normalizeCues(item.cues)
    }));
    return sortNewestFirst(list);
  }
  const tx = db.transaction(STORE_NAME, "readonly");
  const all = await idbReq(tx.objectStore(STORE_NAME).getAll());
  const normalized = (Array.isArray(all) ? all : []).map((item) => ({
    ...item,
    cues: normalizeCues(item.cues)
  }));
  return sortNewestFirst(normalized);
}

export async function saveWord(entry = {}) {
  const wordShown = String(entry.word || "").trim();
  const normWord = normalizeWord(wordShown);
  if (!normWord) {
    throw new Error("Cannot save an empty word.");
  }

  const cues = normalizeCues(entry.cues);
  const id = await computeContextId(normWord, cues);
  const timestamp = nowIso();
  const db = await openDb();

  if (!db) {
    const map = loadFallbackMap();
    const existing = map.get(id) || null;
    const saved = mergeRecord(existing, { ...entry, word: wordShown, normWord, cues }, id, timestamp);
    map.set(id, saved);
    persistFallbackMap();
    return { ...saved };
  }

  const existing = await getWord(id);
  const saved = mergeRecord(existing, { ...entry, word: wordShown, normWord, cues }, id, timestamp);
  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbReq(tx.objectStore(STORE_NAME).put(saved));
  return { ...saved };
}

export async function deleteWord(id) {
  if (!id) return;
  const db = await openDb();
  if (!db) {
    const map = loadFallbackMap();
    map.delete(id);
    persistFallbackMap();
    return;
  }
  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbReq(tx.objectStore(STORE_NAME).delete(id));
}

export async function recordAnswer(id, isCorrect) {
  if (!id) return null;
  const existing = await getWord(id);
  if (!existing) return null;

  const next = computeNextWordState(existing, Boolean(isCorrect));
  const updated = {
    ...existing,
    ...next,
    updatedAt: nowIso()
  };

  const db = await openDb();
  if (!db) {
    const map = loadFallbackMap();
    map.set(id, updated);
    persistFallbackMap();
    recordAnswerLogEntry(isCorrect);
    return { ...updated };
  }

  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbReq(tx.objectStore(STORE_NAME).put(updated));
  recordAnswerLogEntry(isCorrect);
  return { ...updated };
}

export async function exportLibraryJson() {
  const words = await getAllWords();
  return JSON.stringify(
    {
      version: 1,
      exportedAt: nowIso(),
      words,
      answers: getAnswerLog()
    },
    null,
    2
  );
}

export async function importLibraryJson(jsonStr) {
  let parsed;
  try {
    parsed = typeof jsonStr === "string" ? JSON.parse(jsonStr) : jsonStr;
  } catch {
    throw new Error("Invalid JSON library export.");
  }

  const words = Array.isArray(parsed?.words) ? parsed.words : null;
  if (!words) {
    throw new Error("Invalid word library format: missing 'words' array.");
  }

  let added = 0;
  let updated = 0;
  const timestamp = nowIso();
  const db = await openDb();

  for (const item of words) {
    if (!item || typeof item !== "object") continue;
    const wordShown = String(item.word || "").trim();
    const normWord = normalizeWord(wordShown || item.normWord);
    if (!normWord) continue;
    const cues = normalizeCues(item.cues);
    const id = item.id && typeof item.id === "string" ? item.id : await computeContextId(normWord, cues);

    const existing = db
      ? await getWord(id)
      : loadFallbackMap().get(id) || null;

    const merged = mergeRecord(existing, { ...item, word: wordShown || item.word, normWord, cues }, id, item.updatedAt || timestamp);

    if (existing) {
      updated += 1;
    } else {
      added += 1;
    }

    if (!db) {
      loadFallbackMap().set(id, merged);
    } else {
      const tx = db.transaction(STORE_NAME, "readwrite");
      await idbReq(tx.objectStore(STORE_NAME).put(merged));
    }
  }

  if (!db) {
    persistFallbackMap();
  }

  let answersImported = 0;
  if (Array.isArray(parsed?.answers)) {
    const before = getAnswerLog().length;
    const merged = persistAnswerLog(mergeAnswerLogs(getAnswerLog(), parsed.answers));
    answersImported = Math.max(0, merged.length - before);
  }

  const all = await getAllWords();
  return { added, updated, total: all.length, answers: answersImported };
}

export async function clearLibrary() {
  memoryAnswerLog = [];
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(ANSWER_LOG_STORAGE_KEY);
    }
  } catch {
    // Ignore blocked storage; the in-memory log is already cleared.
  }
  const db = await openDb();
  if (!db) {
    loadFallbackMap().clear();
    persistFallbackMap();
    return;
  }
  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbReq(tx.objectStore(STORE_NAME).clear());
}
