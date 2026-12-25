// js/app.js — LangPlayer UI controller

import { parseSubtitles, formatMs, tokenizeText } from "./subtitles.js";
import { MediaByteSource, MkvStreamExtractor } from "./mkv.js";
import { MkvTap } from "./mkvtap.js";
import {
  translateText,
  translateBatch,
  clearTranslationCache,
  lookupDictionary,
  explainWordInContext,
  DEFAULT_CONTEXT_PROMPT,
  speakWord
} from "./translate.js";
import {
  ExtensionBridge,
  initServiceWorker,
  openStream,
  streamUrl,
  closeStream,
  probeRemote,
  guessType,
  nameFromUrl
} from "./stream.js";
import { saveWord, getAllWords, importLibraryJson } from "./wordstore.js";
import { createLearningController } from "./learning.js";
import { suggestOpenSubtitlesQuery, searchOpenSubtitles, downloadOpenSubtitle } from "./opensubtitles.js";
import {
  fetchRegistry, groupAddons, searchAddons, getInstalledAddons, setAddonState,
  removeAddonState, installDictionaryPack, removeDictionaryPack,
  lookupOfflineDictionary, hasOfflineDictionary
} from "./addons.js";
import { parseSourceUrl, fetchSourceCaptions, QUALITY_OPTIONS, pickQuality } from "./source.js";
import {
  getGoogleAuthState,
  signInWithGoogle,
  signOutGoogle,
  ensureGoogleToken,
  listDriveBackups,
  uploadDriveBackup,
  downloadDriveBackup,
  loadBackupMeta,
  isBackupDue
} from "./google.js";

// [code, name, ISO 639-2 codes used in MKV]
const LANGUAGES = [
  ["en", "English", ["eng"]], ["es", "Spanish", ["spa"]], ["fr", "French", ["fre", "fra"]],
  ["de", "German", ["ger", "deu"]], ["it", "Italian", ["ita"]], ["pt", "Portuguese", ["por"]],
  ["ja", "Japanese", ["jpn"]], ["ko", "Korean", ["kor"]], ["zh-CN", "Chinese", ["chi", "zho"]],
  ["ru", "Russian", ["rus"]], ["ar", "Arabic", ["ara"]], ["hi", "Hindi", ["hin"]],
  ["bn", "Bengali", ["ben"]], ["tr", "Turkish", ["tur"]], ["nl", "Dutch", ["dut", "nld"]], ["pl", "Polish", ["pol"]]
];
const LAYOUTS = [["clean", "Clean"], ["study", "Study"], ["cinema", "Cinema"]];
const SPEEDS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2];
const SETTINGS_KEY = "lr_standalone_settings_v1";
const PREFS_KEY = "langplayer_prefs_v1";
const EXT_CUE_ID_BASE = 1e9;
const TEXT_CUE_ID_BASE = 2e9;
const MAX_HISTORY = 50;
const APP_VERSION = "0.2.0";
const CUE_LEAD_MS = 40;
const SEEK_GUARD_MS = 250;
const FRAME_STEP_SEC = 1 / 24;
const LOOKAHEAD_CUES = 10;

const $ = (id) => document.getElementById(id);
const els = {
  topbar: $("topbar"),
  homeBtn: $("homeBtn"),
  mediaTitle: $("mediaTitle"),
  studyLangSelect: $("studyLangSelect"),
  nativeLangSelect: $("nativeLangSelect"),
  translateBtn: $("translateBtn"),
  layoutBtn: $("layoutBtn"),
  layoutLabel: $("layoutLabel"),
  playTabBtn: $("playTabBtn"),
  practiceTabBtn: $("practiceTabBtn"),
  historyBtn: $("historyBtn"),
  shortcutsBtn: $("shortcutsBtn"),
  settingsBtn: $("settingsBtn"),

  homeView: $("homeView"),
  urlForm: $("urlForm"),
  videoUrlInput: $("videoUrlInput"),
  playUrlBtn: $("playUrlBtn"),
  localFileInput: $("localFileInput"),
  homeStatus: $("homeStatus"),
  historyModal: $("historyModal"),
  closeHistoryBtn: $("closeHistoryBtn"),
  historySearchInput: $("historySearchInput"),
  clearHistoryBtn: $("clearHistoryBtn"),
  historyList: $("historyList"),
  bridgeBadge: $("bridgeBadge"),
  bridgeBadgeText: $("bridgeBadgeText"),
  swBadge: $("swBadge"),
  swBadgeText: $("swBadgeText"),

  playerView: $("playerView"),
  videoCard: $("videoCard"),
  video: $("videoPlayer"),
  sourceFrame: $("sourceFrame"),
  qualityBtn: $("qualityBtn"),
  osd: $("osd"),
  spinner: $("spinner"),
  overlayOrig: $("overlayOrig"),
  overlayTrans: $("overlayTrans"),
  controls: $("controls"),
  playPauseBtn: $("playPauseBtn"),
  seekTrack: $("seekTrack"),
  seekBufferedLayer: $("seekBufferedLayer"),
  seekPlayed: $("seekPlayed"),
  seekThumb: $("seekThumb"),
  seekHoverTip: $("seekHoverTip"),
  seekRange: $("seekRange"),
  timeLabel: $("timeLabel"),
  subBtn: $("subBtn"),
  audioBtn: $("audioBtn"),
  speedBtn: $("speedBtn"),
  muteBtn: $("muteBtn"),
  volumeRange: $("volumeRange"),
  volumeLabel: $("volumeLabel"),
  fullscreenBtn: $("fullscreenBtn"),
  trackMenu: $("trackMenu"),
  cueStrip: $("cueStrip"),
  subPanel: $("subPanel"),
  subTextArea: $("subTextArea"),
  subScaleWrap: $("subScaleWrap"),
  panelOrig: $("panelOrig"),
  panelTrans: $("panelTrans"),
  prevSubBtn: $("prevSubBtn"),
  repeatSubBtn: $("repeatSubBtn"),
  nextSubBtn: $("nextSubBtn"),
  autoPauseBtn: $("autoPauseBtn"),
  subStatus: $("subStatus"),
  cacheLabel: $("cacheLabel"),
  cueCounterBadge: $("cueCounterBadge"),
  transcriptList: $("transcriptList"),
  extSubInput: $("extSubInput"),

  learningView: $("learningView"),
  hoverDict: $("hoverDict"),

  dictPopup: $("dictPopup"),
  dictWord: $("dictWord"),
  dictPhonetic: $("dictPhonetic"),
  dictSaveBtn: $("dictSaveBtn"),
  dictSpeakBtn: $("dictSpeakBtn"),
  dictCopyBtn: $("dictCopyBtn"),
  dictWiktLink: $("dictWiktLink"),
  dictTranslation: $("dictTranslation"),
  dictDefs: $("dictDefs"),
  dictContextSection: $("dictContextSection"),
  dictContextBody: $("dictContextBody"),
  dictCloseBtn: $("dictCloseBtn"),

  settingsModal: $("settingsModal"),
  closeSettingsBtn: $("closeSettingsBtn"),
  translationProviderSelect: $("translationProviderSelect"),
  apiKeyGroup: $("apiKeyGroup"),
  apiKeyInput: $("apiKeyInput"),
  openaiGroup: $("openaiGroup"),
  openaiBaseUrlInput: $("openaiBaseUrlInput"),
  openaiModelInput: $("openaiModelInput"),
  contextProviderSelect: $("contextProviderSelect"),
  contextPromptInput: $("contextPromptInput"),
  resetContextPromptBtn: $("resetContextPromptBtn"),
  subtitleScaleRange: $("subtitleScaleRange"),
  subtitleScaleLabel: $("subtitleScaleLabel"),
  autoPlayWordAudioCheck: $("autoPlayWordAudioCheck"),
  syncMinusBtn: $("syncMinusBtn"),
  syncPlusBtn: $("syncPlusBtn"),
  syncResetBtn: $("syncResetBtn"),
  syncOffsetLabel: $("syncOffsetLabel"),
  retranslateBtn: $("retranslateBtn"),
  openSubtitlesApiKeyInput: $("openSubtitlesApiKeyInput"),
  googleAuthStatus: $("googleAuthStatus"),
  googleClientIdInput: $("googleClientIdInput"),
  googleSignInBtn: $("googleSignInBtn"),
  googleSignOutBtn: $("googleSignOutBtn"),
  googleAuthError: $("googleAuthError"),
  backupScheduleSelect: $("backupScheduleSelect"),
  backupSummaryLabel: $("backupSummaryLabel"),
  backupNowBtn: $("backupNowBtn"),
  refreshBackupsBtn: $("refreshBackupsBtn"),
  backupStatusText: $("backupStatusText"),
  backupArchivesList: $("backupArchivesList"),
  saveSettingsBtn: $("saveSettingsBtn"),
  settingsTabAll: $("settingsTabAll"),
  settingsTabAddons: $("settingsTabAddons"),
  settingsAllPane: $("settingsAllPane"),
  settingsAddonsPane: $("settingsAddonsPane"),
  settingsBody: $("settingsBody"),
  themeSelect: $("themeSelect"),
  translateCheck: $("translateCheck"),
  hoverDictCheck: $("hoverDictCheck"),
  qualitySelect: $("qualitySelect"),
  makeSubtitlesBtn: $("makeSubtitlesBtn"),
  versionLabel: $("versionLabel"),
  checkUpdatesBtn: $("checkUpdatesBtn"),
  updateStatus: $("updateStatus"),
  addonsSearchInput: $("addonsSearchInput"),
  installAddonFileBtn: $("installAddonFileBtn"),
  addonFileInput: $("addonFileInput"),
  refreshAddonsBtn: $("refreshAddonsBtn"),
  addonsStatus: $("addonsStatus"),
  addonsList: $("addonsList"),
  asrModal: $("asrModal"),
  closeAsrBtn: $("closeAsrBtn"),
  asrModelSelect: $("asrModelSelect"),
  asrLangSelect: $("asrLangSelect"),
  asrStatus: $("asrStatus"),
  asrProgress: $("asrProgress"),
  cancelAsrBtn: $("cancelAsrBtn"),
  startAsrBtn: $("startAsrBtn"),

  openSubtitlesModal: $("openSubtitlesModal"),
  closeOpenSubsBtn: $("closeOpenSubsBtn"),
  openSubsForm: $("openSubsForm"),
  openSubsQueryInput: $("openSubsQueryInput"),
  openSubsLangSelect: $("openSubsLangSelect"),
  openSubsSearchBtn: $("openSubsSearchBtn"),
  openSubsStatus: $("openSubsStatus"),
  openSubsResults: $("openSubsResults"),

  signInModal: $("signInModal"),
  closeSignInBtn: $("closeSignInBtn"),
  signInPurposeText: $("signInPurposeText"),
  signInModalError: $("signInModalError"),
  cancelSignInBtn: $("cancelSignInBtn"),
  confirmSignInBtn: $("confirmSignInBtn"),

  shortcutsModal: $("shortcutsModal"),
  closeShortcutsBtn: $("closeShortcutsBtn")
};

function loadJson(key, fallback) {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) || "{}") };
  } catch {
    return { ...fallback };
  }
}

const DEFAULT_PREFS = {
  studyLang: "en",
  nativeLang: "bn",
  layout: "clean",
  volume: 100, // 0–130%
  syncOffsetMs: 0,
  autoPause: false,
  translate: false,
  subtitleScale: 1,
  autoPlayWordAudio: false,
  theme: "light",
  hoverDictionary: true,
  quality: 720,
  gameFontScale: 1,
  history: [],
  recent: []
};

const rawPrefs = loadJson(PREFS_KEY, DEFAULT_PREFS);
// Migrate old 0–1 volume scale if encountered
if (typeof rawPrefs.volume === "number" && rawPrefs.volume > 0 && rawPrefs.volume <= 1) {
  rawPrefs.volume = Math.round(rawPrefs.volume * 100);
}
if (!Array.isArray(rawPrefs.recent)) rawPrefs.recent = [];
if (!Array.isArray(rawPrefs.history)) rawPrefs.history = [];
if (!rawPrefs.history.length && rawPrefs.recent.length) {
  rawPrefs.history = rawPrefs.recent.map((r) => ({
    label: r.label, url: r.url || "", type: r.type === "local" ? "local" : "web",
    source: r.type === "local" ? "Local" : "Web", addedAt: r.addedAt || new Date().toISOString()
  }));
}
const prefs = rawPrefs;

const DEFAULT_SETTINGS = {
  provider: "gtx",
  apiKey: "",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiModel: "gpt-4o-mini",
  contextProvider: "off",
  contextPrompt: DEFAULT_CONTEXT_PROMPT,
  openSubtitlesApiKey: "",
  googleClientId: "",
  backupSchedule: "off"
};

const state = {
  settings: loadJson(SETTINGS_KEY, DEFAULT_SETTINGS),
  translate: Boolean(prefs.translate),
  swReady: false,
  media: null, // { id, kind, mode, name, size, type, url, file, objectUrl, patches, src }
  provider: null,
  tracks: { audio: [], subtitles: [] },
  audioIdx: 0,
  subSel: null, // { kind: "mkv", number } | { kind: "ext", idx } | { kind: "text", idx } | null
  subPicked: false,
  extSubs: [],
  textTracks: [], // native HTMLVideoElement TextTrack[] fallback
  liveTextCues: [],
  cues: [],
  cueTransCache: new Map(),
  translatingIds: new Set(),
  transAbort: null,
  activeCueIndex: -1,
  activeCueId: -1,
  renderedIds: [],
  cueEls: new Map(),
  autoPause: Boolean(prefs.autoPause),
  lastPausedCueId: -1,
  syncOffsetMs: Number(prefs.syncOffsetMs) || 0,
  subsVisible: true,
  dragging: false,
  seekGuardUntil: 0,
  dict: { word: "", phonetic: "", audioUrl: "", translation: "", defs: "", contextDef: "", cueIndex: -1, cues: [], saved: false, abort: null, seq: 0 },
  learningOpen: false,
  wasPlayingBeforeLearning: false,
  source: null, // { id, title, time, duration, paused, rate, muted, quality }
  retryCount: 0,
  retryDropPos: -1,
  addons: [],
  addonsLoaded: false,
  asrAbort: null
};

const savePrefs = () => {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
};

const saveSettings = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {
    // Ignore storage quota errors
  }
};

const bridge = new ExtensionBridge((online) => {
  els.bridgeBadge.classList.toggle("is-ok", online);
  els.bridgeBadgeText.textContent = online ? "Extension: connected" : "Extension: not detected";
});

// Learning controller
const learningCtrl = createLearningController({
  container: els.learningView,
  languages: LANGUAGES.map(([code, name]) => ({ code, name })),
  studyLang: prefs.studyLang,
  onStudyLang: (code) => { prefs.studyLang = code; savePrefs(); els.studyLangSelect.value = code; },
  gameFontScale: prefs.gameFontScale,
  onGameFontScale: (scale) => { prefs.gameFontScale = scale; savePrefs(); },
  onClose: () => closeLearning(),
  onShowWord: (word) => {
    const rect = { left: window.innerWidth / 2 - 190, top: 120, bottom: 140, width: 0, height: 20 };
    showDictionary(word, rect, -1, { fromLearning: true });
  }
});

