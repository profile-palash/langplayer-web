// sw.js — LangPlayer service worker
//
// 1. App shell cache (PWA / offline).
// 2. Media proxy: <video> plays "__stream/..." URLs. This worker answers its Range requests by streaming
//    the real bytes (remote URL, extension relay, or a local File held by the page) and hands every byte
//    to the page's subtitle demuxer on the way. The video element stays in charge of buffering and
//    seeking; subtitles ride along on the same download — the way mpv demuxes one stream.

const VERSION = "langplayer-v10";
const SHELL = [
  "./",
  "index.html",
  "styles.css",
  "manifest.webmanifest",
  "js/app.js",
  "js/stream.js",
  "js/mkvtap.js",
  "js/mkv.js",
  "js/subtitles.js",
  "js/translate.js",
  "js/wordstore.js",
  "js/learning.js",
  "js/opensubtitles.js",
  "js/google.js",
  "js/asr.js",
  "js/source.js",
  "js/offline-dictionary.js",
  "js/pwa.js",
  "icons/icon.svg",
  "icons/icon-maskable.svg",
  "icons/icon-monochrome.svg",
  "icons/icon-192.png",
  "icons/icon-512.png"
];

const STREAM_PREFIX = new URL("__stream/", self.registration.scope).pathname;
const RELAY_CHUNK = 1024 * 1024;
const LOCAL_CHUNK = 2 * 1024 * 1024;
const TRACK_TYPE_LOGO = 0x10; // a track type browsers ignore: used to hide unselected audio tracks

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    const results = await Promise.allSettled(SHELL.map((url) => cache.add(url)));
    results.forEach((res, i) => {
      if (res.status === "rejected") {
        console.warn(`[sw] Failed to precache ${SHELL[i]}:`, res.reason);
      }
    });
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    if (self.registration.navigationPreload) {
      await self.registration.navigationPreload.enable().catch(() => {});
    }
    await self.clients.claim();
  })());
});

// The page pings every ~20 s while a video is open; receiving events keeps this worker alive.
// SKIP_WAITING comes from the page's "new version ready — Reload" notice.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(STREAM_PREFIX)) {
    event.respondWith(serveStream(event, url));
    return;
  }
  if (event.request.method === "GET") event.respondWith(networkFirst(event));
});

async function networkFirst(event) {
  const req = event.request;
  try {
    const preload = event.preloadResponse ? await event.preloadResponse : null;
    const res = preload || await fetch(req, { cache: "no-cache" });
    if (res.ok && res.type === "basic") {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  } catch (err) {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === "navigate") {
      const shell = (await caches.match("index.html")) || (await caches.match("./"));
      if (shell) return shell;
    }
    throw err;
  }
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /bytes=(\d*)-(\d*)/.exec(header);
  if (!m) return null;
  let start;
  let end;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return null;
  return { start, end, partial: true };
}

async function getClient(event) {
  if (event.clientId) {
    const c = await self.clients.get(event.clientId);
    if (c) return c;
  }
  const all = await self.clients.matchAll({ type: "window" });
  return all[0] || null;
}

function askClient(client, msg) {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => reject(new Error("Page did not answer read request")), 90000);
    ch.port1.onmessage = (ev) => {
      clearTimeout(timer);
      if (ev.data && ev.data.ok) resolve(new Uint8Array(ev.data.buffer));
      else reject(new Error((ev.data && ev.data.error) || "Read failed"));
    };
    client.postMessage(msg, [ch.port2]);
  });
}

function applyPatches(bytes, offset, patches) {
  for (const p of patches) {
    if (p >= offset && p < offset + bytes.length) bytes[p - offset] = TRACK_TYPE_LOGO;
  }
}

async function serveStream(event, url) {
  const q = url.searchParams;
  const mode = q.get("m"); // "net" | "relay" | "local"
  const id = q.get("id");
  const size = Number(q.get("s"));
  const type = q.get("t") || "application/octet-stream";
  const patches = (q.get("p") || "").split(",").filter(Boolean).map(Number);
  const range = parseRange(event.request.headers.get("range"), size);
  if (!size || !range) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const { start, end } = range;
  const client = await getClient(event);
  if (!client) return new Response("No player page", { status: 503 });

  let body;
  if (mode === "net") {
    const ctrl = new AbortController();
    let upstream;
    try {
      upstream = await fetch(q.get("u"), {
        headers: { Range: `bytes=${start}-` },
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        signal: ctrl.signal
      });
    } catch (err) {
      return new Response(String(err), { status: 502 });
    }
    if (!(upstream.status === 206 || (upstream.status === 200 && start === 0))) {
      ctrl.abort();
      return new Response(`Upstream HTTP ${upstream.status}`, { status: 502 });
    }
    const reader = upstream.body.getReader();
    let pos = start;
    body = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done || pos > end) {
            controller.close();
            return;
          }
          let chunk = value;
          if (pos + chunk.length > end + 1) chunk = chunk.subarray(0, end + 1 - pos);
          const offset = pos;
          pos += chunk.length;
          const copy = chunk.slice();
          client.postMessage({ type: "tap", id, offset, bytes: copy.buffer }, [copy.buffer]);
          applyPatches(chunk, offset, patches);
          controller.enqueue(chunk);
          if (pos > end) {
            ctrl.abort();
            controller.close();
          }
        } catch (err) {
          controller.error(err);
        }
      },
      cancel() {
        ctrl.abort();
      }
    });
  } else {
    // relay / local: the page reads the bytes (and feeds its demuxer itself)
    const chunkSize = mode === "local" ? LOCAL_CHUNK : RELAY_CHUNK;
    let pos = start;
    let pending = null;
    let cancelled = false;
    const read = (s) => askClient(client, { type: "read", id, start: s, end: Math.min(end + 1, s + chunkSize) });
    body = new ReadableStream({
      async pull(controller) {
        if (pos > end) {
          controller.close();
          return;
        }
        try {
          const chunk = await (pending || read(pos));
          pending = null;
          if (cancelled) return;
          if (!chunk.length) throw new Error("Empty read");
          const offset = pos;
          pos += chunk.length;
          if (pos <= end) pending = read(pos); // keep one chunk in flight to hide latency
          applyPatches(chunk, offset, patches);
          controller.enqueue(chunk);
          if (pos > end) controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
      cancel() {
        cancelled = true;
        if (pending) pending.catch(() => {});
      }
    }, { highWaterMark: 0 });
  }

  const headers = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
    "Cache-Control": "no-store"
  };
  if (range.partial) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  return new Response(body, { status: range.partial ? 206 : 200, headers });
}
