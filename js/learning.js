// js/learning.js — Practice view (desktop parity): Match Game, Context
// Recall, Word List and Stats.
//
// The app header owns the Play/Practice switcher, so this view renders no
// big title or back-to-player button of its own — just the Practice tabs
// and a small toolbar (study language, game text size on the game tabs,
// session streak/score, export/import).
//
// Controller options:
//   container        (required) element to render into
//   onClose          called on Escape when no word detail is open
//   onShowWord       (word) => void, "Show in Player" in word details
//   onReplayCue      (word) => void, optional; when provided Context
//                    Recall shows "Replay cue", otherwise it shows
//                    "Listen pronunciation" (speech synthesis / audioUrl)
//   studyLang        current study language code, e.g. "en" (or a getter)
//   onStudyLang      (code) => void, called when the picker changes
//   languages        [["en", "English"], ...] or [{ code, name }, ...]
//   gameFontScale    game text size as a ratio 0.8–1.4 (a percent such
//                    as 120 is also accepted), or a getter
//   onGameFontScale  (ratio) => void, called when A-/A+ changes it,
//                    e.g. 1.1 for 110%
//
// Without gameFontScale the size is kept in localStorage
// (langplayer_game_font_scale). Words are filtered by studyLang when the
// word has one saved; words without a language are always included.

import {
  getAllWords,
  deleteWord,
  recordAnswer,
  exportLibraryJson,
  importLibraryJson,
  getAnswerLog,
} from "./wordstore.js";

const GAME_FONT_STORAGE_KEY = "langplayer_game_font_scale";
const GAME_FONT_MIN = 80;
const GAME_FONT_MAX = 140;
const GAME_FONT_STEP = 10;

const DEFAULT_LANGUAGES = [
  ["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"],
  ["it", "Italian"], ["pt", "Portuguese"], ["ja", "Japanese"], ["ko", "Korean"],
  ["zh-CN", "Chinese"], ["ru", "Russian"], ["ar", "Arabic"], ["hi", "Hindi"],
  ["bn", "Bengali"], ["tr", "Turkish"], ["nl", "Dutch"], ["pl", "Polish"],
];

const MATCH_TILE_CLASSES = ["lr-tile-0", "lr-tile-1", "lr-tile-2", "lr-tile-3"];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Map any tab name a caller may pass to the current Practice tabs.
 * Backward compatible: saved -> list, weak -> list with Weakest filter.
 */
export function mapPracticeTab(tab) {
  switch (String(tab || "").toLowerCase()) {
    case "recall":
    case "context":
    case "context-recall":
      return { tab: "recall" };
    case "list":
    case "words":
    case "word-list":
      return { tab: "list" };
    case "saved":
      return { tab: "list", listFilter: "all" };
    case "weak":
    case "weakest":
      return { tab: "list", listFilter: "weakest" };
    case "stats":
    case "statistics":
      return { tab: "stats" };
    case "match":
    default:
      return { tab: "match" };
  }
}

export function normalizePracticeTab(tab) {
  return mapPracticeTab(tab).tab;
}

/** Clamp/snap a game text size to 80–140% in steps of 10. Ratios (1.2) work too. */
export function clampGameFontScale(value, fallback = 100) {
  let n = Number(value);
  if (!Number.isFinite(n) || n <= 0) n = Number(fallback);
  if (!Number.isFinite(n) || n <= 0) n = 100;
  if (n <= 2) n *= 100; // ratio form, e.g. 1.2 -> 120
  const snapped = Math.round(n / GAME_FONT_STEP) * GAME_FONT_STEP;
  return Math.min(GAME_FONT_MAX, Math.max(GAME_FONT_MIN, snapped));
}

/** Accept [["en","English"]], [{code,name}], [{value,label}] or ["en"]. */
export function normalizeLanguages(languages) {
  const list = Array.isArray(languages) && languages.length ? languages : DEFAULT_LANGUAGES;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let code = "";
    let name = "";
    if (Array.isArray(item)) {
      [code, name] = item;
    } else if (item && typeof item === "object") {
      code = item.code || item.value || item.id || item.lang || "";
      name = item.name || item.label || item.title || "";
    } else if (typeof item === "string") {
      code = item;
    }
    code = String(code || "").trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push({ code, name: String(name || code).trim() || code });
  }
  return out.length ? out : normalizeLanguages(DEFAULT_LANGUAGES);
}

function baseLang(code) {
  return String(code || "").trim().toLowerCase().split("-")[0];
}

/** Words saved without a study language are included for every language. */
export function filterWordsByStudyLang(words, studyLang) {
  const list = Array.isArray(words) ? words : [];
  const wanted = baseLang(studyLang);
  if (!wanted || wanted === "all") return list.slice();
  return list.filter((w) => {
    const own = baseLang(w?.studyLang);
    return !own || own === wanted;
  });
}

export function countWordsByStatus(words) {
  const counts = { total: 0, new: 0, learning: 0, mastered: 0, weakest: 0 };
  for (const w of Array.isArray(words) ? words : []) {
    counts.total += 1;
    if (w?.status === "mastered") counts.mastered += 1;
    else if (w?.status === "learning") counts.learning += 1;
    else counts.new += 1;
    if ((Number(w?.wrongCount) || 0) > 0) counts.weakest += 1;
  }
  return counts;
}

function wrongRatio(word) {
  const right = Number(word?.correctCount) || 0;
  const wrong = Number(word?.wrongCount) || 0;
  const total = right + wrong;
  return total > 0 ? wrong / total : 0;
}

function compareWeakest(a, b) {
  const byRatio = wrongRatio(b) - wrongRatio(a);
  if (Math.abs(byRatio) > 0.0001) return byRatio;
  const byWrong = (Number(b.wrongCount) || 0) - (Number(a.wrongCount) || 0);
  if (byWrong !== 0) return byWrong;
  const byRight = (Number(a.correctCount) || 0) - (Number(b.correctCount) || 0);
  if (byRight !== 0) return byRight;
  return String(a.word || "").localeCompare(String(b.word || ""));
}

/**
 * Word List filtering/sorting. filter: all|new|learning|mastered|weakest
 * (weakest = wrongCount > 0, always sorted weakest first).
 * sort: recent|alpha|weakest.
 */
export function filterAndSortWords(words, { filter = "all", query = "", sort = "recent" } = {}) {
  let list = (Array.isArray(words) ? words : []).slice();
  if (filter === "weakest") {
    list = list.filter((w) => (Number(w.wrongCount) || 0) > 0);
  } else if (filter === "new" || filter === "learning" || filter === "mastered") {
    list = list.filter((w) => (w.status || "new") === filter);
  }
  const q = String(query || "").trim().toLowerCase();
  if (q) {
    list = list.filter((w) => {
      const cues = Array.isArray(w.cues) ? w.cues.join("\n") : "";
      const blob = [w.word, w.normWord, w.dictDef, w.contextDef, w.translation, w.sourceName, cues]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      return blob.includes(q);
    });
  }
  if (filter === "weakest" || sort === "weakest") {
    list.sort(compareWeakest);
  } else if (sort === "alpha") {
    list.sort((a, b) => String(a.word || "").localeCompare(String(b.word || "")));
  } else {
    list.sort((a, b) => {
      const ta = new Date(a.createdAt || a.updatedAt || 0).getTime() || 0;
      const tb = new Date(b.createdAt || b.updatedAt || 0).getTime() || 0;
      return tb - ta;
    });
  }
  return list;
}

export function computePracticeStats(words, session = {}) {
  const list = Array.isArray(words) ? words : [];
  const counts = countWordsByStatus(list);
  let right = 0;
  let wrong = 0;
  let bestWordStreak = 0;
  for (const w of list) {
    right += Number(w.correctCount) || 0;
    wrong += Number(w.wrongCount) || 0;
    bestWordStreak = Math.max(bestWordStreak, Number(w.consecutiveCorrect) || 0);
  }
  const attempts = right + wrong;
  const sessionAttempts = Number(session.attempts) || 0;
  const sessionCorrect = Number(session.correct) || 0;
  const accuracyPct =
    attempts > 0
      ? Math.round((right / attempts) * 100)
      : sessionAttempts > 0
        ? Math.round((sessionCorrect / sessionAttempts) * 100)
        : null;
  return {
    ...counts,
    right,
    wrong,
    attempts,
    accuracyPct,
    bestWordStreak,
    sessionScore: Number(session.score) || 0,
    sessionStreak: Number(session.streak) || 0,
    sessionBestStreak: Number(session.bestStreak) || 0,
  };
}

const PROGRESS_RANGES = {
  today: { buckets: 12 },
  week: { buckets: 7, spanMs: 7 * 24 * 60 * 60 * 1000 },
  month: { buckets: 30, spanMs: 30 * 24 * 60 * 60 * 1000 },
  all: { buckets: 30 },
};

/**
 * Cumulative progress series for the Stats chart: saved words (by
 * createdAt) and recorded answers (answer log), sampled at bucket ends.
 * Returns [{ t, saved, answers, correct }] oldest first, including a
 * baseline point at the start of the range.
 */
