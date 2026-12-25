// js/translate.js — Translation (free + BYOK), batched queue, Context AI, Dictionary & Speech

const CACHE_KEY = "lr_standalone_trans_cache_v1";
const MAX_CACHE = 2000;
const BATCH_LIMIT = 10;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;

export const DEFAULT_CONTEXT_PROMPT =
  "In 2 short sentences, explain what '{word}' means in line 3 given the surrounding dialogue ({studyLang} to {nativeLang}). " +
  "If used as an idiom or phrase, give its definition too.\n\n" +
  "{cues}";

// Companion extension: when connected, app.js registers a prepare(url) that
// lets this page read hosts without CORS (DeepL, custom AI servers, ...).
let extensionPrepare = null;
export function setExtensionPrepare(fn) { extensionPrepare = typeof fn === "function" ? fn : null; }

let memCache = null; // Map<string, string> ordered oldest -> newest for LRU

function getCache() {
  if (memCache) return memCache;
  memCache = new Map();
  try {
    if (typeof localStorage !== "undefined") {
      const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
      if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") memCache.set(k, v);
        }
      }
    }
  } catch {
    memCache = new Map();
  }
  return memCache;
}

function getCached(key) {
  const cache = getCache();
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  // Refresh LRU recency
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function persistCache(cache) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(cache)));
    return;
  } catch (err) {
    // QuotaExceededError safe trimming: drop oldest entries until it fits
    const isQuota =
      err?.name === "QuotaExceededError" ||
      err?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      err?.code === 22 ||
      err?.code === 1014;
    if (!isQuota) return;
  }

  let attempts = 0;
  while (cache.size > 0 && attempts < 4) {
    attempts += 1;
    const dropCount = Math.max(1, Math.floor(cache.size * 0.25));
    const iter = cache.keys();
    for (let i = 0; i < dropCount; i++) {
      const next = iter.next();
      if (next.done) break;
      cache.delete(next.value);
    }
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(cache)));
      return;
    } catch {
      // Continue trimming
    }
  }
}

function setCache(key, value) {
  if (!value) return;
  const cache = getCache();
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  persistCache(cache);
}

export function clearTranslationCache() {
  memCache = new Map();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(CACHE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function normalizeOpenAIBaseUrl(baseUrl) {
  let base = String(baseUrl || "https://api.openai.com/v1").trim();
  if (!base) base = "https://api.openai.com/v1";
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
}

function getOpenAIModel(settings) {
  const model = String(settings?.openaiModel || "gpt-4o-mini").trim();
  return model || "gpt-4o-mini";
}

function mapDeepLLang(code, isTarget) {
  const base = String(code || "").split("-")[0].toUpperCase();
  if (!isTarget) return base;
  if (base === "EN") return "EN-US";
  if (base === "PT") return "PT-BR";
  return base;
}

function getDeepLEndpoint(apiKey) {
  const key = String(apiKey || "").trim();
  return key.endsWith(":fx")
    ? "https://api-free.deepl.com/v2/translate"
    : "https://api.deepl.com/v2/translate";
}

function abortError() {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Aborted", "AbortError");
  }
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return 0;
  const trimmed = String(headerVal).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return 0;
}

async function fetchWithRetry(url, options = {}, signal) {
  const opts = signal ? { ...options, signal } : { ...options };
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted) throw abortError();
    let res;
    try {
      res = await fetch(url, opts);
    } catch (err) {
      // Blocked by CORS: let the extension unblock this host, then retry once.
      if (!extensionPrepare || err?.name === "AbortError") throw err;
      await extensionPrepare(url).catch(() => {});
      res = await fetch(url, opts);
    }
    if (res.status !== 429 || attempt === MAX_RETRIES) {
      return res;
    }
    const retryAfter = parseRetryAfterMs(res.headers?.get?.("Retry-After"));
    const expDelay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, attempt));
    const waitMs = Math.min(RETRY_MAX_MS, Math.max(RETRY_BASE_MS, retryAfter || expDelay));
    await sleep(waitMs, signal);
  }
  throw new Error("Max retries exceeded");
}

// Serialized queue so batched calls don't stampede provider rate limits.
let queueTail = Promise.resolve();