// ── Utilities ───────────────────────────────────────────────────────────────
function setStatus(el, text, kind = "") {
  el.hidden = !text;
  el.textContent = text || "";
  el.className = "status-line" + (kind ? ` is-${kind}` : "");
}

let osdTimer = null;
function osd(text) {
  els.osd.textContent = text;
  els.osd.hidden = false;
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => { els.osd.hidden = true; }, 1600);
}

const nowMs = () => mediaTime() * 1000;

function focusPlayer() {
  if (!els.playerView.hidden) {
    els.playerView.setAttribute("tabindex", "-1");
    els.playerView.focus({ preventScroll: true });
  }
}

function blurActiveControl() {
  const active = document.activeElement;
  if (active && ["BUTTON", "SELECT"].includes(active.tagName)) active.blur();
}

function updateTopbarState() {
  const watching = Boolean(state.media) && !els.playerView.hidden && !state.learningOpen;
  els.topbar.classList.toggle("is-watching", watching);
  if (state.media && watching) {
    els.mediaTitle.textContent = state.media.name || "";
    els.mediaTitle.hidden = false;
  } else {
    els.mediaTitle.hidden = true;
  }
  els.playTabBtn.classList.toggle("is-active", !state.learningOpen);
  els.practiceTabBtn.classList.toggle("is-active", state.learningOpen);
}

// ── Volume boost (Web Audio GainNode up to 130% with graceful CORS fallback) ─
let audioCtx = null;
let gainNode = null;
let audioGraphFailed = false;
let audioSourceConnected = false;

function ensureGainNode() {
  if (audioGraphFailed || audioSourceConnected) return gainNode;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    audioGraphFailed = true;
    return null;
  }
  try {
    audioCtx = new AudioCtx();
    const src = audioCtx.createMediaElementSource(els.video);
    gainNode = audioCtx.createGain();
    src.connect(gainNode);
    gainNode.connect(audioCtx.destination);
    audioSourceConnected = true;
    return gainNode;
  } catch {
    audioGraphFailed = true;
    return null;
  }
}

function applyVolume(pct, showOsd = false) {
  const clamped = Math.max(0, Math.min(130, Math.round(pct)));
  prefs.volume = clamped;
  savePrefs();
  els.volumeRange.value = String(clamped);
  els.volumeLabel.textContent = `${clamped}%`;
  els.volumeLabel.classList.toggle("is-boost", clamped > 100);

  if (clamped <= 100) {
    els.video.volume = clamped / 100;
    if (gainNode) gainNode.gain.value = 1;
  } else {
    els.video.volume = 1;
    const g = ensureGainNode();
    if (g) {
      if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
      g.gain.value = clamped / 100;
    } else if (showOsd) {
      osd("Volume 100% (boost blocked by CORS)");
      return;
    }
  }
  els.muteBtn.textContent = els.video.muted || clamped === 0 ? "🔇" : "🔈";
  if (showOsd) osd(`Volume ${clamped}%`);
}

// ── Watch history ───────────────────────────────────────────────────────────
// Local/web files show the file name; only video-source add-ons show the title.
function basenameOf(nameOrUrl) {
  const raw = String(nameOrUrl || "").trim();
  if (!raw) return "video";
  try {
    const u = new URL(raw);
    const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || u.hostname);
    return seg || raw;
  } catch {
    return raw.split(/[\\/]/).pop() || raw;
  }
}

function addHistory({ label, url = "", type = "web", source = "Web" }) {
  const cleanLabel = type === "source" ? String(label || "Video") : basenameOf(label || url);
  const next = prefs.history.filter((item) => {
    if (url && item.url) return item.url !== url;
    return item.label !== cleanLabel || item.type !== type;
  });
  next.unshift({ label: cleanLabel, url: url || "", type, source, addedAt: new Date().toISOString() });
  prefs.history = next.slice(0, MAX_HISTORY);
  savePrefs();
}

function renderHistory() {
  const q = (els.historySearchInput.value || "").trim().toLowerCase();
  const items = prefs.history.filter((item) =>
    !q || `${item.label} ${item.source}`.toLowerCase().includes(q));
  els.historyList.innerHTML = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = prefs.history.length ? "No matches in your history." : "Nothing watched yet.";
    els.historyList.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "history-row";
    const play = document.createElement("button");
    play.type = "button";
    play.className = "history-play";
    play.textContent = "▶";
    play.title = item.url ? "Play" : "Local file — choose it again to play";
    const label = document.createElement("button");
    label.type = "button";
    label.className = "history-label";
    label.textContent = item.label;
    label.title = item.url || item.label;
    const pill = document.createElement("span");
    pill.className = "history-source";
    pill.textContent = item.source || (item.type === "local" ? "Local" : "Web");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "history-remove";
    remove.textContent = "×";
    remove.title = "Remove from history";
    const open = () => {
      closeHistory();
      if (item.url) openUrl(item.url);
      else els.localFileInput.click();
    };
    play.addEventListener("click", open);
    label.addEventListener("click", open);
    remove.addEventListener("click", () => {
      prefs.history = prefs.history.filter((h) => h !== item);
      savePrefs();
      renderHistory();
    });
    row.append(play, label, pill, remove);
    els.historyList.appendChild(row);
  }
}

function openHistory() {
  renderHistory();
  els.historyModal.hidden = false;
  els.historySearchInput.focus();
}
function closeHistory() {
  els.historyModal.hidden = true;
  blurActiveControl();
  focusPlayer();
}
function toggleHistory() {
  if (els.historyModal.hidden) openHistory();
  else closeHistory();
}

