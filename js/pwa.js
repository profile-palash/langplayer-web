// js/pwa.js — installable-app (PWA) helpers: install prompt, update notice,
// launch parameters (shortcuts / share target / extension hand-over) and
// opening video files the operating system hands to the installed app.
//
// Everything here is plain browser platform: no server, no account. The app
// also runs as a normal web page when install is not available.

let deferredInstallPrompt = null;
let installListenersBound = false;
const installStateListeners = new Set();

function notifyInstallState() {
  for (const fn of installStateListeners) {
    try { fn(getInstallState()); } catch { /* a broken listener must not break install */ }
  }
}

// Capture the browser's install offer as early as this module loads; the
// browser only fires it once and it cannot be asked for again later.
if (typeof window !== "undefined" && !installListenersBound) {
  installListenersBound = true;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    notifyInstallState();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    notifyInstallState();
  });
}

export function isStandalone(win = typeof window !== "undefined" ? window : null) {
  if (!win) return false;
  return Boolean(
    win.matchMedia?.("(display-mode: standalone)")?.matches ||
    win.matchMedia?.("(display-mode: window-controls-overlay)")?.matches ||
    win.navigator?.standalone === true // iPhone/iPad home-screen app
  );
}

export function isIosSafari(nav = typeof navigator !== "undefined" ? navigator : null) {
  if (!nav) return false;
  const ua = nav.userAgent || "";
  const ios = /iPhone|iPad|iPod/.test(ua) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1); // iPad reporting as Mac
  // Chrome/Firefox/Edge on iOS cannot add to the home screen; Safari can.
  return ios && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
}

export function getInstallState() {
  const installed = isStandalone();
  return {
    installed,
    canPrompt: Boolean(deferredInstallPrompt) && !installed,
    iosSafari: isIosSafari() && !installed
  };
}

export function onInstallStateChange(fn) {
  installStateListeners.add(fn);
  return () => installStateListeners.delete(fn);
}

// Returns "installed" | "dismissed" | "unavailable".
export async function promptInstall() {
  if (!deferredInstallPrompt) return "unavailable";
  const prompt = deferredInstallPrompt;
  deferredInstallPrompt = null;
  try {
    await prompt.prompt();
    const choice = await prompt.userChoice;
    notifyInstallState();
    return choice?.outcome === "accepted" ? "installed" : "dismissed";
  } catch {
    notifyInstallState();
    return "unavailable";
  }
}

export function installHint() {
  const { installed, canPrompt, iosSafari } = getInstallState();
  if (installed) return "LangPlayer is installed on this device. It opens offline; your words and settings stay here.";
  if (canPrompt) return "Install LangPlayer on this device. It then opens like an app, offline too.";
  if (iosSafari) return "On iPhone/iPad: tap Share, then “Add to Home Screen”. LangPlayer then opens like an app, offline too.";
  return "To install, use your browser menu: “Install app” or “Add to Home screen”. LangPlayer then opens like an app, offline too.";
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/i;

export function extractSharedUrl(...parts) {
  for (const part of parts) {
    const text = String(part || "").trim();
    if (!text) continue;
    if (/^https?:\/\//i.test(text)) return text;
    const match = text.match(URL_RE);
    if (match) return match[0];
  }
  return "";
}

// One place that understands every way the app can be launched:
//   ?url=<link>            extension popup hand-over (existing behaviour)
//   ?view=practice|history app-icon shortcuts from the manifest
//   ?share_url/?share_text share target: another app shares a video link
export function parseLaunchParams(search = "") {
  const params = new URLSearchParams(search || "");
  const viewRaw = (params.get("view") || "").toLowerCase();
  const view = ["play", "practice", "history"].includes(viewRaw) ? viewRaw : "";
  const url = extractSharedUrl(
    params.get("url"),
    params.get("share_url"),
    params.get("share_text"),
    params.get("share_title")
  );
  return { url, view };
}

// Installed-app file handling: double-clicking a video file can open it here.
// launchQueue only exists in installed Chromium apps; elsewhere this is a no-op.
export function onLaunchedFiles(handler) {
  if (typeof window === "undefined" || !("launchQueue" in window)) return false;
  window.launchQueue.setConsumer(async (launchParams) => {
    for (const handle of launchParams?.files || []) {
      try {
        const file = await handle.getFile();
        if (file) await handler(file);
      } catch { /* one unreadable file must not stop the rest */ }
    }
  });
  return true;
}

// Update notice: a new service worker waits instead of taking over mid-video.
// The page offers “Reload”; only then does the new worker activate.
export function watchForAppUpdate({ onUpdateReady } = {}) {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!reloading) return;
    reloading = false;
    window.location.reload();
  });
  navigator.serviceWorker.ready.then((reg) => {
    const offer = (worker) => {
      if (!worker || !navigator.serviceWorker.controller) return; // first install is not an update
      onUpdateReady?.(() => {
        reloading = true;
        worker.postMessage({ type: "SKIP_WAITING" });
        // If activation stalls, a plain reload still gets the new version.
        setTimeout(() => { if (reloading) window.location.reload(); }, 3000);
      });
    };
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed") offer(worker);
      });
    });
  }).catch(() => {});
}

export async function checkForAppUpdate() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return "unavailable";
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return "unavailable";
  await reg.update();
  return reg.waiting || reg.installing ? "update-ready" : "up-to-date";
}
