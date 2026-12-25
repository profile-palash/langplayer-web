// js/opensubtitles.js — OpenSubtitles.com REST API v1 client (static client-side)

const DEFAULT_BASE = "https://api.opensubtitles.com";
// Public consumer key matching langplayer-desktop
const DEFAULT_API_KEY = "eEGp9oF6tgzZRG4pi8Bw748WHWXvSltO";

export function suggestOpenSubtitlesQuery(mediaName) {
  let name = String(mediaName || "");
  if (!name) return "";
  name = name.replace(/\.[^.]+$/, "");
  name = name.replace(/[._]+/g, " ");
  name = name.replace(
    /\b(2160p|1080p|720p|480p|bluray|blu ray|webrip|web dl|web-dl|hdtv|hdrip|bdrip|dvdrip|x264|x265|h 264|h 265|hevc|avc|10bit|aac|dts|truehd|atmos|proper|repack|extended|unrated|remux|multi|subs|dubbed)\b/gi,
    " "
  );
  return name.replace(/\s+/g, " ").trim();
}

export function parseOpenSubtitlesResults(root) {
  const data = Array.isArray(root?.data) ? root.data : [];
  const rows = [];
  for (const item of data) {
    const attrs = item?.attributes || {};
    const files = Array.isArray(attrs.files) ? attrs.files : [];
    if (!files.length) continue;
    const file = files[0] || {};
    const fileId = Number(file.file_id || 0);
    if (fileId <= 0) continue;
    let name = file.file_name || attrs.release || attrs.feature_details?.title || `subtitle-${fileId}.srt`;
    const downloads = Number(attrs.download_count || 0);
    rows.push({
      fileId,
      name,
      downloads,
      downloadsLabel: downloads >= 1000 ? downloads.toLocaleString() : String(downloads),
      language: attrs.language || "",
      trusted: Boolean(attrs.from_trusted),
      hearingImpaired: Boolean(attrs.hearing_impaired),
      hd: Boolean(attrs.hd),
      hashMatch: Boolean(attrs.moviehash_match)
    });
  }
  return rows;
}

function getHeaders(apiKey) {
  return {
    "Api-Key": String(apiKey || "").trim() || DEFAULT_API_KEY,
    Accept: "application/json"
  };
}

// prepareDownload (extension bridge) unblocks hosts without CORS before fetching.
async function fetchPrepared(url, options, prepareDownload) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (!prepareDownload || err?.name === "AbortError") throw err;
    await prepareDownload(url).catch(() => {});
    return fetch(url, options);
  }
}

export async function searchOpenSubtitles({ query, language = "", apiKey = "", baseUrl = DEFAULT_BASE, signal, prepareDownload } = {}) {
  const q = String(query || "").trim();
  if (!q) throw new Error("Enter a movie or TV show title.");

  const base = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (language && language.trim()) params.set("languages", language.trim().toLowerCase());
  params.set("query", q);

  const res = await fetchPrepared(`${base}/api/v1/subtitles?${params.toString()}`, {
    headers: getHeaders(apiKey),
    signal
  }, prepareDownload);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || `OpenSubtitles search failed (HTTP ${res.status})`);
  }
  return parseOpenSubtitlesResults(data);
}

async function gunzipIfNeeded(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== "undefined") {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return bytes;
}

function decodeSubtitleBytes(bytes) {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  // If UTF-8 produced replacement chars on legacy Latin-1/Windows-1252 subtitles, retry windows-1252
  if (text.includes("\ufffd")) {
    try {
      return new TextDecoder("windows-1252").decode(bytes);
    } catch {
      return text;
    }
  }
  return text;
}

export async function downloadOpenSubtitle({ fileId, fileName = "", apiKey = "", baseUrl = DEFAULT_BASE, signal, prepareDownload } = {}) {
  const id = Number(fileId || 0);
  if (id <= 0) throw new Error("Invalid subtitle file ID.");

  const base = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const res = await fetchPrepared(`${base}/api/v1/download`, {
    method: "POST",
    headers: {
      ...getHeaders(apiKey),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ file_id: id, sub_format: "srt" }),
    signal
  }, prepareDownload);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || `OpenSubtitles download failed (HTTP ${res.status})`);
  }

  const link = data?.link;
  if (!link) throw new Error("OpenSubtitles did not return a download link.");
  let name = data?.file_name || fileName || "opensubtitles.srt";
  if (!name.includes(".")) name += ".srt";

  const fileRes = await fetchPrepared(link, { signal }, prepareDownload);
  if (!fileRes.ok) {
    throw new Error(`Failed to fetch subtitle file (HTTP ${fileRes.status})`);
  }
  const rawBytes = new Uint8Array(await fileRes.arrayBuffer());
  const plainBytes = await gunzipIfNeeded(rawBytes);
  const text = decodeSubtitleBytes(plainBytes);
  if (!text.trim()) throw new Error("Downloaded subtitle file is empty.");
  return { name, text };
}