// ── Theme ───────────────────────────────────────────────────────────────────
function applyTheme(theme = prefs.theme) {
  prefs.theme = ["light", "dark", "system"].includes(theme) ? theme : "light";
  const dark = prefs.theme === "dark" ||
    (prefs.theme === "system" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#171717" : "#f4f4f5");
  savePrefs();
}

// ── Media abstraction (file/link video element or source embed) ────────────
const isSourceMedia = () => Boolean(state.source);
const mediaTime = () => isSourceMedia() ? state.source.time : (els.video.currentTime || 0);
const mediaDuration = () => isSourceMedia() ? state.source.duration : (els.video.duration || 0);
const mediaPaused = () => isSourceMedia() ? state.source.paused : els.video.paused;
function sourceCommand(func, args = []) {
  els.sourceFrame.contentWindow?.postMessage(
    JSON.stringify({ event: "command", func, args }), "*");
}
function playMedia() {
  if (isSourceMedia()) { sourceCommand("playVideo"); state.source.paused = false; }
  else els.video.play().catch(() => {});
}
function pauseMedia() {
  if (isSourceMedia()) { sourceCommand("pauseVideo"); state.source.paused = true; }
  else els.video.pause();
}
function seekMedia(sec) {
  if (isSourceMedia()) { sourceCommand("seekTo", [Math.max(0, sec), true]); state.source.time = Math.max(0, sec); }
  else els.video.currentTime = Math.max(0, sec);
}

// ── Subtitle scale ──────────────────────────────────────────────────────────
function applySubtitleScale(scale) {
  const val = Math.max(0.7, Math.min(1.8, Number(scale) || 1));
  prefs.subtitleScale = val;
  document.documentElement.style.setProperty("--sub-scale", String(val));
  els.subtitleScaleRange.value = String(val);
  els.subtitleScaleLabel.textContent = `${Math.round(val * 100)}%`;
  fitSubtitlePanel();
}

function fitSubtitlePanel() {
  const area = els.subTextArea;
  const wrap = els.subScaleWrap;
  if (!area || !wrap || els.playerView.hidden) return;
  wrap.style.transform = "scale(1)";
  const avail = area.clientHeight - 4;
  const natural = wrap.scrollHeight;
  if (avail > 0 && natural > avail) {
    const ratio = Math.max(0.45, avail / natural);
    wrap.style.transform = `scale(${ratio.toFixed(3)})`;
  }
}

// ── Cue providers ───────────────────────────────────────────────────────────
function scanResultText(r) {
  if (r === "index-complete" || r === "walk-complete") return "full transcript";
  if (r === "no-index") return "transcript fills in as the video buffers";
  if (r === "failed") return "subtitle index unavailable";
  return "";
}

class TapProvider {
  constructor(onTracks, onCues, byteSource = null, allowWalk = false, onScanStatus = null) {
    this.tap = new MkvTap({ onTracks, onCues });
    this.canSwitchAudio = true;
    this.scanStatus = "";
    this._abort = new AbortController();
    if (byteSource && typeof this.tap.scan === "function") {
      this.scanStatus = "reading the subtitle index…";
      onScanStatus?.(this.scanStatus);
      this.tap.scan(byteSource, { allowWalk, signal: this._abort.signal })
        .then((res) => {
          if (this._abort.signal.aborted) return;
          this.scanStatus = scanResultText(res);
          onScanStatus?.(this.scanStatus);
        })
        .catch(() => {
          if (this._abort.signal.aborted) return;
          this.scanStatus = "subtitle index unavailable";
          onScanStatus?.(this.scanStatus);
        });
    }
  }
  feed(offset, bytes) { this.tap.feed(offset, bytes); }
  getCues(n) { return this.tap.getCues(n); }
  select() {}
  onTime() {}
  onSeek() {}
  destroy() { this._abort.abort(); }
}

class ScannerProvider {
  constructor(byteSource, onTracks, onCues) {
    this.ex = new MkvStreamExtractor(byteSource);
    this.onCues = onCues;
    this.active = null;
    this.cues = [];
    this.canSwitchAudio = false;
    this.ex.analyzeHeader().then((info) => {
      if (!info.isMatroska) return;
      this.ex.ensureCuesLoaded().catch(() => {});
      const conv = (t, isText) => ({ number: t.trackNumber, codecId: t.codecId, lang: t.lang, name: t.name, isText, isDefault: true });
      onTracks({
        audio: info.audioTracks.map((t) => conv(t, false)),
        subtitles: [...info.subtitleTracks.map((t) => conv(t, true)), ...this.ex.bitmapSubtitleTracks.map((t) => conv(t, false))]
      });
    }).catch(() => {});
  }
  select(number, atMs) {
    if (this.active === number) return;
    this.active = number;
    this.cues = [];
    this.ex.abort();
    if (!number) return;
    this.ex.playbackMs = atMs;
    this.ex.startProgressiveExtraction(number, {
      onUpdate: (cues) => { this.cues = cues; this.onCues([number]); },
      onError: () => {}
    });
  }
  getCues(n) { return n === this.active ? this.cues : []; }
  onTime(ms) { if (this.active) this.ex.updatePlaybackTime(ms); }
  onSeek(ms) { if (this.active) this.ex.seekToTime(ms); }
  destroy() { this.ex.abort(); }
}

// ── Opening media ───────────────────────────────────────────────────────────
async function openFile(file) {
  if (!file) return;
  addHistory({ label: file.name, url: "", type: "local", source: "Local" });
  await startMedia({ kind: "local", name: file.name, size: file.size, type: guessType(file.name, file.type), file });
}

function sourceAddonEnabled() {
  const installed = getInstalledAddons();
  return Object.values(installed).some((a) => a?.kind === "source" && a.enabled !== false);
}
function speechAddonEnabled() {
  const installed = getInstalledAddons();
  return Object.values(installed).some((a) => a?.kind === "speech" && a.enabled !== false);
}

async function openSourceUrl(url, parsed) {
  if (!sourceAddonEnabled()) {
    setStatus(els.homeStatus, "Install the video-source add-on first — opening Add-ons…", "warn");
    openSettings("addons");
    return;
  }
  setStatus(els.homeStatus, "Connecting…");
  let title = "Video";
  let cues = [];
  try {
    const bridgeFetchText = bridge.available
      ? async (u) => (await bridge.fetchText(u)).text
      : null;
    const result = await fetchSourceCaptions({
      id: parsed.id, language: prefs.studyLang, bridgeFetchText
    });
    title = result.title || title;
    cues = result.cues || [];
  } catch {
    setStatus(els.homeStatus, "Subtitles could not be loaded for this video. You can load a subtitle file from the subtitles menu.", "warn");
  }
  addHistory({ label: title, url, type: "source", source: "Video source" });
  await startMedia({
    kind: "source", name: title, url, sourceId: parsed.id,
    embedUrl: parsed.embedUrl, sourceCues: cues, type: "video/source"
  });
}

async function openUrl(raw) {
  const url = (raw || "").trim();
  if (!url) return;
  els.videoUrlInput.value = "";
  const parsed = parseSourceUrl(url);
  if (parsed.kind === "youtube") {
    els.playUrlBtn.disabled = true;
    try { await openSourceUrl(url, parsed); }
    finally { els.playUrlBtn.disabled = false; }
    return;
  }
  els.playUrlBtn.disabled = true;
  setStatus(els.homeStatus, "Connecting…");
  try {
    const p = await probeRemote(url, bridge, state.swReady);
    let note = p.note || "";
    if (p.mode === "direct" && /matroska|webm/.test(p.type)) {
      note = bridge.available
        ? "Playing directly; subtitles use a slower fallback reader."
        : "This server doesn't let web pages read the file (no CORS). The video may still play, but embedded subtitles and audio switching need the companion extension.";
    }
    setStatus(els.homeStatus, note, note ? "warn" : "");
    addHistory({ label: p.name || nameFromUrl(url), url, type: "web", source: "Web" });
    await startMedia({ kind: "remote", ...p });
  } catch (err) {
    setStatus(els.homeStatus, err.message || String(err), "err");
  } finally {
    els.playUrlBtn.disabled = false;
  }
}

function cuesToVtt(cues) {
  const fmt = (ms) => {
    const t = Math.max(0, Math.round(ms));
    const h = String(Math.floor(t / 3600000)).padStart(2, "0");
    const m = String(Math.floor(t / 60000) % 60).padStart(2, "0");
    const sec = String(Math.floor(t / 1000) % 60).padStart(2, "0");
    return `${h}:${m}:${sec}.${String(t % 1000).padStart(3, "0")}`;
  };
  return "WEBVTT\n\n" + cues.map((c) =>
    `${fmt(c.startMs)} --> ${fmt(Math.max(c.endMs, c.startMs + 1))}\n${c.text}`).join("\n\n");
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

async function startMedia(m) {
  stopMedia();
  if (state.learningOpen) closeLearning(false);
  const media = { id: newId(), patches: [], ...m };
  state.media = media;
  state.retryCount = 0;
  state.retryDropPos = -1;
  const isMkv = /matroska|webm/.test(media.type);
  if (media.kind === "source") {
    state.source = {
      id: media.sourceId, title: media.name, time: 0, duration: 0,
      paused: false, rate: 1, muted: false, quality: pickQuality(QUALITY_OPTIONS, prefs.quality)
    };
    document.title = `${media.name} — LangPlayer`;
    showPlayer();
    els.video.hidden = true;
    els.sourceFrame.hidden = false;
    els.qualityBtn.hidden = false;
    els.qualityBtn.textContent = `${state.source.quality}p`;
    const origin = encodeURIComponent(window.location.origin);
    els.sourceFrame.src =
      `${media.embedUrl}?autoplay=1&enablejsapi=1&rel=0&playsinline=1&origin=${origin}` +
      `&vq=hd${state.source.quality}`;
    if (media.sourceCues?.length) {
      try { addExternalSubtitleText("Subtitles", cuesToVtt(media.sourceCues)); } catch {}
    }
    updateTrackButtons();
    updateSubStatus();
    updateTopbarState();
    return;
  }
  state.source = null;
  els.video.hidden = false;
  els.sourceFrame.hidden = true;
  els.sourceFrame.removeAttribute("src");
  els.qualityBtn.hidden = true;

  if (state.swReady && (media.kind === "local" || media.mode === "net" || media.mode === "relay")) {
    if (media.kind === "local") media.mode = "local";
    let byteSource = null;
    if (isMkv && media.kind === "local") byteSource = new MediaByteSource({ type: "file", file: media.file, totalSize: media.size });
    else if (isMkv && media.mode === "net" && media.size) byteSource = new MediaByteSource({ type: "fetch", url: media.url, totalSize: media.size });
    else if (isMkv && media.mode === "relay" && bridge.available && media.size) byteSource = new MediaByteSource({ type: "bridge", bridge, url: media.url, totalSize: media.size });
    const provider = new TapProvider(onTracks, onCuesChanged, byteSource, media.kind === "local", () => updateSubStatus());
    state.provider = provider;
    media.src = openStream({ ...media, onBytes: (o, b) => provider.feed(o, b) });
  } else {
    media.mode = "direct";
    if (media.kind === "local") media.src = media.objectUrl = URL.createObjectURL(media.file);
    else media.src = media.url;
    let byteSource = null;
    if (isMkv && media.kind === "local") byteSource = new MediaByteSource({ type: "file", file: media.file, totalSize: media.size });
    else if (isMkv && bridge.available && media.size) byteSource = new MediaByteSource({ type: "bridge", bridge, url: media.url, totalSize: media.size });
    if (byteSource) state.provider = new ScannerProvider(byteSource, onTracks, onCuesChanged);
  }

  document.title = `${media.name} — LangPlayer`;
  showPlayer();
  els.video.src = media.src;
  els.video.play().catch(() => {});
  updateTrackButtons();
  updateSubStatus();
  updateTopbarState();
}

function stopMedia() {
  state.transAbort?.abort();
  state.transAbort = null;
  detachNativeTextTracks();
  const v = els.video;
  state.source = null;
  els.sourceFrame.hidden = true;
  els.sourceFrame.removeAttribute("src");
  els.video.hidden = false;
  els.qualityBtn.hidden = true;
  v.pause();
  v.removeAttribute("src");
  v.load();
  if (state.media) {
    closeStream(state.media.id);
    if (state.media.objectUrl) URL.revokeObjectURL(state.media.objectUrl);
  }
  state.provider?.destroy();
  Object.assign(state, {
    media: null, provider: null, tracks: { audio: [], subtitles: [] }, audioIdx: 0,
    subSel: null, subPicked: false, extSubs: [], textTracks: [], liveTextCues: [],
    cues: [], activeCueIndex: -1, activeCueId: -1, lastPausedCueId: -1
  });
  state.cueTransCache.clear();
  state.translatingIds.clear();
  resetTranscript();
  renderActiveCue();
  els.cueStrip.innerHTML = "";
  els.seekBufferedLayer.innerHTML = "";
  els.subStatus.textContent = "";
  els.cacheLabel.textContent = "";
  document.title = "LangPlayer";
  updateTopbarState();
}

function showPlayer() {
  els.homeView.hidden = true;
  els.learningView.hidden = true;
  els.playerView.hidden = false;
  state.learningOpen = false;
  if (history.state?.view !== "player") history.pushState({ view: "player" }, "");
  updateTopbarState();
  focusPlayer();
  requestAnimationFrame(fitSubtitlePanel);
}

function showHome() {
  stopMedia();
  if (state.learningOpen) {
    learningCtrl.close();
    state.learningOpen = false;
  }
  els.playerView.hidden = true;
  els.learningView.hidden = true;
  els.homeView.hidden = false;
  els.trackMenu.hidden = true;
  els.dictPopup.hidden = true;
  if (document.fullscreenElement) document.exitFullscreen?.();
  updateTopbarState();
}

function openLearning(tab) {
  if (state.learningOpen) return;
  state.wasPlayingBeforeLearning = !mediaPaused() && Boolean(state.media);
  if (state.wasPlayingBeforeLearning) pauseMedia();
  state.learningOpen = true;
  els.homeView.hidden = true;
  els.playerView.hidden = true;
  els.learningView.hidden = false;
  els.dictPopup.hidden = true;
  els.trackMenu.hidden = true;
  learningCtrl.open(tab);
  updateTopbarState();
}

function closeLearning(restoreFocus = true) {
  state.learningOpen = false;
  els.learningView.hidden = true;
  if (state.media) {
    els.playerView.hidden = false;
    if (restoreFocus) focusPlayer();
    requestAnimationFrame(fitSubtitlePanel);
  } else {
    els.homeView.hidden = false;
  }
  updateTopbarState();
}

// ── Native HTML5 TextTrack fallback (MP4 / non-MKV embedded text subs) ─────
const textTrackHandlers = new Map();

function detachNativeTextTracks() {
  for (const [track, handler] of textTrackHandlers) {
    try {
      track.removeEventListener("cuechange", handler);
      track.mode = "disabled";
    } catch {
      // Ignore
    }
  }
  textTrackHandlers.clear();
}

function scanNativeTextTracks() {
  const list = els.video.textTracks;
  if (!list || !list.length) return;
  const discovered = [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t.kind === "subtitles" || t.kind === "captions") {
      discovered.push(t);
    }
  }
  state.textTracks = discovered;
  if (!state.subPicked && !state.subSel && !state.tracks.subtitles.some((t) => t.isText) && discovered.length > 0) {
    selectSub({ kind: "text", idx: 0 }, false);
  }
  updateTrackButtons();
  updateSubStatus();
}

function activateNativeTextTrack(idx) {
  detachNativeTextTracks();
  const track = state.textTracks[idx];
  if (!track) return;
  track.mode = "hidden";
  const handler = () => {
    if (state.subSel?.kind !== "text" || state.subSel.idx !== idx) return;
    syncLiveTextTrackCues(track);
  };
  track.addEventListener("cuechange", handler);
  textTrackHandlers.set(track, handler);
  syncLiveTextTrackCues(track);
}

function syncLiveTextTrackCues(track) {
  const all = track.cues;
  if (!all || !all.length) {
    // Fallback to activeCues if full cue list isn't exposed
    const active = track.activeCues;
    if (active && active.length) {
      const cues = [];
      for (let i = 0; i < active.length; i++) {
        cues.push({
          id: TEXT_CUE_ID_BASE + i,
          startMs: Math.round(active[i].startTime * 1000),
          endMs: Math.round(active[i].endTime * 1000),
          text: String(active[i].text || "").trim()
        });
      }
      state.liveTextCues = cues;
      refreshCues();
    }
    return;
  }
  const cues = [];
  for (let i = 0; i < all.length; i++) {
    const c = all[i];
    const txt = String(c.text || "").trim();
    if (!txt) continue;
    cues.push({
      id: TEXT_CUE_ID_BASE + i,
      startMs: Math.round(c.startTime * 1000),
      endMs: Math.round(c.endTime * 1000),
      text: txt
    });
  }
  state.liveTextCues = cues;
  refreshCues();
}

// ── Tracks ──────────────────────────────────────────────────────────────────
function langInfo(code) {
  const c = String(code || "").toLowerCase();
  if (!c) return null;
  const base = c.split("-")[0];
  return LANGUAGES.find(([iso1, , iso2]) => base === iso1.split("-")[0].toLowerCase() || iso2.includes(base)) || null;
}

function trackLabel(t, i) {
  const lang = langInfo(t.lang)?.[1] || t.lang || "Unknown";
  const codec = String(t.codecId || "").split("/").pop().replace(/^[AS]_/, "");
  return `${i + 1}: ${lang}${t.name ? ` — ${t.name}` : ""}${codec ? ` (${codec})` : ""}${t.isForced ? " [forced]" : ""}`;
}

function onTracks(tracks) {
  state.tracks = { audio: tracks.audio || [], subtitles: tracks.subtitles || [] };
  state.audioIdx = 0;
  if (!state.subPicked && !state.subSel) {
    const text = state.tracks.subtitles.filter((t) => t.isText);
    const study = langInfo(prefs.studyLang);
    const pick =
      text.find((t) => !t.isForced && study && langInfo(t.lang) === study) ||
      text.find((t) => t.isDefault && !t.isForced) ||
      text.find((t) => !t.isForced) ||
      text[0];
    if (pick) selectSub({ kind: "mkv", number: pick.number }, false);
  }
  updateTrackButtons();
  updateSubStatus();
}

function onCuesChanged(numbers) {
  if (state.subSel?.kind === "mkv" && numbers.includes(state.subSel.number)) refreshCues();
}

function subOptions() {
  const opts = [null];
  for (const t of state.tracks.subtitles) if (t.isText) opts.push({ kind: "mkv", number: t.number });
  state.textTracks.forEach((_, idx) => opts.push({ kind: "text", idx }));
  state.extSubs.forEach((_, idx) => opts.push({ kind: "ext", idx }));
  return opts;
}

const sameSel = (a, b) => (!a && !b) || Boolean(a && b && a.kind === b.kind && a.number === b.number && a.idx === b.idx);

function subSelLabel(sel) {
  if (!sel) return "Off";
  if (sel.kind === "ext") return state.extSubs[sel.idx]?.name || "External";
  if (sel.kind === "text") {
    const t = state.textTracks[sel.idx];
    return t ? (t.label || langInfo(t.language)?.[1] || `Embedded ${sel.idx + 1}`) : `Embedded ${sel.idx + 1}`;
  }
  const i = state.tracks.subtitles.findIndex((t) => t.number === sel.number);
  return i >= 0 ? trackLabel(state.tracks.subtitles[i], i) : `Track ${sel.number}`;
}

function selectSub(sel, showOsd = true) {
  state.subSel = sel;
  state.cueTransCache.clear();
  state.translatingIds.clear();
  state.activeCueId = -1;
  detachNativeTextTracks();
  resetTranscript();
  if (sel?.kind === "text") {
    activateNativeTextTrack(sel.idx);
  } else {
    state.liveTextCues = [];
    state.provider?.select(sel?.kind === "mkv" ? sel.number : null, nowMs());
  }
  refreshCues();
  updateTrackButtons();
  if (showOsd) osd(`Subtitles: ${subSelLabel(sel)}`);
}

function cycleSub() {
  const opts = subOptions();
  const i = opts.findIndex((o) => sameSel(o, state.subSel));
  state.subPicked = true;
  selectSub(opts[(i + 1) % opts.length]);
}

function canSwitchAudio() {
  const a = state.tracks.audio;
  return Boolean(state.provider?.canSwitchAudio && state.media && state.media.mode !== "direct" && a.length > 1 && a.every((t) => t.typeOffset >= 0));
}

function selectAudio(idx) {
  const audio = state.tracks.audio;
  if (!audio[idx] || idx === state.audioIdx) return;
  if (!canSwitchAudio()) {
    osd("Audio switching isn't available for this source");
    return;
  }
  const m = state.media;
  const t = els.video.currentTime;
  const wasPaused = els.video.paused;
  state.audioIdx = idx;
  m.patches = audio.filter((_, i) => i !== idx).map((a) => a.typeOffset);
  els.video.src = streamUrl(m);
  els.video.addEventListener("loadedmetadata", () => {
    els.video.currentTime = t;
    if (!wasPaused) els.video.play().catch(() => {});
  }, { once: true });
  updateTrackButtons();
  osd(`Audio: ${trackLabel(audio[idx], idx)}`);
}

function cycleAudio() {
  const n = state.tracks.audio.length;
  if (n > 1) selectAudio((state.audioIdx + 1) % n);
  else osd(n ? "Only one audio track" : "No audio track list");
}

function updateTrackButtons() {
  const opts = subOptions();
  const i = opts.findIndex((o) => sameSel(o, state.subSel));
  els.subBtn.textContent = state.subSel ? `💬 ${i}/${opts.length - 1}` : "💬 Off";
  els.subBtn.classList.toggle("is-off", !state.subSel);
  const n = state.tracks.audio.length;
  els.audioBtn.textContent = n ? `🔊 ${state.audioIdx + 1}/${n}` : "🔊 –";
}

function updateSubStatus() {
  if (!state.media) return;
  let text;
  if (state.subSel) {
    const scanNote = state.provider?.scanStatus ? ` • ${state.provider.scanStatus}` : "";
    text = `${subSelLabel(state.subSel)} • ${state.cues.length} cues${scanNote}`;
  } else if (!state.tracks.subtitles.length && !state.textTracks.length && !state.extSubs.length) {
    if (state.media.corsBlocked && !bridge.available) {
      text = "Embedded subtitles & audio tracks blocked by CORS — install the companion extension or drop an .srt/.vtt/.ass file";
    } else {
      text = state.provider ? "No subtitles found yet — drop an .srt/.vtt/.ass file or open 💬" : "Load subtitles from the 💬 menu or drop a file";
    }
  } else if (!state.tracks.subtitles.some((t) => t.isText) && !state.textTracks.length && !state.extSubs.length) {
    text = "Only image subtitles (PGS/VobSub) in this file — load a text subtitle from 💬";
  } else {
    text = "Subtitles off";
  }
  els.subStatus.textContent = text;
  els.cueCounterBadge.textContent = `${state.cues.length} cues`;
}

// ── Track & Speed menus ─────────────────────────────────────────────────────
function openMenu(kind) {
  const menu = els.trackMenu;
  if (!menu.hidden && menu.dataset.kind === kind) {
    menu.hidden = true;
    return;
  }
  menu.dataset.kind = kind;
  menu.innerHTML = "";
  const add = (label, onClick, { active = false, disabled = false } = {}) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "menu-item" + (active ? " is-active" : "");
    b.textContent = label;
    b.disabled = disabled;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.hidden = true;
      onClick();
      blurActiveControl();
    });
    menu.appendChild(b);
  };
  const block = (cls, text) => {
    const d = document.createElement("div");
    d.className = cls;
    d.textContent = text;
    menu.appendChild(d);
  };

  if (kind === "sub") {
    block("menu-title", "Subtitles");
    add("Off", () => { state.subPicked = true; selectSub(null); }, { active: !state.subSel });
    state.tracks.subtitles.forEach((t, i) => {
      const sel = { kind: "mkv", number: t.number };
      add(trackLabel(t, i) + (t.isText ? "" : " — image, can't show"), () => { state.subPicked = true; selectSub(sel); },
        { active: sameSel(sel, state.subSel), disabled: !t.isText });
    });
    state.textTracks.forEach((t, idx) => {
      const sel = { kind: "text", idx };
      add(`Embedded: ${t.label || langInfo(t.language)?.[1] || `Track ${idx + 1}`}`, () => { state.subPicked = true; selectSub(sel); },
        { active: sameSel(sel, state.subSel) });
    });
    state.extSubs.forEach((s, idx) => {
      const sel = { kind: "ext", idx };
      add(`File: ${s.name}`, () => { state.subPicked = true; selectSub(sel); }, { active: sameSel(sel, state.subSel) });
    });
    add("➕ Load subtitle file…", () => els.extSubInput.click());
    add("🌐 Search OpenSubtitles…", () => openOpenSubtitlesModal());
    add("🎙 Make subtitles from speech…", () => openAsrModal());
    if (!state.provider && !state.textTracks.length && state.media) {
      block("menu-note", state.media.corsBlocked && !bridge.available
        ? "Blocked by server CORS. Install the LangPlayer companion extension (in extension/) or load an external subtitle file."
        : "Embedded subtitles can't be read for this source.");
    }
  } else if (kind === "audio") {
    block("menu-title", "Audio");
    if (!state.tracks.audio.length) {
      block("menu-note", state.provider
        ? "No audio track list yet."
        : state.media?.corsBlocked && !bridge.available
          ? "Blocked by server CORS. Install the LangPlayer companion extension (in extension/) to read and switch audio tracks."
          : "The track list can't be read for this source.");
    }
    state.tracks.audio.forEach((t, i) => add(trackLabel(t, i), () => selectAudio(i), { active: i === state.audioIdx }));
    if (state.tracks.audio.length > 1 && !canSwitchAudio()) block("menu-note", "Switching needs the stream engine (service worker).");
  } else if (kind === "quality") {
    block("menu-title", "Quality");
    for (const q of QUALITY_OPTIONS) {
      add(`${q}p`, () => {
        prefs.quality = q;
        savePrefs();
        if (state.source) {
          state.source.quality = q;
          els.qualityBtn.textContent = `${q}p`;
          sourceCommand("setPlaybackQuality", [`hd${q}`]);
        }
        osd(`Quality ${q}p`);
      }, { active: state.source?.quality === q });
    }
  } else if (kind === "speed") {
    block("menu-title", "Speed");
    for (const rate of SPEEDS) {
      add(`${rate}×${rate === 1 ? " (normal)" : ""}`, () => setSpeed(rate), { active: Math.abs((isSourceMedia() ? state.source.rate : els.video.playbackRate) - rate) < 0.01 });
    }
  }
  menu.hidden = false;
  showControls();
}

