// js/app.js — LangPlayer UI controller

import { parseSubtitles, formatMs, tokenizeText } from "./subtitles.js";
import { MediaByteSource, MkvStreamExtractor } from "./mkv.js";
import { MkvTap } from "./mkvtap.js";
import { translateText, lookupDictionary } from "./translate.js";
import { ExtensionBridge, initServiceWorker, openStream, streamUrl, closeStream, probeRemote, guessType } from "./stream.js";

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

const $ = (id) => document.getElementById(id);
const els = {
  homeBtn: $("homeBtn"),
  studyLangSelect: $("studyLangSelect"),
  nativeLangSelect: $("nativeLangSelect"),
  translateBtn: $("translateBtn"),
  layoutBtn: $("layoutBtn"),
  layoutLabel: $("layoutLabel"),
  settingsBtn: $("settingsBtn"),

  homeView: $("homeView"),
  urlForm: $("urlForm"),
  videoUrlInput: $("videoUrlInput"),
  playUrlBtn: $("playUrlBtn"),
  localFileInput: $("localFileInput"),
  homeStatus: $("homeStatus"),
  bridgeBadge: $("bridgeBadge"),
  bridgeBadgeText: $("bridgeBadgeText"),
  swBadge: $("swBadge"),
  swBadgeText: $("swBadgeText"),

  playerView: $("playerView"),
  videoCard: $("videoCard"),
  video: $("videoPlayer"),
  osd: $("osd"),
  spinner: $("spinner"),
  overlayOrig: $("overlayOrig"),
  overlayTrans: $("overlayTrans"),
  playPauseBtn: $("playPauseBtn"),
  seekRange: $("seekRange"),
  seekBuffered: $("seekBuffered"),
  seekPlayed: $("seekPlayed"),
  timeLabel: $("timeLabel"),
  subBtn: $("subBtn"),
  audioBtn: $("audioBtn"),
  speedBtn: $("speedBtn"),
  muteBtn: $("muteBtn"),
  volumeRange: $("volumeRange"),
  fullscreenBtn: $("fullscreenBtn"),
  trackMenu: $("trackMenu"),
  cueStrip: $("cueStrip"),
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

  dictPopup: $("dictPopup"),
  dictWord: $("dictWord"),
  dictPhonetic: $("dictPhonetic"),
  dictTranslation: $("dictTranslation"),
  dictDefs: $("dictDefs"),
  dictCloseBtn: $("dictCloseBtn"),

  settingsModal: $("settingsModal"),
  closeSettingsBtn: $("closeSettingsBtn"),
  translationProviderSelect: $("translationProviderSelect"),
  apiKeyGroup: $("apiKeyGroup"),
  apiKeyInput: $("apiKeyInput"),
  syncMinusBtn: $("syncMinusBtn"),
  syncPlusBtn: $("syncPlusBtn"),
  syncOffsetLabel: $("syncOffsetLabel"),
  saveSettingsBtn: $("saveSettingsBtn")
};

const prefs = loadJson(PREFS_KEY, { studyLang: "en", nativeLang: "bn", layout: "clean", volume: 1, lastUrl: "" });

const state = {
  settings: loadJson(SETTINGS_KEY, { provider: "gtx", apiKey: "" }),
  translate: false,
  swReady: false,
  media: null, // { id, kind, mode, name, size, type, url, file, objectUrl, patches, src }
  provider: null,
  tracks: { audio: [], subtitles: [] },
  audioIdx: 0,
  subSel: null, // { kind: "mkv", number } | { kind: "ext", idx } | null = off
  subPicked: false, // the user chose a subtitle explicitly
  extSubs: [],
  cues: [],
  cueTransCache: new Map(),
  activeCueIndex: -1,
  activeCueId: -1,
  renderedIds: [],
  cueEls: new Map(),
  autoPause: false,
  lastPausedCueId: -1,
  syncOffsetMs: 0,
  subsVisible: true,
  dragging: false
};

const bridge = new ExtensionBridge((online) => {
  els.bridgeBadge.classList.toggle("is-ok", online);
  els.bridgeBadgeText.textContent = online ? "Extension: connected" : "Extension: not detected";
});

function loadJson(key, fallback) {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) || "{}") };
  } catch {
    return { ...fallback };
  }
}
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));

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

const nowMs = () => (els.video.currentTime || 0) * 1000;

