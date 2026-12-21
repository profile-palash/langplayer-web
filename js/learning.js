import {
  getAllWords,
  deleteWord,
  recordAnswer,
  exportLibraryJson,
  importLibraryJson,
} from "./wordstore.js";

const RANGE_MS = {
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
  quarter: 90 * 24 * 60 * 60 * 1000,
};

const VALID_TABS = new Set(["match", "recall", "saved", "weak"]);

function normalizeTab(tab) {
  if (tab === "list") return "saved";
  return VALID_TABS.has(tab) ? tab : "match";
}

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
    if (match.index > last) {
      parent.appendChild(document.createTextNode(raw.slice(last, match.index)));
    }
    const mark = document.createElement("mark");
    mark.className = "lr-hl";
    mark.textContent = match[0];
    parent.appendChild(mark);
    last = match.index + match[0].length;
    if (match[0].length === 0) break;
  }
  if (last < raw.length) {
    parent.appendChild(document.createTextNode(raw.slice(last)));
  }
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
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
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
  return el("span", `lr-badge lr-badge-${norm}`, statusLabel(norm));
}

function getWordMeaning(word, mode = "mixed") {
  const ai = String(word?.contextDef || "").trim();
  const dict = String(word?.dictDef || "").trim();
  const tr = String(word?.translation || "").trim();

  if (mode === "ai") {
    return ai ? { text: ai, source: "ai" } : { text: "", source: "" };
  }
  if (mode === "dict") {
    return dict ? { text: dict, source: "dict" } : { text: "", source: "" };
  }
  if (ai) return { text: ai, source: "ai" };
  if (dict) return { text: dict, source: "dict" };
  if (tr) return { text: tr, source: "translation" };
  return { text: "", source: "" };
}