function addExternalSubtitleText(name, text) {
  const idx = state.extSubs.length;
  const base = EXT_CUE_ID_BASE + idx * 1e6;
  const cues = parseSubtitles(text, name).map((c, i) => ({ ...c, id: base + i }));
  if (!cues.length) {
    throw new Error("No subtitles found in that file.");
  }
  state.extSubs.push({ name, cues });
  state.subPicked = true;
  selectSub({ kind: "ext", idx });
}

async function loadExternalSub(file) {
  if (!file) return;
  const text = await file.text();
  try {
    addExternalSubtitleText(file.name, text);
  } catch (err) {
    osd(err.message || "Failed to load subtitle file");
  }
}

// ── Cues & rendering ────────────────────────────────────────────────────────
function currentCues() {
  const sel = state.subSel;
  if (!sel) return [];
  if (sel.kind === "ext") return state.extSubs[sel.idx]?.cues || [];
  if (sel.kind === "text") return state.liveTextCues;
  return state.provider ? state.provider.getCues(sel.number) : [];
}

function refreshCues() {
  state.cues = currentCues();
  pruneTranslationCache();
  state.activeCueIndex = findCueIndexAtTime(nowMs());
  renderTranscript();
  syncActiveCue();
  stripKey = "";
  updateSubStatus();
}

function pruneTranslationCache() {
  if (!state.cueTransCache.size) return;
  const ids = new Set(state.cues.map((c) => c.id));
  for (const id of state.cueTransCache.keys()) if (!ids.has(id)) state.cueTransCache.delete(id);
}

function findCueIndexAtTime(timeMs) {
  const t = timeMs + CUE_LEAD_MS - state.syncOffsetMs;
  const cues = state.cues;
  let lo = 0;
  let hi = cues.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startMs <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  for (let i = found; i >= 0 && i > found - 4; i--) if (t <= cues[i].endMs) return i;
  return -1;
}

function buildTokenized(text) {
  const frag = document.createDocumentFragment();
  String(text || "").split("\n").forEach((line, i) => {
    if (i > 0) frag.appendChild(document.createElement("br"));
    for (const tok of tokenizeText(line, prefs.studyLang)) {
      if (tok.isWord) {
        const span = document.createElement("span");
        span.className = "word-token";
        span.textContent = tok.text;
        span.dataset.word = tok.text;
        frag.appendChild(span);
      } else {
        frag.appendChild(document.createTextNode(tok.text));
      }
    }
  });
  return frag;
}

function setSubText(orig, trans) {
  for (const el of [els.overlayOrig, els.panelOrig]) {
    el.innerHTML = "";
    if (orig) el.appendChild(buildTokenized(orig));
  }
  els.overlayTrans.textContent = trans;
  els.panelTrans.textContent = trans;
  fitSubtitlePanel();
}

function applyTranslationToDom(cueId, tr) {
  if (state.activeCueId === cueId && state.translate) {
    els.overlayTrans.textContent = tr;
    els.panelTrans.textContent = tr;
    fitSubtitlePanel();
  }
  const item = state.cueEls.get(cueId);
  if (item && tr) {
    let trEl = item.querySelector(".cue-trans");
    if (!trEl) {
      trEl = document.createElement("div");
      trEl.className = "cue-trans";
      item.appendChild(trEl);
    }
    trEl.textContent = tr;
  }
}

async function translateLookahead(startIdx, force = false) {
  if (!state.translate || startIdx < 0 || !state.cues.length) return;
  const targets = [];
  for (let i = startIdx; i < Math.min(state.cues.length, startIdx + LOOKAHEAD_CUES); i++) {
    const c = state.cues[i];
    if (!c || !c.text) continue;
    if (!force && (state.cueTransCache.has(c.id) || state.translatingIds.has(c.id))) continue;
    targets.push(c);
  }
  if (!targets.length) return;

  for (const c of targets) state.translatingIds.add(c.id);
  const controller = state.transAbort || new AbortController();
  state.transAbort = controller;

  try {
    let results = null;
    if (typeof translateBatch === "function") {
      try {
        results = await translateBatch(
          targets.map((c) => c.text),
          prefs.studyLang,
          prefs.nativeLang,
          state.settings,
          controller.signal
        );
      } catch (err) {
        if (err?.name === "AbortError") return;
        results = null;
      }
    }

    if (Array.isArray(results) && results.length === targets.length) {
      targets.forEach((c, idx) => {
        const tr = results[idx] || "";
        if (tr) state.cueTransCache.set(c.id, tr);
        applyTranslationToDom(c.id, tr);
      });
    } else {
      // Safe fallback to single translateText for active cue
      const first = targets[0];
      const tr = await translateText(first.text, prefs.studyLang, prefs.nativeLang, state.settings, controller.signal);
      if (tr) state.cueTransCache.set(first.id, tr);
      applyTranslationToDom(first.id, tr);
    }
  } catch (err) {
    if (err?.name !== "AbortError") {
      const first = targets[0];
      if (first && state.activeCueId === first.id) {
        els.overlayTrans.textContent = "";
        els.panelTrans.textContent = "";
        fitSubtitlePanel();
      }
    }
  } finally {
    for (const c of targets) state.translatingIds.delete(c.id);
  }
}

function renderActiveCue(forceTranslate = false) {
  const cue = state.cues[state.activeCueIndex];
  if (!cue) {
    setSubText("", "");
    return;
  }
  if (!state.translate) {
    setSubText(cue.text, "");
    return;
  }
  const cached = !forceTranslate && state.cueTransCache.get(cue.id);
  setSubText(cue.text, cached || "…");
  translateLookahead(state.activeCueIndex, forceTranslate);
}

function syncActiveCue() {
  const id = state.cues[state.activeCueIndex]?.id ?? -1;
  markActiveCueEl(false);
  if (id !== state.activeCueId) {
    state.activeCueId = id;
    renderActiveCue(false);
  }
}

function updateActiveCue(newIdx) {
  const newId = state.cues[newIdx]?.id ?? -1;
  if (newId === state.activeCueId) {
    state.activeCueIndex = newIdx;
    return;
  }
  const inSeekGuard = performance.now() < state.seekGuardUntil;
  if (inSeekGuard) return;

  if (state.autoPause && state.activeCueIndex >= 0 && !mediaPaused()) {
    const prev = state.cues[state.activeCueIndex];
    if (prev && state.lastPausedCueId !== prev.id) {
      state.lastPausedCueId = prev.id;
      pauseMedia();
    }
  }
  state.activeCueIndex = newIdx;
  state.activeCueId = newId;
  markActiveCueEl(false);
  renderActiveCue(false);
}

// ── Hover-pause on active subtitle words (desktop HoverPause.qml parity) ────
const hoverPause = {
  inside: false,
  hoverPaused: false,
  hold: false,
  ownChange: false,
  ownTarget: false,
  enterTimer: null,
  leaveTimer: null,

  setInside(on) {
    if (on) {
      clearTimeout(this.leaveTimer);
      if (!this.inside) {
        clearTimeout(this.enterTimer);
        this.enterTimer = setTimeout(() => this.commit(true), 200);
      }
    } else {
      clearTimeout(this.enterTimer);
      if (this.inside || this.enterTimer) {
        clearTimeout(this.leaveTimer);
        this.leaveTimer = setTimeout(() => this.commit(false), 200);
      }
    }
  },

  commit(on) {
    this.inside = on;
    if (!state.media) return;
    if (on) {
      if (this.hold || mediaPaused()) return;
      this.ownChange = true;
      this.ownTarget = true;
      pauseMedia();
      this.hoverPaused = true;
    } else {
      this.hold = false;
      if (!this.hoverPaused || !els.dictPopup.hidden) return;
      this.ownChange = true;
      this.ownTarget = false;
      this.hoverPaused = false;
      playMedia();
    }
  },

  onVideoPauseState(isPaused) {
    if (this.ownChange && isPaused === this.ownTarget) {
      this.ownChange = false;
      return;
    }
    this.ownChange = false;
    this.hoverPaused = false;
    if (this.inside) this.hold = true;
  }
};

// ── Transcript ──────────────────────────────────────────────────────────────
function resetTranscript() {
  els.transcriptList.innerHTML = "";
  state.renderedIds = [];
  state.cueEls.clear();
}

function createCueItem(cue) {
  const item = document.createElement("div");
  item.className = "cue-item";
  item.dataset.id = String(cue.id);
  const time = document.createElement("div");
  time.className = "cue-time";
  time.textContent = formatMs(cue.startMs);
  const orig = document.createElement("div");
  orig.className = "cue-orig";
  orig.appendChild(buildTokenized(cue.text));
  item.append(time, orig);
  const tr = state.cueTransCache.get(cue.id);
  if (tr) {
    const trEl = document.createElement("div");
    trEl.className = "cue-trans";
    trEl.textContent = tr;
    item.appendChild(trEl);
  }
  state.cueEls.set(cue.id, item);
  return item;
}

function renderTranscript() {
  const cues = state.cues;
  const oldIds = state.renderedIds;
  const ids = cues.map((c) => c.id);
  let k = 0;
  while (k < oldIds.length && k < ids.length && oldIds[k] === ids[k]) k++;
  if (k === oldIds.length && k === ids.length) return;

  for (let i = k; i < oldIds.length; i++) {
    state.cueEls.get(oldIds[i])?.remove();
    state.cueEls.delete(oldIds[i]);
  }
  const frag = document.createDocumentFragment();
  for (let i = k; i < cues.length; i++) frag.appendChild(createCueItem(cues[i]));
  els.transcriptList.appendChild(frag);
  state.renderedIds = ids;
  markActiveCueEl(false);
}

function markActiveCueEl(forceScroll) {
  const prev = els.transcriptList.querySelector(".cue-item.is-active");
  const cue = state.cues[state.activeCueIndex];
  const next = cue ? state.cueEls.get(cue.id) : null;
  if (prev && prev !== next) prev.classList.remove("is-active");
  if (next) {
    const was = next.classList.contains("is-active");
    next.classList.add("is-active");
    if (!was || forceScroll) {
      const list = els.transcriptList;
      const top = next.offsetTop - (list.clientHeight - next.offsetHeight) / 2;
      list.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }
  }
}

// Cue strip: subtitles from 10 s before to 20 s after now
const STRIP_BEFORE = 10000;
const STRIP_SPAN = 30000;
let stripKey = "";
function renderCueStrip(t) {
  const from = t - state.syncOffsetMs - STRIP_BEFORE;
  const to = from + STRIP_SPAN;
  const visible = [];
  for (const c of state.cues) {
    if (c.startMs > to) break;
    if (c.endMs >= from) visible.push(c);
  }
  const key = `${Math.round(from / 50)}|${visible.length}|${state.activeCueId}`;
  if (key === stripKey) return;
  stripKey = key;
  els.cueStrip.innerHTML = "";
  for (const c of visible) {
    const seg = document.createElement("div");
    seg.className = "cue-seg" + (c.id === state.activeCueId ? " is-active" : "");
    const l = Math.max(0, (c.startMs - from) / STRIP_SPAN);
    const r = Math.min(1, (c.endMs - from) / STRIP_SPAN);
    seg.style.left = `${l * 100}%`;
    seg.style.width = `${Math.max(0.4, (r - l) * 100)}%`;
    seg.dataset.id = String(c.id);
    els.cueStrip.appendChild(seg);
  }
}

// ── Playback loop ───────────────────────────────────────────────────────────
function renderBufferedRanges(v, dur) {
  const layer = els.seekBufferedLayer;
  layer.innerHTML = "";
  if (dur <= 0) return;
  for (let i = 0; i < v.buffered.length; i++) {
    const start = Math.max(0, v.buffered.start(i));
    const end = Math.min(dur, v.buffered.end(i));
    if (end <= start) continue;
    const seg = document.createElement("div");
    seg.className = "seek-buf-seg";
    seg.style.left = `${(start / dur) * 100}%`;
    seg.style.width = `${((end - start) / dur) * 100}%`;
    layer.appendChild(seg);
  }
}

