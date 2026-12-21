// js/stream.js — How media bytes reach the <video> element (and the subtitle demuxer).
//
//   net    : sw.js fetches the URL itself (server sends CORS, or the extension injects CORS headers).
//   relay  : sw.js asks this page for byte ranges; the page fetches them through the companion
//            extension (non-CORS servers when the app is on https, i.e. mixed content).
//   local  : sw.js asks this page for byte ranges of a local File.
//   direct : no service worker available: <video src> points straight at the URL / blob.
//
// In the first three modes every byte the video loads is also pushed to `onBytes(offset, bytes)`.

const TYPES = {
  mkv: "video/x-matroska", mk3d: "video/x-matroska", mka: "audio/x-matroska", webm: "video/webm",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", m4a: "audio/mp4", mp3: "audio/mpeg",
  ogg: "audio/ogg", ogv: "video/ogg", opus: "audio/ogg", flac: "audio/flac", wav: "audio/wav", ts: "video/mp2t"
};

export function guessType(name, fallback = "") {
  const ext = String(name || "").split("?")[0].split(".").pop().toLowerCase();
  return TYPES[ext] || fallback || "video/x-matroska";
}

export function nameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || "video");
  } catch {
    return "video";
  }
}

// ── Companion extension bridge ──────────────────────────────────────────────
export class ExtensionBridge {
  constructor(onStatus) {
    this.available = false;
    this.pending = new Map();
    this.seq = 0;
    window.addEventListener("message", (ev) => {
      if (ev.source !== window || !ev.data?.__lrStandaloneBridge) return;
      const msg = ev.data;
      if (msg.type === "BRIDGE_PONG") {
        this.available = true;
        onStatus?.(true);
        return;
      }
      const p = this.pending.get(msg.reqId);
      if (!p) return;
      this.pending.delete(msg.reqId);
      if (msg.ok) p.resolve(msg);
      else p.reject(new Error(msg.error || "Extension request failed"));
    });
    window.postMessage({ __lrStandaloneApp: true, type: "BRIDGE_PING" }, "*");
  }

  call(type, payload = {}, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const reqId = `b_${++this.seq}_${Date.now()}`;
      const timer = setTimeout(() => {
        if (this.pending.delete(reqId)) reject(new Error("Companion extension timed out"));
      }, timeoutMs);
      this.pending.set(reqId, {
        resolve: (d) => { clearTimeout(timer); resolve(d); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      window.postMessage({ __lrStandaloneApp: true, reqId, type, ...payload }, "*");
    });
  }

  /** Lets this app read `url` (CORS headers injected) and returns { finalUrl, totalSize, filename, contentType }. */
  async prepare(url) {
    return (await this.call("BRIDGE_PREPARE", { url }, 30000)).data;
  }

  async fetchRange(url, start, end) {
    return (await this.call("BRIDGE_FETCH_RANGE", { url, start, end }, 90000)).buffer;
  }

  async fetchText(url) {
    return (await this.call("BRIDGE_FETCH_TEXT", { url }, 30000)).data;
  }
}

// ── Service worker host ─────────────────────────────────────────────────────
const sources = new Map(); // id -> { mode, file, url, onBytes }
let scope = null;
let bridgeRef = null;
let pingTimer = null;
let cleanupBound = false;

export function stopServiceWorkerKeepalive() {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

export async function initServiceWorker(bridge) {
  bridgeRef = bridge;
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return false;
  try {
    const reg = await navigator.serviceWorker.register("./sw.js");
    scope = reg.scope;
    navigator.serviceWorker.addEventListener("message", onWorkerMessage);
    navigator.serviceWorker.startMessages();
    if (!navigator.serviceWorker.controller) {
      // First visit: clients.claim() in the worker takes over this page shortly.
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        setTimeout(resolve, 5000);
      });
    }
    stopServiceWorkerKeepalive();
    pingTimer = setInterval(() => navigator.serviceWorker.controller?.postMessage({ type: "ping" }), 20000);
    if (!cleanupBound) {
      cleanupBound = true;
      window.addEventListener("pagehide", stopServiceWorkerKeepalive);
      window.addEventListener("beforeunload", stopServiceWorkerKeepalive);
    }
    return Boolean(navigator.serviceWorker.controller);
  } catch {
    return false;
  }
}