// ── Cue providers ───────────────────────────────────────────────────────────
// Tap: subtitles demuxed from the bytes the video element itself loads (service-worker modes).
class TapProvider {
  constructor(onTracks, onCues) {
    this.tap = new MkvTap({ onTracks, onCues });
    this.canSwitchAudio = true;
  }
  feed(offset, bytes) { this.tap.feed(offset, bytes); }
  getCues(n) { return this.tap.getCues(n); }
  select() {}
  onTime() {}
  onSeek() {}
  destroy() {}
}

// Fallback when no service worker is available: a separate reader scans the file around the playhead.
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
  await startMedia({ kind: "local", name: file.name, size: file.size, type: guessType(file.name, file.type), file });
}

async function openUrl(raw) {
  const url = (raw || "").trim();
  if (!url) return;
  prefs.lastUrl = url;
  savePrefs();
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
    await startMedia({ kind: "remote", ...p });
  } catch (err) {
    setStatus(els.homeStatus, err.message || String(err), "err");
  } finally {
    els.playUrlBtn.disabled = false;
  }
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

async function startMedia(m) {
  stopMedia();
  const media = { id: newId(), patches: [], ...m };
  state.media = media;
  const isMkv = /matroska|webm/.test(media.type);

  if (state.swReady && (media.kind === "local" || media.mode === "net" || media.mode === "relay")) {
    if (media.kind === "local") media.mode = "local";
    const provider = new TapProvider(onTracks, onCuesChanged);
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
}

function stopMedia() {
  const v = els.video;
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
    subSel: null, subPicked: false, extSubs: [], cues: [], activeCueIndex: -1, activeCueId: -1, lastPausedCueId: -1
  });
  state.cueTransCache.clear();
  resetTranscript();
  renderActiveCue();
  els.cueStrip.innerHTML = "";
  els.subStatus.textContent = "";
  document.title = "LangPlayer";
}

function showPlayer() {
  els.homeView.hidden = true;
  els.playerView.hidden = false;
  if (history.state?.view !== "player") history.pushState({ view: "player" }, "");
}

function showHome() {
  stopMedia();
  els.playerView.hidden = true;
  els.homeView.hidden = false;
  els.trackMenu.hidden = true;
  if (document.fullscreenElement) document.exitFullscreen?.();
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
  state.extSubs.forEach((_, idx) => opts.push({ kind: "ext", idx }));
  return opts;
}

const sameSel = (a, b) => (!a && !b) || Boolean(a && b && a.kind === b.kind && a.number === b.number && a.idx === b.idx);

function subSelLabel(sel) {
  if (!sel) return "Off";
  if (sel.kind === "ext") return state.extSubs[sel.idx]?.name || "External";
  const i = state.tracks.subtitles.findIndex((t) => t.number === sel.number);
  return i >= 0 ? trackLabel(state.tracks.subtitles[i], i) : `Track ${sel.number}`;
}

function selectSub(sel, showOsd = true) {
  state.subSel = sel;
  state.cueTransCache.clear();
  state.activeCueId = -1;
  resetTranscript();
  state.provider?.select(sel?.kind === "mkv" ? sel.number : null, nowMs());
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
  // Browsers play only the first audio track, so the stream hides the other tracks from the decoder.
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
  if (state.subSel) text = `${subSelLabel(state.subSel)} • ${state.cues.length} cues`;
  else if (!state.tracks.subtitles.length && !state.extSubs.length) text = state.provider ? "No subtitles found yet — you can load a file from the 💬 menu" : "Load subtitles from the 💬 menu";
  else if (!state.tracks.subtitles.some((t) => t.isText) && !state.extSubs.length) text = "Only image subtitles (PGS/VobSub) in this file — load a text subtitle from the 💬 menu";
  else text = "Subtitles off";
  els.subStatus.textContent = text;
  els.cueCounterBadge.textContent = `${state.cues.length} cues`;
}

