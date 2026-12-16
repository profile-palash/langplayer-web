// js/translate.js — Translation (free + BYOK) & Dictionary lookup with local cache

const CACHE_KEY = "lr_standalone_trans_cache_v1";
const MAX_CACHE = 400;

let memCache = null;

function getCache() {
  if (memCache) return memCache;
  try {
    memCache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
  } catch {
    memCache = {};
  }
  return memCache;
}

function setCache(key, value) {
  const cache = getCache();
  cache[key] = value;
  const keys = Object.keys(cache);
  if (keys.length > MAX_CACHE) {
    for (let i = 0; i < keys.length - MAX_CACHE; i++) {
      delete cache[keys[i]];
    }
  }
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore quota errors
  }
}

export async function translateText(text, sourceLang, targetLang, settings = {}) {
  const clean = (text || "").trim();
  if (!clean) return "";
  if (sourceLang === targetLang) return clean;

  const provider = settings.provider || "gtx";
  const cacheKey = `${provider}|${sourceLang}|${targetLang}|${clean}`;
  const cached = getCache()[cacheKey];
  if (cached) return cached;

  let result = "";
  if (provider === "mymemory") {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(clean)}&langpair=${encodeURIComponent(`${sourceLang}|${targetLang}`)}`;
    const res = await fetch(url);
    const data = await res.json();
    result = data?.responseData?.translatedText || "";
  } else if (provider === "gemini" && settings.apiKey) {
    const res = await fetch(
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
      }
    );
    const data = await res.json();
    result = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  } else if (provider === "openai" && settings.apiKey) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `Translate from ${sourceLang} to ${targetLang}. Reply only with the translation.`
          },
          { role: "user", content: clean }
        ]
      })
    });
    const data = await res.json();
    result = data?.choices?.[0]?.message?.content?.trim() || "";
  } else if (provider === "deepl" && settings.apiKey) {
    const res = await fetch("https://api-free.deepl.com/v2/translate", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `DeepL-Auth-Key ${settings.apiKey}`
      },
      body: new URLSearchParams({
        text: clean,
        source_lang: sourceLang.toUpperCase(),
        target_lang: targetLang.toUpperCase()
      })
    });
    const data = await res.json();
    result = data?.translations?.[0]?.text || "";
  } else {
    // Default free Google Translate gtx endpoint
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(clean)}`;
    const res = await fetch(url);
    const data = await res.json();
    if (Array.isArray(data?.[0])) {
      result = data[0].map((seg) => seg[0] || "").join("");
    }
  }

  if (result) setCache(cacheKey, result);
  return result;
}

export async function lookupDictionary(word, lang = "en") {
  const clean = (word || "").trim().toLowerCase();
  if (!clean) return { phonetic: "", entries: [] };

  // 1. Try Free Dictionary API
  try {
    const res = await fetch(
      `https://api.dictionaryapi.dev/api/v2/entries/${encodeURIComponent(lang)}/${encodeURIComponent(clean)}`
    );
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data[0]) {
        const entry = data[0];
        const phonetic = entry.phonetic || entry.phonetics?.find((p) => p.text)?.text || "";
        const entries = (entry.meanings || []).slice(0, 3).map((m) => ({
          pos: m.partOfSpeech || "",
          defs: (m.definitions || []).slice(0, 2).map((d) => d.definition)
        }));
        if (entries.length) return { phonetic, entries };
      }
    }
  } catch {
    // Fallback to Wiktionary
  }

  // 2. Fallback: Wiktionary REST API
  try {
    const res = await fetch(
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