let lastSlowUpdate = 0;
function tick() {
  requestAnimationFrame(tick);
  if (els.playerView.hidden) return;
  const v = els.video;
  const t = nowMs();
  const dur = mediaDuration();

  if (!state.dragging) {
    const pct = dur > 0 ? Math.max(0, Math.min(100, (mediaTime() / dur) * 100)) : 0;
    els.seekRange.value = String(Math.round(pct * 10));
    els.seekPlayed.style.width = `${pct}%`;
    els.seekThumb.style.left = `${pct}%`;
    els.timeLabel.textContent = `${formatMs(t)} / ${formatMs(dur * 1000)}`;
  }
  updateActiveCue(findCueIndexAtTime(t));
  renderCueStrip(t);

  const now = performance.now();
  if (now - lastSlowUpdate > 500) {
    lastSlowUpdate = now;
    renderBufferedRanges(v, dur);
    let ahead = 0;
    if (!isSourceMedia()) {
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) {
          ahead = Math.max(ahead, v.buffered.end(i) - v.currentTime);
        }
      }
    }
    const s = Math.max(0, Math.round(ahead));
    els.cacheLabel.textContent = state.media && !isSourceMedia() ? `cache: ${s} s` : "";
    if (state.retryDropPos >= 0 && mediaTime() > state.retryDropPos + 30) {
      state.retryCount = 0;
      state.retryDropPos = -1;
    }
  }
}

// ── Controls ────────────────────────────────────────────────────────────────
let hideTimer = null;
function showControls() {
  els.videoCard.classList.remove("controls-hidden", "hide-cursor");
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    const hoveredControls = els.controls.matches(":hover");
    if (!mediaPaused() && els.trackMenu.hidden && !state.dragging && !hoveredControls) {
      els.videoCard.classList.add("controls-hidden", "hide-cursor");
    }
  }, 2500);
}

const togglePlay = () => {
  closeDictPopup();
  if (mediaPaused()) playMedia();
  else pauseMedia();
  els.playPauseBtn.textContent = mediaPaused() ? "▶" : "⏸";
};

function armSeekGuard() {
  state.seekGuardUntil = performance.now() + SEEK_GUARD_MS;
}

function seekBy(sec) {
  const dur = mediaDuration();
  if (!dur) return;
  armSeekGuard();
  seekMedia(Math.max(0, Math.min(dur - 0.1, mediaTime() + sec)));
  state.activeCueIndex = findCueIndexAtTime(nowMs());
  state.activeCueId = state.cues[state.activeCueIndex]?.id ?? -1;
  markActiveCueEl(false);
  renderActiveCue(false);
  osd(`${sec > 0 ? "+" : ""}${sec}s  ${formatMs(mediaTime() * 1000)}`);
}

function frameStep(dir) {
  const dur = mediaDuration();
  if (!dur) return;
  pauseMedia();
  armSeekGuard();
  seekMedia(Math.max(0, Math.min(dur - 0.05, mediaTime() + dir * FRAME_STEP_SEC)));
  osd(dir > 0 ? "Frame +1" : "Frame −1");
}

function seekToCue(idx) {
  const cue = state.cues[idx];
  if (!cue) return;
  closeDictPopup();
  armSeekGuard();
  state.activeCueIndex = idx;
  state.activeCueId = cue.id;
  state.lastPausedCueId = -1;
  markActiveCueEl(false);
  renderActiveCue(false);
  seekMedia(Math.max(0, (cue.startMs + state.syncOffsetMs) / 1000));
  playMedia();
}

function stepSubtitle(delta) {
  if (!state.cues.length) return;
  closeDictPopup();
  if (state.activeCueIndex >= 0) {
    seekToCue(Math.max(0, Math.min(state.cues.length - 1, state.activeCueIndex + delta)));
    return;
  }
  const t = nowMs() + CUE_LEAD_MS - state.syncOffsetMs;
  const next = state.cues.findIndex((c) => c.startMs > t);
  if (delta > 0) seekToCue(next >= 0 ? next : state.cues.length - 1);
  else seekToCue(next > 0 ? next - 1 : next < 0 ? state.cues.length - 1 : 0);
}

function setSpeed(rate) {
  if (isSourceMedia()) { state.source.rate = rate; sourceCommand("setPlaybackRate", [rate]); }
  else els.video.playbackRate = rate;
  els.speedBtn.textContent = `${rate}×`;
  osd(`Speed ${rate}×`);
}

function stepSpeed(dir) {
  const i = SPEEDS.indexOf(isSourceMedia() ? state.source.rate : els.video.playbackRate);
  setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? 3 : i) + dir))]);
}

function setSyncOffset(ms, showOsd = true) {
  state.syncOffsetMs = Math.round(ms);
  prefs.syncOffsetMs = state.syncOffsetMs;
  savePrefs();
  els.syncOffsetLabel.textContent = `${(state.syncOffsetMs / 1000).toFixed(1)}s`;
  if (showOsd) osd(`Subtitle delay ${(state.syncOffsetMs / 1000).toFixed(1)}s`);
}

function setTranslate(on) {
  state.translate = Boolean(on);
  prefs.translate = state.translate;
  savePrefs();
  els.translateBtn.classList.toggle("is-on", state.translate);
  els.translateBtn.setAttribute("aria-checked", String(state.translate));
  if (els.translateCheck) els.translateCheck.checked = state.translate;
  renderActiveCue(false);
}

function setLayout(name) {
  const entry = LAYOUTS.find(([n]) => n === name) || LAYOUTS[0];
  prefs.layout = entry[0];
  savePrefs();
  for (const [n] of LAYOUTS) els.playerView.classList.toggle(`layout-${n}`, n === entry[0]);
  els.layoutLabel.textContent = entry[1];
  markActiveCueEl(true);
  requestAnimationFrame(fitSubtitlePanel);
}

function toggleSubsVisible() {
  state.subsVisible = !state.subsVisible;
  els.playerView.classList.toggle("subs-hidden", !state.subsVisible);
  osd(state.subsVisible ? "Subtitles visible" : "Subtitles hidden");
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else els.videoCard.requestFullscreen?.();
}

// ── Dictionary Popup ────────────────────────────────────────────────────────
function getFiveLineContext(cueIdx) {
  const idx = cueIdx >= 0 ? cueIdx : state.activeCueIndex;
  if (idx < 0 || !state.cues.length) return ["", "", "", "", ""];
  const out = [];
  for (let offset = -2; offset <= 2; offset++) {
    const c = state.cues[idx + offset];
    out.push(c ? c.text.replace(/\s+/g, " ").trim() : "");
  }
  return out;
}

function placeDictPopup(rect) {
  const popup = els.dictPopup;
  if (popup.hidden) return;
  const margin = 8;
  const pw = Math.min(380, window.innerWidth - margin * 2);
  popup.style.width = `${pw}px`;
  const ph = popup.offsetHeight || 260;
  const anchorX = rect.left + (rect.width || 0) / 2;
  const left = Math.max(margin, Math.min(window.innerWidth - pw - margin, anchorX - pw / 2));
  const below = rect.bottom + 10;
  const above = rect.top - 10 - ph;
  let top = margin;
  if (below + ph <= window.innerHeight - margin) top = below;
  else if (above >= margin) top = above;
  else top = Math.max(margin, window.innerHeight - ph - margin);
  popup.style.left = `${left}px`;
  popup.style.top = `${top}px`;
}

function closeDictPopup() {
  if (!els.dictPopup.hidden) {
    state.dict.abort?.abort();
    state.dict.abort = null;
    els.dictPopup.hidden = true;
  }
}

async function copyWordSafe(word) {
  if (!word) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(word);
      osd(`Copied "${word}"`);
      return;
    }
  } catch {
    // Fallback below
  }
  const ta = document.createElement("textarea");
  ta.value = word;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    osd(`Copied "${word}"`);
  } catch {
    // Ignore
  }
  ta.remove();
  focusPlayer();
}

async function showDictionary(word, rect, cueIndex = -1, { fromLearning = false } = {}) {
  if (!fromLearning && state.media) pauseMedia();
  state.dict.abort?.abort();
  const abort = new AbortController();
  const seq = ++state.dict.seq;
  const cues = fromLearning ? ["", "", "", "", ""] : getFiveLineContext(cueIndex);

  state.dict = {
    word,
    phonetic: "",
    audioUrl: "",
    translation: "",
    defs: "",
    contextDef: "",
    cueIndex: cueIndex >= 0 ? cueIndex : state.activeCueIndex,
    cues,
    saved: false,
    abort,
    seq
  };

  els.dictWord.textContent = word;
  els.dictPhonetic.textContent = "";
  els.dictTranslation.textContent = "Translating…";
  els.dictDefs.textContent = "Looking up…";
  els.dictSaveBtn.disabled = false;
  els.dictSaveBtn.classList.remove("is-saved");
  els.dictSaveBtn.textContent = "Save word";
  els.dictWiktLink.href = `https://${encodeURIComponent((prefs.studyLang || "en").split("-")[0])}.wiktionary.org/wiki/${encodeURIComponent(word)}`;

  const ctxProvider = state.settings.contextProvider || "off";
  const canContext = !fromLearning && ctxProvider !== "off" && Boolean(state.settings.apiKey) && cues.some(Boolean);
  els.dictContextSection.hidden = ctxProvider === "off" || fromLearning;
  els.dictContextBody.className = "dict-context-body is-muted";
  els.dictContextBody.textContent = canContext
    ? "Explaining…"
    : !state.settings.apiKey
      ? "Add an API key in Settings to enable Context AI."
      : "";

  els.dictPopup.hidden = false;
  placeDictPopup(rect);

  // Resolve translation, dictionary definitions, and Context AI independently (matching desktop)
  // so a slow/blocked translation never delays dictionary definitions or pronunciation.
  translateText(word, prefs.studyLang, prefs.nativeLang, state.settings, abort.signal)
    .catch(() => "")
    .then((trans) => {
      if (state.dict.seq !== seq) return;
      state.dict.translation = trans || "";
      els.dictTranslation.textContent = trans || "No translation";
      placeDictPopup(rect);
    });

  (async () => {
    const lang = prefs.studyLang.split("-")[0];
    const offline = await lookupOfflineDictionary(word, lang).catch(() => null);
    if (offline?.entries?.length) return offline;
    return lookupDictionary(word, prefs.studyLang);
  })()
    .catch(() => ({ phonetic: "", audioUrl: "", entries: [] }))
    .then((dict) => {
      if (state.dict.seq !== seq) return;
      state.dict.phonetic = dict.phonetic || "";
      state.dict.audioUrl = dict.audioUrl || "";
      if (dict.phonetic) els.dictPhonetic.textContent = dict.phonetic;

      els.dictDefs.innerHTML = "";
      if (!dict.entries?.length) {
        els.dictDefs.textContent = "No dictionary entry found.";
        state.dict.defs = "";
      } else {
        const defLines = [];
        for (const e of dict.entries) {
          const pos = document.createElement("div");
          pos.className = "dict-pos";
          pos.textContent = e.pos;
          els.dictDefs.appendChild(pos);
          e.defs.forEach((d, idx) => {
            const div = document.createElement("div");
            div.className = "dict-def-line";
            div.textContent = `${idx + 1}. ${d}`;
            els.dictDefs.appendChild(div);
            defLines.push(e.pos ? `${e.pos}: ${d}` : d);
            const example = e.examples?.[idx];
            if (example) {
              const ex = document.createElement("div");
              ex.className = "dict-example";
              ex.textContent = `“${example}”`;
              els.dictDefs.appendChild(ex);
            }
          });
        }
        state.dict.defs = defLines.join("\n");
      }
      placeDictPopup(rect);

      if (prefs.autoPlayWordAudio) {
        speakWord(word, prefs.studyLang, state.dict.audioUrl).catch(() => {});
      }
    });

  if (canContext) {
    explainWordInContext({
      word,
      cues,
      studyLang: prefs.studyLang,
      nativeLang: prefs.nativeLang,
      settings: state.settings,
      signal: abort.signal
    })
      .then((explanation) => {
        if (state.dict.seq !== seq) return;
        state.dict.contextDef = explanation;
        els.dictContextBody.className = "dict-context-body";
        els.dictContextBody.textContent = explanation;
        placeDictPopup(rect);
      })
      .catch((err) => {
        if (err?.name === "AbortError" || state.dict.seq !== seq) return;
        els.dictContextBody.className = "dict-context-body is-err";
        els.dictContextBody.textContent = err.message || String(err);
        placeDictPopup(rect);
      });
  }
}

async function saveCurrentDictWord() {
  const d = state.dict;
  if (!d.word || d.saved) return;
  try {
    const cue = state.cues[d.cueIndex];
    await saveWord({
      word: d.word,
      studyLang: prefs.studyLang,
      nativeLang: prefs.nativeLang,
      cues: d.cues,
      dictDef: d.defs,
      phonetic: d.phonetic,
      audioUrl: d.audioUrl,
      contextDef: d.contextDef,
      translation: d.translation,
      sourceName: state.media?.name || "",
      cueStartMs: cue ? cue.startMs : 0
    });
    d.saved = true;
    els.dictSaveBtn.disabled = true;
    els.dictSaveBtn.classList.add("is-saved");
    els.dictSaveBtn.textContent = "Saved ✓";
    if (state.learningOpen) learningCtrl.refresh();
  } catch (err) {
    osd(`Save failed: ${err.message || err}`);
  }
}

// ── Settings & Shortcuts ────────────────────────────────────────────────────
function syncSettingsProviderVisibility() {
  const provider = els.translationProviderSelect.value;
  const ctx = els.contextProviderSelect.value;
  const needsKey = !["gtx", "mymemory"].includes(provider) || ctx !== "off";
  els.apiKeyGroup.hidden = !needsKey;
  els.openaiGroup.hidden = provider !== "openai" && ctx !== "openai";
}

function setSettingsTab(tab) {
  const addons = tab === "addons";
  els.settingsTabAll.classList.toggle("is-active", !addons);
  els.settingsTabAddons.classList.toggle("is-active", addons);
  els.settingsTabAll.setAttribute("aria-selected", String(!addons));
  els.settingsTabAddons.setAttribute("aria-selected", String(addons));
  els.settingsAllPane.hidden = addons;
  els.settingsAddonsPane.hidden = !addons;
  if (addons && !state.addonsLoaded) loadAddons();
}

function openSettings(tab = "all") {
  els.translationProviderSelect.value = state.settings.provider || "gtx";
  els.apiKeyInput.value = state.settings.apiKey || "";
  els.openaiBaseUrlInput.value = state.settings.openaiBaseUrl || "https://api.openai.com/v1";
  els.openaiModelInput.value = state.settings.openaiModel || "gpt-4o-mini";
  els.contextProviderSelect.value = state.settings.contextProvider || "off";
  els.contextPromptInput.value = state.settings.contextPrompt || DEFAULT_CONTEXT_PROMPT;
  els.subtitleScaleRange.value = String(prefs.subtitleScale || 1);
  els.subtitleScaleLabel.textContent = `${Math.round((prefs.subtitleScale || 1) * 100)}%`;
  els.autoPlayWordAudioCheck.checked = Boolean(prefs.autoPlayWordAudio);
  els.syncOffsetLabel.textContent = `${(state.syncOffsetMs / 1000).toFixed(1)}s`;
  els.openSubtitlesApiKeyInput.value = state.settings.openSubtitlesApiKey || "";
  els.googleClientIdInput.value = state.settings.googleClientId || "";
  els.backupScheduleSelect.value = state.settings.backupSchedule || "off";
  els.themeSelect.value = prefs.theme;
  els.translateCheck.checked = state.translate;
  els.hoverDictCheck.checked = Boolean(prefs.hoverDictionary);
  els.qualitySelect.value = String(prefs.quality || 720);
  els.versionLabel.textContent = `Version ${APP_VERSION}`;
  syncGoogleBackupUi();
  syncSettingsProviderVisibility();
  els.settingsModal.hidden = false;
  setSettingsTab(tab);
}