// ── Track menu ──────────────────────────────────────────────────────────────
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
    b.className = "menu-item" + (active ? " is-active" : "");
    b.textContent = label;
    b.disabled = disabled;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.hidden = true;
      onClick();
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
    state.extSubs.forEach((s, idx) => {
      const sel = { kind: "ext", idx };
      add(`File: ${s.name}`, () => { state.subPicked = true; selectSub(sel); }, { active: sameSel(sel, state.subSel) });
    });
    add("➕ Load subtitle file…", () => els.extSubInput.click());
    if (!state.provider && state.media) block("menu-note", "Embedded subtitles can't be read for this source.");
  } else {
    block("menu-title", "Audio");
    if (!state.tracks.audio.length) block("menu-note", state.provider ? "No audio track list yet." : "The track list can't be read for this source.");
    state.tracks.audio.forEach((t, i) => add(trackLabel(t, i), () => selectAudio(i), { active: i === state.audioIdx }));
    if (state.tracks.audio.length > 1 && !canSwitchAudio()) block("menu-note", "Switching needs the stream engine (service worker).");
  }
  menu.hidden = false;
  showControls();
}

async function loadExternalSub(file) {
  if (!file) return;
  const text = await file.text();
  const idx = state.extSubs.length;
  const base = EXT_CUE_ID_BASE + idx * 1e6;
  const cues = parseSubtitles(text, file.name).map((c, i) => ({ ...c, id: base + i }));
  state.extSubs.push({ name: file.name, cues });
  state.subPicked = true;
  selectSub({ kind: "ext", idx });
}

// ── Cues & rendering ────────────────────────────────────────────────────────
function currentCues() {
  const sel = state.subSel;
  if (!sel) return [];
  if (sel.kind === "ext") return state.extSubs[sel.idx]?.cues || [];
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
  const t = timeMs - state.syncOffsetMs;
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
  // newest cue still on screen (with overlapping cues, prefer the latest one)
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
}

async function renderActiveCue(forceTranslate = false) {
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
  if (cached) return;
  try {
    const tr = await translateText(cue.text, prefs.studyLang, prefs.nativeLang, state.settings);
    state.cueTransCache.set(cue.id, tr);
    if (state.activeCueId === cue.id && state.translate) {
      els.overlayTrans.textContent = tr;
      els.panelTrans.textContent = tr;
    }
    const item = state.cueEls.get(cue.id);
    if (item && tr) {
      let trEl = item.querySelector(".cue-trans");
      if (!trEl) {
        trEl = document.createElement("div");
        trEl.className = "cue-trans";
        item.appendChild(trEl);
      }
      trEl.textContent = tr;
    }
  } catch {
    if (state.activeCueId === cue.id) {
      els.overlayTrans.textContent = "";
      els.panelTrans.textContent = "";
    }
  }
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
  if (state.autoPause && state.activeCueIndex >= 0 && !els.video.paused) {
    const prev = state.cues[state.activeCueIndex];
    if (prev && state.lastPausedCueId !== prev.id) {
      state.lastPausedCueId = prev.id;
      els.video.pause();
    }
  }
  state.activeCueIndex = newIdx;
  state.activeCueId = newId;
  markActiveCueEl(false);
  renderActiveCue(false);
}

