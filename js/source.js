// js/source.js — Generic video-source helpers for a static page (no server).
//
// Two kinds of input are recognised: a watch-page link for a hosted video
// (which can be embedded, and whose caption tracks can be listed and read),
// and anything else, which is treated as a direct media link.
//
// Reading a watch page from another origin is normally blocked by the
// browser, so callers may pass `bridgeFetchText(url)` — any function that
// returns the page/caption text (a string, { text }, or a Response-like) —
// for example one backed by a companion extension. Without it, plain fetch
// is used and will usually fail with a clear error on cross-origin pages.

export const QUALITY_OPTIONS = [144, 240, 360, 480, 720, 1080, 1440, 2160];

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{6,20}$/;
const PAGE_HOST = "www.youtube.com";

// ── Link parsing ────────────────────────────────────────────────────────────

function parseStartSeconds(raw) {
  if (!raw) return 0;
  const value = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(value)) return Number(value);
  const match = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!match || (!match[1] && !match[2] && !match[3])) return 0;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

export function buildWatchUrl(id) {
  return `https://${PAGE_HOST}/watch?v=${encodeURIComponent(id)}`;
}

export function buildEmbedUrl(id, startSeconds = 0) {
  const params = new URLSearchParams({ rel: "0", playsinline: "1" });
  if (startSeconds > 0) params.set("start", String(Math.floor(startSeconds)));
  return `https://${PAGE_HOST}/embed/${encodeURIComponent(id)}?${params}`;
}

/**
 * Classifies a pasted link.
 * Hosted video -> { kind: "youtube", id, url, watchUrl, embedUrl, titleUrl,
 *                   startSeconds }
 * Anything else -> { kind: "direct", url }
 * `titleUrl` is a small JSON endpoint that returns the video title, for
 * callers that only need the title and not the captions.
 */