function sourceLabel(source) {
  if (source === "ai") return "AI Context";
  if (source === "dict") return "Dictionary";
  if (source === "translation") return "Translation";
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

function filterByRange(words, range) {
  if (!range || range === "all") return words.slice();
  const span = RANGE_MS[range];
  if (!span) return words.slice();
  const cutoff = Date.now() - span;
  return words.filter((w) => {
    const ts = new Date(w.createdAt || w.updatedAt || 0).getTime();
    return Number.isFinite(ts) && ts >= cutoff;
  });
}

function wrongRatio(word) {
  const right = Number(word.correctCount) || 0;
  const wrong = Number(word.wrongCount) || 0;
  const total = right + wrong;
  return total > 0 ? wrong / total : 0;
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
      if (p && typeof p.catch === "function") {
        p.catch(() => fallbackSpeak(text, word.studyLang));
      }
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

export function createLearningController({ container, onClose, onShowWord } = {}) {
  if (!container) {
    throw new Error("createLearningController requires a container element");
  }

  let isOpenFlag = false;
  let activeTab = "match";
  let detailWordId = null;
  let detailReturnTab = "saved";
  let words = [];
  let noticeText = "";
  let noticeTimer = null;
  let wrongFlashTimer = null;

  // Match game state
  let matchRange = "all";
  let matchSource = "mixed";
  let matchPairs = []; // [{ id, word, meaning, source, matched, points }]
  let matchOrderRight = []; // shuffled ids
  let matchSelectedWordId = null;
  let matchSelectedMeaningId = null;
  let matchWrongWordId = null;
  let matchWrongMeaningId = null;
  let matchLastIds = [];
  let matchRound = 0;

  // Recall quiz state
  let recallDeck = [];
  let recallIndex = 0;
  let recallChoices = []; // [{ id, text, source, correct }]
  let recallPickIndex = -1;
  let recallRevealed = false;
  let recallHintOpen = false;
  let recallLastIds = [];
  let recallRoundComplete = false;

  // Shared session stats
  let sessionScore = 0;
  let sessionStreak = 0;
  let sessionAttempts = 0;
  let sessionCorrect = 0;

  // Saved / Weak list state
  let listQuery = "";
  let listStatus = "all";
  let listSort = "recent";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".json,application/json";
  fileInput.hidden = true;
  fileInput.setAttribute("aria-label", "Import word library JSON");
  fileInput.addEventListener("change", handleImportFile);

  function showNotice(text, isError = false) {
    noticeText = isError ? `Error: ${text}` : text;
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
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
    if (noticeText) {
      existing.textContent = noticeText;
      existing.hidden = false;
    } else {
      existing.textContent = "";
      existing.hidden = true;
    }
  }

  function getCounts() {
    let n = 0;
    let l = 0;
    let m = 0;
    let w = 0;
    for (const item of words) {
      if (item.status === "mastered") m++;
      else if (item.status === "learning") l++;
      else n++;
      if ((Number(item.wrongCount) || 0) > 0) w++;
    }
    return { total: words.length, new: n, learning: l, mastered: m, weak: w };
  }

  function updateLocalWord(updated) {
    if (!updated || !updated.id) return;
    const idx = words.findIndex((w) => w.id === updated.id);
    if (idx >= 0) words[idx] = updated;
  }

  function getAccuracyPct() {
    if (sessionAttempts <= 0) return "—";
    return `${Math.round((sessionCorrect / sessionAttempts) * 100)}%`;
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
      .catch((err) => {
        showNotice(err?.message || "Export failed", true);
      });
  }

  async function handleImportFile() {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const result = await importLibraryJson(text);
      await loadWords();
      prepareMatchRound(false);
      prepareRecallDeck(false);
      const added = result?.added ?? 0;
      const updated = result?.updated ?? 0;
      showNotice(`Imported ${added} new, ${updated} updated`);
    } catch (err) {
      showNotice(err?.message || "Invalid JSON file", true);
    }
  }

  // ---- Match Game ----
  function getEligibleMatchPool() {
    const ranged = filterByRange(words, matchRange);
    const eligible = [];
    for (const w of ranged) {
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
      return;
    }
    if (!forceNew && matchPairs.length >= 2) {
      const ids = new Set(pool.map((p) => p.word.id));
      if (matchPairs.every((p) => ids.has(p.id))) return;
    }
    const rawPool = pool.map((p) => p.word);
    const picked = pickItems(rawPool, matchLastIds, 4);
    const byId = new Map(pool.map((p) => [p.word.id, p]));
    matchPairs = picked.map((w) => {
      const entry = byId.get(w.id);
      return {
        id: w.id,
        word: w.word,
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
    matchWrongWordId = null;
    matchWrongMeaningId = null;
    matchRound += 1;
  }

  function clearWrongFlash() {
    if (wrongFlashTimer) {
      clearTimeout(wrongFlashTimer);
      wrongFlashTimer = null;
    }
    matchWrongWordId = null;
    matchWrongMeaningId = null;
  }

  async function evaluateMatch(wordId, meaningId) {
    const pairW = matchPairs.find((p) => p.id === wordId);
    const pairM = matchPairs.find((p) => p.id === meaningId);
    if (!pairW || !pairM || pairW.matched || pairM.matched) return;

    sessionAttempts += 1;
    if (wordId === meaningId) {
      clearWrongFlash();
      sessionCorrect += 1;
      sessionStreak += 1;
      const pts = 10 + (sessionStreak > 1 ? 5 * (sessionStreak - 1) : 0);
      sessionScore += pts;
      pairW.matched = true;
      pairW.points = pts;
      matchSelectedWordId = null;
      matchSelectedMeaningId = null;
      render();
      try {
        const updated = await recordAnswer(wordId, true);
        updateLocalWord(updated);
        pairW.status = updated?.status || pairW.status;
      } catch {
        // ignore persistence errors during animation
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
      }, 450);
      try {
        const updated = await recordAnswer(wordId, false);
        updateLocalWord(updated);
        pairW.status = updated?.status || pairW.status;
      } catch {
        // ignore
      }
    }
  }

  function handleSelectWord(id) {
    const pair = matchPairs.find((p) => p.id === id);
    if (!pair || pair.matched) return;
    if (matchSelectedWordId === id) {
      matchSelectedWordId = null;
      render();
      return;
    }
    matchSelectedWordId = id;
    if (matchSelectedMeaningId !== null) {
      evaluateMatch(matchSelectedWordId, matchSelectedMeaningId);
    } else {
      render();
    }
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
    if (matchSelectedWordId !== null) {
      evaluateMatch(matchSelectedWordId, matchSelectedMeaningId);
    } else {
      render();
    }
  }

  // ---- Recall Quiz ----
  function getEligibleRecallPool() {
    const out = [];
    for (const w of words) {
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

    const combined = [
      {
        id: current.id,
        text: correctMeaning.text,
        source: correctMeaning.source,
        correct: true,
      },
      ...distractors.map((d) => ({
        id: d.word.id,
        text: d.meaning.text,
        source: d.meaning.source,
        correct: false,
      })),
    ];
    recallChoices = shuffle(combined);
  }

  function prepareRecallDeck(forceNew = false) {
    const pool = getEligibleRecallPool();
    if (pool.length < 2) {
      recallDeck = [];
      recallChoices = [];
      recallIndex = 0;
      recallPickIndex = -1;
      recallRevealed = false;
      recallHintOpen = false;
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
    const rawPool = pool.map((p) => p.word);
    recallDeck = pickItems(rawPool, recallLastIds, 4);
    recallLastIds = recallDeck.map((w) => w.id);
    recallIndex = 0;
    recallPickIndex = -1;
    recallRevealed = false;
    recallHintOpen = false;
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
      sessionStreak += 1;
      sessionScore += 10 + (sessionStreak > 1 ? 5 * (sessionStreak - 1) : 0);
    } else {
      sessionStreak = 0;
    }
    render();
    try {
      const updated = await recordAnswer(current.id, choice.correct);
      updateLocalWord(updated);
      recallDeck[recallIndex] = updated;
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
    recallHintOpen = false;
    buildRecallChoices();
    render();
  }

  // ---- List Filtering & Sorting ----
  function getFilteredWords(isWeakTab) {
    let list = words.slice();
    if (isWeakTab) {
      list = list.filter((w) => (Number(w.wrongCount) || 0) > 0);
    }
    if (listStatus !== "all") {
      list = list.filter((w) => (w.status || "new") === listStatus);
    }
    const q = listQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((w) => {
        const cues = Array.isArray(w.cues) ? w.cues.join("\n") : "";
        const blob = [
          w.word,
          w.normWord,
          w.dictDef,
          w.contextDef,
          w.translation,
          w.sourceName,
          cues,
        ]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        return blob.includes(q);
      });
    }

    if (isWeakTab || listSort === "weakest") {
      list.sort((a, b) => {
        const byRatio = wrongRatio(b) - wrongRatio(a);
        if (Math.abs(byRatio) > 0.0001) return byRatio;
        const byWrong = (Number(b.wrongCount) || 0) - (Number(a.wrongCount) || 0);
        if (byWrong !== 0) return byWrong;
        return String(a.word || "").localeCompare(String(b.word || ""));
      });
    } else if (listSort === "alpha") {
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

  function openDetail(wordId, returnTab) {
    detailWordId = wordId;
    detailReturnTab = returnTab || activeTab;
    render();
  }

  function closeDetail() {
    detailWordId = null;
    if (detailReturnTab && VALID_TABS.has(detailReturnTab)) {
      activeTab = detailReturnTab;
    }
    render();
  }

  function switchTab(tab) {
    activeTab = normalizeTab(tab);
    detailWordId = null;
    if (activeTab === "match") prepareMatchRound(false);
    if (activeTab === "recall") prepareRecallDeck(false);
    render();
  }

  // ---- Rendering ----
  function renderHeader(counts) {
    const header = el("div", "lr-header");

    const left = el("div", "lr-header-left");
    const backBtn = el("button", "lr-btn lr-btn-ghost", "← Player");
    backBtn.type = "button";
    backBtn.setAttribute("aria-label", "Back to player");
    backBtn.addEventListener("click", () => {
      if (detailWordId) {
        closeDetail();
      } else if (typeof onClose === "function") {
        onClose();
      } else {
        close();
      }
    });
    const title = el("h2", "lr-title", "Learning");
    left.append(backBtn, title);

    const right = el("div", "lr-header-right");
    const stats = el("div", "lr-stats");
    const statItems = [
      ["New", counts.new, "lr-stat-new"],
      ["Learning", counts.learning, "lr-stat-learning"],
      ["Mastered", counts.mastered, "lr-stat-mastered"],
    ];
    for (const [label, value, extraCls] of statItems) {
      const box = el("span", `lr-stat ${extraCls}`);
      box.append(el("span", "lr-stat-label", label), el("strong", "lr-stat-value", String(value)));
      stats.appendChild(box);
    }

    const exportBtn = el("button", "lr-btn lr-btn-ghost", "Export JSON");
    exportBtn.type = "button";
    exportBtn.addEventListener("click", handleExport);

    const importBtn = el("button", "lr-btn lr-btn-ghost", "Import JSON");
    importBtn.type = "button";
    importBtn.addEventListener("click", () => fileInput.click());

    right.append(stats, exportBtn, importBtn);
    header.append(left, right);
    return header;
  }

  function renderTabs(counts) {
    const bar = el("div", "lr-toolbar");
    const tabs = el("div", "lr-tabs");
    tabs.setAttribute("role", "tablist");

    const defs = [
      ["match", "Match Game", null],
      ["recall", "Recall", null],
      ["saved", "Saved", counts.total],
      ["weak", "Weak", counts.weak],
    ];

    for (const [key, label, badgeCount] of defs) {
      const isCurrent = !detailWordId && activeTab === key;
      const btn = el("button", `lr-tab${isCurrent ? " is-active" : ""}`, label);
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", isCurrent ? "true" : "false");
      if (badgeCount !== null) {
        btn.appendChild(el("span", "lr-tab-badge", String(badgeCount)));
      }
      btn.addEventListener("click", () => switchTab(key));
      tabs.appendChild(btn);
    }

    const sessionBar = el("div", "lr-session-stats");
    const sScore = el("span", "lr-stat");
    sScore.append(el("span", "lr-stat-label", "Score"), el("strong", "lr-stat-value", String(sessionScore)));
    const sStreak = el("span", "lr-stat");
    sStreak.append(el("span", "lr-stat-label", "Streak"), el("strong", "lr-stat-value", String(sessionStreak)));
    const sAcc = el("span", "lr-stat");
    sAcc.append(el("span", "lr-stat-label", "Accuracy"), el("strong", "lr-stat-value", getAccuracyPct()));
    sessionBar.append(sScore, sStreak, sAcc);

    bar.append(tabs, sessionBar);
    return bar;
  }

  function renderMatchView() {
    const wrap = el("div", "lr-match");

    const controls = el("div", "lr-filters");
    const rangeWrap = el("label", "lr-filter-group");
    rangeWrap.appendChild(el("span", "lr-filter-label", "Range"));
    const rangeSel = el("select", "lr-select");
    for (const [val, label] of [
      ["all", "All Time"],
      ["day", "Today"],
      ["week", "Past Week"],
      ["month", "Past Month"],
      ["quarter", "Past Quarter"],
    ]) {
      const opt = el("option", "", label);
      opt.value = val;
      if (matchRange === val) opt.selected = true;
      rangeSel.appendChild(opt);
    }
    rangeSel.addEventListener("change", () => {
      matchRange = rangeSel.value;
      matchLastIds = [];
      prepareMatchRound(true);
      render();
    });
    rangeWrap.appendChild(rangeSel);

    const srcGroup = el("div", "lr-filter-pills");
    for (const [val, label] of [
      ["mixed", "Mixed"],
      ["dict", "Dictionary"],
      ["ai", "AI Context"],
    ]) {
      const btn = el("button", `lr-pill${matchSource === val ? " is-active" : ""}`, label);
      btn.type = "button";
      btn.addEventListener("click", () => {
        if (matchSource === val) return;
        matchSource = val;
        matchLastIds = [];
        prepareMatchRound(true);
        render();
      });
      srcGroup.appendChild(btn);
    }

    const spacer = el("div", "lr-spacer");
    const pool = getEligibleMatchPool();
    const nextBtn = el("button", "lr-btn lr-btn-primary", "Next Round");
    nextBtn.type = "button";
    nextBtn.disabled = pool.length < 2;
    nextBtn.addEventListener("click", () => {
      prepareMatchRound(true);
      render();
    });

    controls.append(rangeWrap, srcGroup, spacer, nextBtn);
    wrap.appendChild(controls);

    if (pool.length < 2 || matchPairs.length < 2) {
      const empty = el("div", "lr-empty");
      empty.appendChild(
        el(
          "h3",
          "lr-empty-title",
          pool.length === 0 ? "No words ready to match" : "Need at least 2 words with meanings"
        )
      );
      empty.appendChild(
        el(
          "p",
          "lr-empty-text",
          matchSource !== "mixed"
            ? "Try switching the meaning source to Mixed, widen the date range, or save more words from subtitles."
            : "Click words in subtitles and choose Save word to build your vocabulary deck."
        )
      );
      wrap.appendChild(empty);
      return wrap;
    }

    const matchedCount = matchPairs.filter((p) => p.matched).length;
    const allMatched = matchedCount === matchPairs.length;

    const statusRow = el("div", "lr-match-status");
    statusRow.append(
      el(
        "span",
        "lr-muted",
        allMatched
          ? `Round ${matchRound} complete! Great job.`
          : "Select a word on the left, then its matching meaning on the right."
      ),
      el("span", "lr-muted", `Round ${matchRound} · ${matchedCount}/${matchPairs.length} matched`)
    );
    wrap.appendChild(statusRow);

    const grid = el("div", "lr-grid");
    const leftCol = el("div", "lr-match-col");
    leftCol.appendChild(el("div", "lr-col-heading", "Words"));
    for (const pair of matchPairs) {
      const cls = ["lr-match-item", "lr-match-word"];
      if (pair.matched) cls.push("is-matched");
      else if (matchWrongWordId === pair.id) cls.push("is-wrong");
      else if (matchSelectedWordId === pair.id) cls.push("is-selected");

      const btn = el("button", cls.join(" "));
      btn.type = "button";
      btn.disabled = pair.matched;
      const top = el("div", "lr-match-word-row");
      top.append(el("span", "lr-match-word-text", pair.word));
      top.append(pair.matched ? el("span", "lr-match-points", `+${pair.points}`) : makeBadge(pair.status));
      btn.appendChild(top);
      btn.addEventListener("click", () => handleSelectWord(pair.id));
      leftCol.appendChild(btn);
    }

    const rightCol = el("div", "lr-match-col");
    rightCol.appendChild(el("div", "lr-col-heading", "Meanings"));
    const byId = new Map(matchPairs.map((p) => [p.id, p]));
    for (const id of matchOrderRight) {
      const pair = byId.get(id);
      if (!pair) continue;
      const cls = ["lr-match-item", "lr-match-meaning"];
      if (pair.matched) cls.push("is-matched");
      else if (matchWrongMeaningId === pair.id) cls.push("is-wrong");
      else if (matchSelectedMeaningId === pair.id) cls.push("is-selected");

      const btn = el("button", cls.join(" "));
      btn.type = "button";
      btn.disabled = pair.matched;
      const meta = el("div", "lr-match-meta");
      meta.appendChild(el("span", "lr-match-source", sourceLabel(pair.source)));
      if (pair.matched) meta.appendChild(el("span", "lr-match-matched-word", pair.word));
      btn.append(meta, el("div", "lr-match-def", pair.meaning));
      btn.addEventListener("click", () => handleSelectMeaning(pair.id));
      rightCol.appendChild(btn);
    }

    grid.append(leftCol, rightCol);
    wrap.appendChild(grid);

    if (allMatched) {
      const doneBar = el("div", "lr-round-complete");
      doneBar.appendChild(el("span", "", "All pairs matched! Ready for another set?"));
      const againBtn = el("button", "lr-btn lr-btn-primary", "Play Next Round");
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

  function renderRecallView() {
    const wrap = el("div", "lr-recall");
    const pool = getEligibleRecallPool();

    if (pool.length < 2 || recallDeck.length === 0) {
      const empty = el("div", "lr-empty");
      empty.appendChild(el("h3", "lr-empty-title", "Need at least 2 words with meanings"));
      empty.appendChild(
        el(
          "p",
          "lr-empty-text",
          "Save more words with definitions from subtitles to practice multiple-choice recall."
        )
      );
      wrap.appendChild(empty);
      return wrap;
    }

    if (recallRoundComplete) {
      const card = el("div", "lr-card lr-empty");
      card.appendChild(el("h3", "lr-empty-title", "Recall round complete!"));
      card.appendChild(
        el(
          "p",
          "lr-empty-text",
          `Score: ${sessionScore} · Streak: ${sessionStreak} · Accuracy: ${getAccuracyPct()}`
        )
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

    const card = el("div", "lr-card");

    const top = el("div", "lr-recall-top");
    top.append(
      makeBadge(current.status || "new"),
      el("span", "lr-muted", `Card ${recallIndex + 1} of ${recallDeck.length}`)
    );
    const actions = el("div", "lr-recall-actions");
    if (canSpeak() || current.audioUrl) {
      const speakBtn = el("button", "lr-btn lr-btn-ghost", "Listen");
      speakBtn.type = "button";
      speakBtn.setAttribute("aria-label", `Pronounce ${current.word}`);
      speakBtn.addEventListener("click", () => speakEntry(current));
      actions.appendChild(speakBtn);
    }
    const activeCue = Array.isArray(current.cues) ? String(current.cues[2] || "").trim() : "";
    if (activeCue) {
      const hintBtn = el(
        "button",
        `lr-btn lr-btn-ghost${recallHintOpen ? " is-active" : ""}`,
        recallHintOpen ? "Hide Hint" : "Show Hint"
      );
      hintBtn.type = "button";
      hintBtn.addEventListener("click", () => {
        recallHintOpen = !recallHintOpen;
        render();
      });
      actions.appendChild(hintBtn);
    }
    top.appendChild(actions);
    card.appendChild(top);

    const wordHead = el("div", "lr-recall-head");
    wordHead.appendChild(el("div", "lr-recall-word", current.word || ""));
    if (current.phonetic) {
      wordHead.appendChild(el("div", "lr-recall-phonetic", current.phonetic));
    }
    card.appendChild(wordHead);

    if (recallHintOpen && activeCue) {
      const hintBox = el("div", "lr-hint");
      appendHighlighted(hintBox, activeCue, current.word);
      card.appendChild(hintBox);
    }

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
    card.appendChild(choicesWrap);

    const footer = el("div", "lr-recall-footer");
    const detailsBtn = el("button", "lr-btn lr-btn-ghost", "Word Details");
    detailsBtn.type = "button";
    detailsBtn.addEventListener("click", () => openDetail(current.id, "recall"));
    footer.appendChild(detailsBtn);

    if (recallRevealed) {
      const picked = recallChoices[recallPickIndex];
      footer.appendChild(
        el(
          "span",
          picked?.correct ? "lr-feedback-ok" : "lr-feedback-err",
          picked?.correct ? "Correct!" : "Not quite — highlighted above."
        )
      );
      const nextBtn = el(
        "button",
        "lr-btn lr-btn-primary",
        recallIndex + 1 >= recallDeck.length ? "Finish Round" : "Next →"
      );
      nextBtn.type = "button";
      nextBtn.addEventListener("click", handleRecallNext);
      footer.appendChild(nextBtn);
    } else {
      footer.appendChild(el("span", "lr-muted", "Pick the best meaning"));
    }

    card.appendChild(footer);
    wrap.appendChild(card);
    return wrap;
  }

  function renderListView(isWeakTab) {
    const wrap = el("div", "lr-list-view");

    const controls = el("div", "lr-list-toolbar");
    const search = el("input", "lr-search");
    search.type = "search";
    search.placeholder = "Search word, cue, or definition…";
    search.value = listQuery;
    search.setAttribute("aria-label", "Search saved words");
    search.addEventListener("input", () => {
      listQuery = search.value;
      renderListRowsOnly(rowsContainer, isWeakTab);
    });

    const pills = el("div", "lr-filter-pills");
    for (const [val, label] of [
      ["all", "All"],
      ["new", "New"],
      ["learning", "Learning"],
      ["mastered", "Mastered"],
    ]) {
      const btn = el("button", `lr-pill${listStatus === val ? " is-active" : ""}`, label);
      btn.type = "button";
      btn.addEventListener("click", () => {
        listStatus = val;
        render();
      });
      pills.appendChild(btn);
    }

    controls.append(search, pills);

    if (!isWeakTab) {
      const sortSel = el("select", "lr-select lr-sort");
      sortSel.setAttribute("aria-label", "Sort saved words");
      for (const [val, label] of [
        ["recent", "Sort: Recently Saved"],
        ["alpha", "Sort: A–Z"],
        ["weakest", "Sort: Weakest"],
      ]) {
        const opt = el("option", "", label);
        opt.value = val;
        if (listSort === val) opt.selected = true;
        sortSel.appendChild(opt);
      }
      sortSel.addEventListener("change", () => {
        listSort = sortSel.value;
        renderListRowsOnly(rowsContainer, isWeakTab);
      });
      controls.appendChild(sortSel);
    } else {
      controls.appendChild(el("span", "lr-sort-tag", "Sorted: Weakest"));
    }

    const rowsContainer = el("div", "lr-list");
    renderListRowsOnly(rowsContainer, isWeakTab);

    wrap.append(controls, rowsContainer);
    return wrap;
  }

  function renderListRowsOnly(rowsContainer, isWeakTab) {
    rowsContainer.textContent = "";
    const filtered = getFilteredWords(isWeakTab);
    if (filtered.length === 0) {
      const empty = el("div", "lr-empty");
      if (words.length === 0) {
        empty.appendChild(el("h3", "lr-empty-title", "No saved words yet"));
        empty.appendChild(
          el("p", "lr-empty-text", "Click a word in any subtitle and choose Save word to start building your list.")
        );
      } else if (isWeakTab) {
        empty.appendChild(el("h3", "lr-empty-title", "No weak words right now"));
        empty.appendChild(
          el("p", "lr-empty-text", "Words you miss in Match Game or Recall will show up here for extra practice.")
        );
      } else {
        empty.appendChild(el("h3", "lr-empty-title", "No matching words"));
        empty.appendChild(el("p", "lr-empty-text", "Try clearing the search query or changing the status filter."));
      }
      rowsContainer.appendChild(empty);
      return;
    }

    for (const w of filtered) {
      const row = el("button", "lr-row");
      row.type = "button";

      const main = el("div", "lr-row-main");
      const titleLine = el("div", "lr-row-word-line");
      titleLine.appendChild(el("span", "lr-row-word", w.word || ""));
      if (w.phonetic) titleLine.appendChild(el("span", "lr-row-phonetic", w.phonetic));
      main.appendChild(titleLine);

      const meaning = getWordMeaning(w, "mixed");
      if (meaning.text) {
        main.appendChild(el("div", "lr-row-sub", firstLine(meaning.text)));
      }
      const cue = Array.isArray(w.cues) ? String(w.cues[2] || "").trim() : "";
      if (cue) {
        const cueEl = el("div", "lr-row-cue");
        appendHighlighted(cueEl, cue, w.word);
        main.appendChild(cueEl);
      }

      const meta = el("div", "lr-row-meta");
      meta.appendChild(makeBadge(w.status || "new"));

      const rightCount = Number(w.correctCount) || 0;
      const wrongCount = Number(w.wrongCount) || 0;
      const scoreEl = el("span", "lr-row-score");
      scoreEl.append(
        el("span", "lr-score-right", `${rightCount}✓`),
        el("span", "lr-score-sep", " / "),
        el("span", "lr-score-wrong", `${wrongCount}✗`)
      );
      meta.appendChild(scoreEl);

      const dateStr = formatDate(w.createdAt || w.updatedAt);
      if (dateStr) meta.appendChild(el("span", "lr-row-date", dateStr));

      row.append(main, meta);
      row.addEventListener("click", () => openDetail(w.id, isWeakTab ? "weak" : "saved"));
      rowsContainer.appendChild(row);
    }
  }

  function renderDetailView() {
    const word = words.find((w) => w.id === detailWordId);
    if (!word) {
      detailWordId = null;
      return renderListView(activeTab === "weak");
    }

    const wrap = el("div", "lr-detail");

    const topBar = el("div", "lr-detail-nav");
    const backBtn = el("button", "lr-btn lr-btn-ghost", "← Back to list");
    backBtn.type = "button";
    backBtn.addEventListener("click", closeDetail);

    const actions = el("div", "lr-detail-actions");
    if (canSpeak() || word.audioUrl) {
      const speakBtn = el("button", "lr-btn lr-btn-ghost", "Listen");
      speakBtn.type = "button";
      speakBtn.addEventListener("click", () => speakEntry(word));
      actions.appendChild(speakBtn);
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
        recallDeck = recallDeck.filter((w) => w.id !== word.id);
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
    if (word.phonetic) {
      titleWrap.appendChild(el("span", "lr-detail-phonetic", word.phonetic));
    }
    header.append(titleWrap, makeBadge(word.status || "new"));
    wrap.appendChild(header);

    const rightCount = Number(word.correctCount) || 0;
    const wrongCount = Number(word.wrongCount) || 0;
    const attempts = rightCount + wrongCount;
    const accPct = attempts > 0 ? `${Math.round((rightCount / attempts) * 100)}%` : "—";
    const streak = Number(word.consecutiveCorrect) || 0;

    const statsGrid = el("div", "lr-detail-stats");
    for (const [label, val, cls] of [
      ["Right", String(rightCount), "lr-stat-learning"],
      ["Wrong", String(wrongCount), "lr-stat-wrong"],
      ["Accuracy", accPct, ""],
      ["Streak", `${Math.min(streak, 3)}/3`, "lr-stat-mastered"],
    ]) {
      const box = el("div", `lr-card lr-stat-card ${cls}`);
      box.append(el("span", "lr-stat-label", label), el("strong", "lr-stat-big", val));
      statsGrid.appendChild(box);
    }
    wrap.appendChild(statsGrid);

    const dictSec = el("div", "lr-card lr-detail-section");
    dictSec.appendChild(el("div", "lr-section-label", "Dictionary Definition"));
    dictSec.appendChild(
      el(
        "p",
        `lr-detail-text${word.dictDef ? "" : " lr-muted"}`,
        word.dictDef || "No dictionary definition saved."
      )
    );
    wrap.appendChild(dictSec);

    const aiSec = el("div", "lr-card lr-detail-section");
    aiSec.appendChild(el("div", "lr-section-label", "AI Context Meaning"));
    aiSec.appendChild(
      el(
        "p",
        `lr-detail-text${word.contextDef ? "" : " lr-muted"}`,
        word.contextDef || "No AI context explanation saved."
      )
    );
    wrap.appendChild(aiSec);

    if (word.translation) {
      const trSec = el("div", "lr-card lr-detail-section");
      trSec.appendChild(el("div", "lr-section-label", "Translation"));
      trSec.appendChild(el("p", "lr-detail-text", word.translation));
      wrap.appendChild(trSec);
    }

    const ctxSec = el("div", "lr-card lr-detail-section");
    ctxSec.appendChild(el("div", "lr-section-label", "Dialogue Context (5 lines)"));
    const ctxList = el("div", "lr-context");
    const cues = Array.isArray(word.cues) ? word.cues : [];
    for (let i = 0; i < 5; i++) {
      const text = String(cues[i] || "").trim();
      const isCenter = i === 2;
      const line = el("div", `lr-context-line${isCenter ? " is-active" : ""}`);
      line.appendChild(el("span", "lr-context-num", isCenter ? "Line 3" : String(i + 1)));
      const textEl = el("span", `lr-context-text${text ? "" : " lr-muted"}`);
      if (text) {
        appendHighlighted(textEl, text, word.word);
      } else {
        textEl.textContent = "—";
      }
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
    if (metaParts.length > 0) {
      wrap.appendChild(el("div", "lr-detail-meta", metaParts.join("  ·  ")));
    }

    return wrap;
  }

  function render() {
    if (!isOpenFlag) return;
    const counts = getCounts();
    container.textContent = "";
    container.appendChild(fileInput);

    const notice = el("div", "lr-notice", noticeText);
    notice.setAttribute("role", "status");
    notice.hidden = !noticeText;

    const body = el("div", "lr-body");
    if (detailWordId) {
      body.appendChild(renderDetailView());
    } else if (activeTab === "match") {
      body.appendChild(renderMatchView());
    } else if (activeTab === "recall") {
      body.appendChild(renderRecallView());
    } else if (activeTab === "weak") {
      body.appendChild(renderListView(true));
    } else {
      body.appendChild(renderListView(false));
    }

    container.append(renderHeader(counts), renderTabs(counts), notice, body);
  }

  function onKeyDown(e) {
    if (!isOpenFlag) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (detailWordId) {
        closeDetail();
      } else if (typeof onClose === "function") {
        onClose();
      } else {
        close();
      }
    }
  }

  async function open(tab = "match") {
    activeTab = normalizeTab(tab);
    detailWordId = null;
    isOpenFlag = true;
    container.hidden = false;
    container.tabIndex = -1;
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
    clearWrongFlash();
    container.removeEventListener("keydown", onKeyDown);
    container.hidden = true;
  }

  async function refresh() {
    await loadWords();
    if (activeTab === "match") prepareMatchRound(false);
    if (activeTab === "recall") prepareRecallDeck(false);
    if (isOpenFlag) render();
  }

  function isOpen() {
    return isOpenFlag;
  }

  return { open, close, refresh, isOpen };
}
