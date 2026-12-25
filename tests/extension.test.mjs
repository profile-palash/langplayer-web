import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("extension popup: accepts a video link and shows watch history", () => {
  const html = read("extension/popup.html");
  const js = read("extension/popup.js");
  assert.match(html, /Paste a video link/);
  assert.match(html, /id="videoUrl"/);
  assert.match(html, /Watch history/);
  assert.match(html, /id="historySearch"/);
  assert.match(html, /id="historyList"/);
  assert.match(html, /Clear all/);
  // Play hands the link to the web app, which opens it.
  assert.match(js, /\?url=\$\{encodeURIComponent\(url\)\}/);
  assert.match(js, /chrome\.storage\.local/);
  assert.match(js, /MAX_HISTORY = 50/);
  // Current-tab shortcut, plain error for a bad link.
  assert.match(js, /Play this tab/);
  assert.match(js, /Paste a full video link/);
});

test("extension manifest: popup, storage and activeTab, version bumped", () => {
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.equal(manifest.version, "2.3.0");
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(manifest.permissions.includes("activeTab"));
});

test("history sync: web app, content script and background agree", () => {
  assert.match(read("js/app.js"), /BRIDGE_HISTORY_SYNC/);
  assert.match(read("js/app.js"), /syncHistoryToExtension\(\)/);
  assert.match(read("extension/content.js"), /BRIDGE_HISTORY_SYNC/);
  const bg = read("extension/background.js");
  assert.match(bg, /BRIDGE_HISTORY_SYNC/);
  assert.match(bg, /langplayerHistory/);
  assert.match(bg, /MAX_HISTORY = 50/);
});

test("web app: opens a handed-over ?url= link and cleans the address", () => {
  const app = read("js/app.js");
  assert.match(app, /URLSearchParams\(window\.location\.search\)\.get\("url"\)/);
  assert.match(app, /replaceState\(null, "", window\.location\.pathname\)/);
  assert.match(app, /openUrl\(handedOver\.trim\(\)\)/);
});