export function parseSourceUrl(input) {
  const url = String(input || "").trim();
  if (!url) return { kind: "direct", url: "" };

  let candidate = url;
  if (candidate.startsWith("//")) candidate = `https:${candidate}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `https://${candidate}`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { kind: "direct", url };
  }
  if (!/^https?:$/.test(parsed.protocol)) return { kind: "direct", url };

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const isShortHost = host === "youtu.be";
  const isPageHost =
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtube-nocookie.com" ||
    host.endsWith(".youtube-nocookie.com");
  if (!isShortHost && !isPageHost) return { kind: "direct", url };

  const segments = parsed.pathname.split("/").filter(Boolean);
  let id = "";
  if (isShortHost) {
    id = segments[0] || "";
  } else if (segments[0] === "watch") {
    id = parsed.searchParams.get("v") || "";
  } else if (["shorts", "live", "embed", "v", "clip"].includes(segments[0])) {
    id = segments[1] || "";
  }
  if (!VIDEO_ID_PATTERN.test(id)) return { kind: "direct", url };

  const startSeconds = parseStartSeconds(
    parsed.searchParams.get("t") || parsed.searchParams.get("start")
  );
  const watchUrl = buildWatchUrl(id);
  return {
    kind: "youtube",
    id,
    url,
    watchUrl,
    embedUrl: buildEmbedUrl(id, startSeconds),
    titleUrl:
      `https://${PAGE_HOST}/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
    startSeconds
  };
}

// ── Quality choice ──────────────────────────────────────────────────────────

function qualityHeight(value) {
  if (Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string") {
    const match = value.match(/(\d{3,4})/);
    return match ? Number(match[1]) : NaN;
  }
  if (value && typeof value === "object") {
    return qualityHeight(value.height ?? value.quality ?? value.label ?? value.itag);
  }
  return NaN;
}

/**
 * Picks a height from `available` (numbers, "720p" strings, or {height}
 * objects): the exact preference if present, else the nearest height below
 * it, else the smallest height above it. Returns null when nothing usable
 * is available. Default preference is 720.
 */
export function pickQuality(available, preferred = 720) {
  const heights = [
    ...new Set((Array.isArray(available) ? available : []).map(qualityHeight))
  ]
    .filter((h) => Number.isFinite(h) && h > 0)
    .sort((a, b) => a - b);
  if (!heights.length) return null;
  const want = Number.isFinite(preferred) && preferred > 0 ? preferred : 720;
  if (heights.includes(want)) return want;
  const below = heights.filter((h) => h < want);
  if (below.length) return below[below.length - 1];
  return heights[0];
}

// ── Watch-page data extraction ──────────────────────────────────────────────

/** Scans a balanced {...} object starting at `start`, honouring strings. */
function extractBalancedObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function looksLikePlayerData(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value.videoDetails || value.captions || value.playabilityStatus)
  );
}

/**
 * Extracts the embedded player-data object from watch-page HTML.
 * Returns the parsed object, or null when it is not present/recognisable.
 * An already-parsed object is returned as-is.
 */
export function extractPlayerResponse(html) {
  if (html && typeof html === "object") return looksLikePlayerData(html) ? html : null;
  if (typeof html !== "string" || !html) return null;

  const marker = "ytInitialPlayerResponse";
  let searchFrom = 0;
  for (;;) {
    const at = html.indexOf(marker, searchFrom);
    if (at < 0) break;
    const brace = html.indexOf("{", at + marker.length);
    if (brace < 0) break;
    // Only accept an assignment/property shape: marker, then =, :, or
    // whitespace, then the object. This skips plain mentions in text.
    const between = html.slice(at + marker.length, brace);
    if (/^[\s=:]*$/.test(between)) {
      const json = extractBalancedObject(html, brace);
      if (json) {
        try {
          const parsed = JSON.parse(json);
          if (looksLikePlayerData(parsed)) return parsed;
        } catch {
          // Keep searching: a later occurrence may be the real assignment.
        }
      }
    }
    searchFrom = at + marker.length;
  }

  const trimmed = html.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (looksLikePlayerData(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

// ── Caption tracks ──────────────────────────────────────────────────────────

function trackLanguage(track) {
  return String(track?.languageCode || track?.language || track?.lang || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
}

function trackIsAuto(track) {
  return track?.kind === "asr" || track?.isAuto === true;
}

export function captionTrackLabel(track) {
  const name = track?.name;
  let label =
    (typeof name === "string" && name) ||
    name?.simpleText ||
    (Array.isArray(name?.runs) ? name.runs.map((r) => r?.text || "").join("") : "") ||
    track?.label ||
    trackLanguage(track) ||
    "Captions";
  label = String(label).trim();
  if (trackIsAuto(track) && !/auto/i.test(label)) label = `${label} (auto-generated)`;
  return label;
}

/** Normalizes one raw caption track to a small, UI-friendly shape. */
export function normalizeCaptionTrack(track) {
  if (!track || typeof track !== "object") return null;
  const baseUrl = track.baseUrl || track.url || "";
  if (!baseUrl) return null;
  const isAuto = trackIsAuto(track);
  return {
    languageCode: trackLanguage(track),
    label: captionTrackLabel(track),
    kind: isAuto ? "asr" : "manual",
    isAuto,
    baseUrl,
    ...(track.vssId ? { vssId: track.vssId } : {})
  };
}

export function normalizeCaptionTracks(tracks) {
  return (Array.isArray(tracks) ? tracks : [])
    .map(normalizeCaptionTrack)
    .filter(Boolean);
}

/**
 * Chooses the best caption track for `language` (raw or normalized tracks).
 * Preference: exact language, then same primary language (en-US ~ en);
 * within each, a manually written track beats an auto-generated one.
 * With no match (or no language given) it falls back to a manual track,
 * preferring English, then any auto-generated track. Null when none exist.
 */
export function chooseCaptionTrack(tracks, language) {
  const list = (Array.isArray(tracks) ? tracks : []).filter(
    (t) => t && (t.baseUrl || t.url)
  );
  if (!list.length) return null;

  const wanted = String(language || "").trim().toLowerCase().replace(/_/g, "-");
  const primary = wanted.split("-")[0];
  const manualFirst = (candidates) =>
    candidates.find((t) => !trackIsAuto(t)) || candidates[0] || null;

  if (wanted) {
    const exact = list.filter((t) => trackLanguage(t) === wanted);
    if (exact.length) return manualFirst(exact);
    const samePrimary = list.filter(
      (t) => trackLanguage(t).split("-")[0] === primary
    );
    if (samePrimary.length) return manualFirst(samePrimary);
  }

  const manual = list.filter((t) => !trackIsAuto(t));
  const englishManual = manual.filter((t) => trackLanguage(t).split("-")[0] === "en");
  if (englishManual.length) return englishManual[0];
  if (manual.length) return manual[0];
  const englishAuto = list.filter((t) => trackLanguage(t).split("-")[0] === "en");
  return englishAuto[0] || list[0];
}

/** Caption-file URL for a track, requesting the JSON caption format. */
export function timedTextUrl(track) {
  const raw = typeof track === "string" ? track : track?.baseUrl || track?.url || "";
  if (!raw) return "";
  try {
    const parsed = new URL(raw, `https://${PAGE_HOST}`);
    parsed.searchParams.set("fmt", "json3");
    return parsed.href;
  } catch {
    return raw.includes("?") ? `${raw}&fmt=json3` : `${raw}?fmt=json3`;
  }
}