function enqueue(fn) {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function parseNumberedLines(body, expected) {
  const out = new Array(expected).fill("");
  const re = /^\s*(\d+)\.\s*(.*)$/;
  let current = -1;
  const rawLines = String(body || "").split("\n");

  for (const line of rawLines) {
    const match = line.match(re);
    if (match) {
      current = Number(match[1]) - 1;
      if (current >= 0 && current < expected) {
        out[current] = match[2].trim();
      }
    } else if (current >= 0 && current < expected && line.trim()) {
      out[current] = out[current] ? `${out[current]}\n${line.trim()}` : line.trim();
    }
  }

  const filled = out.filter(Boolean).length;
  if (filled === 0) {
    const nonEmpty = rawLines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === expected) {
      return nonEmpty;
    }
    if (expected === 1) {
      out[0] = String(body || "").trim();
    }
  }
  return out;
}

export async function translateText(text, sourceLang, targetLang, settings = {}, signal) {
  const clean = String(text || "").trim();
  if (!clean) return "";
  if (sourceLang === targetLang) return clean;

  const provider = settings.provider || "gtx";
  const cacheKey = `${provider}|${sourceLang}|${targetLang}|${clean}`;
  const cached = getCached(cacheKey);
  if (cached !== undefined) return cached;

  let result = "";
  if (provider === "mymemory") {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(clean)}&langpair=${encodeURIComponent(`${sourceLang}|${targetLang}`)}`;
    const res = await fetchWithRetry(url, {}, signal);
    const data = await res.json();
    result = data?.responseData?.translatedText || "";
  } else if (provider === "gemini" && settings.apiKey) {
    const res = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(settings.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Translate the following ${sourceLang} subtitle/word concisely into ${targetLang}. Return only the translation:\n${clean}`
                }
              ]
            }
          ]
        })
      },
      signal
    );
    const data = await res.json();
    result = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  } else if (provider === "openai" && settings.apiKey) {
    const base = normalizeOpenAIBaseUrl(settings.openaiBaseUrl);
    const model = getOpenAIModel(settings);
    const res = await fetchWithRetry(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${settings.apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "system",
              content: `Translate from ${sourceLang} to ${targetLang}. Reply only with the translation.`
            },
            { role: "user", content: clean }
          ]
        })
      },
      signal
    );
    const data = await res.json();
    result = data?.choices?.[0]?.message?.content?.trim() || "";
  } else if (provider === "deepl" && settings.apiKey) {
    const endpoint = getDeepLEndpoint(settings.apiKey);
    const res = await fetchWithRetry(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `DeepL-Auth-Key ${settings.apiKey}`
        },
        body: new URLSearchParams({
          text: clean,
          source_lang: mapDeepLLang(sourceLang, false),
          target_lang: mapDeepLLang(targetLang, true)
        })
      },
      signal
    );
    const data = await res.json();
    result = data?.translations?.[0]?.text || "";
  } else {
    // Default free Google Translate gtx endpoint
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(clean)}`;
    const res = await fetchWithRetry(url, {}, signal);
    const data = await res.json();
    if (Array.isArray(data?.[0])) {
      result = data[0].map((seg) => seg[0] || "").join("");
    }
  }

  if (result) setCache(cacheKey, result);
  return result;
}

async function translateChunkLLM(chunk, sourceLang, targetLang, settings, signal) {
  const provider = settings.provider;
  const numbered = chunk.map((line, i) => `${i + 1}. ${line}`).join("\n");
  const instruction =
    `Translate each numbered ${sourceLang} subtitle line concisely into ${targetLang}. ` +
    `Keep the exact same numbering (1., 2., ...) and return only the numbered translations:\n\n${numbered}`;

  let bodyText = "";
  if (provider === "gemini") {
    const res = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(settings.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: instruction }] }]
        })
      },
      signal
    );
    if (!res.ok) throw new Error(`Gemini translation failed (HTTP ${res.status})`);
    const data = await res.json();
    bodyText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  } else if (provider === "openai") {
    const base = normalizeOpenAIBaseUrl(settings.openaiBaseUrl);
    const model = getOpenAIModel(settings);
    const res = await fetchWithRetry(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${settings.apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "system",
              content: `Translate each numbered line from ${sourceLang} to ${targetLang}. Preserve numbering exactly.`
            },
            { role: "user", content: numbered }
          ]
        })
      },
      signal
    );
    if (!res.ok) throw new Error(`OpenAI translation failed (HTTP ${res.status})`);
    const data = await res.json();
    bodyText = data?.choices?.[0]?.message?.content?.trim() || "";
  }

  return parseNumberedLines(bodyText, chunk.length);
}

export async function translateBatch(texts, src, dst, settings = {}, signal) {
  const list = Array.isArray(texts) ? texts.map((t) => String(t || "").trim()) : [];
  if (list.length === 0) return [];
  if (src === dst) return list.slice();

  const provider = settings.provider || "gtx";
  const results = new Array(list.length).fill("");
  const missingTexts = [];
  const missingIndices = [];

  for (let i = 0; i < list.length; i++) {
    if (!list[i]) continue;
    const cacheKey = `${provider}|${src}|${dst}|${list[i]}`;
    const cached = getCached(cacheKey);
    if (cached !== undefined) {
      results[i] = cached;
    } else {
      missingTexts.push(list[i]);
      missingIndices.push(i);
    }
  }

  if (missingTexts.length === 0) return results;

  const isLLM = (provider === "gemini" || provider === "openai") && Boolean(settings.apiKey);

  await enqueue(async () => {
    for (let offset = 0; offset < missingTexts.length; offset += BATCH_LIMIT) {
      if (signal?.aborted) throw abortError();
      const chunk = missingTexts.slice(offset, offset + BATCH_LIMIT);
      const chunkIndices = missingIndices.slice(offset, offset + BATCH_LIMIT);

      if (isLLM) {
        const translated = await translateChunkLLM(chunk, src, dst, settings, signal);
        for (let j = 0; j < chunk.length; j++) {
          const val = translated[j] || "";
          results[chunkIndices[j]] = val;
          if (val) {
            setCache(`${provider}|${src}|${dst}|${chunk[j]}`, val);
          }
        }
      } else {
        // Fallback to per-line translateText for gtx / mymemory / deepl (or missing LLM key)
        for (let j = 0; j < chunk.length; j++) {
          if (signal?.aborted) throw abortError();
          const val = await translateText(chunk[j], src, dst, settings, signal);
          results[chunkIndices[j]] = val || "";
        }
      }
    }
  });

  return results;
}

export function formatContextPrompt(template, word, cues, studyLang = "", nativeLang = "") {
  const arr = Array.isArray(cues) ? cues : [];
  const lines = [];
  for (let i = 0; i < 5; i++) {
    lines.push(arr[i] == null ? "" : String(arr[i]));
  }

  const cuesBlock = lines.map((line, i) => `${i + 1}. ${line}`).join("\n");
  let out = String(template || "").trim() ? String(template) : DEFAULT_CONTEXT_PROMPT;

  const hasCuesPlaceholder =
    out.includes("{cues}") ||
    out.includes("{line1}") ||
    out.includes("{line2}") ||
    out.includes("{line3}") ||
    out.includes("{line4}") ||
    out.includes("{line5}");

  out = out.replaceAll("{word}", String(word || ""));
  out = out.replaceAll("{cues}", cuesBlock);
  out = out.replaceAll("{studyLang}", String(studyLang || ""));
  out = out.replaceAll("{nativeLang}", String(nativeLang || ""));
  for (let i = 0; i < 5; i++) {
    out = out.replaceAll(`{line${i + 1}}`, lines[i]);
  }

  if (!hasCuesPlaceholder) {
    out += `\n\nSurrounding dialogue (line 3 is the subtitle that contains the word):\n${cuesBlock}`;
  }
  return out;
}

export async function explainWordInContext({
  word,
  cues,
  studyLang = "",
  nativeLang = "",
  settings = {},
  signal
} = {}) {
  const explicitProvider = settings.contextProvider;
  let provider = explicitProvider;
  if (!provider) {
    provider =
      settings.provider === "gemini" || settings.provider === "openai"
        ? settings.provider
        : "off";
  }

  if (provider === "off") {
    throw new Error("Context AI is turned off in Settings.");
  }

  const apiKey = String(settings.apiKey || "").trim();
  if (!apiKey) {
    throw new Error(`Add a ${provider === "gemini" ? "Gemini" : "OpenAI-compatible"} API key in Settings.`);
  }

  const prompt = formatContextPrompt(settings.contextPrompt, word, cues, studyLang, nativeLang);

  if (provider === "gemini") {
    const res = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      },
      signal
    );
    if (!res.ok) throw new Error(`Gemini Context AI error (HTTP ${res.status})`);
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
    if (!text) throw new Error("Gemini returned an empty explanation.");
    return text;
  }

  if (provider === "openai") {
    const base = normalizeOpenAIBaseUrl(settings.openaiBaseUrl);
    const model = getOpenAIModel(settings);
    const res = await fetchWithRetry(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }]
        })
      },
      signal
    );
    if (!res.ok) throw new Error(`OpenAI Context AI error (HTTP ${res.status})`);
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim() || "";
    if (!text) throw new Error("Model returned an empty explanation.");
    return text;
  }

  throw new Error("Unsupported Context AI provider. Choose Gemini, OpenAI-compatible, or Off.");
}

export async function lookupDictionary(word, lang = "en") {
  const clean = String(word || "").trim().toLowerCase();
  if (!clean) return { phonetic: "", entries: [] };

  // 1. Try Free Dictionary API
  try {
    const res = await fetchWithRetry(
      `https://api.dictionaryapi.dev/api/v2/entries/${encodeURIComponent(lang)}/${encodeURIComponent(clean)}`
    );
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data[0]) {
        const entry = data[0];
        const phonetic = entry.phonetic || entry.phonetics?.find((p) => p.text)?.text || "";
        const audioUrl = entry.phonetics?.find((p) => p.audio)?.audio || "";
        const entries = (entry.meanings || []).slice(0, 3).map((m) => ({
          pos: m.partOfSpeech || "",
          defs: (m.definitions || []).slice(0, 2).map((d) => d.definition)
        }));
        if (entries.length) {
          return audioUrl ? { phonetic, audioUrl, entries } : { phonetic, entries };
        }
      }
    }
  } catch {
    // Fallback to Wiktionary
  }

  // 2. Fallback: Wiktionary REST API
  try {
    const res = await fetchWithRetry(
      `https://${encodeURIComponent(lang)}.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(clean)}`
    );
    if (res.ok) {
      const data = await res.json();
      const firstKey = Object.keys(data || {})[0];
      const list = Array.isArray(data?.[firstKey]) ? data[firstKey] : [];
      const entries = list.slice(0, 3).map((item) => ({
        pos: item.partOfSpeech || "",
        defs: (item.definitions || [])
          .slice(0, 2)
          .map((d) => String(d.definition || "").replace(/<[^>]+>/g, ""))
          .filter(Boolean)
      }));
      return { phonetic: "", entries };
    }
  } catch {
    // Ignore
  }

  return { phonetic: "", entries: [] };
}