export function buildProgressSeries(words, answers, range = "week", nowMs = Date.now()) {
  const cfg = PROGRESS_RANGES[range] || PROGRESS_RANGES.week;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const savedTimes = (Array.isArray(words) ? words : [])
    .map((w) => new Date(w?.createdAt || w?.updatedAt || 0).getTime())
    .filter((t) => Number.isFinite(t) && t > 0)
    .sort((a, b) => a - b);
  const answerEntries = (Array.isArray(answers) ? answers : [])
    .map((a) => ({
      t: typeof a?.at === "number" ? a.at : new Date(a?.at || 0).getTime(),
      correct: Boolean(a?.correct),
    }))
    .filter((a) => Number.isFinite(a.t) && a.t > 0)
    .sort((a, b) => a.t - b.t);

  let start;
  if (range === "today") {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    start = d.getTime();
    if (start >= now) start = now - 60 * 60 * 1000;
  } else if (range === "all") {
    const earliest = Math.min(
      savedTimes.length ? savedTimes[0] : Infinity,
      answerEntries.length ? answerEntries[0].t : Infinity
    );
    start = Number.isFinite(earliest) ? earliest : now - PROGRESS_RANGES.week.spanMs;
    if (start >= now) start = now - 24 * 60 * 60 * 1000;
  } else {
    start = now - cfg.spanMs;
  }

  const countUpTo = (times, t) => {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const answerTimes = answerEntries.map((a) => a.t);
  const correctTimes = answerEntries.filter((a) => a.correct).map((a) => a.t);
  const pointAt = (t) => ({
    t,
    saved: countUpTo(savedTimes, t),
    answers: countUpTo(answerTimes, t),
    correct: countUpTo(correctTimes, t),
  });

  const points = [pointAt(start)];
  for (let i = 1; i <= cfg.buckets; i++) {
    const t = start + ((now - start) * i) / cfg.buckets;
    points.push(pointAt(t));
  }
  return points;
}

export function getWordMeaning(word, mode = "mixed") {
  const ai = String(word?.contextDef || "").trim();
  const dict = String(word?.dictDef || "").trim();
  const tr = String(word?.translation || "").trim();
  if (mode === "ai") return ai ? { text: ai, source: "ai" } : { text: "", source: "" };
  if (mode === "dict") return dict ? { text: dict, source: "dict" } : { text: "", source: "" };
  if (ai) return { text: ai, source: "ai" };
  if (dict) return { text: dict, source: "dict" };
  if (tr) return { text: tr, source: "translation" };
  return { text: "", source: "" };
}

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendHighlighted(parent, text, targetWord) {
  const raw = String(text || "");
  const target = String(targetWord || "").trim();
  if (!raw) return;
  if (!target) {
    parent.appendChild(document.createTextNode(raw));
    return;
  }
  const re = new RegExp(escapeRegExp(target), "gi");
  let last = 0;
  let match;
  while ((match = re.exec(raw)) !== null) {
    if (match.index > last) parent.appendChild(document.createTextNode(raw.slice(last, match.index)));
    const mark = document.createElement("mark");
    mark.className = "lr-hl";
    mark.textContent = match[0];
    parent.appendChild(mark);
    last = match.index + match[0].length;
    if (match[0].length === 0) break;
  }
  if (last < raw.length) parent.appendChild(document.createTextNode(raw.slice(last)));
}

function firstLine(str) {
  const s = String(str || "").trim();
  const idx = s.indexOf("\n");
  return idx >= 0 ? s.slice(0, idx).trim() : s;
}

function formatDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function formatTimestamp(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function statusLabel(status) {
  if (status === "mastered") return "Mastered";
  if (status === "learning") return "Learning";
  return "New";
}

function makeBadge(status) {
  const norm = status === "mastered" || status === "learning" ? status : "new";
  return el("span", `lr-badge lr-badge-${norm} is-${norm}`, statusLabel(norm));
}

function sourceLabel(source) {
  if (source === "ai") return "AI Context";
  if (source === "dict") return "Dictionary";
  if (source === "translation") return "Translation";
  return "";
}

const POS_WORDS =
  "noun|verb|adjective|adverb|pronoun|preposition|conjunction|interjection|article|determiner|phrase|idiom|auxiliary";

function extractPos(word) {
  const own = String(word?.pos || word?.partOfSpeech || word?.posTag || "").trim();
  if (own) return own;
  for (const text of [word?.dictDef, word?.contextDef]) {
    const m = String(text || "").match(new RegExp(`^\\s*[\\(\\[]?\\s*(${POS_WORDS})\\b`, "i"));
    if (m) return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  }
  return "";
}

function shuffle(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pickItems(pool, avoidIds, count) {
  const avoid = new Set(avoidIds || []);
  const fresh = shuffle(pool.filter((w) => !avoid.has(w.id)));
  const repeated = shuffle(pool.filter((w) => avoid.has(w.id)));
  return fresh.concat(repeated).slice(0, count);
}

function canSpeak() {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.SpeechSynthesisUtterance === "function"
  );
}

function speakEntry(word) {
  if (!word) return;
  const audioUrl = String(word.audioUrl || "").trim();
  const text = String(word.word || "").trim();
  if (audioUrl) {
    try {
      const audio = new Audio(audioUrl);
      const p = audio.play();
      if (p && typeof p.catch === "function") p.catch(() => fallbackSpeak(text, word.studyLang));
      return;
    } catch {
      // fall through
    }
  }
  fallbackSpeak(text, word.studyLang);
}

function fallbackSpeak(text, lang) {
  if (!text || !canSpeak()) return;
  try {
    window.speechSynthesis.cancel();
    const utt = new window.SpeechSynthesisUtterance(text);
    if (lang) utt.lang = lang;
    window.speechSynthesis.speak(utt);
  } catch {
    // ignore speech errors
  }
}

const SPEAKER_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.4 5.6a9 9 0 0 1 0 12.8"/></svg>';

function makeSpeakerButton(word, label) {
  const btn = el("button", "lr-speaker");
  btn.type = "button";
  btn.innerHTML = SPEAKER_SVG;
  btn.setAttribute("aria-label", label || `Pronounce ${word?.word || "word"}`);
  btn.title = "Listen";
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    speakEntry(word);
  });
  return btn;
}

// ---------------------------------------------------------------------------
// Injected styles (light, monochrome; only the match tiles are colourful).
// Scoped under .lr-practice so they win over the app's older .lr-* rules
// without editing styles.css.
// ---------------------------------------------------------------------------