// ── Add-ons (registry, one-click install) ───────────────────────────────────
function addonKind(entry) {
  if (entry.kind === "dictionary") return "dictionary";
  const blob = `${entry.id} ${entry.name}`.toLowerCase();
  if (/whisper|speech|subtitle/.test(blob)) return "speech";
  return "source";
}

function setAddonsStatus(text, isErr = false) {
  els.addonsStatus.hidden = !text;
  els.addonsStatus.textContent = text || "";
  els.addonsStatus.className = "hint-text" + (isErr ? " is-err" : "");
}

async function loadAddons(force = false) {
  setAddonsStatus("Loading add-ons…");
  try {
    state.addons = await fetchRegistry();
    state.addonsLoaded = true;
    setAddonsStatus("");
  } catch (err) {
    if (!force && state.addons.length) setAddonsStatus("");
    else setAddonsStatus(`Could not load the add-on list. ${err.message || err}`, true);
  }
  renderAddons();
}

function renderAddons() {
  const installed = getInstalledAddons();
  const query = els.addonsSearchInput.value || "";
  const visible = searchAddons(state.addons, query);
  els.addonsList.innerHTML = "";
  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = state.addons.length ? "No add-ons match your search." : "No add-ons loaded yet.";
    els.addonsList.appendChild(empty);
    return;
  }
  for (const group of groupAddons(visible)) {
    if (!group.items.length) continue;
    const heading = document.createElement("h3");
    heading.className = "addons-group";
    heading.textContent = group.label;
    els.addonsList.appendChild(heading);
    for (const entry of group.items) {
      const kind = addonKind(entry);
      const stateFor = installed[entry.id];
      const row = document.createElement("div");
      row.className = "addon-row";
      const main = document.createElement("div");
      main.className = "addon-main";
      const title = document.createElement("div");
      title.className = "addon-title";
      title.textContent = entry.name;
      const badge = document.createElement("span");
      badge.className = "addon-badge";
      badge.textContent = entry.official ? "Official" : "Community";
      title.appendChild(badge);
      const help = document.createElement("div");
      help.className = "addon-help";
      help.textContent = [entry.help, entry.author ? `by ${entry.author}` : "",
        stateFor?.version ? `Installed ${stateFor.version}` : ""].filter(Boolean).join(" · ");
      main.append(title, help);
      row.appendChild(main);

      const controls = document.createElement("div");
      controls.className = "addon-controls";
      if (stateFor && kind !== "dictionary") {
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "switch" + (stateFor.enabled !== false ? " is-on" : "");
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-checked", String(stateFor.enabled !== false));
        toggle.title = stateFor.enabled !== false ? "On" : "Off";
        toggle.innerHTML = '<span class="switch-knob"></span>';
        toggle.addEventListener("click", () => {
          setAddonState(entry.id, { enabled: stateFor.enabled === false });
          renderAddons();
        });
        controls.appendChild(toggle);
      }
      const installBtn = document.createElement("button");
      installBtn.type = "button";
      installBtn.className = stateFor ? "mini-btn" : "primary-btn addon-install";
      installBtn.textContent = stateFor ? "Update" : "Install";
      installBtn.addEventListener("click", () => installAddon(entry, installBtn));
      controls.appendChild(installBtn);
      if (stateFor) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "mini-btn";
        removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          if (kind === "dictionary") {
            const lang = stateFor.language || entry.id;
            await removeDictionaryPack(lang).catch(() => {});
          }
          removeAddonState(entry.id);
          renderAddons();
        });
        controls.appendChild(removeBtn);
      }
      row.appendChild(controls);
      els.addonsList.appendChild(row);
    }
  }
}

