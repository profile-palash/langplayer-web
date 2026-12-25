// tests/pwa.test.mjs — installable-app (PWA) checks: manifest, icons,
// offline shell, launch parameters. Run: node tests/pwa.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseLaunchParams, extractSharedUrl, isIosSafari, isStandalone } from "../js/pwa.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const manifest = JSON.parse(read("manifest.webmanifest"));

test("pwa: manifest is installable (name, start, display, 192+512 icons)", () => {
  assert.equal(manifest.name, "LangPlayer");
  assert.equal(manifest.short_name, "LangPlayer");
  assert.ok(manifest.description.length > 20);
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.theme_color && manifest.background_color);
  const pngSizes = manifest.icons.filter((i) => i.type === "image/png").map((i) => i.sizes);
  assert.ok(pngSizes.includes("192x192"), "192 icon required to install");
  assert.ok(pngSizes.includes("512x512"), "512 icon required to install");
  const purposes = manifest.icons.map((i) => i.purpose || "any").join(" ");
  assert.match(purposes, /maskable/);
  assert.match(purposes, /monochrome/);
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(ROOT, icon.src)), `missing icon ${icon.src}`);
  }
});

test("pwa: PNG icons really are the sizes the manifest claims", () => {
  for (const icon of manifest.icons.filter((i) => i.type === "image/png")) {
    const buf = fs.readFileSync(path.join(ROOT, icon.src));
    assert.equal(buf.subarray(1, 4).toString(), "PNG");
    const [w, h] = icon.sizes.split("x").map(Number);
    assert.equal(buf.readUInt32BE(16), w, `${icon.src} width`);
    assert.equal(buf.readUInt32BE(20), h, `${icon.src} height`);
  }
});

test("pwa: shortcuts, share target and file handling point at real views", () => {
  const urls = manifest.shortcuts.map((s) => s.url);
  assert.deepEqual(urls, ["./?view=play", "./?view=practice", "./?view=history"]);
  for (const shortcut of manifest.shortcuts) {
    assert.ok(shortcut.name && shortcut.icons?.length);
    assert.equal(parseLaunchParams(new URL(shortcut.url, "https://example.test/").search).view,
      shortcut.url.split("view=")[1]);
  }
  assert.equal(manifest.share_target.method, "GET");
  assert.deepEqual(Object.values(manifest.share_target.params).sort(),
    ["share_text", "share_title", "share_url"]);
  const accept = manifest.file_handlers[0].accept;
  assert.ok(accept["video/*"].includes(".mkv"));
  assert.ok(accept["audio/*"].includes(".mp3"));
});

test("pwa: launch parameters (extension, shortcut, share)", () => {
  assert.deepEqual(parseLaunchParams("?url=https%3A%2F%2Fexample.test%2Fv.mp4"),
    { url: "https://example.test/v.mp4", view: "" });
  assert.deepEqual(parseLaunchParams("?view=practice"), { url: "", view: "practice" });
  assert.deepEqual(parseLaunchParams("?view=history"), { url: "", view: "history" });
  assert.deepEqual(parseLaunchParams("?view=nope"), { url: "", view: "" });
  // Another app shares "Title https://…" as text with no separate url field.
  assert.equal(
    parseLaunchParams("?share_text=" + encodeURIComponent("Watch this https://example.test/movie")).url,
    "https://example.test/movie");
  assert.equal(extractSharedUrl("", "no link here"), "");
});

test("pwa: standalone and iPhone detection", () => {
  const standaloneWin = { matchMedia: () => ({ matches: true }), navigator: {} };
  const browserWin = { matchMedia: () => ({ matches: false }), navigator: {} };
  assert.equal(isStandalone(standaloneWin), true);
  assert.equal(isStandalone(browserWin), false);
  assert.equal(isStandalone({ matchMedia: () => ({ matches: false }), navigator: { standalone: true } }), true);
  assert.equal(isIosSafari({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/605.1", platform: "iPhone", maxTouchPoints: 5 }), true);
  assert.equal(isIosSafari({ userAgent: "Mozilla/5.0 (iPhone) CriOS/120 Safari/605.1", platform: "iPhone", maxTouchPoints: 5 }), false);
  assert.equal(isIosSafari({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/120", platform: "Linux x86_64", maxTouchPoints: 0 }), false);
});

test("pwa: page head links manifest, icons and install meta", () => {
  const html = read("index.html");
  assert.match(html, /rel="manifest" href="manifest\.webmanifest"/);
  assert.match(html, /name="theme-color"/);
  assert.match(html, /name="mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /rel="apple-touch-icon" href="icons\/icon-192\.png"/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /id="installAppBtn"/);
  assert.match(html, /id="installSettingsBtn"/);
  assert.match(html, /id="updateToast"/);
});

test("pwa: service worker precaches the whole shell and waits to update", () => {
  const sw = read("sw.js");
  const shellBlock = sw.match(/const SHELL = \[([\s\S]*?)\];/)[1];
  const shell = [...shellBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const entry of shell) {
    if (entry === "./") continue;
    assert.ok(fs.existsSync(path.join(ROOT, entry)), `precached file missing: ${entry}`);
  }
  // Every module the page loads must be in the offline shell.
  for (const file of fs.readdirSync(path.join(ROOT, "js"))) {
    assert.ok(shell.includes(`js/${file}`), `js/${file} not precached for offline`);
  }
  assert.ok(shell.includes("manifest.webmanifest"));
  assert.match(sw, /SKIP_WAITING/);
  // No unconditional skipWaiting on install: updates must not take over mid-video.
  const installBlock = sw.match(/addEventListener\("install"[\s\S]*?\n\}\);/)[0];
  assert.doesNotMatch(installBlock, /skipWaiting/);
  assert.match(sw, /caches\.match\("index\.html"\)/); // offline navigation fallback
});

test("pwa: no plugins, no server sneaked in with the PWA work", () => {
  const app = read("js/app.js") + read("js/pwa.js") + read("index.html");
  assert.doesNotMatch(app, /addons\.js|registry\.json|Install from a file/);
});