const PRACTICE_CSS = `
.lr-practice{--game-font-scale:1;color:#171717;background:transparent;font-family:inherit}
.lr-practice *{box-sizing:border-box}
.lr-practice .lr-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px 14px;flex-wrap:wrap;padding:12px 20px;border-bottom:1px solid #e7e5e0;background:transparent}
.lr-practice .lr-tabs{display:inline-flex;gap:4px;padding:4px;background:#efeee9;border:1px solid #e7e5e0;border-radius:12px;overflow-x:auto;max-width:100%}
.lr-practice .lr-tab{display:inline-flex;align-items:center;gap:7px;border:1px solid transparent;background:transparent;color:#57534e;border-radius:9px;padding:7px 14px;font-size:13.5px;font-weight:600;cursor:pointer;white-space:nowrap}
.lr-practice .lr-tab:hover{color:#171717;background:rgba(255,255,255,.65)}
.lr-practice .lr-tab.is-active,.lr-practice .lr-tab[aria-selected="true"]{background:#171717;color:#fff;border-color:#171717}
.lr-practice .lr-tab-badge{font-size:11px;font-weight:700;line-height:1;padding:3px 7px;border-radius:99px;background:rgba(23,23,23,.09);color:inherit}
.lr-practice .lr-tab.is-active .lr-tab-badge{background:rgba(255,255,255,.22)}
.lr-practice .lr-toolbar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.lr-practice .lr-lang-picker{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;color:#78716c;font-weight:600}
.lr-practice .lr-select,.lr-practice .lr-search{background:#fff;color:#171717;border:1px solid #d6d3cd;border-radius:9px;padding:7px 10px;font-size:13.5px;outline:none}
.lr-practice .lr-select:focus,.lr-practice .lr-search:focus{border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.08)}
.lr-practice .lr-font-ctl{display:inline-flex;align-items:center;gap:2px;background:#fff;border:1px solid #d6d3cd;border-radius:9px;padding:2px}
.lr-practice .lr-font-btn{border:0;background:transparent;color:#171717;font-weight:700;cursor:pointer;border-radius:7px;padding:4px 9px;font-size:13px}
.lr-practice .lr-font-btn:hover:not(:disabled){background:#efeee9}
.lr-practice .lr-font-btn:disabled{opacity:.35;cursor:default}
.lr-practice .lr-font-pct{min-width:44px;text-align:center;font-size:12.5px;font-weight:600;color:#57534e;font-variant-numeric:tabular-nums}
.lr-practice .lr-session-stats{display:inline-flex;gap:8px;flex-wrap:wrap}
.lr-practice .lr-stat{display:inline-flex;align-items:baseline;gap:6px;padding:6px 10px;background:#fff;border:1px solid #e7e5e0;border-radius:9px}
.lr-practice .lr-stat-label{font-size:10.5px;color:#78716c;text-transform:uppercase;letter-spacing:.5px;font-weight:700}
.lr-practice .lr-stat-value{font-size:14px;color:#171717;font-variant-numeric:tabular-nums}
.lr-practice .lr-btn{display:inline-flex;align-items:center;gap:6px;background:#fff;color:#171717;border:1px solid #d6d3cd;border-radius:9px;padding:7px 13px;font-size:13.5px;font-weight:600;cursor:pointer}
.lr-practice .lr-btn:hover:not(:disabled){border-color:#171717;background:#fafaf8}
.lr-practice .lr-btn:disabled{opacity:.45;cursor:default}
.lr-practice .lr-btn-primary{background:#171717;color:#fff;border-color:#171717}
.lr-practice .lr-btn-primary:hover:not(:disabled){background:#333;color:#fff}
.lr-practice .lr-btn-danger{color:#b91c1c;border-color:#fecaca}
.lr-practice .lr-btn-danger:hover:not(:disabled){background:#fef2f2;border-color:#b91c1c}
.lr-practice .lr-btn-ghost{background:transparent}
.lr-practice .lr-notice{margin:12px 20px 0;padding:9px 12px;border-radius:9px;background:#fff;border:1px solid #d6d3cd;color:#171717;font-size:13px}
.lr-practice .lr-body{width:100%;max-width:1080px;margin:0 auto;padding:18px 20px 40px;display:flex;flex-direction:column;gap:16px;flex:1}
.lr-practice .lr-muted{color:#78716c;font-size:12.5px}
.lr-practice .lr-hl{background:#fde68a;color:#171717;border-radius:3px;padding:0 2px}
.lr-practice .lr-badge{display:inline-flex;align-items:center;font-size:11px;font-weight:700;padding:3px 9px;border-radius:99px;border:1px solid #d6d3cd;background:#fff;color:#57534e;white-space:nowrap}
.lr-practice .lr-badge-learning{background:#e7e5e0;color:#292524;border-color:#d6d3cd}
.lr-practice .lr-badge-mastered{background:#171717;color:#fff;border-color:#171717}
.lr-practice .lr-empty{background:#fff;border:1px dashed #d6d3cd;border-radius:14px;padding:28px 22px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:8px}
.lr-practice .lr-empty-title{margin:0;font-size:16px;font-weight:700;color:#171717}
.lr-practice .lr-empty-text{margin:0;font-size:13.5px;color:#78716c;max-width:480px;line-height:1.55}
.lr-practice .lr-card{background:#fff;border:1px solid #e7e5e0;border-radius:14px;padding:18px}
.lr-practice .lr-filters,.lr-practice .lr-list-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.lr-practice .lr-filter-pills{display:inline-flex;gap:6px;flex-wrap:wrap}
.lr-practice .lr-pill{border:1px solid #d6d3cd;background:#fff;color:#57534e;border-radius:99px;padding:6px 13px;font-size:13px;font-weight:600;cursor:pointer;display:inline-flex;gap:6px;align-items:center}
.lr-practice .lr-pill:hover{color:#171717;border-color:#171717}
.lr-practice .lr-pill.is-active{background:#171717;color:#fff;border-color:#171717}
.lr-practice .lr-pill-count{font-size:11px;font-weight:700;opacity:.75;font-variant-numeric:tabular-nums}
.lr-practice .lr-search{flex:1;min-width:190px}
.lr-practice .lr-spacer{flex:1}
.lr-practice .lr-game{font-size:calc(16px * var(--game-font-scale,1))}
.lr-practice .lr-match{display:flex;flex-direction:column;gap:14px}
.lr-practice .lr-remaining{font-size:13px;font-weight:700;color:#171717;background:#efeee9;border:1px solid #e7e5e0;border-radius:99px;padding:6px 12px;font-variant-numeric:tabular-nums}
.lr-practice .lr-match-status{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center}
.lr-practice .lr-col-heading{font-size:.72em;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#78716c;margin:2px 0 8px}
.lr-practice .lr-tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.lr-practice .lr-tile{border:2px solid transparent;border-radius:16px;padding:18px 14px;min-height:6.2em;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;cursor:pointer;color:#1c1917;text-align:center;transition:transform .12s ease,box-shadow .12s ease,opacity .12s ease}
.lr-practice .lr-tile:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 8px 20px rgba(23,23,23,.13)}
.lr-practice .lr-tile-0{background:#fef3c7;border-color:#f59e0b}
.lr-practice .lr-tile-1{background:#dbeafe;border-color:#3b82f6}
.lr-practice .lr-tile-2{background:#d1fae5;border-color:#10b981}
.lr-practice .lr-tile-3{background:#ede9fe;border-color:#8b5cf6}
.lr-practice .lr-tile.is-selected{box-shadow:0 0 0 3px #fff,0 0 0 6px #171717}
.lr-practice .lr-tile.is-wrong{box-shadow:0 0 0 3px #fff,0 0 0 6px #dc2626;animation:lr-shake .35s ease}
.lr-practice .lr-tile.is-matched{opacity:.55;cursor:default;filter:saturate(.45)}
.lr-practice .lr-tile-word{font-size:1.45em;font-weight:800;line-height:1.15;overflow-wrap:anywhere}
.lr-practice .lr-tile-meta{display:inline-flex;align-items:center;gap:7px;font-size:.72em;font-weight:700;color:#44403c}
.lr-practice .lr-tile-points{color:#15803d;font-weight:800}
@keyframes lr-shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-5px)}75%{transform:translateX(5px)}}
.lr-practice .lr-defs{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
.lr-practice .lr-def-box{background:#fff;border:2px solid #e7e5e0;border-radius:16px;padding:14px 16px;min-height:8.6em;display:flex;flex-direction:column;gap:8px;cursor:pointer;color:#171717;text-align:left}
.lr-practice .lr-def-box:hover{border-color:#a8a29e}
.lr-practice .lr-def-box:focus-visible{outline:3px solid rgba(23,23,23,.25);outline-offset:2px}
.lr-practice .lr-def-box.is-selected{border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.1)}
.lr-practice .lr-def-box.is-drag-over{border-color:#171717;border-style:dashed;background:#fafaf8}
.lr-practice .lr-def-box.is-wrong{border-color:#dc2626;background:#fef2f2;animation:lr-shake .35s ease}
.lr-practice .lr-def-box.is-matched{border-color:#bbf7d0;background:#f0fdf4;cursor:default}
.lr-practice .lr-match-meta{display:flex;justify-content:space-between;gap:10px;align-items:center}
.lr-practice .lr-match-source{font-size:.68em;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:#78716c}
.lr-practice .lr-match-matched-word{font-size:.8em;font-weight:800;color:#15803d}
.lr-practice .lr-def-scroll{overflow-y:auto;max-height:5.4em;padding-right:6px;scrollbar-width:thin}
.lr-practice .lr-match-def{font-size:.98em;line-height:1.5;color:#292524;white-space:pre-wrap;overflow-wrap:anywhere}
.lr-practice .lr-cues{background:#fff;border:1px solid #e7e5e0;border-radius:16px;padding:16px 18px}
.lr-practice .lr-cues-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.lr-practice .lr-cues-title{font-size:.72em;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#78716c}
.lr-practice .lr-cues-word{font-size:1.15em;font-weight:800;color:#171717}
.lr-practice .lr-cue-lines{display:flex;flex-direction:column;gap:3px}
.lr-practice .lr-cue-line{font-size:.98em;line-height:1.5;color:#57534e;padding:5px 10px;border-radius:8px;overflow-wrap:anywhere}
.lr-practice .lr-cue-line.is-active{background:#f5f5f2;color:#171717;font-weight:600}
.lr-practice .lr-round-complete{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:14px;padding:14px 16px;font-weight:600;color:#14532d}
.lr-practice .lr-recall-layout{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(260px,1fr);gap:14px;align-items:start}
.lr-practice .lr-recall-main{display:flex;flex-direction:column;gap:14px}
.lr-practice .lr-recall-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.lr-practice .lr-recall-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.lr-practice .lr-recall-word{font-size:2.1em;font-weight:800;color:#171717;line-height:1.1;overflow-wrap:anywhere}
.lr-practice .lr-recall-phonetic{font-size:.9em;color:#78716c}
.lr-practice .lr-choices{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.lr-practice .lr-choice{display:flex;flex-direction:column;gap:6px;text-align:left;background:#fff;border:2px solid #e7e5e0;border-radius:14px;padding:14px;cursor:pointer;color:#171717;min-height:5.2em}
.lr-practice .lr-choice:hover:not(:disabled){border-color:#171717}
.lr-practice .lr-choice.is-correct{border-color:#16a34a;background:#f0fdf4}
.lr-practice .lr-choice.is-wrong{border-color:#dc2626;background:#fef2f2}
.lr-practice .lr-choice.is-dim{opacity:.5}
.lr-practice .lr-choice-source{font-size:.66em;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:#78716c}
.lr-practice .lr-choice-text{font-size:.96em;line-height:1.5;color:#292524;overflow-wrap:anywhere}
.lr-practice .lr-recall-footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.lr-practice .lr-feedback-ok{color:#15803d;font-weight:700}
.lr-practice .lr-feedback-err{color:#b91c1c;font-weight:700}
.lr-practice .lr-side{display:flex;flex-direction:column;gap:14px}
.lr-practice .lr-side-title{font-size:.72em;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#78716c;margin-bottom:10px}
.lr-practice .lr-progress-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.lr-practice .lr-progress-cell{background:#fafaf8;border:1px solid #e7e5e0;border-radius:12px;padding:12px 8px;text-align:center}
.lr-practice .lr-progress-value{display:block;font-size:1.35em;font-weight:800;color:#171717;font-variant-numeric:tabular-nums}
.lr-practice .lr-progress-label{display:block;font-size:.68em;font-weight:800;letter-spacing:.6px;text-transform:uppercase;color:#78716c;margin-top:3px}
.lr-practice .lr-list-view{display:flex;flex-direction:column;gap:12px}
.lr-practice .lr-list{display:flex;flex-direction:column;gap:9px}
.lr-practice .lr-row{display:grid;grid-template-columns:minmax(0,1fr) auto 18px;gap:14px;align-items:center;background:#fff;border:1px solid #e7e5e0;border-radius:14px;padding:14px 16px;cursor:pointer;text-align:left;width:100%}
.lr-practice .lr-row:hover{border-color:#a8a29e;box-shadow:0 4px 14px rgba(23,23,23,.06)}
.lr-practice .lr-row:focus-visible{outline:3px solid rgba(23,23,23,.25);outline-offset:2px}
.lr-practice .lr-row-main{min-width:0;display:flex;flex-direction:column;gap:4px}
.lr-practice .lr-row-word-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.lr-practice .lr-row-word{font-size:17px;font-weight:800;color:#171717;overflow-wrap:anywhere}
.lr-practice .lr-row-phonetic{font-size:12.5px;color:#78716c}
.lr-practice .lr-speaker{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:99px;border:1px solid #e7e5e0;background:#fafaf8;color:#44403c;cursor:pointer;padding:0}
.lr-practice .lr-speaker:hover{border-color:#171717;color:#171717;background:#fff}
.lr-practice .lr-row-cue{font-size:13.5px;line-height:1.45;color:#44403c;overflow-wrap:anywhere}
.lr-practice .lr-row-sub{font-size:13px;line-height:1.45;color:#78716c;overflow-wrap:anywhere;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.lr-practice .lr-pos{font-size:11px;font-weight:800;letter-spacing:.4px;text-transform:uppercase;color:#57534e;background:#efeee9;border-radius:99px;padding:2px 8px;white-space:nowrap}
.lr-practice .lr-row-meta{display:flex;flex-direction:column;align-items:flex-end;gap:6px;text-align:right}
.lr-practice .lr-row-numbers{display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end;font-size:12.5px;font-weight:700;color:#44403c;font-variant-numeric:tabular-nums}
.lr-practice .lr-score-right{color:#15803d}
.lr-practice .lr-score-wrong{color:#b91c1c}
.lr-practice .lr-row-date{font-size:12px;color:#a8a29e;font-variant-numeric:tabular-nums}
.lr-practice .lr-row-chevron{font-size:22px;color:#a8a29e;line-height:1}
.lr-practice .lr-detail{display:flex;flex-direction:column;gap:14px}
.lr-practice .lr-detail-nav{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.lr-practice .lr-detail-actions{display:flex;gap:8px;flex-wrap:wrap}
.lr-practice .lr-detail-header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.lr-practice .lr-detail-title-wrap{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.lr-practice .lr-detail-title{margin:0;font-size:28px;font-weight:800;color:#171717}
.lr-practice .lr-detail-phonetic{color:#78716c}
.lr-practice .lr-detail-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.lr-practice .lr-stat-card{display:flex;flex-direction:column;gap:4px;padding:14px}
.lr-practice .lr-stat-big{font-size:22px;font-weight:800;color:#171717;font-variant-numeric:tabular-nums}
.lr-practice .lr-section-label{font-size:11px;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#78716c;margin-bottom:8px}
.lr-practice .lr-detail-text{margin:0;font-size:14.5px;line-height:1.55;color:#292524;white-space:pre-wrap;overflow-wrap:anywhere}
.lr-practice .lr-context{display:flex;flex-direction:column;gap:3px}
.lr-practice .lr-context-line{display:flex;gap:12px;padding:6px 10px;border-radius:8px;color:#57534e;line-height:1.5}
.lr-practice .lr-context-line.is-active{background:#f5f5f2;color:#171717;font-weight:600}
.lr-practice .lr-context-num{font-size:11px;font-weight:800;color:#a8a29e;flex-shrink:0;padding-top:3px;min-width:38px}
.lr-practice .lr-context-text{flex:1;min-width:0;overflow-wrap:anywhere}
.lr-practice .lr-detail-meta{font-size:12.5px;color:#78716c}
.lr-practice .lr-stats-view{display:flex;flex-direction:column;gap:14px}
.lr-practice .lr-stats-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.lr-practice .lr-stats-card{background:#fff;border:1px solid #e7e5e0;border-radius:14px;padding:16px}
.lr-practice .lr-stats-value{display:block;font-size:28px;font-weight:800;color:#171717;line-height:1.1;font-variant-numeric:tabular-nums}
.lr-practice .lr-stats-label{display:block;font-size:11px;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:#78716c;margin-top:6px}
.lr-practice .lr-stats-sub{display:block;font-size:12px;color:#a8a29e;margin-top:3px}
.lr-practice .lr-chart-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.lr-practice .lr-chart-title{font-size:15px;font-weight:800;color:#171717}
.lr-practice .lr-chart-legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12.5px;color:#57534e;font-weight:600}
.lr-practice .lr-legend-swatch{display:inline-block;width:18px;height:3px;border-radius:2px;vertical-align:middle;margin-right:6px;background:#171717}
.lr-practice .lr-legend-answers{background:repeating-linear-gradient(90deg,#a8a29e 0 5px,transparent 5px 9px);height:3px}
.lr-practice .lr-chart{width:100%;height:auto;display:block}
.lr-practice .lr-chart-note{font-size:12.5px;color:#78716c;line-height:1.55;margin:10px 0 0}
@media (max-width:820px){
  .lr-practice .lr-tiles{grid-template-columns:repeat(2,1fr)}
  .lr-practice .lr-recall-layout{grid-template-columns:1fr}
  .lr-practice .lr-stats-grid{grid-template-columns:repeat(2,1fr)}
  .lr-practice .lr-detail-stats{grid-template-columns:repeat(2,1fr)}
}
@media (max-width:560px){
  .lr-practice .lr-toolbar{padding:10px 12px}
  .lr-practice .lr-body{padding:14px 12px 32px}
  .lr-practice .lr-defs,.lr-practice .lr-choices{grid-template-columns:1fr}
  .lr-practice .lr-row{grid-template-columns:minmax(0,1fr) 14px}
  .lr-practice .lr-row-meta{grid-column:1;align-items:flex-start;text-align:left}
  .lr-practice .lr-row-numbers{justify-content:flex-start}
  .lr-practice .lr-row-chevron{grid-row:1;grid-column:2}
}
`;

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export function createLearningController(options = {}) {
  const {
    container,
    onClose,
    onShowWord,
    onReplayCue,
    onStudyLang,
    onGameFontScale,
  } = options;
  if (!container) throw new Error("createLearningController requires a container element");

  const optionValue = (v) => (typeof v === "function" ? v() : v);

  let languages = normalizeLanguages(optionValue(options.languages));
  let currentStudyLang = String(optionValue(options.studyLang) || languages[0]?.code || "en");
  let gameFontScale = clampGameFontScale(
    optionValue(options.gameFontScale) ?? readStoredGameFontScale()
  );

  let isOpenFlag = false;
  let activeTab = "match";
  let detailWordId = null;
  let detailReturnTab = "list";
  let words = [];
  let noticeText = "";
  let noticeTimer = null;
  let wrongFlashTimer = null;

  // Match state
  let matchSource = "mixed";
  let matchPairs = []; // [{ id, word, wordObj, status, meaning, source, matched, points }]
  let matchOrderRight = [];
  let matchSelectedWordId = null;
  let matchSelectedMeaningId = null;
  let matchCueWordId = null;
  let matchWrongWordId = null;
  let matchWrongMeaningId = null;
  let matchLastIds = [];
  let matchRound = 0;
  let dragWordId = null;

  // Context Recall state
  let recallDeck = [];
  let recallIndex = 0;
  let recallChoices = [];
  let recallPickIndex = -1;
  let recallRevealed = false;
  let recallLastIds = [];
  let recallRoundComplete = false;

  // Session stats (score/streak live for this Practice session)
  let sessionScore = 0;
  let sessionStreak = 0;
  let sessionBestStreak = 0;
  let sessionAttempts = 0;
  let sessionCorrect = 0;

  // Word List state
  let listQuery = "";
  let listFilter = "all"; // all|new|learning|mastered|weakest
  let listSort = "recent"; // recent|alpha|weakest

  // Stats state
  let statsRange = "today"; // today|week|month|all

  const styleEl = document.createElement("style");
  styleEl.textContent = PRACTICE_CSS;

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".json,application/json";
  fileInput.hidden = true;
  fileInput.setAttribute("aria-label", "Import word library JSON");
  fileInput.addEventListener("change", handleImportFile);

  function readStoredGameFontScale() {
    try {
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem(GAME_FONT_STORAGE_KEY);
        if (raw !== null && raw !== "") return Number(raw);
      }
    } catch {
      // ignore blocked storage
    }
    return undefined;
  }

  function visibleWords() {
    return filterWordsByStudyLang(words, currentStudyLang);
  }

  function showNotice(text, isError = false) {
    noticeText = isError ? `Error: ${text}` : text;
    if (noticeTimer) clearTimeout(noticeTimer);
    render();
    noticeTimer = setTimeout(() => {
      noticeText = "";
      noticeTimer = null;
      if (isOpenFlag) renderNoticeOnly();
    }, 3500);
  }

  function renderNoticeOnly() {
    const existing = container.querySelector(".lr-notice");
    if (!existing) return;
    existing.textContent = noticeText;
    existing.hidden = !noticeText;
  }

  function updateLocalWord(updated) {
    if (!updated || !updated.id) return;
    const idx = words.findIndex((w) => w.id === updated.id);
    if (idx >= 0) words[idx] = updated;
  }

  function awardPoints() {
    sessionStreak += 1;
    sessionBestStreak = Math.max(sessionBestStreak, sessionStreak);
    const pts = 10 + (sessionStreak > 1 ? 5 * (sessionStreak - 1) : 0);
    sessionScore += pts;
    return pts;
  }

  async function loadWords() {
    try {
      const list = await getAllWords();
      words = Array.isArray(list) ? list : [];
    } catch (err) {
      words = [];
      showNotice(err?.message || "Failed to load saved words", true);
    }
  }

  function handleExport() {
    exportLibraryJson()
      .then((json) => {
        const blob = new Blob([json], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "langplayer-words.json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showNotice(`Exported ${words.length} word${words.length === 1 ? "" : "s"}`);
      })
      .catch((err) => showNotice(err?.message || "Export failed", true));
  }

  async function handleImportFile() {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const result = await importLibraryJson(text);
      await loadWords();
      prepareMatchRound(true);
      prepareRecallDeck(true);
      const added = result?.added ?? 0;
      const updated = result?.updated ?? 0;
      const answers = result?.answers ?? 0;
      showNotice(
        `Imported ${added} new, ${updated} updated` +
          (answers ? `, ${answers} recorded answer${answers === 1 ? "" : "s"}` : "")
      );
    } catch (err) {
      showNotice(err?.message || "Invalid JSON file", true);
    }
  }

  function setStudyLang(code, { notify = true } = {}) {
    const next = String(code || "").trim();
    if (!next || next === currentStudyLang) return;
    currentStudyLang = next;
    detailWordId = null;
    matchLastIds = [];
    recallLastIds = [];
    prepareMatchRound(true);
    prepareRecallDeck(true);
    if (notify && typeof onStudyLang === "function") onStudyLang(next);
    if (isOpenFlag) render();
  }

  function setGameFontScale(value, { notify = true } = {}) {
    const next = clampGameFontScale(value, gameFontScale);
    const changed = next !== gameFontScale;
    gameFontScale = next;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(GAME_FONT_STORAGE_KEY, String(next));
      }
    } catch {
      // ignore blocked storage
    }
    container.style.setProperty("--game-font-scale", String(next / 100));
    if (changed && notify && typeof onGameFontScale === "function") onGameFontScale(next / 100);
    if (changed && isOpenFlag) render();
  }

  function applyOptions(opts = {}) {
    if (!opts || typeof opts !== "object") return;
    if (opts.languages !== undefined) languages = normalizeLanguages(optionValue(opts.languages));
    if (opts.studyLang !== undefined) {
      const code = String(optionValue(opts.studyLang) || "").trim();
      if (code && code !== currentStudyLang) {
        currentStudyLang = code;
        detailWordId = null;
        matchLastIds = [];
        recallLastIds = [];
        matchPairs = [];
        recallDeck = [];
      }
    }
    if (opts.gameFontScale !== undefined) {
      gameFontScale = clampGameFontScale(optionValue(opts.gameFontScale), gameFontScale);
      container.style.setProperty("--game-font-scale", String(gameFontScale / 100));
    }
  }

  // ---- Match Game ----
  function getEligibleMatchPool() {
    const eligible = [];
    for (const w of visibleWords()) {
      const m = getWordMeaning(w, matchSource);
      if (m.text) eligible.push({ word: w, meaning: m });
    }
    return eligible;
  }

  function prepareMatchRound(forceNew = false) {
    const pool = getEligibleMatchPool();
    if (pool.length < 2) {
      matchPairs = [];
      matchOrderRight = [];
      matchSelectedWordId = null;
      matchSelectedMeaningId = null;
      matchCueWordId = null;
      return;
    }
    if (!forceNew && matchPairs.length >= 2) {
      const ids = new Set(pool.map((p) => p.word.id));
      if (matchPairs.every((p) => ids.has(p.id))) return;
    }
    const picked = pickItems(pool.map((p) => p.word), matchLastIds, 4);
    const byId = new Map(pool.map((p) => [p.word.id, p]));
    matchPairs = picked.map((w) => {
      const entry = byId.get(w.id);
      return {
        id: w.id,
        word: w.word,
        wordObj: w,
        status: w.status || "new",
        meaning: entry.meaning.text,
        source: entry.meaning.source,
        matched: false,
        points: 0,
      };
    });
    matchOrderRight = shuffle(matchPairs.map((p) => p.id));
    matchLastIds = matchPairs.map((p) => p.id);
    matchSelectedWordId = null;
    matchSelectedMeaningId = null;
    matchCueWordId = matchPairs[0]?.id || null;
    matchWrongWordId = null;
    matchWrongMeaningId = null;
    matchRound += 1;
  }

  async function evaluateMatch(wordId, meaningId) {
    const pairW = matchPairs.find((p) => p.id === wordId);
    const pairM = matchPairs.find((p) => p.id === meaningId);
    if (!pairW || !pairM || pairW.matched || pairM.matched) return;

    sessionAttempts += 1;
    matchCueWordId = wordId;
    if (wordId === meaningId) {
      if (wrongFlashTimer) clearTimeout(wrongFlashTimer);
      matchWrongWordId = null;
      matchWrongMeaningId = null;
      sessionCorrect += 1;
      pairW.points = awardPoints();
      pairW.matched = true;
      matchSelectedWordId = null;
      matchSelectedMeaningId = null;
      render();
      try {
        const updated = await recordAnswer(wordId, true);
        updateLocalWord(updated);
        if (updated) {
          pairW.wordObj = updated;
          pairW.status = updated.status || pairW.status;
        }
      } catch {
        // ignore persistence errors during the round
      }
      if (isOpenFlag) render();
    } else {
      sessionStreak = 0;
      matchSelectedWordId = null;
      matchSelectedMeaningId = null;
      matchWrongWordId = wordId;
      matchWrongMeaningId = meaningId;
      render();
      if (wrongFlashTimer) clearTimeout(wrongFlashTimer);
      wrongFlashTimer = setTimeout(() => {
        matchWrongWordId = null;
        matchWrongMeaningId = null;
        wrongFlashTimer = null;
        if (isOpenFlag) render();
      }, 500);
      try {
        const updated = await recordAnswer(wordId, false);
        updateLocalWord(updated);
        if (updated) {
          pairW.wordObj = updated;
          pairW.status = updated.status || pairW.status;
        }
      } catch {
        // ignore
      }
    }
  }

  function handleSelectWord(id) {
    const pair = matchPairs.find((p) => p.id === id);
    if (!pair) return;
    matchCueWordId = id; // tapping a word always shows its cues
    if (pair.matched) {
      render();
      return;
    }
    if (matchSelectedWordId === id) {
      matchSelectedWordId = null;
      render();
      return;
    }
    matchSelectedWordId = id;
    if (matchSelectedMeaningId !== null) evaluateMatch(id, matchSelectedMeaningId);
    else render();
  }

  function handleSelectMeaning(id) {
    const pair = matchPairs.find((p) => p.id === id);
    if (!pair || pair.matched) return;
    if (matchSelectedMeaningId === id) {
      matchSelectedMeaningId = null;
      render();
      return;
    }
    matchSelectedMeaningId = id;
    if (matchSelectedWordId !== null) evaluateMatch(matchSelectedWordId, id);
    else render();
  }

  // ---- Context Recall ----
  function getEligibleRecallPool() {
    const out = [];
    for (const w of visibleWords()) {
      const m = getWordMeaning(w, "mixed");
      if (m.text) out.push({ word: w, meaning: m });
    }
    return out;
  }

  function buildRecallChoices() {
    recallChoices = [];
    const current = recallDeck[recallIndex];
    if (!current) return;
    const correctMeaning = getWordMeaning(current, "mixed");
    const pool = shuffle(getEligibleRecallPool());
    const distractors = [];
    const seen = new Set([correctMeaning.text.toLowerCase()]);
    for (const entry of pool) {
      if (entry.word.id === current.id) continue;
      const key = entry.meaning.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      distractors.push(entry);
      if (distractors.length === 3) break;
    }
    recallChoices = shuffle([
      { id: current.id, text: correctMeaning.text, source: correctMeaning.source, correct: true },
      ...distractors.map((d) => ({
        id: d.word.id,
        text: d.meaning.text,
        source: d.meaning.source,
        correct: false,
      })),
    ]);
  }

  function prepareRecallDeck(forceNew = false) {
    const pool = getEligibleRecallPool();
    if (pool.length < 2) {
      recallDeck = [];
      recallChoices = [];
      recallIndex = 0;
      recallPickIndex = -1;
      recallRevealed = false;
      recallRoundComplete = false;
      return;
    }
    if (!forceNew && recallDeck.length > 0 && !recallRoundComplete) {
      const ids = new Set(pool.map((p) => p.word.id));
      if (recallDeck.every((w) => ids.has(w.id))) {
        if (recallChoices.length === 0) buildRecallChoices();
        return;
      }
    }
    recallDeck = pickItems(pool.map((p) => p.word), recallLastIds, 4);
    recallLastIds = recallDeck.map((w) => w.id);
    recallIndex = 0;
    recallPickIndex = -1;
    recallRevealed = false;
    recallRoundComplete = false;
    buildRecallChoices();
  }

  async function handleRecallPick(choiceIdx) {
    if (recallRevealed || recallRoundComplete) return;
    const choice = recallChoices[choiceIdx];
    const current = recallDeck[recallIndex];
    if (!choice || !current) return;
    recallPickIndex = choiceIdx;
    recallRevealed = true;
    sessionAttempts += 1;
    if (choice.correct) {
      sessionCorrect += 1;
      awardPoints();
    } else {
      sessionStreak = 0;
    }
    render();
    try {
      const updated = await recordAnswer(current.id, choice.correct);
      updateLocalWord(updated);
      if (updated) recallDeck[recallIndex] = updated;
    } catch {
      // ignore
    }
    if (isOpenFlag) render();
  }

  function handleRecallNext() {
    if (recallRoundComplete) {
      prepareRecallDeck(true);
      render();
      return;
    }
    if (recallIndex + 1 >= recallDeck.length) {
      recallRoundComplete = true;
      render();
      return;
    }
    recallIndex += 1;
    recallPickIndex = -1;
    recallRevealed = false;
    buildRecallChoices();
    render();
  }

  // ---- Navigation ----
  function openDetail(wordId, returnTab) {
    detailWordId = wordId;
    detailReturnTab = returnTab || activeTab;
    render();
  }

  function closeDetail() {
    detailWordId = null;
    activeTab = normalizePracticeTab(detailReturnTab);
    if (activeTab === "match") prepareMatchRound(false);
    if (activeTab === "recall") prepareRecallDeck(false);
    render();
  }

  function switchTab(tab) {
    const mapped = mapPracticeTab(tab);
    activeTab = mapped.tab;
    if (mapped.listFilter) {
      listFilter = mapped.listFilter;
      if (mapped.listFilter === "weakest") listSort = "weakest";
    }
    detailWordId = null;
    if (activeTab === "match") prepareMatchRound(false);
    if (activeTab === "recall") prepareRecallDeck(false);
    render();
  }

  // ---- Shared rendering pieces ----
  function renderCueLines(word, { placeholders = false } = {}) {
    const list = el("div", "lr-cue-lines");
    const cues = Array.isArray(word?.cues) ? word.cues : [];
    let shown = 0;
    for (let i = 0; i < 5; i++) {
      const text = String(cues[i] || "").trim();
      if (!text && !placeholders) continue;
      shown += 1;
      const line = el("div", `lr-cue-line${i === 2 ? " is-active" : ""}`);
      if (text) appendHighlighted(line, text, word.word);
      else line.appendChild(el("span", "lr-muted", "—"));
      list.appendChild(line);
    }
    if (!shown) list.appendChild(el("div", "lr-cue-line lr-muted", "No scene lines saved for this word."));
    return list;
  }

  function renderToolbar(counts) {
    const bar = el("div", "lr-toolbar");
    const tabs = el("div", "lr-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Practice");
    const defs = [
      ["match", "Match Game", null],
      ["recall", "Context Recall", null],
      ["list", "Word List", counts.total],
      ["stats", "Stats", null],
    ];
    for (const [key, label, badgeCount] of defs) {
      const isCurrent = !detailWordId && activeTab === key;
      const btn = el("button", `lr-tab${isCurrent ? " is-active" : ""}`);
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", isCurrent ? "true" : "false");
      btn.appendChild(document.createTextNode(label));
      if (badgeCount !== null) btn.appendChild(el("span", "lr-tab-badge", String(badgeCount)));
      btn.addEventListener("click", () => switchTab(key));
      tabs.appendChild(btn);
    }

    const right = el("div", "lr-toolbar-right");

    // Study language picker (plain select).
    const langWrap = el("label", "lr-lang-picker");
    langWrap.appendChild(el("span", "", "Study language"));
    const langSel = el("select", "lr-select");
    langSel.setAttribute("aria-label", "Study language");
    const langOptions = languages.slice();
    if (!langOptions.some((l) => l.code === currentStudyLang)) {
      langOptions.unshift({ code: currentStudyLang, name: currentStudyLang });
    }
    for (const { code, name } of langOptions) {
      const opt = el("option", "", name);
      opt.value = code;
      if (code === currentStudyLang) opt.selected = true;
      langSel.appendChild(opt);
    }
    langSel.addEventListener("change", () => setStudyLang(langSel.value));
    langWrap.appendChild(langSel);
    right.appendChild(langWrap);

    // Game text size, beside the language picker, on the game tabs only.
    if (!detailWordId && (activeTab === "match" || activeTab === "recall")) {
      const fontCtl = el("div", "lr-font-ctl");
      fontCtl.setAttribute("role", "group");
      fontCtl.setAttribute("aria-label", "Game text size");
      const smaller = el("button", "lr-font-btn", "A-");
      smaller.type = "button";
      smaller.disabled = gameFontScale <= GAME_FONT_MIN;
      smaller.setAttribute("aria-label", "Smaller game text");
      smaller.addEventListener("click", () => setGameFontScale(gameFontScale - GAME_FONT_STEP));
      const pct = el("span", "lr-font-pct", `${gameFontScale}%`);
      pct.setAttribute("aria-live", "polite");
      const bigger = el("button", "lr-font-btn", "A+");
      bigger.type = "button";
      bigger.disabled = gameFontScale >= GAME_FONT_MAX;
      bigger.setAttribute("aria-label", "Larger game text");
      bigger.addEventListener("click", () => setGameFontScale(gameFontScale + GAME_FONT_STEP));
      fontCtl.append(smaller, pct, bigger);
      right.appendChild(fontCtl);
    }

    const sessionBar = el("div", "lr-session-stats");
    for (const [label, value] of [
      ["Streak", sessionStreak],
      ["Score", sessionScore],
    ]) {
      const box = el("span", "lr-stat");
      box.append(el("span", "lr-stat-label", label), el("strong", "lr-stat-value", String(value)));
      sessionBar.appendChild(box);
    }
    right.appendChild(sessionBar);

    const exportBtn = el("button", "lr-btn lr-btn-ghost", "Export");
    exportBtn.type = "button";
    exportBtn.addEventListener("click", handleExport);
    const importBtn = el("button", "lr-btn lr-btn-ghost", "Import");
    importBtn.type = "button";
    importBtn.addEventListener("click", () => fileInput.click());
    right.append(exportBtn, importBtn);

    bar.append(tabs, right);
    return bar;
  }

  // ---- Match view ----
  function renderMatchView() {
    const wrap = el("div", "lr-match lr-game");
    const pool = getEligibleMatchPool();

    const controls = el("div", "lr-filters");
    const srcGroup = el("div", "lr-filter-pills");
    srcGroup.setAttribute("role", "group");
    srcGroup.setAttribute("aria-label", "Meaning source");
    for (const [val, label] of [
      ["mixed", "Mixed"],
      ["dict", "Dictionary"],
      ["ai", "AI Context"],
    ]) {
      const btn = el("button", `lr-pill${matchSource === val ? " is-active" : ""}`, label);
      btn.type = "button";
      btn.setAttribute("aria-pressed", matchSource === val ? "true" : "false");
      btn.addEventListener("click", () => {
        if (matchSource === val) return;
        matchSource = val;
        matchLastIds = [];
        prepareMatchRound(true);
        render();
      });
      srcGroup.appendChild(btn);
    }
    const remaining = matchPairs.filter((p) => !p.matched).length;
    const remainingEl = el(
      "span",
      "lr-remaining",
      matchPairs.length
        ? `${remaining} remaining · ${pool.length} available`
        : `${pool.length} available`
    );
    const newBtn = el("button", "lr-btn lr-btn-primary", "New 4 Words");
    newBtn.type = "button";
    newBtn.disabled = pool.length < 2;
    newBtn.addEventListener("click", () => {
      prepareMatchRound(true);
      render();
    });
    controls.append(srcGroup, el("div", "lr-spacer"), remainingEl, newBtn);
    wrap.appendChild(controls);

    if (pool.length < 2 || matchPairs.length < 2) {
      const empty = el("div", "lr-empty");
      empty.appendChild(
        el("h3", "lr-empty-title", pool.length === 0 ? "No words ready to match" : "Need at least 2 words with meanings")
      );
      empty.appendChild(
        el(
          "p",
          "lr-empty-text",
          matchSource !== "mixed"
            ? "Try switching the meaning source to Mixed, or save more words from subtitles."
            : "Click words in subtitles and choose Save word to build your vocabulary."
        )
      );
      wrap.appendChild(empty);
      return wrap;
    }

    const matchedCount = matchPairs.length - remaining;
    const allMatched = remaining === 0;
    const statusRow = el("div", "lr-match-status");
    statusRow.append(
      el(
        "span",
        "lr-muted",
        allMatched
          ? "All matched — nice work."
          : "Tap a word, then its meaning. You can also drag a word onto its meaning."
      ),
      el("span", "lr-muted", `${matchedCount}/${matchPairs.length} matched`)
    );
    wrap.appendChild(statusRow);

    // Word tiles (up to 4, larger and colourful).
    wrap.appendChild(el("div", "lr-col-heading", "Words"));
    const tiles = el("div", "lr-tiles");
    matchPairs.forEach((pair, i) => {
      const cls = ["lr-tile", MATCH_TILE_CLASSES[i % MATCH_TILE_CLASSES.length]];
      if (pair.matched) cls.push("is-matched");
      else if (matchWrongWordId === pair.id) cls.push("is-wrong");
      else if (matchSelectedWordId === pair.id) cls.push("is-selected");
      const btn = el("button", cls.join(" "));
      btn.type = "button";
      btn.setAttribute("aria-pressed", matchSelectedWordId === pair.id ? "true" : "false");
      btn.appendChild(el("span", "lr-tile-word", pair.word));
      const meta = el("span", "lr-tile-meta");
      if (pair.matched) {
        meta.append(el("span", "", "✓ Matched"), el("span", "lr-tile-points", `+${pair.points}`));
      } else {
        meta.appendChild(makeBadge(pair.status));
      }
      btn.appendChild(meta);
      btn.addEventListener("click", () => handleSelectWord(pair.id));
      if (!pair.matched) {
        btn.draggable = true;
        btn.addEventListener("dragstart", (e) => {
          dragWordId = pair.id;
          matchCueWordId = pair.id;
          try {
            e.dataTransfer.setData("text/plain", pair.id);
            e.dataTransfer.effectAllowed = "move";
          } catch {
            // drag still works via dragWordId
          }
        });
        btn.addEventListener("dragend", () => {
          dragWordId = null;
          container.querySelectorAll(".lr-def-box.is-drag-over").forEach((n) => n.classList.remove("is-drag-over"));
        });
      }
      tiles.appendChild(btn);
    });
    wrap.appendChild(tiles);

    // Definition boxes (text scrolls inside each box).
    wrap.appendChild(el("div", "lr-col-heading", "Meanings"));
    const defs = el("div", "lr-defs");
    const byId = new Map(matchPairs.map((p) => [p.id, p]));
    for (const id of matchOrderRight) {
      const pair = byId.get(id);
      if (!pair) continue;
      const cls = ["lr-def-box"];
      if (pair.matched) cls.push("is-matched");
      else if (matchWrongMeaningId === pair.id) cls.push("is-wrong");
      else if (matchSelectedMeaningId === pair.id) cls.push("is-selected");
      const box = el("div", cls.join(" "));
      box.setAttribute("role", "button");
      box.tabIndex = pair.matched ? -1 : 0;
      box.setAttribute("aria-pressed", matchSelectedMeaningId === pair.id ? "true" : "false");
      box.setAttribute("aria-label", `Meaning: ${firstLine(pair.meaning)}`);
      const meta = el("div", "lr-match-meta");
      meta.appendChild(el("span", "lr-match-source", sourceLabel(pair.source)));
      if (pair.matched) meta.appendChild(el("span", "lr-match-matched-word", `✓ ${pair.word}`));
      const scroll = el("div", "lr-def-scroll");
      scroll.appendChild(el("div", "lr-match-def", pair.meaning));
      box.append(meta, scroll);
      if (!pair.matched) {
        box.addEventListener("click", () => handleSelectMeaning(pair.id));
        box.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleSelectMeaning(pair.id);
          }
        });
        box.addEventListener("dragover", (e) => {
          e.preventDefault();
          try {
            e.dataTransfer.dropEffect = "move";
          } catch {
            // ignore
          }
          box.classList.add("is-drag-over");
        });
        box.addEventListener("dragleave", () => box.classList.remove("is-drag-over"));
        box.addEventListener("drop", (e) => {
          e.preventDefault();
          box.classList.remove("is-drag-over");
          let droppedId = dragWordId;
          try {
            droppedId = e.dataTransfer.getData("text/plain") || droppedId;
          } catch {
            // keep dragWordId
          }
          dragWordId = null;
          if (droppedId) evaluateMatch(droppedId, pair.id);
        });
      }
      defs.appendChild(box);
    }
    wrap.appendChild(defs);

    // Cues for the tapped/selected word.
    const cuePair =
      matchPairs.find((p) => p.id === matchCueWordId) ||
      matchPairs.find((p) => !p.matched) ||
      matchPairs[0];
    if (cuePair) {
      const cuesBox = el("section", "lr-cues");
      cuesBox.setAttribute("aria-label", `Cues for ${cuePair.word}`);
      const head = el("div", "lr-cues-head");
      head.append(
        el("span", "lr-cues-title", "Cues"),
        el("span", "lr-cues-word", cuePair.word),
        makeSpeakerButton(cuePair.wordObj),
        el("span", "lr-muted", "Tap a word above to see its scene lines.")
      );
      cuesBox.append(head, renderCueLines(cuePair.wordObj));
      wrap.appendChild(cuesBox);
    }

    if (allMatched) {
      const doneBar = el("div", "lr-round-complete");
      doneBar.appendChild(el("span", "", "All pairs matched! Ready for another set?"));
      const againBtn = el("button", "lr-btn lr-btn-primary", "New 4 Words");
      againBtn.type = "button";
      againBtn.addEventListener("click", () => {
        prepareMatchRound(true);
        render();
      });
      doneBar.appendChild(againBtn);
      wrap.appendChild(doneBar);
    }
    return wrap;
  }

  // ---- Context Recall view ----
  function renderRecallView() {
    const wrap = el("div", "lr-recall lr-game");
    const pool = getEligibleRecallPool();

    if (pool.length < 2 || recallDeck.length === 0) {
      const empty = el("div", "lr-empty");
      empty.appendChild(el("h3", "lr-empty-title", "Need at least 2 words with meanings"));
      empty.appendChild(
        el("p", "lr-empty-text", "Save more words with definitions from subtitles to practice context recall.")
      );
      wrap.appendChild(empty);
      return wrap;
    }

    if (recallRoundComplete) {
      const card = el("div", "lr-card lr-empty");
      card.appendChild(el("h3", "lr-empty-title", "Context Recall round complete!"));
      const acc =
        sessionAttempts > 0 ? `${Math.round((sessionCorrect / sessionAttempts) * 100)}%` : "—";
      card.appendChild(
        el("p", "lr-empty-text", `Score: ${sessionScore} · Streak: ${sessionStreak} · Accuracy: ${acc}`)
      );
      const nextBtn = el("button", "lr-btn lr-btn-primary", "Start New Round");
      nextBtn.type = "button";
      nextBtn.addEventListener("click", () => {
        prepareRecallDeck(true);
        render();
      });
      card.appendChild(nextBtn);
      wrap.appendChild(card);
      return wrap;
    }

    const current = recallDeck[recallIndex];
    if (!current) return wrap;

    const layout = el("div", "lr-recall-layout");
    const main = el("div", "lr-card lr-recall-main");

    const top = el("div", "lr-recall-top");
    top.append(
      makeBadge(current.status || "new"),
      el("span", "lr-muted", `Card ${recallIndex + 1} of ${recallDeck.length}`),
      el("div", "lr-spacer")
    );
    if (typeof onReplayCue === "function") {
      const replayBtn = el("button", "lr-btn lr-btn-ghost", "Replay cue");
      replayBtn.type = "button";
      replayBtn.addEventListener("click", () => onReplayCue(current));
      top.appendChild(replayBtn);
    } else {
      const listenBtn = el("button", "lr-btn lr-btn-ghost", "Listen pronunciation");
      listenBtn.type = "button";
      listenBtn.setAttribute("aria-label", `Pronounce ${current.word}`);
      listenBtn.addEventListener("click", () => speakEntry(current));
      top.appendChild(listenBtn);
    }
    main.appendChild(top);

    const wordHead = el("div", "lr-recall-head");
    wordHead.appendChild(el("div", "lr-recall-word", current.word || ""));
    if (current.phonetic) wordHead.appendChild(el("div", "lr-recall-phonetic", current.phonetic));
    wordHead.appendChild(makeSpeakerButton(current));
    main.appendChild(wordHead);
    main.appendChild(el("div", "lr-muted", "What does this word mean in the scene?"));

    const choicesWrap = el("div", "lr-choices");
    recallChoices.forEach((choice, idx) => {
      const cls = ["lr-choice"];
      if (recallRevealed) {
        if (choice.correct) cls.push("is-correct");
        else if (idx === recallPickIndex) cls.push("is-wrong");
        else cls.push("is-dim");
      }
      const btn = el("button", cls.join(" "));
      btn.type = "button";
      btn.disabled = recallRevealed;
      const src = sourceLabel(choice.source);
      if (src) btn.appendChild(el("span", "lr-choice-source", src));
      btn.appendChild(el("span", "lr-choice-text", choice.text));
      btn.addEventListener("click", () => handleRecallPick(idx));
      choicesWrap.appendChild(btn);
    });
    main.appendChild(choicesWrap);

    const footer = el("div", "lr-recall-footer");
    const detailsBtn = el("button", "lr-btn lr-btn-ghost", "Open Word Details");
    detailsBtn.type = "button";
    detailsBtn.addEventListener("click", () => openDetail(current.id, "recall"));
    footer.appendChild(detailsBtn);
    footer.appendChild(el("div", "lr-spacer"));
    if (recallRevealed) {
      const picked = recallChoices[recallPickIndex];
      footer.appendChild(
        el(
          "span",
          picked?.correct ? "lr-feedback-ok" : "lr-feedback-err",
          picked?.correct ? "Correct!" : "Not quite — the right meaning is highlighted."
        )
      );
    } else {
      footer.appendChild(el("span", "lr-muted", "Pick the best meaning"));
    }
    const nextBtn = el("button", "lr-btn lr-btn-primary", "Next");
    nextBtn.type = "button";
    nextBtn.disabled = !recallRevealed;
    nextBtn.addEventListener("click", handleRecallNext);
    footer.appendChild(nextBtn);
    main.appendChild(footer);

    // Side: Scene Cues + Word Progress.
    const side = el("div", "lr-side");
    const sceneBox = el("section", "lr-card");
    sceneBox.setAttribute("aria-label", "Scene cues");
    sceneBox.appendChild(el("div", "lr-side-title", "Scene Cues"));
    sceneBox.appendChild(renderCueLines(current, { placeholders: true }));
    side.appendChild(sceneBox);

    const progressBox = el("section", "lr-card");
    progressBox.setAttribute("aria-label", "Word progress");
    progressBox.appendChild(el("div", "lr-side-title", "Word Progress"));
    const grid = el("div", "lr-progress-grid");
    for (const [label, value] of [
      ["Right", Number(current.correctCount) || 0],
      ["Wrong", Number(current.wrongCount) || 0],
      ["Streak", Number(current.consecutiveCorrect) || 0],
    ]) {
      const cell = el("div", "lr-progress-cell");
      cell.append(el("span", "lr-progress-value", String(value)), el("span", "lr-progress-label", label));
      grid.appendChild(cell);
    }
    progressBox.appendChild(grid);
    side.appendChild(progressBox);

    layout.append(main, side);
    wrap.appendChild(layout);
    return wrap;
  }

  // ---- Word List view ----
  function renderListView() {
    const wrap = el("div", "lr-list-view");
    const counts = countWordsByStatus(visibleWords());

    const controls = el("div", "lr-list-toolbar");
    const search = el("input", "lr-search");
    search.type = "search";
    search.placeholder = "Search word, cue, or definition…";
    search.value = listQuery;
    search.setAttribute("aria-label", "Search saved words");

    const rowsContainer = el("div", "lr-list");
    search.addEventListener("input", () => {
      listQuery = search.value;
      renderListRowsOnly(rowsContainer);
    });

    const pills = el("div", "lr-filter-pills");
    pills.setAttribute("role", "group");
    pills.setAttribute("aria-label", "Filter words");
    for (const [val, label, count] of [
      ["all", "All", counts.total],
      ["new", "New", counts.new],
      ["learning", "Learning", counts.learning],
      ["mastered", "Mastered", counts.mastered],
      ["weakest", "Weakest", counts.weakest],
    ]) {
      const btn = el("button", `lr-pill${listFilter === val ? " is-active" : ""}`);
      btn.type = "button";
      btn.setAttribute("aria-pressed", listFilter === val ? "true" : "false");
      btn.append(document.createTextNode(label), el("span", "lr-pill-count", String(count)));
      btn.addEventListener("click", () => {
        listFilter = val;
        if (val === "weakest") listSort = "weakest";
        render();
      });
      pills.appendChild(btn);
    }

    const sortSel = el("select", "lr-select lr-sort");
    sortSel.setAttribute("aria-label", "Sort words");
    for (const [val, label] of [
      ["recent", "Recently Saved"],
      ["alpha", "A–Z"],
      ["weakest", "Weakest"],
    ]) {
      const opt = el("option", "", label);
      opt.value = val;
      if (listSort === val) opt.selected = true;
      sortSel.appendChild(opt);
    }
    sortSel.addEventListener("change", () => {
      listSort = sortSel.value;
      renderListRowsOnly(rowsContainer);
    });

    const exportBtn = el("button", "lr-btn", "Export JSON");
    exportBtn.type = "button";
    exportBtn.addEventListener("click", handleExport);
    const importBtn = el("button", "lr-btn", "Import JSON");
    importBtn.type = "button";
    importBtn.addEventListener("click", () => fileInput.click());

    controls.append(search, pills, sortSel, exportBtn, importBtn);
    renderListRowsOnly(rowsContainer);
    wrap.append(controls, rowsContainer);
    return wrap;
  }

  function renderListRowsOnly(rowsContainer) {
    rowsContainer.textContent = "";
    const filtered = filterAndSortWords(visibleWords(), {
      filter: listFilter,
      query: listQuery,
      sort: listSort,
    });
    if (filtered.length === 0) {
      const empty = el("div", "lr-empty");
      if (visibleWords().length === 0) {
        empty.appendChild(el("h3", "lr-empty-title", "No saved words yet"));
        empty.appendChild(
          el("p", "lr-empty-text", "Click a word in any subtitle and choose Save word to start building your list.")
        );
      } else if (listFilter === "weakest") {
        empty.appendChild(el("h3", "lr-empty-title", "No weak words right now"));
        empty.appendChild(
          el("p", "lr-empty-text", "Words you miss in Match Game or Context Recall will show up here for extra practice.")
        );
      } else {
        empty.appendChild(el("h3", "lr-empty-title", "No matching words"));
        empty.appendChild(el("p", "lr-empty-text", "Try clearing the search or choosing a different filter."));
      }
      rowsContainer.appendChild(empty);
      return;
    }

    for (const w of filtered) {
      const row = el("div", "lr-row");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.setAttribute("aria-label", `Open details for ${w.word || "word"}`);

      const main = el("div", "lr-row-main");
      const titleLine = el("div", "lr-row-word-line");
      titleLine.appendChild(el("span", "lr-row-word", w.word || ""));
      titleLine.appendChild(makeSpeakerButton(w));
      if (w.phonetic) titleLine.appendChild(el("span", "lr-row-phonetic", w.phonetic));
      main.appendChild(titleLine);

      const cues = Array.isArray(w.cues) ? w.cues : [];
      const cue = String(cues[2] || "").trim() || String(cues.find((c) => String(c || "").trim()) || "").trim();
      if (cue) {
        const cueEl = el("div", "lr-row-cue");
        appendHighlighted(cueEl, cue, w.word);
        main.appendChild(cueEl);
      }
      const meaning = getWordMeaning(w, "mixed");
      const pos = extractPos(w);
      if (meaning.text || pos) {
        const sub = el("div", "lr-row-sub");
        if (pos) sub.appendChild(el("span", "lr-pos", pos));
        if (meaning.text) sub.appendChild(el("span", "", firstLine(meaning.text)));
        main.appendChild(sub);
      }

      const meta = el("div", "lr-row-meta");
      meta.appendChild(makeBadge(w.status || "new"));
      const rightCount = Number(w.correctCount) || 0;
      const wrongCount = Number(w.wrongCount) || 0;
      const streak = Number(w.consecutiveCorrect) || 0;
      const numbers = el("div", "lr-row-numbers");
      numbers.append(
        el("span", "", "Matches"),
        el("span", "lr-score-right", `${rightCount}R`),
        el("span", "lr-score-wrong", `${wrongCount}W`),
        el("span", "", `Streak ${streak}`)
      );
      meta.appendChild(numbers);
      const dateStr = formatDate(w.createdAt || w.updatedAt);
      if (dateStr) meta.appendChild(el("span", "lr-row-date", `Saved ${dateStr}`));

      row.append(main, meta, el("span", "lr-row-chevron", "›"));
      row.addEventListener("click", () => openDetail(w.id, "list"));
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openDetail(w.id, "list");
        }
      });
      rowsContainer.appendChild(row);
    }
  }

  // ---- Stats view ----
  function renderStatsView() {
    const wrap = el("div", "lr-stats-view");
    const list = visibleWords();
    const stats = computePracticeStats(list, {
      score: sessionScore,
      streak: sessionStreak,
      bestStreak: sessionBestStreak,
      attempts: sessionAttempts,
      correct: sessionCorrect,
    });
    const answers = getAnswerLog();

    const grid = el("div", "lr-stats-grid");
    const cards = [
      ["Saved", stats.total, "words in this language"],
      ["Streak", stats.sessionStreak, `this session · best ${stats.sessionBestStreak}`],
      ["Score", stats.sessionScore, "this session"],
      [
        "Accuracy",
        stats.accuracyPct === null ? "—" : `${stats.accuracyPct}%`,
        stats.attempts ? `${stats.right} right · ${stats.wrong} wrong` : "no answers yet",
      ],
      ["New", stats.new, "not practised yet"],
      ["Learning", stats.learning, "on the way"],
      ["Mastered", stats.mastered, "3 right in a row"],
    ];
    for (const [label, value, sub] of cards) {
      const card = el("div", "lr-stats-card");
      card.append(
        el("span", "lr-stats-value", String(value)),
        el("span", "lr-stats-label", label),
        el("span", "lr-stats-sub", sub)
      );
      grid.appendChild(card);
    }
    wrap.appendChild(grid);

    const chartCard = el("section", "lr-card");
    chartCard.setAttribute("aria-label", "Progress over time");
    const head = el("div", "lr-chart-head");
    head.appendChild(el("span", "lr-chart-title", "Progress over time"));
    const rangePills = el("div", "lr-filter-pills");
    rangePills.setAttribute("role", "group");
    rangePills.setAttribute("aria-label", "Progress range");
    for (const [val, label] of [
      ["today", "Today"],
      ["week", "Week"],
      ["month", "Month"],
      ["all", "All Time"],
    ]) {
      const btn = el("button", `lr-pill${statsRange === val ? " is-active" : ""}`, label);
      btn.type = "button";
      btn.setAttribute("aria-pressed", statsRange === val ? "true" : "false");
      btn.addEventListener("click", () => {
        statsRange = val;
        render();
      });
      rangePills.appendChild(btn);
    }
    head.appendChild(rangePills);
    chartCard.appendChild(head);

    const legend = el("div", "lr-chart-legend");
    const legendItem = (cls, text) => {
      const item = el("span", "");
      item.appendChild(el("span", `lr-legend-swatch ${cls}`));
      item.appendChild(document.createTextNode(text));
      return item;
    };
    legend.append(legendItem("", "Saved words"), legendItem("lr-legend-answers", "Answers recorded"));
    chartCard.appendChild(legend);

    chartCard.appendChild(renderProgressChart(list, answers, statsRange));
    chartCard.appendChild(
      el(
        "p",
        "lr-chart-note",
        answers.length
          ? `Answers are recorded from now on (${answers.length} recorded so far) — answers from before this was added are not in the answer line. Saved words are counted from when each word was saved.`
          : "Answers are recorded from now on — play Match Game or Context Recall and your answers will appear here. Saved words are counted from when each word was saved."
      )
    );
    wrap.appendChild(chartCard);
    return wrap;
  }

  function renderProgressChart(list, answers, range) {
    const series = buildProgressSeries(list, answers, range);
    const W = 640;
    const H = 240;
    const padL = 38;
    const padR = 14;
    const padT = 14;
    const padB = 30;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const t0 = series[0]?.t || Date.now();
    const t1 = series[series.length - 1]?.t || t0 + 1;
    const yMax = Math.max(1, ...series.map((p) => Math.max(p.saved, p.answers)));
    const x = (t) => padL + (t1 > t0 ? ((t - t0) / (t1 - t0)) * innerW : innerW);
    const y = (v) => padT + innerH - (v / yMax) * innerH;

    const stepPath = (key) => {
      let d = "";
      series.forEach((p, i) => {
        if (i === 0) d += `M ${x(p.t).toFixed(1)} ${y(p[key]).toFixed(1)}`;
        else d += ` H ${x(p.t).toFixed(1)} V ${y(p[key]).toFixed(1)}`;
      });
      return d;
    };

    const fmtTick = (t) => {
      const d = new Date(t);
      try {
        return range === "today"
          ? d.toLocaleTimeString(undefined, { hour: "numeric" })
          : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      } catch {
        return d.toISOString().slice(0, 10);
      }
    };

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "lr-chart");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("role", "img");
    const last = series[series.length - 1] || { saved: 0, answers: 0 };
    svg.setAttribute(
      "aria-label",
      `Progress chart: ${last.saved} saved words and ${last.answers} recorded answers in total.`
    );
    const add = (tag, attrs, text) => {
      const node = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      if (text !== undefined) node.textContent = text;
      svg.appendChild(node);
      return node;
    };

    for (let i = 0; i <= 4; i++) {
      const v = (yMax * i) / 4;
      const yy = y(v);
      add("line", { x1: padL, x2: W - padR, y1: yy, y2: yy, stroke: "#e7e5e0", "stroke-width": 1 });
      add(
        "text",
        { x: padL - 7, y: yy + 4, "text-anchor": "end", "font-size": 11, fill: "#a8a29e" },
        String(Math.round(v))
      );
    }
    // Area under the saved-words line.
    const savedPath = stepPath("saved");
    add("path", {
      d: `${savedPath} L ${x(t1).toFixed(1)} ${y(0).toFixed(1)} L ${x(t0).toFixed(1)} ${y(0).toFixed(1)} Z`,
      fill: "rgba(23,23,23,0.06)",
      stroke: "none",
    });
    add("path", {
      d: stepPath("answers"),
      fill: "none",
      stroke: "#a8a29e",
      "stroke-width": 2,
      "stroke-dasharray": "5 4",
      "stroke-linejoin": "round",
    });
    add("path", {
      d: savedPath,
      fill: "none",
      stroke: "#171717",
      "stroke-width": 2.5,
      "stroke-linejoin": "round",
    });
    add("circle", { cx: x(t1), cy: y(last.saved), r: 4, fill: "#171717" });
    add("circle", { cx: x(t1), cy: y(last.answers), r: 3.5, fill: "#a8a29e" });
    add(
      "text",
      { x: padL, y: H - 8, "font-size": 11, fill: "#a8a29e" },
      fmtTick(t0)
    );
    add(
      "text",
      { x: W - padR, y: H - 8, "text-anchor": "end", "font-size": 11, fill: "#a8a29e" },
      range === "today" ? "Now" : fmtTick(t1)
    );
    return svg;
  }

  // ---- Word detail (kept) ----
  function renderDetailView() {
    const word = words.find((w) => w.id === detailWordId);
    if (!word) {
      detailWordId = null;
      return renderListView();
    }
    const wrap = el("div", "lr-detail");

    const topBar = el("div", "lr-detail-nav");
    const backLabel =
      detailReturnTab === "recall"
        ? "← Back to Context Recall"
        : detailReturnTab === "match"
          ? "← Back to Match Game"
          : "← Back to Word List";
    const backBtn = el("button", "lr-btn lr-btn-ghost", backLabel);
    backBtn.type = "button";
    backBtn.addEventListener("click", closeDetail);

    const actions = el("div", "lr-detail-actions");
    const speakBtn = el("button", "lr-btn lr-btn-ghost", "Listen");
    speakBtn.type = "button";
    speakBtn.addEventListener("click", () => speakEntry(word));
    actions.appendChild(speakBtn);
    if (typeof onReplayCue === "function") {
      const replayBtn = el("button", "lr-btn lr-btn-ghost", "Replay cue");
      replayBtn.type = "button";
      replayBtn.addEventListener("click", () => onReplayCue(word));
      actions.appendChild(replayBtn);
    }
    if (typeof onShowWord === "function") {
      const showBtn = el("button", "lr-btn lr-btn-ghost", "Show in Player");
      showBtn.type = "button";
      showBtn.addEventListener("click", () => onShowWord(word));
      actions.appendChild(showBtn);
    }
    const delBtn = el("button", "lr-btn lr-btn-danger", "Delete");
    delBtn.type = "button";
    delBtn.addEventListener("click", async () => {
      const ok =
        typeof window.confirm === "function"
          ? window.confirm(`Delete "${word.word}" from your saved words?`)
          : true;
      if (!ok) return;
      try {
        await deleteWord(word.id);
        words = words.filter((w) => w.id !== word.id);
        matchPairs = matchPairs.filter((p) => p.id !== word.id);
        matchOrderRight = matchOrderRight.filter((id) => id !== word.id);
        recallDeck = recallDeck.filter((w) => w.id !== word.id);
        if (recallIndex >= recallDeck.length) recallIndex = Math.max(0, recallDeck.length - 1);
        detailWordId = null;
        showNotice(`Deleted "${word.word}"`);
      } catch (err) {
        showNotice(err?.message || "Failed to delete word", true);
      }
    });
    actions.appendChild(delBtn);
    topBar.append(backBtn, actions);
    wrap.appendChild(topBar);

    const header = el("div", "lr-detail-header");
    const titleWrap = el("div", "lr-detail-title-wrap");
    titleWrap.appendChild(el("h3", "lr-detail-title", word.word || ""));
    titleWrap.appendChild(makeSpeakerButton(word));
    if (word.phonetic) titleWrap.appendChild(el("span", "lr-detail-phonetic", word.phonetic));
    const pos = extractPos(word);
    if (pos) titleWrap.appendChild(el("span", "lr-pos", pos));
    header.append(titleWrap, makeBadge(word.status || "new"));
    wrap.appendChild(header);

    const rightCount = Number(word.correctCount) || 0;
    const wrongCount = Number(word.wrongCount) || 0;
    const attempts = rightCount + wrongCount;
    const accPct = attempts > 0 ? `${Math.round((rightCount / attempts) * 100)}%` : "—";
    const streak = Number(word.consecutiveCorrect) || 0;
    const statsGrid = el("div", "lr-detail-stats");
    for (const [label, val] of [
      ["Right", String(rightCount)],
      ["Wrong", String(wrongCount)],
      ["Accuracy", accPct],
      ["Streak", `${Math.min(streak, 3)}/3`],
    ]) {
      const box = el("div", "lr-card lr-stat-card");
      box.append(el("span", "lr-stat-label", label), el("strong", "lr-stat-big", val));
      statsGrid.appendChild(box);
    }
    wrap.appendChild(statsGrid);

    const dictSec = el("div", "lr-card");
    dictSec.appendChild(el("div", "lr-section-label", "Dictionary Definition"));
    dictSec.appendChild(
      el("p", `lr-detail-text${word.dictDef ? "" : " lr-muted"}`, word.dictDef || "No dictionary definition saved.")
    );
    wrap.appendChild(dictSec);

    const aiSec = el("div", "lr-card");
    aiSec.appendChild(el("div", "lr-section-label", "AI Context Meaning"));
    aiSec.appendChild(
      el("p", `lr-detail-text${word.contextDef ? "" : " lr-muted"}`, word.contextDef || "No AI context explanation saved.")
    );
    wrap.appendChild(aiSec);

    if (word.translation) {
      const trSec = el("div", "lr-card");
      trSec.appendChild(el("div", "lr-section-label", "Translation"));
      trSec.appendChild(el("p", "lr-detail-text", word.translation));
      wrap.appendChild(trSec);
    }

    const ctxSec = el("div", "lr-card");
    ctxSec.appendChild(el("div", "lr-section-label", "Scene Cues (5 lines)"));
    const ctxList = el("div", "lr-context");
    const cues = Array.isArray(word.cues) ? word.cues : [];
    for (let i = 0; i < 5; i++) {
      const text = String(cues[i] || "").trim();
      const line = el("div", `lr-context-line${i === 2 ? " is-active" : ""}`);
      line.appendChild(el("span", "lr-context-num", i === 2 ? "Line 3" : String(i + 1)));
      const textEl = el("span", `lr-context-text${text ? "" : " lr-muted"}`);
      if (text) appendHighlighted(textEl, text, word.word);
      else textEl.textContent = "—";
      line.appendChild(textEl);
      ctxList.appendChild(line);
    }
    ctxSec.appendChild(ctxList);
    wrap.appendChild(ctxSec);

    const metaParts = [];
    if (word.sourceName) metaParts.push(`Source: ${word.sourceName}`);
    const ts = formatTimestamp(word.cueStartMs);
    if (ts) metaParts.push(`Time: ${ts}`);
    const saved = formatDate(word.createdAt);
    if (saved) metaParts.push(`Saved: ${saved}`);
    if (word.studyLang) metaParts.push(`Language: ${word.studyLang}`);
    if (metaParts.length) wrap.appendChild(el("div", "lr-detail-meta", metaParts.join("  ·  ")));
    return wrap;
  }

  // ---- Render / lifecycle ----
  function render() {
    if (!isOpenFlag) return;
    container.classList.add("lr-practice");
    container.style.setProperty("--game-font-scale", String(gameFontScale / 100));
    const counts = countWordsByStatus(visibleWords());
    container.textContent = "";
    container.append(styleEl, fileInput);

    const notice = el("div", "lr-notice", noticeText);
    notice.setAttribute("role", "status");
    notice.hidden = !noticeText;

    const body = el("div", "lr-body");
    if (detailWordId) body.appendChild(renderDetailView());
    else if (activeTab === "match") body.appendChild(renderMatchView());
    else if (activeTab === "recall") body.appendChild(renderRecallView());
    else if (activeTab === "stats") body.appendChild(renderStatsView());
    else body.appendChild(renderListView());

    container.append(renderToolbar(counts), notice, body);
  }

  function onKeyDown(e) {
    if (!isOpenFlag) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (detailWordId) closeDetail();
      else if (typeof onClose === "function") onClose();
      else close();
    }
  }

  async function open(tab = "match", opts) {
    applyOptions(opts);
    // Also pick up fresh option getters (e.g. study language changed in
    // Settings while Practice was closed). Plain values are only the
    // initial state — re-reading them would undo picker changes.
    if (typeof options.studyLang === "function" && opts?.studyLang === undefined) {
      applyOptions({ studyLang: options.studyLang() });
    }
    if (typeof options.languages === "function" && opts?.languages === undefined) {
      languages = normalizeLanguages(options.languages());
    }
    if (typeof options.gameFontScale === "function" && opts?.gameFontScale === undefined) {
      applyOptions({ gameFontScale: options.gameFontScale() });
    }
    const mapped = mapPracticeTab(tab);
    activeTab = mapped.tab;
    if (mapped.listFilter) {
      listFilter = mapped.listFilter;
      if (mapped.listFilter === "weakest") listSort = "weakest";
    }
    if (activeTab === "list") listQuery = ""; // fresh entry: no stale search
    detailWordId = null;
    isOpenFlag = true;
    container.hidden = false;
    container.tabIndex = -1;
    container.removeEventListener("keydown", onKeyDown);
    container.addEventListener("keydown", onKeyDown);
    await loadWords();
    prepareMatchRound(false);
    prepareRecallDeck(false);
    render();
    try {
      container.focus({ preventScroll: true });
    } catch {
      // ignore focus errors
    }
  }

  function close() {
    if (!isOpenFlag && container.hidden) return;
    isOpenFlag = false;
    if (wrongFlashTimer) clearTimeout(wrongFlashTimer);
    matchWrongWordId = null;
    matchWrongMeaningId = null;
    container.removeEventListener("keydown", onKeyDown);
    container.hidden = true;
  }

  async function refresh(opts) {
    applyOptions(opts);
    await loadWords();
    if (activeTab === "match") prepareMatchRound(false);
    if (activeTab === "recall") prepareRecallDeck(false);
    if (isOpenFlag) render();
  }

  function isOpen() {
    return isOpenFlag;
  }

  function getState() {
    return {
      activeTab,
      studyLang: currentStudyLang,
      gameFontScale: gameFontScale / 100,
      gameFontScalePercent: gameFontScale,
      listFilter,
      listSort,
      detailWordId,
      sessionScore,
      sessionStreak,
    };
  }

  return { open, close, refresh, isOpen, setStudyLang, setGameFontScale, getState };
}
