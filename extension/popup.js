// LangPlayer companion extension — popup: play a video link, watch history.
const APP_URL = "https://langplayer.palashh.com.bd/";
const HISTORY_KEY = "langplayerHistory";
const MAX_HISTORY = 50;

const $ = (id) => document.getElementById(id);
const els = {
  form: $("linkForm"), url: $("videoUrl"), currentTab: $("currentTab"),
  error: $("error"), search: $("historySearch"), list: $("historyList"),
  clear: $("clearHistory"), open: $("open")
};

let history = [];
let currentTabInfo = null;

function isHttpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function isHostedVideo(url) {
  return /(?:youtube\.com|youtu\.be|youtube-nocookie\.com)/i.test(url || "");
}

function labelFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || u.hostname);
    return seg || url;
  } catch {
    return url;
  }
}

function cleanItem(item) {
  if (!item || typeof item !== "object") return null;
  const url = isHttpUrl(item.url) ? String(item.url).trim() : "";
  const label = String(item.label || (url ? labelFromUrl(url) : "")).trim();
  if (!label) return null;
  return {
    label,
    url,
    type: item.type || (url ? "web" : "local"),
    source: item.source || (url ? "Web" : "Local"),
    addedAt: item.addedAt || new Date().toISOString()
  };
}

async function loadHistory() {
  try {
    const data = await chrome.storage.local.get(HISTORY_KEY);
    history = (Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [])
      .map(cleanItem).filter(Boolean).slice(0, MAX_HISTORY);
  } catch {
    history = [];
  }
  renderHistory();
}

async function saveHistory() {
  try {
    await chrome.storage.local.set({ [HISTORY_KEY]: history });
  } catch {
    // Storage unavailable (e.g. preview): history still works for this popup.
  }
}

function addHistory(item) {
  const clean = cleanItem(item);
  if (!clean) return;
  history = history.filter((h) =>
    clean.url && h.url ? h.url !== clean.url : h.label !== clean.label || h.type !== clean.type);
  history.unshift(clean);
  history = history.slice(0, MAX_HISTORY);
  saveHistory();
}

function showError(text) {
  els.error.textContent = text || "";
  els.error.hidden = !text;
}

async function playUrl(raw, { label = "", source = "" } = {}) {
  const url = String(raw || "").trim();
  if (!isHttpUrl(url)) {
    showError("Paste a full video link starting with https://");
    els.url.focus();
    return;
  }
  showError("");
  const hosted = isHostedVideo(url);
  addHistory({
    label: label || (hosted ? "Video" : labelFromUrl(url)),
    url,
    type: hosted ? "source" : "web",
    source: source || (hosted ? "Video source" : "Web")
  });
  await chrome.tabs.create({ url: `${APP_URL}?url=${encodeURIComponent(url)}` });
  window.close();
}

function renderHistory() {
  const q = els.search.value.trim().toLowerCase();
  const items = history.filter((item) =>
    !q || `${item.label} ${item.source}`.toLowerCase().includes(q));
  els.list.innerHTML = "";
  els.clear.hidden = !history.length;
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = history.length ? "No matches in your history." : "Nothing watched yet.";
    els.list.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "row";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "go";
    go.textContent = "▶";
    go.title = item.url ? "Play" : "Local file — choose it again in LangPlayer";
    const label = document.createElement("button");
    label.type = "button";
    label.className = "label";
    label.style.cssText = "background:none;color:inherit;font:inherit;text-align:left;padding:0";
    label.textContent = item.label;
    label.title = item.url || item.label;
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = item.source;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove";
    remove.textContent = "×";
    remove.title = "Remove from history";
    const open = () => {
      if (item.url) playUrl(item.url, { label: item.label, source: item.source });
      else {
        chrome.tabs.create({ url: APP_URL });
        window.close();
      }
    };
    go.addEventListener("click", open);
    label.addEventListener("click", open);
    remove.addEventListener("click", () => {
      history = history.filter((h) => h !== item);
      saveHistory();
      renderHistory();
    });
    row.append(go, label, pill, remove);
    els.list.appendChild(row);
  }
}

els.form.addEventListener("submit", (e) => {
  e.preventDefault();
  playUrl(els.url.value);
});
els.search.addEventListener("input", renderHistory);
els.clear.addEventListener("click", () => {
  history = [];
  saveHistory();
  renderHistory();
});
els.open.addEventListener("click", () => {
  chrome.tabs.create({ url: APP_URL });
  window.close();
});
els.currentTab.addEventListener("click", () => {
  if (currentTabInfo) {
    playUrl(currentTabInfo.url, {
      label: isHostedVideo(currentTabInfo.url) ? currentTabInfo.title : ""
    });
  }
});

// Offer the current tab when it looks playable (a hosted video or a media file).
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url || "";
    const playable = isHttpUrl(url) &&
      !url.startsWith(APP_URL) &&
      (isHostedVideo(url) || /\.(?:mp4|m4v|webm|mkv|mov|mp3|m4a)(?:[?#]|$)/i.test(url));
    if (playable) {
      currentTabInfo = { url, title: (tab.title || "").replace(/\s*-\s*YouTube\s*$/i, "") };
      els.currentTab.textContent = `▶ Play this tab${currentTabInfo.title ? `: ${currentTabInfo.title}` : ""}`;
      els.currentTab.hidden = false;
    }
  } catch {
    // No activeTab access: pasting a link still works.
  }
})();

loadHistory();
els.url.focus();