function onWorkerMessage(ev) {
  const m = ev.data;
  if (!m || !m.type) return;
  const src = sources.get(m.id);
  if (m.type === "tap") {
    src?.onBytes?.(m.offset, new Uint8Array(m.bytes));
  } else if (m.type === "read") {
    const port = ev.ports[0];
    if (!src) {
      port.postMessage({ ok: false, error: "Stream closed" });
      return;
    }
    readForWorker(src, m.start, m.end)
      .then((bytes) => port.postMessage({ ok: true, buffer: bytes.buffer }, [bytes.buffer]))
      .catch((err) => port.postMessage({ ok: false, error: err.message || String(err) }));
  }
}

async function readForWorker(src, start, end) {
  let bytes;
  if (src.mode === "local") {
    bytes = new Uint8Array(await src.file.slice(start, end).arrayBuffer());
  } else {
    let lastErr;
    for (let attempt = 0; attempt < 4 && !bytes; attempt++) {
      try {
        bytes = new Uint8Array(await bridgeRef.fetchRange(src.url, start, end - 1));
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    if (!bytes) throw lastErr;
  }
  if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) bytes = bytes.slice();
  src.onBytes?.(start, bytes);
  return bytes;
}

/** Registers a byte source and returns the URL to give to <video>. */
export function openStream({ id, mode, size, type, name, url, file, onBytes, patches = [] }) {
  sources.set(id, { mode, url, file, onBytes });
  return streamUrl({ id, mode, size, type, name, url, patches });
}

export function streamUrl({ id, mode, size, type, name, url, patches = [] }) {
  const q = new URLSearchParams({ m: mode, id, s: String(size), t: type });
  if (mode === "net") q.set("u", url);
  if (patches.length) q.set("p", patches.join(","));
  return new URL(`__stream/${encodeURIComponent(name || "media")}?${q}`, scope).href;
}

export function closeStream(id) {
  sources.delete(id);
}

// ── Probing a remote URL ────────────────────────────────────────────────────
/**
 * Decides how to play `url`. → { mode: "net"|"relay"|"direct", url, size, type, name, note }
 * net: this origin can read the bytes (CORS / extension rule). relay: only the extension can.
 */
export async function probeRemote(url, bridge, swReady) {
  let prepared = null;
  let note = "";
  if (bridge.available) {
    try {
      prepared = await bridge.prepare(url);
    } catch (err) {
      note = `Extension: ${err.message}`;
    }
  }
  const finalUrl = prepared?.finalUrl || url;
  const name = prepared?.filename || nameFromUrl(finalUrl);
  const type = guessType(name, prepared?.contentType);

  let corsBlocked = false;
  if (swReady) {
    const ctrl = new AbortController();
    try {
      const res = await fetch(finalUrl, { headers: { Range: "bytes=0-" }, cache: "no-store", signal: ctrl.signal });
      const cr = res.headers.get("content-range");
      const m = cr && cr.match(/\/(\d+)\s*$/);
      const size = m ? Number(m[1]) : Number(res.headers.get("content-length") || 0);
      ctrl.abort();
      if (res.status === 206 && size > 0) return { mode: "net", url: finalUrl, size, type, name, note, corsBlocked: false };
      if (res.status === 200) note = "Server does not support seeking (no HTTP Range)";
    } catch {
      // CORS or mixed content: fall through to the extension relay
      corsBlocked = true;
    }
    if (prepared?.totalSize > 0) return { mode: "relay", url: finalUrl, size: prepared.totalSize, type, name, note, corsBlocked: false };
  }
  return { mode: "direct", url: finalUrl, size: prepared?.totalSize || 0, type, name, note, corsBlocked };
}
