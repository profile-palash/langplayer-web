// LangPlayer companion extension — content script: relays page <-> background messages.
(() => {
  if (window.__lrStandaloneBridgeInstalled) return;
  window.__lrStandaloneBridgeInstalled = true;

  function base64ToBuffer(b64) {
    const bin = atob(b64 || "");
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8.buffer;
  }

  const reply = (msg, payload, transfer) =>
    window.postMessage({ __lrStandaloneBridge: true, reqId: msg.reqId, ...payload }, "*", transfer || []);

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data?.__lrStandaloneApp) return;
    const msg = ev.data;

    if (msg.type === "BRIDGE_PING") {
      window.postMessage({ __lrStandaloneBridge: true, type: "BRIDGE_PONG" }, "*");
      return;
    }

    if (msg.type === "BRIDGE_HISTORY_SYNC") {
      chrome.runtime.sendMessage({ type: msg.type, history: msg.history, sentAt: msg.sentAt });
      return;
    }

    if (msg.type === "BRIDGE_PREPARE" || msg.type === "BRIDGE_FETCH_TEXT") {
      chrome.runtime.sendMessage({ type: msg.type, url: msg.url }, (res) => {
        reply(msg, { ok: Boolean(res?.ok), data: res?.data, error: res?.error || chrome.runtime.lastError?.message });
      });
      return;
    }

    if (msg.type === "BRIDGE_FETCH_RANGE") {
      chrome.runtime.sendMessage({ type: msg.type, url: msg.url, start: msg.start, end: msg.end }, (res) => {
        if (res?.ok && typeof res.base64 === "string") {
          const buffer = base64ToBuffer(res.base64);
          reply(msg, { ok: true, buffer }, [buffer]);
        } else {
          reply(msg, { ok: false, error: res?.error || chrome.runtime.lastError?.message || "Range failed" });
        }
      });
    }
  });
})();