function selectBestVoice(voices, lang) {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  const target = String(lang || "").trim().toLowerCase().replace("_", "-");
  if (!target) return null;
  const base = target.split("-")[0];

  return (
    voices.find((v) => v.lang && v.lang.toLowerCase().replace("_", "-") === target) ||
    voices.find((v) => v.lang && v.lang.toLowerCase().replace("_", "-").startsWith(`${base}-`)) ||
    voices.find((v) => v.lang && v.lang.toLowerCase().split(/[-_]/)[0] === base) ||
    null
  );
}

export async function speakWord(word, lang = "en", audioUrl = "") {
  const clean = String(word || "").trim();
  const url = String(audioUrl || "").trim();

  // 1. Try playing direct pronunciation audio URL if provided
  if (url && typeof Audio !== "undefined") {
    try {
      const audio = new Audio(url);
      await audio.play();
      return true;
    } catch {
      // Fall through to Web Speech synthesis
    }
  }

  // 2. Fallback to window.speechSynthesis
  if (
    clean &&
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof SpeechSynthesisUtterance !== "undefined"
  ) {
    try {
      const synth = window.speechSynthesis;
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(clean);
      if (lang) utterance.lang = lang;
      const voices = typeof synth.getVoices === "function" ? synth.getVoices() : [];
      const best = selectBestVoice(voices, lang);
      if (best) utterance.voice = best;
      synth.speak(utterance);
      return true;
    } catch {
      return false;
    }
  }

  return false;
}