async function installAddon(entry, btn) {
  const kind = addonKind(entry);
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "Installing…";
  try {
    const latest = await (await fetch(entry.latestUrl, { cache: "no-cache" })).json();
    if (kind === "dictionary") {
      setAddonsStatus(`Downloading ${entry.name}… this can be large.`);
      const result = await installDictionaryPack({
        entry, latest,
        onProgress: (done, total) => {
          if (total) setAddonsStatus(`Downloading ${entry.name}… ${Math.round(done / total * 100)}%`);
        }
      });
      setAddonState(entry.id, {
        kind, version: latest.version || result?.version || "",
        language: latest.language || result?.language || entry.id,
        enabled: true, installedAt: new Date().toISOString()
      });
    } else {
      // Web add-ons are built in; installing turns them on. No code is downloaded.
      setAddonState(entry.id, {
        kind, version: latest.version || "", enabled: true,
        installedAt: new Date().toISOString()
      });
    }
    setAddonsStatus(`${entry.name} installed.`);
    renderAddons();
  } catch (err) {
    setAddonsStatus(`Install failed: ${err.message || err}`, true);
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

async function installAddonFromFile(file) {
  if (!file) return;
  try {
    if (/\.lpdpack$/i.test(file.name)) {
      setAddonsStatus(`Installing ${file.name}…`);
      const result = await installDictionaryPack({ file });
      const lang = result?.language || "";
      setAddonState(lang || file.name, {
        kind: "dictionary", version: result?.version || "", language: lang,
        enabled: true, installedAt: new Date().toISOString()
      });
      setAddonsStatus("Dictionary installed.");
    } else if (/\.json$/i.test(file.name)) {
      const manifest = JSON.parse(await file.text());
      if (!manifest.id || !manifest.name) throw new Error("That file is not an add-on description.");
      setAddonState(manifest.id, {
        kind: addonKind(manifest), version: manifest.version || "",
        language: manifest.language || "", enabled: true,
        installedAt: new Date().toISOString()
      });
      setAddonsStatus(`${manifest.name} installed.`);
    } else {
      throw new Error("Choose a dictionary pack (.lpdpack) or add-on description (.json).");
    }
    renderAddons();
  } catch (err) {
    setAddonsStatus(`Install failed: ${err.message || err}`, true);
  }
}

// ── Make subtitles (browser speech recognition) ─────────────────────────────
async function openAsrModal() {
  if (!speechAddonEnabled()) {
    osd("Install “Make subtitles from speech” in Settings → Add-ons first");
    openSettings("addons");
    return;
  }
  if (!state.media) {
    osd("Open a video first");
    return;
  }
  if (isSourceMedia()) {
    osd("Speech subtitles need a local file or direct link");
    return;
  }
  const { ASR_MODELS } = await import("./asr.js");
  els.asrModelSelect.innerHTML = "";
  for (const m of ASR_MODELS) {
    els.asrModelSelect.add(new Option(`${m.label}${m.sizeHint ? ` (${m.sizeHint})` : ""}`, m.id));
  }
  els.asrLangSelect.innerHTML = "";
  for (const [code, name] of LANGUAGES) els.asrLangSelect.add(new Option(name, code.split("-")[0]));
  els.asrLangSelect.value = prefs.studyLang.split("-")[0];
  els.asrStatus.hidden = true;
  els.asrProgress.hidden = true;
  els.asrProgress.value = 0;
  els.startAsrBtn.disabled = false;
  els.asrModal.hidden = false;
}

function closeAsrModal() {
  state.asrAbort?.abort();
  state.asrAbort = null;
  els.asrModal.hidden = true;
  focusPlayer();
}

async function runAsr() {
  const { transcribeAudio } = await import("./asr.js");
  state.asrAbort = new AbortController();
  els.startAsrBtn.disabled = true;
  els.asrStatus.hidden = false;
  els.asrProgress.hidden = false;
  els.asrStatus.textContent = "Preparing…";
  try {
    const result = await transcribeAudio({
      file: state.media.file || null,
      url: state.media.file ? "" : state.media.url,
      model: els.asrModelSelect.value,
      language: els.asrLangSelect.value,
      signal: state.asrAbort.signal,
      onProgress: (info) => {
        const pct = typeof info === "number" ? info : info?.progress;
        if (typeof pct === "number" && Number.isFinite(pct)) {
          els.asrProgress.value = Math.max(0, Math.min(100, pct <= 1 ? pct * 100 : pct));
        }
        const label = typeof info === "object" ? (info.status || info.file || "") : "";
        if (label) els.asrStatus.textContent = String(label);
      }
    });
    if (!result.cues?.length) throw new Error("No speech was found.");
    addExternalSubtitleText("Generated subtitles", cuesToVtt(result.cues));
    closeAsrModal();
    osd(`Generated subtitles • ${result.cues.length} cue(s)`);
  } catch (err) {
    if (err?.name === "AbortError") return;
    els.asrStatus.textContent = err.message || String(err);
    els.startAsrBtn.disabled = false;
  }
}

// ── Hover dictionary (offline pack only, instant, no pause) ────────────────
let hoverDictTimer = null;
let hoverDictSeq = 0;
async function showHoverDict(word, rect) {
  if (!prefs.hoverDictionary) return;
  const lang = prefs.studyLang.split("-")[0];
  if (!(await hasOfflineDictionary(lang).catch(() => false))) return;
  const seq = ++hoverDictSeq;
  const result = await lookupOfflineDictionary(word, lang).catch(() => null);
  if (seq !== hoverDictSeq || !result?.entries?.length) return;
  const first = result.entries[0];
  els.hoverDict.textContent = first.defs?.[0] || "";
  if (!els.hoverDict.textContent) return;
  els.hoverDict.hidden = false;
  const w = Math.min(320, window.innerWidth - 16);
  els.hoverDict.style.maxWidth = `${w}px`;
  els.hoverDict.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, rect.left))}px`;
  els.hoverDict.style.top = `${Math.max(8, rect.top - els.hoverDict.offsetHeight - 8)}px`;
}
function hideHoverDict() {
  hoverDictSeq += 1;
  clearTimeout(hoverDictTimer);
  els.hoverDict.hidden = true;
}

// ── OpenSubtitles Modal ─────────────────────────────────────────────────────
let openSubsAbort = null;

function setOpenSubsStatus(text, isErr = false) {
  els.openSubsStatus.hidden = !text;
  els.openSubsStatus.textContent = text || "";
  els.openSubsStatus.className = "hint-text" + (isErr ? " is-err" : "");
}

function openOpenSubtitlesModal() {
  if (!els.openSubsLangSelect.options.length) {
    for (const [code, name] of LANGUAGES) {
      els.openSubsLangSelect.add(new Option(name, code.split("-")[0]));
    }
  }
  const studyBase = (prefs.studyLang || "en").split("-")[0];
  els.openSubsLangSelect.value = studyBase;
  if (!els.openSubsLangSelect.value) els.openSubsLangSelect.selectedIndex = 0;

  els.openSubsQueryInput.value = suggestOpenSubtitlesQuery(state.media?.name || "");
  els.openSubsResults.innerHTML = "";
  setOpenSubsStatus("");
  els.openSubtitlesModal.hidden = false;
  els.openSubsQueryInput.focus();
  els.openSubsQueryInput.select();
  if (els.openSubsQueryInput.value.trim()) runOpenSubtitlesSearch();
}

function closeOpenSubtitlesModal() {
  openSubsAbort?.abort();
  openSubsAbort = null;
  els.openSubtitlesModal.hidden = true;
  blurActiveControl();
  focusPlayer();
}

async function runOpenSubtitlesSearch() {
  const query = els.openSubsQueryInput.value.trim();
  if (!query) {
    setOpenSubsStatus("Enter a movie or TV show title.", true);
    return;
  }
  openSubsAbort?.abort();
  openSubsAbort = new AbortController();
  els.openSubsSearchBtn.disabled = true;
  els.openSubsResults.innerHTML = "";
  setOpenSubsStatus("Searching OpenSubtitles…");

  try {
    const rows = await searchOpenSubtitles({
      query,
      language: els.openSubsLangSelect.value,
      apiKey: state.settings.openSubtitlesApiKey,
      signal: openSubsAbort.signal
    });
    setOpenSubsStatus(rows.length ? `${rows.length} subtitles found — click one to load` : "No subtitles found.");
    for (const row of rows) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "opensubs-row";

      const name = document.createElement("span");
      name.className = "opensubs-name";
      name.textContent = row.name;
      name.title = row.name;

      const dl = document.createElement("span");
      dl.className = "opensubs-dl";
      dl.textContent = `↓ ${row.downloadsLabel}`;

      btn.append(name, dl);
      if (row.trusted) {
        const b = document.createElement("span");
        b.className = "os-badge is-trusted";
        b.textContent = "Trusted";
        btn.appendChild(b);
      }
      if (row.hearingImpaired) {
        const b = document.createElement("span");
        b.className = "os-badge is-hi";
        b.textContent = "HI";
        btn.appendChild(b);
      }
      if (row.hd) {
        const b = document.createElement("span");
        b.className = "os-badge is-hd";
        b.textContent = "HD";
        btn.appendChild(b);
      }

      btn.addEventListener("click", async () => {
        for (const el of els.openSubsResults.querySelectorAll("button")) el.disabled = true;
        setOpenSubsStatus(`Downloading ${row.name}…`);
        try {
          const { name: subName, text } = await downloadOpenSubtitle({
            fileId: row.fileId,
            fileName: row.name,
            apiKey: state.settings.openSubtitlesApiKey,
            signal: openSubsAbort.signal
          });
          addExternalSubtitleText(subName, text);
          closeOpenSubtitlesModal();
          osd(`Loaded: ${subName}`);
        } catch (err) {
          if (err?.name === "AbortError") return;
          setOpenSubsStatus(err.message || String(err), true);
          for (const el of els.openSubsResults.querySelectorAll("button")) el.disabled = false;
        }
      });
      els.openSubsResults.appendChild(btn);
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    setOpenSubsStatus(err.message || String(err), true);
  } finally {
    els.openSubsSearchBtn.disabled = false;
  }
}

// ── Google Sign-In & Drive Backup ───────────────────────────────────────────
let pendingAfterSignIn = null;

function syncGoogleBackupUi() {
  const auth = getGoogleAuthState();
  els.googleAuthStatus.textContent = auth.signedIn ? (auth.email || "Signed in") : "Signed out";
  els.googleSignInBtn.hidden = auth.signedIn;
  els.googleSignOutBtn.hidden = !auth.signedIn;

  const meta = loadBackupMeta();
  if (meta.lastBackupAt) {
    const dt = new Date(meta.lastBackupAt).toLocaleString();
    const kb = meta.lastBackupSize ? `${Math.max(1, Math.round(meta.lastBackupSize / 1024))} KB` : "";
    els.backupSummaryLabel.textContent = kb ? `Last: ${dt} · ${kb}` : `Last: ${dt}`;
  } else {
    els.backupSummaryLabel.textContent = "No backups yet";
  }
}

function setBackupStatus(text, isErr = false) {
  els.backupStatusText.hidden = !text;
  els.backupStatusText.textContent = text || "";
  els.backupStatusText.className = "hint-text" + (isErr ? " is-err" : "");
}

function openSignInModal(purposeText, onSignedIn) {
  pendingAfterSignIn = onSignedIn || null;
  els.signInPurposeText.textContent =
    purposeText || "Sign in with Google to back up and restore your vocabulary library and settings in Drive.";
  els.signInModalError.hidden = true;
  els.signInModalError.textContent = "";
  els.confirmSignInBtn.disabled = false;
  els.confirmSignInBtn.textContent = "Sign in with Google";
  els.signInModal.hidden = false;
}

function closeSignInModal() {
  pendingAfterSignIn = null;
  els.signInModal.hidden = true;
}

async function handleGoogleSignIn(fromModal = false) {
  const cid = (els.googleClientIdInput.value || state.settings.googleClientId || "").trim();
  if (cid) {
    state.settings.googleClientId = cid;
    saveSettings();
  }
  const errEl = fromModal ? els.signInModalError : els.googleAuthError;
  errEl.hidden = true;
  if (fromModal) {
    els.confirmSignInBtn.disabled = true;
    els.confirmSignInBtn.textContent = "Waiting for Google…";
  } else {
    els.googleSignInBtn.disabled = true;
  }
  try {
    await signInWithGoogle(cid);
    syncGoogleBackupUi();
    const cb = pendingAfterSignIn;
    if (fromModal) closeSignInModal();
    if (cb) await cb();
  } catch (err) {
    errEl.textContent = err.message || String(err);
    errEl.hidden = false;
  } finally {
    els.googleSignInBtn.disabled = false;
    els.confirmSignInBtn.disabled = false;
    els.confirmSignInBtn.textContent = "Sign in with Google";
  }
}

async function runBackupNow(interactive = true) {
  const auth = getGoogleAuthState();
  if (!auth.signedIn) {
    if (interactive) {
      openSignInModal("Sign in with Google to back up your saved words and settings to Drive.", () => runBackupNow(false));
    }
    return;
  }
  setBackupStatus("Backing up to Google Drive…");
  els.backupNowBtn.disabled = true;
  try {
    const token = await ensureGoogleToken(state.settings.googleClientId);
    const words = await getAllWords();
    await uploadDriveBackup(token, {
      version: 1,
      exportedAt: new Date().toISOString(),
      words,
      settings: state.settings,
      prefs
    });
    syncGoogleBackupUi();
    setBackupStatus(`Backup complete (${words.length} words saved).`);
    await refreshDriveArchives(false);
  } catch (err) {
    setBackupStatus(err.message || String(err), true);
  } finally {
    els.backupNowBtn.disabled = false;
  }
}

async function refreshDriveArchives(interactive = true) {
  const auth = getGoogleAuthState();
  if (!auth.signedIn) {
    if (interactive) {
      openSignInModal("Sign in with Google to list your Drive backups.", () => refreshDriveArchives(false));
    }
    return;
  }
  setBackupStatus("Loading backups from Google Drive…");
  els.refreshBackupsBtn.disabled = true;
  try {
    const token = await ensureGoogleToken(state.settings.googleClientId);
    const files = await listDriveBackups(token);
    els.backupArchivesList.innerHTML = "";
    els.backupArchivesList.hidden = files.length === 0;
    if (!files.length) {
      setBackupStatus("No backups found in Drive appDataFolder.");
      return;
    }
    setBackupStatus(`${files.length} backup(s) available.`);
    for (const f of files) {
      const row = document.createElement("div");
      row.className = "backup-row";
      const meta = document.createElement("span");
      meta.className = "backup-meta";
      const when = f.createdTime ? new Date(f.createdTime).toLocaleString() : f.name;
      const kb = f.size ? `${Math.max(1, Math.round(Number(f.size) / 1024))} KB` : "";
      meta.textContent = kb ? `${when} (${kb})` : when;

      const restoreBtn = document.createElement("button");
      restoreBtn.type = "button";
      restoreBtn.className = "mini-btn";
      restoreBtn.textContent = "Restore";
      restoreBtn.addEventListener("click", async () => {
        if (!window.confirm("Restore words and settings from this Google Drive backup?")) return;
        restoreBtn.disabled = true;
        setBackupStatus("Restoring backup…");
        try {
          const data = await downloadDriveBackup(token, f.id);
          if (Array.isArray(data?.words)) {
            await importLibraryJson(JSON.stringify({ version: 1, words: data.words }));
          }
          if (data?.settings && typeof data.settings === "object") {
            state.settings = { ...DEFAULT_SETTINGS, ...state.settings, ...data.settings };
            saveSettings();
          }
          if (data?.prefs && typeof data.prefs === "object") {
            Object.assign(prefs, data.prefs);
            savePrefs();
          }
          if (state.learningOpen) learningCtrl.refresh();
          setBackupStatus("Backup restored successfully.");
          osd("Backup restored");
        } catch (err) {
          setBackupStatus(err.message || String(err), true);
        } finally {
          restoreBtn.disabled = false;
        }
      });
      row.append(meta, restoreBtn);
      els.backupArchivesList.appendChild(row);
    }
  } catch (err) {
    setBackupStatus(err.message || String(err), true);
  } finally {
    els.refreshBackupsBtn.disabled = false;
  }
}

function checkScheduledBackup() {
  const schedule = state.settings.backupSchedule || "off";
  const auth = getGoogleAuthState();
  if (!auth.signedIn || !state.settings.googleClientId) return;
  const meta = loadBackupMeta();
  if (isBackupDue(meta.lastBackupAt, schedule)) {
    runBackupNow(false).catch(() => {});
  }
}

function closeSettings() {
  els.settingsModal.hidden = true;
  blurActiveControl();
  focusPlayer();
}

function toggleShortcuts() {
  els.shortcutsModal.hidden = !els.shortcutsModal.hidden;
  if (els.shortcutsModal.hidden) {
    blurActiveControl();
    focusPlayer();
  }
}

// ── Language selectors ──────────────────────────────────────────────────────
function initLanguageSelectors() {
  for (const [code, name] of LANGUAGES) {
    els.studyLangSelect.add(new Option(name, code));
    els.nativeLangSelect.add(new Option(name, code));
  }
  els.studyLangSelect.value = prefs.studyLang;
  els.nativeLangSelect.value = prefs.nativeLang;
  const onChange = () => {
    prefs.studyLang = els.studyLangSelect.value;
    prefs.nativeLang = els.nativeLangSelect.value;
    savePrefs();
    learningCtrl.setStudyLang?.(prefs.studyLang);
    state.cueTransCache.clear();
    renderActiveCue(true);
    blurActiveControl();
    focusPlayer();
  };
  els.studyLangSelect.addEventListener("change", onChange);
  els.nativeLangSelect.addEventListener("change", onChange);
}

// ── Keyboard shortcuts ──────────────────────────────────────────────────────
const KEYS = {
  " ": togglePlay,
  k: togglePlay,
  ArrowLeft: () => seekBy(-5),
  ArrowRight: () => seekBy(5),
  ArrowUp: () => seekBy(60),
  ArrowDown: () => seekBy(-60),
  ",": () => frameStep(-1),
  ".": () => frameStep(1),
  a: () => stepSubtitle(-1),
  d: () => stepSubtitle(1),
  s: () => els.repeatSubBtn.click(),
  q: () => els.autoPauseBtn.click(),
  j: cycleSub,
  "#": cycleAudio,
  v: toggleSubsVisible,
  t: () => { setTranslate(!state.translate); osd(`Translation ${state.translate ? "ON" : "OFF"}`); },
  z: () => setSyncOffset(state.syncOffsetMs - 100),
  x: () => setSyncOffset(state.syncOffsetMs + 100),
  "[": () => stepSpeed(-1),
  "]": () => stepSpeed(1),
  Backspace: () => setSpeed(1),
  "9": () => applyVolume(prefs.volume - 5, true),
  "0": () => applyVolume(prefs.volume + 5, true),
  l: () => els.layoutBtn.click(),
  f: toggleFullscreen,
  m: () => els.muteBtn.click(),
  "?": toggleShortcuts,
  F1: toggleShortcuts
};

function bindEvents() {
  const v = els.video;

  // Home
  els.homeBtn.addEventListener("click", () => { showHome(); blurActiveControl(); });
  window.addEventListener("popstate", () => {
    if (state.learningOpen) closeLearning();
    else if (!els.playerView.hidden) showHome();
  });
  els.urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    openUrl(els.videoUrlInput.value);
  });
  els.localFileInput.addEventListener("change", (e) => {
    openFile(e.target.files?.[0]);
    e.target.value = "";
  });
  els.historyBtn.addEventListener("click", () => { toggleHistory(); blurActiveControl(); });
  els.closeHistoryBtn.addEventListener("click", closeHistory);
  els.historyModal.addEventListener("click", (e) => { if (e.target === els.historyModal) closeHistory(); });
  els.historySearchInput.addEventListener("input", renderHistory);
  els.clearHistoryBtn.addEventListener("click", () => {
    prefs.history = [];
    savePrefs();
    renderHistory();
  });
  els.playTabBtn.addEventListener("click", () => {
    if (state.learningOpen) closeLearning();
    blurActiveControl();
  });
  els.practiceTabBtn.addEventListener("click", () => {
    if (!state.learningOpen) openLearning();
    blurActiveControl();
  });

  // Drag & drop (files or URLs) anywhere in the app
  const isDragPayload = (dt) => Boolean(dt?.types && (dt.types.includes("Files") || dt.types.includes("text/uri-list") || dt.types.includes("text/plain")));
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!isDragPayload(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth += 1;
    document.body.classList.add("is-drag");
  });
  window.addEventListener("dragover", (e) => {
    if (!isDragPayload(e.dataTransfer)) return;
    e.preventDefault();
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.body.classList.remove("is-drag");
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove("is-drag");
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      if (/\.(srt|vtt|ass|ssa)$/i.test(file.name) && state.media) loadExternalSub(file);
      else openFile(file);
      return;
    }
    const droppedUrl = (e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "").trim().split(/\r?\n/)[0];
    if (/^https?:\/\//i.test(droppedUrl)) {
      openUrl(droppedUrl);
    }
  });

  // Global paste: paste a media/subtitle file or an http(s) media URL anywhere in the app
  window.addEventListener("paste", (e) => {
    const target = e.target;
    const inEditable = target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable);
    const file = e.clipboardData?.files?.[0];
    if (file) {
      e.preventDefault();
      if (/\.(srt|vtt|ass|ssa)$/i.test(file.name) && state.media) loadExternalSub(file);
      else openFile(file);
      return;
    }
    if (inEditable) return;
    const text = (e.clipboardData?.getData("text/plain") || "").trim();
    if (/^https?:\/\/\S+$/i.test(text)) {
      e.preventDefault();
      openUrl(text);
    }
  });

  // Topbar
  els.translateBtn.addEventListener("click", () => { setTranslate(!state.translate); blurActiveControl(); });
  els.layoutBtn.addEventListener("click", () => {
    const i = LAYOUTS.findIndex(([n]) => n === prefs.layout);
    setLayout(LAYOUTS[(i + 1) % LAYOUTS.length][0]);
    blurActiveControl();
  });
  els.shortcutsBtn.addEventListener("click", () => { toggleShortcuts(); blurActiveControl(); });
  els.settingsBtn.addEventListener("click", () => { openSettings(); blurActiveControl(); });

  // Video element
  v.addEventListener("play", () => {
    els.playPauseBtn.textContent = "⏸";
    closeDictPopup();
    hoverPause.onVideoPauseState(false);
    showControls();
  });
  v.addEventListener("pause", () => {
    els.playPauseBtn.textContent = "▶";
    hoverPause.onVideoPauseState(true);
    showControls();
  });
  v.addEventListener("waiting", () => { els.spinner.hidden = false; });
  for (const ev of ["playing", "canplay", "pause", "emptied"]) v.addEventListener(ev, () => { els.spinner.hidden = true; });
  v.addEventListener("loadedmetadata", scanNativeTextTracks);
  if (v.textTracks) {
    v.textTracks.addEventListener("addtrack", scanNativeTextTracks);
  }
  v.addEventListener("timeupdate", () => state.provider?.onTime(nowMs()));
  let seekTimer = null;
  v.addEventListener("seeking", () => {
    armSeekGuard();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => state.provider?.onSeek(nowMs()), 120);
  });
  v.addEventListener("error", () => {
    if (!state.media || !v.getAttribute("src") || isSourceMedia()) return;
    const code = v.error?.code;
    if ((code === 2 || code === 3) && state.retryCount < 2 && state.media.kind === "remote") {
      state.retryCount += 1;
      state.retryDropPos = v.currentTime || 0;
      const pos = state.retryDropPos;
      const wasPaused = v.paused;
      osd("Connection dropped. Trying again…");
      setTimeout(() => {
        if (!state.media) return;
        v.src = state.media.src;
        v.addEventListener("loadedmetadata", () => {
          v.currentTime = pos;
          if (!wasPaused) v.play().catch(() => {});
        }, { once: true });
        v.load();
      }, state.retryCount === 1 ? 1000 : 2500);
      return;
    }
    const msg = code === 4
      ? "This browser can't play this video (codec/container not supported, or the link is blocked)."
      : code === 2 ? "Network error while loading the video." : `Playback error ${code || ""}`;
    els.subStatus.textContent = msg;
    osd(msg);
  });
  // Source embed state messages
  window.addEventListener("message", (ev) => {
    if (!state.source || ev.source !== els.sourceFrame.contentWindow) return;
    let data = ev.data;
    if (typeof data === "string") { try { data = JSON.parse(data); } catch { return; } }
    const info = data?.info;
    if (!info) return;
    if (typeof info.currentTime === "number") state.source.time = info.currentTime;
    if (typeof info.duration === "number" && info.duration > 0) state.source.duration = info.duration;
    if (typeof info.playerState === "number") {
      state.source.paused = info.playerState !== 1;
      els.playPauseBtn.textContent = state.source.paused ? "▶" : "⏸";
    }
    if (typeof info.playbackRate === "number") state.source.rate = info.playbackRate;
  });
  els.sourceFrame.addEventListener("load", () => {
    if (!state.source) return;
    sourceCommand("setPlaybackQuality", [`hd${state.source.quality}`]);
    sourceCommand("setVolume", [Math.min(100, prefs.volume)]);
    // Ask the embed to report state
    els.sourceFrame.contentWindow?.postMessage(
      JSON.stringify({ event: "listening", id: "langplayer" }), "*");
  });
  els.qualityBtn.addEventListener("click", (e) => { e.stopPropagation(); openMenu("quality"); });

  // Controls & auto-hide
  els.videoCard.addEventListener("mousemove", showControls);
  els.videoCard.addEventListener("mouseleave", () => {
    if (!v.paused && els.trackMenu.hidden && !state.dragging) {
      els.videoCard.classList.add("controls-hidden", "hide-cursor");
    }
  });
  v.addEventListener("click", () => {
    if (!els.trackMenu.hidden) {
      els.trackMenu.hidden = true;
      return;
    }
    togglePlay();
  });
  v.addEventListener("dblclick", toggleFullscreen);
  els.playPauseBtn.addEventListener("click", () => { togglePlay(); blurActiveControl(); });

  // Seek bar with hover timestamp tooltip & expanding rail
  els.seekTrack.addEventListener("mousemove", (e) => {
    const dur = mediaDuration();
    if (dur <= 0) {
      els.seekHoverTip.hidden = true;
      return;
    }
    const r = els.seekTrack.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    els.seekHoverTip.textContent = formatMs(frac * dur * 1000);
    els.seekHoverTip.style.left = `${frac * 100}%`;
    els.seekHoverTip.hidden = false;
  });
  els.seekTrack.addEventListener("mouseleave", () => { els.seekHoverTip.hidden = true; });
  els.seekRange.addEventListener("input", () => {
    state.dragging = true;
    els.seekTrack.classList.add("is-dragging");
    const dur = mediaDuration();
    const pct = Number(els.seekRange.value) / 10;
    els.seekPlayed.style.width = `${pct}%`;
    els.seekThumb.style.left = `${pct}%`;
    els.timeLabel.textContent = `${formatMs((pct / 100) * dur * 1000)} / ${formatMs(dur * 1000)}`;
  });
  els.seekRange.addEventListener("change", () => {
    const dur = mediaDuration();
    if (dur > 0) {
      armSeekGuard();
      seekMedia((Number(els.seekRange.value) / 1000) * dur);
    }
    state.dragging = false;
    els.seekTrack.classList.remove("is-dragging");
    blurActiveControl();
  });

  els.subBtn.addEventListener("click", (e) => { e.stopPropagation(); openMenu("sub"); });
  els.audioBtn.addEventListener("click", (e) => { e.stopPropagation(); openMenu("audio"); });
  els.speedBtn.addEventListener("click", (e) => { e.stopPropagation(); openMenu("speed"); });

  applyVolume(prefs.volume, false);
  els.volumeRange.addEventListener("input", () => {
    v.muted = false;
    applyVolume(Number(els.volumeRange.value), false);
  });
  v.addEventListener("volumechange", () => {
    els.muteBtn.textContent = v.muted || prefs.volume === 0 ? "🔇" : "🔈";
  });
  els.muteBtn.addEventListener("click", () => {
    if (isSourceMedia()) {
      state.source.muted = !state.source.muted;
      sourceCommand(state.source.muted ? "mute" : "unMute");
      els.muteBtn.textContent = state.source.muted ? "🔇" : "🔈";
    } else v.muted = !v.muted;
    blurActiveControl();
  });
  els.fullscreenBtn.addEventListener("click", () => { toggleFullscreen(); blurActiveControl(); });
  els.extSubInput.addEventListener("change", (e) => {
    loadExternalSub(e.target.files?.[0]);
    e.target.value = "";
  });

  // Subtitle panel & hover-pause on active subtitle word containers
  els.prevSubBtn.addEventListener("click", () => { stepSubtitle(-1); blurActiveControl(); });
  els.nextSubBtn.addEventListener("click", () => { stepSubtitle(1); blurActiveControl(); });
  els.repeatSubBtn.addEventListener("click", () => {
    if (state.activeCueIndex >= 0) seekToCue(state.activeCueIndex);
    else stepSubtitle(-1);
    blurActiveControl();
  });
  els.autoPauseBtn.classList.toggle("is-on", state.autoPause);
  els.autoPauseBtn.addEventListener("click", () => {
    state.autoPause = !state.autoPause;
    prefs.autoPause = state.autoPause;
    savePrefs();
    els.autoPauseBtn.classList.toggle("is-on", state.autoPause);
    osd(`Auto-pause ${state.autoPause ? "ON" : "OFF"}`);
    blurActiveControl();
  });

  for (const el of [els.panelOrig, els.overlayOrig, els.transcriptList]) {
    el.addEventListener("mouseenter", () => {
      if (el !== els.transcriptList) hoverPause.setInside(true);
    });
    el.addEventListener("mouseleave", () => {
      if (el !== els.transcriptList) hoverPause.setInside(false);
      hideHoverDict();
    });
    el.addEventListener("mouseover", (e) => {
      const word = e.target.closest?.(".word-token");
      if (!word) return;
      clearTimeout(hoverDictTimer);
      hoverDictTimer = setTimeout(() =>
        showHoverDict(word.dataset.word || word.textContent, word.getBoundingClientRect()), 80);
    });
    el.addEventListener("mouseout", (e) => {
      if (e.target.closest?.(".word-token")) hideHoverDict();
    });
  }

  // Clicks: words → dictionary, transcript row / strip segment → seek, outside → close popups
  document.addEventListener("click", (e) => {
    const word = e.target.closest?.(".word-token");
    if (word) {
      e.stopPropagation();
      const row = word.closest?.(".cue-item");
      const cueIdx = row ? state.cues.findIndex((c) => c.id === Number(row.dataset.id)) : state.activeCueIndex;
      showDictionary(word.dataset.word || word.textContent, word.getBoundingClientRect(), cueIdx);
      return;
    }
    const row = e.target.closest?.(".cue-item, .cue-seg");
    if (row) {
      seekToCue(state.cues.findIndex((c) => c.id === Number(row.dataset.id)));
      return;
    }
    if (!els.dictPopup.hidden && !e.target.closest?.("#dictPopup")) closeDictPopup();
    if (!els.trackMenu.hidden && !e.target.closest?.("#trackMenu")) els.trackMenu.hidden = true;
  });

  // Dictionary popup controls
  els.dictCloseBtn.addEventListener("click", () => { closeDictPopup(); focusPlayer(); });
  els.dictSaveBtn.addEventListener("click", () => { saveCurrentDictWord(); blurActiveControl(); });
  els.dictSpeakBtn.addEventListener("click", () => {
    if (state.dict.word) speakWord(state.dict.word, prefs.studyLang, state.dict.audioUrl).catch(() => {});
    blurActiveControl();
  });
  els.dictCopyBtn.addEventListener("click", () => {
    copyWordSafe(state.dict.word);
    blurActiveControl();
  });

  // Keyboard (mpv-like)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      els.trackMenu.hidden = true;
      closeDictPopup();
      if (!els.openSubtitlesModal.hidden) closeOpenSubtitlesModal();
      if (!els.signInModal.hidden) closeSignInModal();
      if (!els.settingsModal.hidden) closeSettings();
      if (!els.historyModal.hidden) closeHistory();
      if (!els.asrModal.hidden) closeAsrModal();
      if (!els.shortcutsModal.hidden) {
        els.shortcutsModal.hidden = true;
        focusPlayer();
      }
      return;
    }
    if (e.key === "F1" || (e.key === "?" && !["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName))) {
      e.preventDefault();
      toggleShortcuts();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "o") {
      e.preventDefault();
      els.localFileInput.click();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === ",") {
      e.preventDefault();
      openSettings();
      return;
    }
    const inEditable = ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) || e.target.isContentEditable;
    if (!inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "h" &&
        els.settingsModal.hidden && els.shortcutsModal.hidden) {
      e.preventDefault();
      toggleHistory();
      return;
    }
    if (!inEditable && e.key.toLowerCase() === "g" && !els.dictPopup.hidden) {
      e.preventDefault();
      saveCurrentDictWord();
      return;
    }
    if (!els.settingsModal.hidden || !els.shortcutsModal.hidden || !els.openSubtitlesModal.hidden ||
        !els.signInModal.hidden || !els.historyModal.hidden || !els.asrModal.hidden || state.learningOpen) return;
    if (els.playerView.hidden) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) && e.target.type !== "range") return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const handler = KEYS[key];
    if (!handler) return;
    e.preventDefault();
    handler();
    showControls();
  });

  // Settings modal
  els.settingsTabAll.addEventListener("click", () => setSettingsTab("all"));
  els.settingsTabAddons.addEventListener("click", () => setSettingsTab("addons"));
  for (const btn of document.querySelectorAll(".settings-nav button")) {
    btn.addEventListener("click", () => {
      for (const b of document.querySelectorAll(".settings-nav button")) b.classList.toggle("is-active", b === btn);
      els.settingsBody.querySelector(`[data-section="${btn.dataset.nav}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
  els.addonsSearchInput.addEventListener("input", renderAddons);
  els.refreshAddonsBtn.addEventListener("click", () => loadAddons(true));
  els.installAddonFileBtn.addEventListener("click", () => els.addonFileInput.click());
  els.addonFileInput.addEventListener("change", (e) => {
    installAddonFromFile(e.target.files?.[0]);
    e.target.value = "";
  });
  els.themeSelect.addEventListener("change", () => applyTheme(els.themeSelect.value));
  els.translateCheck.addEventListener("change", () => setTranslate(els.translateCheck.checked));
  els.makeSubtitlesBtn.addEventListener("click", () => { closeSettings(); openAsrModal(); });
  els.closeAsrBtn.addEventListener("click", closeAsrModal);
  els.cancelAsrBtn.addEventListener("click", closeAsrModal);
  els.startAsrBtn.addEventListener("click", runAsr);
  els.asrModal.addEventListener("click", (e) => { if (e.target === els.asrModal) closeAsrModal(); });
  els.checkUpdatesBtn.addEventListener("click", async () => {
    els.updateStatus.textContent = "Checking…";
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.update();
      els.updateStatus.textContent = "You are up to date. Reload the page if an update was just downloaded.";
    } catch {
      els.updateStatus.textContent = "Could not check right now.";
    }
  });
  els.translationProviderSelect.addEventListener("change", syncSettingsProviderVisibility);
  els.contextProviderSelect.addEventListener("change", syncSettingsProviderVisibility);
  els.closeSettingsBtn.addEventListener("click", closeSettings);
  els.settingsModal.addEventListener("click", (e) => { if (e.target === els.settingsModal) closeSettings(); });
  els.subtitleScaleRange.addEventListener("input", () => {
    applySubtitleScale(Number(els.subtitleScaleRange.value));
  });
  els.resetContextPromptBtn.addEventListener("click", () => {
    els.contextPromptInput.value = DEFAULT_CONTEXT_PROMPT;
  });
  els.syncMinusBtn.addEventListener("click", () => setSyncOffset(state.syncOffsetMs - 100));
  els.syncPlusBtn.addEventListener("click", () => setSyncOffset(state.syncOffsetMs + 100));
  els.syncResetBtn.addEventListener("click", () => setSyncOffset(0));
  els.retranslateBtn.addEventListener("click", () => {
    clearTranslationCache();
    state.cueTransCache.clear();
    state.translatingIds.clear();
    for (const el of els.transcriptList.querySelectorAll(".cue-trans")) el.remove();
    if (state.translate) renderActiveCue(true);
    osd("Retranslating subtitles…");
  });
  els.saveSettingsBtn.addEventListener("click", () => {
    state.settings = {
      provider: els.translationProviderSelect.value,
      apiKey: els.apiKeyInput.value.trim(),
      openaiBaseUrl: els.openaiBaseUrlInput.value.trim() || "https://api.openai.com/v1",
      openaiModel: els.openaiModelInput.value.trim() || "gpt-4o-mini",
      contextProvider: els.contextProviderSelect.value,
      contextPrompt: els.contextPromptInput.value.trim() || DEFAULT_CONTEXT_PROMPT,
      openSubtitlesApiKey: els.openSubtitlesApiKeyInput.value.trim(),
      googleClientId: els.googleClientIdInput.value.trim(),
      backupSchedule: els.backupScheduleSelect.value || "off"
    };
    prefs.autoPlayWordAudio = Boolean(els.autoPlayWordAudioCheck.checked);
    prefs.hoverDictionary = Boolean(els.hoverDictCheck.checked);
    prefs.quality = Number(els.qualitySelect.value) || 720;
    applyTheme(els.themeSelect.value);
    prefs.subtitleScale = Number(els.subtitleScaleRange.value) || 1;
    saveSettings();
    savePrefs();
    state.cueTransCache.clear();
    state.translatingIds.clear();
    closeSettings();
    if (state.translate) renderActiveCue(true);
    checkScheduledBackup();
  });

  // OpenSubtitles modal
  els.closeOpenSubsBtn.addEventListener("click", closeOpenSubtitlesModal);
  els.openSubtitlesModal.addEventListener("click", (e) => { if (e.target === els.openSubtitlesModal) closeOpenSubtitlesModal(); });
  els.openSubsForm.addEventListener("submit", (e) => {
    e.preventDefault();
    runOpenSubtitlesSearch();
  });

  // Google Sign-In & Backup controls
  els.googleSignInBtn.addEventListener("click", () => handleGoogleSignIn(false));
  els.googleSignOutBtn.addEventListener("click", () => {
    signOutGoogle();
    syncGoogleBackupUi();
    els.backupArchivesList.hidden = true;
    setBackupStatus("Signed out.");
  });
  els.backupNowBtn.addEventListener("click", () => runBackupNow(true));
  els.refreshBackupsBtn.addEventListener("click", () => refreshDriveArchives(true));
  els.closeSignInBtn.addEventListener("click", closeSignInModal);
  els.cancelSignInBtn.addEventListener("click", closeSignInModal);
  els.signInModal.addEventListener("click", (e) => { if (e.target === els.signInModal) closeSignInModal(); });
  els.confirmSignInBtn.addEventListener("click", () => handleGoogleSignIn(true));

  // Shortcuts modal
  els.closeShortcutsBtn.addEventListener("click", toggleShortcuts);
  els.shortcutsModal.addEventListener("click", (e) => { if (e.target === els.shortcutsModal) toggleShortcuts(); });

  // Refit subtitle panel on resize
  window.addEventListener("resize", () => requestAnimationFrame(fitSubtitlePanel));
}

async function init() {
  for (const el of document.querySelectorAll(".copyright")) {
    el.textContent = `© ${new Date().getFullYear()} LangPlayer. Md Palash Hossain.`;
  }
  applyTheme(prefs.theme);
  window.matchMedia?.("(prefers-color-scheme: dark)")
    .addEventListener?.("change", () => { if (prefs.theme === "system") applyTheme("system"); });
  initLanguageSelectors();
  bindEvents();
  applySubtitleScale(prefs.subtitleScale);
  setSyncOffset(state.syncOffsetMs, false);
  setLayout(prefs.layout);
  setTranslate(state.translate);
  requestAnimationFrame(tick);
  checkScheduledBackup();
  setInterval(checkScheduledBackup, 15 * 60 * 1000);

  state.swReady = await initServiceWorker(bridge);
  els.swBadge.classList.toggle("is-ok", state.swReady);
  els.swBadgeText.textContent = state.swReady
    ? "Stream engine: ready"
    : window.isSecureContext ? "Stream engine: unavailable (reload once)" : "Stream engine: needs https or localhost";
}

init();