// Transcript: patched incrementally (cues arrive as the video buffers), keeping scroll position.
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

  // Rows before k are unchanged; re-create the rest (new cues usually land at or near the end).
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
let lastSlowUpdate = 0;
function tick() {
  requestAnimationFrame(tick);
  if (els.playerView.hidden) return;
  const v = els.video;
  const t = nowMs();
  const dur = v.duration || 0;

  if (!state.dragging) {
    els.seekRange.value = dur > 0 ? String(Math.round((v.currentTime / dur) * 1000)) : "0";
    els.seekPlayed.style.width = dur > 0 ? `${(v.currentTime / dur) * 100}%` : "0";
    els.timeLabel.textContent = `${formatMs(t)} / ${formatMs(dur * 1000)}`;
  }
  updateActiveCue(findCueIndexAtTime(t));
  renderCueStrip(t);

  const now = performance.now();
  if (now - lastSlowUpdate > 500) {
    lastSlowUpdate = now;
    let ahead = 0;
    let bufEnd = 0;
    for (let i = 0; i < v.buffered.length; i++) {
      bufEnd = Math.max(bufEnd, v.buffered.end(i));
      if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) ahead = v.buffered.end(i) - v.currentTime;
    }
    els.seekBuffered.style.width = dur > 0 ? `${Math.min(100, (bufEnd / dur) * 100)}%` : "0";
    const s = Math.max(0, Math.round(ahead));
    els.cacheLabel.textContent = state.media ? `Cache: ${s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`}` : "";
  }
}

// ── Controls ────────────────────────────────────────────────────────────────
let hideTimer = null;
function showControls() {
  els.videoCard.classList.remove("controls-hidden", "hide-cursor");
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!els.video.paused && els.trackMenu.hidden && !state.dragging) els.videoCard.classList.add("controls-hidden", "hide-cursor");
  }, 2500);
}

const togglePlay = () => (els.video.paused ? els.video.play().catch(() => {}) : els.video.pause());

function seekBy(sec) {
  const v = els.video;
  if (!v.duration) return;
  v.currentTime = Math.max(0, Math.min(v.duration - 0.2, v.currentTime + sec));
  osd(`${sec > 0 ? "+" : ""}${sec}s  ${formatMs(v.currentTime * 1000)}`);
}

function seekToCue(idx) {
  const cue = state.cues[idx];
  if (!cue) return;
  els.video.currentTime = Math.max(0, (cue.startMs + state.syncOffsetMs) / 1000);
  els.video.play().catch(() => {});
}

function stepSubtitle(delta) {
  if (!state.cues.length) return;
  if (state.activeCueIndex >= 0) {
    seekToCue(Math.max(0, Math.min(state.cues.length - 1, state.activeCueIndex + delta)));
    return;
  }
  const t = nowMs() - state.syncOffsetMs;
  const next = state.cues.findIndex((c) => c.startMs > t);
  if (delta > 0) seekToCue(next >= 0 ? next : state.cues.length - 1);
  else seekToCue(next > 0 ? next - 1 : next < 0 ? state.cues.length - 1 : 0);
}

function setSpeed(rate) {
  els.video.playbackRate = rate;
  els.speedBtn.textContent = `${rate}×`;
  osd(`Speed ${rate}×`);
}

function stepSpeed(dir) {
  const i = SPEEDS.indexOf(els.video.playbackRate);
  setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? 3 : i) + dir))]);
}

function setSyncOffset(ms) {
  state.syncOffsetMs = Math.round(ms);
  els.syncOffsetLabel.textContent = `${(state.syncOffsetMs / 1000).toFixed(1)}s`;
  osd(`Subtitle delay ${(state.syncOffsetMs / 1000).toFixed(1)}s`);
}

function setTranslate(on) {
  state.translate = on;
  els.translateBtn.classList.toggle("is-on", on);
  els.translateBtn.setAttribute("aria-pressed", String(on));
  els.translateBtn.textContent = `Translate: ${on ? "ON" : "OFF"}`;
  renderActiveCue(false);
}

function setLayout(name) {
  const entry = LAYOUTS.find(([n]) => n === name) || LAYOUTS[0];
  prefs.layout = entry[0];
  savePrefs();
  for (const [n] of LAYOUTS) els.playerView.classList.toggle(`layout-${n}`, n === entry[0]);
  els.layoutLabel.textContent = entry[1];
  markActiveCueEl(true);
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

// ── Dictionary popup ────────────────────────────────────────────────────────
async function showDictionary(word, rect) {
  els.video.pause();
  els.dictWord.textContent = word;
  els.dictPhonetic.textContent = "";
  els.dictTranslation.textContent = "Translating…";
  els.dictDefs.innerHTML = "";
  els.dictPopup.hidden = false;
  const left = Math.min(window.innerWidth - 330, Math.max(12, rect.left));
  const top = rect.top > 240 ? rect.top - 190 : rect.bottom + 8;
  els.dictPopup.style.left = `${left}px`;
  els.dictPopup.style.top = `${Math.max(12, top)}px`;

  const [trans, dict] = await Promise.all([
    translateText(word, prefs.studyLang, prefs.nativeLang, state.settings).catch(() => ""),
    lookupDictionary(word, prefs.studyLang).catch(() => ({ phonetic: "", entries: [] }))
  ]);
  els.dictTranslation.textContent = trans || "(No translation available)";
  if (dict.phonetic) els.dictPhonetic.textContent = dict.phonetic;
  els.dictDefs.innerHTML = "";
  if (!dict.entries.length) {
    els.dictDefs.textContent = "No dictionary definitions found.";
    return;
  }
  for (const e of dict.entries) {
    const pos = document.createElement("div");
    pos.className = "dict-pos";
    pos.textContent = e.pos;
    els.dictDefs.appendChild(pos);
    for (const d of e.defs) {
      const div = document.createElement("div");
      div.textContent = `• ${d}`;
      els.dictDefs.appendChild(div);
    }
  }
}

// ── Wiring ──────────────────────────────────────────────────────────────────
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
    state.cueTransCache.clear();
    renderActiveCue(true);
  };
  els.studyLangSelect.addEventListener("change", onChange);
  els.nativeLangSelect.addEventListener("change", onChange);
}

const KEYS = {
  " ": togglePlay,
  k: togglePlay,
  ArrowLeft: () => seekBy(-5),
  ArrowRight: () => seekBy(5),
  ArrowUp: () => seekBy(60),
  ArrowDown: () => seekBy(-60),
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
  l: () => els.layoutBtn.click(),
  f: toggleFullscreen,
  m: () => { els.video.muted = !els.video.muted; osd(els.video.muted ? "Muted" : "Unmuted"); }
};

function bindEvents() {
  const v = els.video;

  // Home
  els.homeBtn.addEventListener("click", showHome);
  window.addEventListener("popstate", () => { if (!els.playerView.hidden) showHome(); });
  els.urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    openUrl(els.videoUrlInput.value);
  });
  els.localFileInput.addEventListener("change", (e) => {
    openFile(e.target.files?.[0]);
    e.target.value = "";
  });
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.homeView.classList.add("is-drag");
  });
  window.addEventListener("dragleave", () => els.homeView.classList.remove("is-drag"));
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    els.homeView.classList.remove("is-drag");
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (/\.(srt|vtt|ass|ssa)$/i.test(file.name) && state.media) loadExternalSub(file);
    else openFile(file);
  });

  // Topbar
  els.translateBtn.addEventListener("click", () => setTranslate(!state.translate));
  els.layoutBtn.addEventListener("click", () => {
    const i = LAYOUTS.findIndex(([n]) => n === prefs.layout);
    setLayout(LAYOUTS[(i + 1) % LAYOUTS.length][0]);
  });

  // Video element
  v.addEventListener("play", () => { els.playPauseBtn.textContent = "⏸"; showControls(); });
  v.addEventListener("pause", () => { els.playPauseBtn.textContent = "▶"; showControls(); });
  v.addEventListener("waiting", () => { els.spinner.hidden = false; });
  for (const ev of ["playing", "canplay", "pause", "emptied"]) v.addEventListener(ev, () => { els.spinner.hidden = true; });
  v.addEventListener("timeupdate", () => state.provider?.onTime(nowMs()));
  let seekTimer = null;
  v.addEventListener("seeking", () => {
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => state.provider?.onSeek(nowMs()), 120);
  });
  v.addEventListener("error", () => {
    if (!state.media || !v.getAttribute("src")) return;
    const code = v.error?.code;
    const msg = code === 4
      ? "This browser can't play this video (codec/container not supported, or the link is blocked)."
      : code === 2 ? "Network error while loading the video." : `Playback error ${code || ""}`;
    els.subStatus.textContent = msg;
    osd(msg);
  });

  // Controls
  els.videoCard.addEventListener("mousemove", showControls);
  els.videoCard.addEventListener("mouseleave", () => {
    if (!v.paused && els.trackMenu.hidden) els.videoCard.classList.add("controls-hidden");
  });
  v.addEventListener("click", () => {
    if (!els.trackMenu.hidden) {
      els.trackMenu.hidden = true;
      return;
    }
    togglePlay();
  });
  v.addEventListener("dblclick", toggleFullscreen);
  els.playPauseBtn.addEventListener("click", togglePlay);
  els.seekRange.addEventListener("input", () => {
    state.dragging = true;
    const dur = v.duration || 0;
    els.seekPlayed.style.width = `${Number(els.seekRange.value) / 10}%`;
    els.timeLabel.textContent = `${formatMs((Number(els.seekRange.value) / 1000) * dur * 1000)} / ${formatMs(dur * 1000)}`;
  });
  els.seekRange.addEventListener("change", () => {
    const dur = v.duration || 0;
    if (dur > 0) v.currentTime = (Number(els.seekRange.value) / 1000) * dur;
    state.dragging = false;
  });
  els.subBtn.addEventListener("click", (e) => { e.stopPropagation(); openMenu("sub"); });
  els.audioBtn.addEventListener("click", (e) => { e.stopPropagation(); openMenu("audio"); });
  els.speedBtn.addEventListener("click", () => {
    const i = SPEEDS.indexOf(v.playbackRate);
    setSpeed(SPEEDS[(i + 1) % SPEEDS.length]);
  });
  els.volumeRange.value = String(prefs.volume);
  v.volume = prefs.volume;
  els.volumeRange.addEventListener("input", () => {
    v.volume = Number(els.volumeRange.value);
    v.muted = false;
    prefs.volume = v.volume;
    savePrefs();
  });
  v.addEventListener("volumechange", () => {
    els.muteBtn.textContent = v.muted || v.volume === 0 ? "🔇" : "🔈";
  });
  els.muteBtn.addEventListener("click", () => { v.muted = !v.muted; });
  els.fullscreenBtn.addEventListener("click", toggleFullscreen);
  els.extSubInput.addEventListener("change", (e) => {
    loadExternalSub(e.target.files?.[0]);
    e.target.value = "";
  });

  // Subtitle panel
  els.prevSubBtn.addEventListener("click", () => stepSubtitle(-1));
  els.nextSubBtn.addEventListener("click", () => stepSubtitle(1));
  els.repeatSubBtn.addEventListener("click", () => {
    if (state.activeCueIndex >= 0) seekToCue(state.activeCueIndex);
    else stepSubtitle(-1);
  });
  els.autoPauseBtn.addEventListener("click", () => {
    state.autoPause = !state.autoPause;
    els.autoPauseBtn.classList.toggle("is-on", state.autoPause);
    osd(`Auto-pause ${state.autoPause ? "ON" : "OFF"}`);
  });

  // Clicks: words → dictionary, transcript row / strip segment → seek, outside → close popups
  document.addEventListener("click", (e) => {
    const word = e.target.closest?.(".word-token");
    if (word) {
      e.stopPropagation();
      showDictionary(word.dataset.word || word.textContent, word.getBoundingClientRect());
      return;
    }
    const row = e.target.closest?.(".cue-item, .cue-seg");
    if (row) {
      seekToCue(state.cues.findIndex((c) => c.id === Number(row.dataset.id)));
      return;
    }
    if (!els.dictPopup.hidden && !e.target.closest?.("#dictPopup")) els.dictPopup.hidden = true;
    if (!els.trackMenu.hidden && !e.target.closest?.("#trackMenu")) els.trackMenu.hidden = true;
  });
  els.dictCloseBtn.addEventListener("click", () => { els.dictPopup.hidden = true; });

  // Keyboard (mpv-like)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      els.trackMenu.hidden = true;
      els.dictPopup.hidden = true;
      els.settingsModal.hidden = true;
      return;
    }
    if (els.playerView.hidden || !els.settingsModal.hidden) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) && e.target.type !== "range") return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const handler = KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!handler) return;
    e.preventDefault();
    handler();
    showControls();
  });

  // Settings
  els.settingsBtn.addEventListener("click", () => {
    els.translationProviderSelect.value = state.settings.provider || "gtx";
    els.apiKeyInput.value = state.settings.apiKey || "";
    els.apiKeyGroup.hidden = ["gtx", "mymemory"].includes(els.translationProviderSelect.value);
    els.settingsModal.hidden = false;
  });
  els.translationProviderSelect.addEventListener("change", () => {
    els.apiKeyGroup.hidden = ["gtx", "mymemory"].includes(els.translationProviderSelect.value);
  });
  els.closeSettingsBtn.addEventListener("click", () => { els.settingsModal.hidden = true; });
  els.syncMinusBtn.addEventListener("click", () => setSyncOffset(state.syncOffsetMs - 100));
  els.syncPlusBtn.addEventListener("click", () => setSyncOffset(state.syncOffsetMs + 100));
  els.saveSettingsBtn.addEventListener("click", () => {
    state.settings = { provider: els.translationProviderSelect.value, apiKey: els.apiKeyInput.value.trim() };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    state.cueTransCache.clear();
    els.settingsModal.hidden = true;
    renderActiveCue(true);
  });
}

async function init() {
  initLanguageSelectors();
  bindEvents();
  setLayout(prefs.layout);
  setTranslate(false);
  els.videoUrlInput.value = prefs.lastUrl || "";
  requestAnimationFrame(tick);

  state.swReady = await initServiceWorker(bridge);
  els.swBadge.classList.toggle("is-ok", state.swReady);
  els.swBadgeText.textContent = state.swReady
    ? "Stream engine: ready"
    : window.isSecureContext ? "Stream engine: unavailable (reload once)" : "Stream engine: needs https or localhost";
}

init();