// ── Caption file parsing ────────────────────────────────────────────────────

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function cleanCaptionText(raw) {
  return decodeEntities(String(raw || ""))
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses the JSON caption format ({ events: [{ tStartMs, dDurationMs,
 * segs: [{ utf8 }], aAppend? }] }) into [{ startMs, endMs, text }].
 * Accepts the parsed object or its JSON string. Append events are folded
 * into the previous cue, rolling duplicates are merged, overlaps clamped.
 */
export function parseTimedTextJson3(data) {
  let root = data;
  if (typeof data === "string") {
    try {
      root = JSON.parse(data);
    } catch {
      return [];
    }
  }
  const events = Array.isArray(root?.events) ? root.events : [];

  const cues = [];
  for (const event of events) {
    if (!event || !Array.isArray(event.segs)) continue;
    const text = cleanCaptionText(event.segs.map((seg) => seg?.utf8 || "").join(""));
    if (!text) continue;
    const startMs = Math.max(0, Math.round(Number(event.tStartMs) || 0));
    const durationMs = Number(event.dDurationMs);
    const endMs =
      Number.isFinite(durationMs) && durationMs > 0
        ? startMs + Math.round(durationMs)
        : NaN;

    const prev = cues[cues.length - 1];
    if (event.aAppend && prev) {
      prev.text = cleanCaptionText(`${prev.text} ${text}`);
      if (Number.isFinite(endMs)) {
        prev.endMs = Math.max(Number.isFinite(prev.endMs) ? prev.endMs : 0, endMs);
      }
      continue;
    }
    if (prev && text === prev.text && startMs < (prev.endMs || startMs + 1)) {
      if (Number.isFinite(endMs)) {
        prev.endMs = Math.max(Number.isFinite(prev.endMs) ? prev.endMs : 0, endMs);
      }
      continue;
    }
    cues.push({ startMs, endMs, text });
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  return cues.map((cue, i) => {
    const next = cues[i + 1];
    let endMs = cue.endMs;
    if (!Number.isFinite(endMs) || endMs <= cue.startMs) {
      endMs =
        next && next.startMs > cue.startMs
          ? next.startMs
          : cue.startMs + 2000;
    }
    if (next && endMs > next.startMs && next.startMs - cue.startMs >= 400) {
      endMs = next.startMs;
    }
    return { startMs: cue.startMs, endMs: Math.max(endMs, cue.startMs + 1), text: cue.text };
  });
}

// ── Fetching title + captions ───────────────────────────────────────────────

async function textFromResult(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return null;
  if (typeof result.text === "string") return result.text;
  if (typeof result.data?.text === "string") return result.data.text;
  if (typeof result.text === "function") {
    if (result.ok === false) throw new Error(`HTTP ${result.status}`);
    return result.text();
  }
  return null;
}

async function readText(url, { fetchImpl, bridgeFetchText, signal, what }) {
  const failures = [];
  if (typeof bridgeFetchText === "function") {
    try {
      const text = await textFromResult(await bridgeFetchText(url));
      if (typeof text === "string") return text;
      failures.push("bridge returned no text");
    } catch (err) {
      failures.push(err?.message || String(err));
    }
  }
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch === "function") {
    try {
      const res = await doFetch(url, { signal });
      const text = await textFromResult(res);
      if (typeof text === "string") return text;
      failures.push("unexpected response");
    } catch (err) {
      failures.push(err?.message || String(err));
    }
  }
  throw new Error(
    `Could not read ${what}. The browser usually blocks reading it from ` +
      `another site, so this needs the companion bridge.` +
      (failures.length ? ` (${failures.join("; ")})` : ""),
    { cause: failures[0] ? new Error(failures[0]) : undefined }
  );
}

/**
 * Fetches the title and best caption track for a hosted video.
 *   fetchSourceCaptions({ id, language, fetchImpl, bridgeFetchText, signal })
 * `id` may be a bare video id or any link parseSourceUrl recognises.
 * -> { id, title, watchUrl, embedUrl, cues, tracks, selected }
 * `tracks`/`selected` are normalized caption tracks (selected is one of
 * tracks, or null when the video has no captions — then cues is []).
 */
export async function fetchSourceCaptions({
  id,
  url,
  language,
  fetchImpl,
  bridgeFetchText,
  signal
} = {}) {
  const fromLink = parseSourceUrl(url || id || "");
  const videoId =
    fromLink.kind === "youtube"
      ? fromLink.id
      : VIDEO_ID_PATTERN.test(String(id || "").trim())
        ? String(id).trim()
        : "";
  if (!videoId) throw new Error("No video id was given to load captions for.");

  const watchUrl = buildWatchUrl(videoId);
  const hl = String(language || "en").trim().toLowerCase().split(/[-_]/)[0] || "en";
  const pageUrl = `${watchUrl}&hl=${encodeURIComponent(hl)}`;
  const html = await readText(pageUrl, {
    fetchImpl,
    bridgeFetchText,
    signal,
    what: "the video page"
  });

  const player = extractPlayerResponse(html);
  if (!player) {
    throw new Error(
      "Could not read the video page. It may be private, age-restricted, " +
        "region-blocked, or showing a sign-in/consent screen."
    );
  }

  const title = String(player.videoDetails?.title || "").trim();
  const rawTracks =
    player.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const tracks = normalizeCaptionTracks(rawTracks);
  const selected = chooseCaptionTrack(tracks, language);

  let cues = [];
  if (selected) {
    const captionText = await readText(timedTextUrl(selected), {
      fetchImpl,
      bridgeFetchText,
      signal,
      what: "the captions"
    });
    cues = parseTimedTextJson3(captionText);
  }

  return {
    id: videoId,
    title,
    watchUrl,
    embedUrl: buildEmbedUrl(videoId),
    cues,
    tracks,
    selected
  };
}
