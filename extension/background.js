// LangPlayer companion extension — background service worker.
//
// Stateless on purpose: MV3 workers are killed after ~30 s idle, so every request carries its URL.
//  BRIDGE_PREPARE     add a session rule that makes `url`'s host readable (CORS) from the app's origin,
//                     including requests made by the app's own service worker; return size/name.
//  BRIDGE_FETCH_RANGE fetch bytes for the app when it can't (e.g. app on https, media on http).
//  BRIDGE_FETCH_TEXT  fetch a subtitle file.
//  BRIDGE_HISTORY_SYNC watch-history snapshot from the LangPlayer page, kept in
//                      chrome.storage.local for the popup (never sent anywhere).

function uint8ToBase64(bytes) {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return btoa(bin);
}

function inferFilename(res, rawUrl) {
  const cd = res.headers.get("content-disposition") || "";
  const m = cd.match(/filename\*=UTF-8''([^;\r\n]+)|filename="([^"]+)"/i);
  if (m) {
    try { return decodeURIComponent(m[1] || m[2]); } catch { return m[1] || m[2]; }
  }
  try {
    return decodeURIComponent(new URL(res.url || rawUrl).pathname.split("/").pop() || "video");
  } catch {
    return "video";
  }
}

function hashId(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return (Math.abs(h) % 900000) + 1000;
}

async function allowHosts(appOrigin, urls) {
  let appHost;
  try { appHost = new URL(appOrigin).hostname; } catch { return; }
  const hosts = Array.from(new Set(urls.map((u) => { try { return new URL(u).hostname; } catch { return ""; } }).filter(Boolean)));
  for (const host of hosts) {
    const id = hashId(`${appHost}>${host}`);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "Referer", operation: "remove" },
            { header: "Origin", operation: "remove" }
          ],
          responseHeaders: [
            { header: "Access-Control-Allow-Origin", operation: "set", value: "*" },
            { header: "Access-Control-Expose-Headers", operation: "set", value: "Content-Range, Content-Length, Accept-Ranges, Content-Type" },
            { header: "Content-Disposition", operation: "remove" }
          ]
        },
        condition: {
          initiatorDomains: [appHost],
          requestDomains: [host],
          resourceTypes: ["media", "xmlhttprequest", "other"]
        }
      }]
    });
  }
}

async function prepare(rawUrl, appOrigin) {
  const parsed = new URL(rawUrl.trim());
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Only http:// and https:// URLs are supported.");
  await allowHosts(appOrigin, [parsed.href]);

  const ctrl = new AbortController();
  const res = await fetch(parsed.href, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal: ctrl.signal });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  const finalUrl = res.url || parsed.href;
  let totalSize = 0;
  if (res.status === 206) {
    const m = (res.headers.get("content-range") || "").match(/\/(\d+)$/);
    if (m) totalSize = Number(m[1]);
  } else {
    totalSize = Number(res.headers.get("content-length") || 0);
  }
  const contentType = (res.headers.get("content-type") || "").split(";")[0];
  try { ctrl.abort(); } catch {}
  if (finalUrl !== parsed.href) await allowHosts(appOrigin, [finalUrl]);
  return { finalUrl, totalSize, filename: inferFilename(res, finalUrl), contentType, rangeOk: res.status === 206 };
}

async function fetchWithRetry(url, options) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.status < 500 && res.status !== 429) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
  }
  throw lastErr;
}

async function fetchRange(url, start, end) {
  const res = await fetchWithRetry(url, { headers: { Range: `bytes=${start}-${end}` }, redirect: "follow" });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  if (res.status === 200 && start > 0) {
    try { await res.body?.cancel(); } catch {}
    throw new Error("Server does not support HTTP Range requests");
  }
  return new Uint8Array(await res.arrayBuffer());
}


const HISTORY_KEY = "langplayerHistory";
const MAX_HISTORY = 50;

function cleanHistoryItem(item) {
  if (!item || typeof item !== "object") return null;
  let url = "";
  try {
    const u = new URL(String(item.url || "").trim());
    if (u.protocol === "http:" || u.protocol === "https:") url = u.href;
  } catch {}
  const label = String(item.label || "").trim();
  if (!label) return null;
  return {
    label,
    url,
    type: item.type || (url ? "web" : "local"),
    source: item.source || (url ? "Web" : "Local"),
    addedAt: item.addedAt || new Date().toISOString()
  };
}

async function syncHistory(incoming, sentAt) {
  const next = (Array.isArray(incoming) ? incoming : []).map(cleanHistoryItem).filter(Boolean);
  const data = await chrome.storage.local.get(HISTORY_KEY);
  const existing = (Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [])
    .map(cleanHistoryItem).filter(Boolean);
  const key = (h) => (h.url ? `url:${h.url}` : `label:${h.type}:${h.label}`);
  const seen = new Set(next.map(key));
  // Keep popup-added entries the page has not seen yet; older missing ones were deleted there.
  const sentMs = Date.parse(sentAt || "") || Date.now();
  for (const item of existing) {
    if (!seen.has(key(item)) && Date.parse(item.addedAt || "") > sentMs) next.push(item);
  }
  next.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
  await chrome.storage.local.set({ [HISTORY_KEY]: next.slice(0, MAX_HISTORY) });
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || typeof msg !== "object") return false;
  const origin = sender.origin || (sender.url ? new URL(sender.url).origin : "");

  if (msg.type === "BRIDGE_HISTORY_SYNC") {
    syncHistory(msg.history, msg.sentAt).catch(() => {});
    return false;
  }

  if (msg.type === "BRIDGE_PREPARE") {
    prepare(msg.url, origin)
      .then((data) => respond({ ok: true, data }))
      .catch((e) => respond({ ok: false, error: e.message || String(e) }));
    return true;
  }

  if (msg.type === "BRIDGE_FETCH_RANGE") {
    fetchRange(msg.url, msg.start, msg.end)
      .then((u8) => respond({ ok: true, base64: uint8ToBase64(u8) }))
      .catch((e) => respond({ ok: false, error: e.message || String(e) }));
    return true;
  }

  if (msg.type === "BRIDGE_FETCH_TEXT") {
    fetch(msg.url, { redirect: "follow" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        respond({ ok: true, data: { text: await res.text(), filename: inferFilename(res, msg.url) } });
      })
      .catch((e) => respond({ ok: false, error: e.message || String(e) }));
    return true;
  }

  return false;
});
