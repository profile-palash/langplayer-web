// js/asr.js — In-browser Whisper subtitle generation (static site, no server).
//
// Nothing heavy is loaded when this module is imported: the Transformers.js
// runtime is fetched from a CDN by dynamic import() only when
// transcribeAudio()/loadAsrTranscriber() is actually called, and the model
// weights are downloaded (and browser-cached) by that runtime on first use.
//
//   import { ASR_MODELS, transcribeAudio } from "./asr.js";
//   const { cues, text } = await transcribeAudio({
//     file,                 // File/Blob, or use `url` instead
//     model: "tiny",        // "tiny" | "base" | "small" (see ASR_MODELS)
//     language: "en",       // optional; omit/"auto" to let the model decide
//     onProgress: (e) => {},// {stage:"decode"|"model"|"transcribe"|"done", ...}
//     signal,               // optional AbortSignal (see note below)
//   });
//
// cues are [{ startMs, endMs, text }] sorted by startMs, ready to hand to the
// same rendering path as parsed subtitle files (assign ids there if needed).
//
// Cancellation note: `signal` is honoured for the audio fetch and checked
// between stages, but a model download / inference already running inside the
// runtime cannot be interrupted; aborting then rejects once that stage ends.

export const TRANSFORMERS_CDN_URL =
  "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2";

export const ASR_SAMPLE_RATE = 16000;

export const ASR_MODELS = [
  {
    id: "tiny",
    label: "Tiny — fastest, least accurate",
    model: "Xenova/whisper-tiny",
    sizeHint: "~40 MB download"
  },
  {
    id: "base",
    label: "Base — balanced",
    model: "Xenova/whisper-base",
    sizeHint: "~80 MB download"
  },
  {
    id: "small",
    label: "Small — slowest, most accurate",
    model: "Xenova/whisper-small",
    sizeHint: "~250 MB download"
  }
];

const MAX_CUE_MS = 7000;
const MAX_CUE_CHARS = 84;
const MIN_CUE_MS = 400;
const MERGE_GAP_MS = 150;

// ── Pure helpers (unit-tested in Node; no browser, no network) ──────────────

/** Resolves "tiny"|"base"|"small" (or a full "owner/model" id) to a model entry. */
export function resolveAsrModel(model = "tiny") {
  const wanted = String(model || "tiny").trim();
  const known = ASR_MODELS.find((m) => m.id === wanted || m.model === wanted);
  if (known) return known;
  if (/^[\w.-]+\/[\w.-]+$/.test(wanted)) {
    return { id: wanted, label: wanted, model: wanted, sizeHint: "" };
  }
  throw new Error(
    `Unknown speech model "${wanted}". Choose one of: ${ASR_MODELS.map((m) => m.id).join(", ")}.`
  );
}

/** "en-US" -> "en"; ""/"auto"/null -> undefined (let the model decide). */
export function normalizeAsrLanguage(language) {
  if (!language) return undefined;
  const primary = String(language).trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  if (!primary || primary === "auto") return undefined;
  return primary;
}

function cleanCueText(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

/** Averages channel data (array of array-likes) down to one mono Float32Array. */
export function mixDownToMono(channels) {
  if (!channels || !channels.length) return new Float32Array(0);
  // A single flat array of samples is treated as already-mono.
  if (typeof channels[0] === "number") return Float32Array.from(channels);
  const list = Array.from(channels).filter((c) => c && typeof c.length === "number");
  if (!list.length) return new Float32Array(0);
  if (list.length === 1) return Float32Array.from(list[0]);
  const length = Math.max(...list.map((c) => c.length));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (const channel of list) sum += channel[i] || 0;
    out[i] = sum / list.length;
  }
  return out;
}
export const mixDown = mixDownToMono;

/** Linear-interpolation resample of mono samples. Good enough for speech input. */
export function resampleLinear(samples, fromRate, toRate = ASR_SAMPLE_RATE) {
  const input = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  if (!input.length || !fromRate || !toRate || fromRate === toRate) {
    return Float32Array.from(input);
  }
  const outLength = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const frac = pos - index;
    const a = input[index] || 0;
    const b = index + 1 < input.length ? input[index + 1] : a;
    out[i] = Math.max(-1, Math.min(1, a + (b - a) * frac));
  }
  return out;
}
export const resample = resampleLinear;

function splitCueText(text, parts) {
  const words = text.split(" ").filter(Boolean);
  if (words.length <= 1) {
    // One very long token: hard-split by characters.
    const size = Math.ceil(text.length / parts);
    const pieces = [];
    for (let i = 0; i < text.length; i += size) pieces.push(text.slice(i, i + size));
    return pieces;
  }
  // Greedy balanced grouping by character count keeps pieces even.
  const target = text.length / parts;
  const pieces = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && candidate.length > target && pieces.length < parts - 1) {
      pieces.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function splitLongCue(cue) {
  const durationMs = cue.endMs - cue.startMs;
  const parts = Math.max(
    Math.ceil(durationMs / MAX_CUE_MS),
    Math.ceil(cue.text.length / MAX_CUE_CHARS)
  );
  if (parts <= 1) return [cue];
  const pieces = splitCueText(cue.text, parts);
  if (pieces.length <= 1) return [cue];
  const totalChars = pieces.reduce((sum, p) => sum + p.length + 1, 0);
  const out = [];
  let cursor = cue.startMs;
  pieces.forEach((piece, i) => {
    const isLast = i === pieces.length - 1;
    const share = Math.round((durationMs * (piece.length + 1)) / totalChars);
    const endMs = isLast ? cue.endMs : Math.min(cue.endMs, cursor + Math.max(share, 1));
    out.push({ startMs: cursor, endMs: Math.max(endMs, cursor + 1), text: piece });
    cursor = out[out.length - 1].endMs;
  });
  return out;
}

/**
 * Normalizes raw pipeline chunks into subtitle cues.
 * Accepts Transformers.js chunks ({ text, timestamp: [startSec, endSec|null] })
 * and also { text, startMs, endMs } / { text, start, end } (seconds).
 * Sorts, drops empties/duplicates, fills missing ends, merges near-adjacent
 * short cues, clamps overlaps, and splits cues that are too long to read.
 */
export function normalizeAsrChunks(chunks, offsetMs = 0) {
  if (!Array.isArray(chunks)) return [];
  const offset = Number.isFinite(offsetMs) ? offsetMs : 0;

  const parsed = [];
  for (const chunk of chunks) {
    if (!chunk) continue;
    const text = cleanCueText(chunk.text);
    if (!text) continue;
    let startMs;
    let endMs;
    if (Number.isFinite(chunk.startMs)) {
      startMs = chunk.startMs;
      endMs = Number.isFinite(chunk.endMs) ? chunk.endMs : NaN;
    } else {
      const ts = Array.isArray(chunk.timestamp) ? chunk.timestamp : [chunk.start, chunk.end];
      startMs = Number.isFinite(ts[0]) ? ts[0] * 1000 : NaN;
      endMs = Number.isFinite(ts[1]) ? ts[1] * 1000 : NaN;
    }
    if (!Number.isFinite(startMs)) continue;
    parsed.push({
      startMs: Math.max(0, Math.round(startMs + offset)),
      endMs: Number.isFinite(endMs) ? Math.round(endMs + offset) : NaN,
      text
    });
  }
  parsed.sort((a, b) => a.startMs - b.startMs || (a.endMs || 0) - (b.endMs || 0));

  // Fill missing/invalid ends from the next cue (capped), else a short default.
  parsed.forEach((cue, i) => {
    if (!Number.isFinite(cue.endMs) || cue.endMs <= cue.startMs) {
      const next = parsed[i + 1];
      cue.endMs =
        next && next.startMs > cue.startMs
          ? Math.min(next.startMs, cue.startMs + MAX_CUE_MS)
          : cue.startMs + 2000;
      if (cue.endMs <= cue.startMs) cue.endMs = cue.startMs + MIN_CUE_MS;
    }
  });

  // Drop exact duplicates (stride overlap) and merge near-adjacent short cues.
  const merged = [];
  for (const cue of parsed) {
    const prev = merged[merged.length - 1];
    if (prev && cue.text === prev.text && cue.startMs < prev.endMs) {
      prev.endMs = Math.max(prev.endMs, cue.endMs);
      continue;
    }
    const gapMs = prev ? cue.startMs - prev.endMs : Infinity;
    // Only stitch short fragments across a small positive gap. Contiguous
    // full phrases stay separate cues, and overlapping text is clamped
    // below rather than merged (it is usually a repeated stride window).
    const isFragment =
      prev &&
      (prev.endMs - prev.startMs < 1200 || cue.endMs - cue.startMs < 1200);
    if (
      prev &&
      isFragment &&
      gapMs >= 0 &&
      gapMs <= MERGE_GAP_MS &&
      cue.endMs - prev.startMs <= MAX_CUE_MS &&
      prev.text.length + 1 + cue.text.length <= MAX_CUE_CHARS
    ) {
      prev.text = `${prev.text} ${cue.text}`;
      prev.endMs = Math.max(prev.endMs, cue.endMs);
      continue;
    }
    merged.push({ ...cue });
  }

  // Clamp overlaps so cues never run into the next one, then split long cues.
  const clamped = [];
  merged.forEach((cue, i) => {
    const next = merged[i + 1];
    let { endMs } = cue;
    if (next && endMs > next.startMs && next.startMs - cue.startMs >= MIN_CUE_MS) {
      endMs = next.startMs;
    }
    clamped.push({ startMs: cue.startMs, endMs, text: cue.text });
  });

  const split = clamped.flatMap(splitLongCue);

  // Enforce a readable minimum duration without overlapping the next cue.
  return split.map((cue, i) => {
    const next = split[i + 1];
    let endMs = Math.max(cue.endMs, cue.startMs + 1);
    if (endMs - cue.startMs < MIN_CUE_MS) {
      const ceiling = next && next.startMs > cue.startMs ? next.startMs : cue.startMs + MIN_CUE_MS;
      endMs = Math.max(endMs, Math.min(cue.startMs + MIN_CUE_MS, ceiling));
    }
    return { startMs: cue.startMs, endMs, text: cue.text };
  });
}

// ── Audio decoding (browser only) ───────────────────────────────────────────

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();
  const err = new Error("Transcription was cancelled.");
  err.name = "AbortError";
  throw err;
}

function emitProgress(onProgress, event) {
  if (typeof onProgress !== "function") return;
  try {
    onProgress(event);
  } catch {
    // A broken progress listener must not lose a finished transcription.
  }
}

function sourceName(file, url) {
  if (file?.name) return file.name;
  if (url) {
    try {
      return decodeURIComponent(new URL(url, globalThis.location?.href).pathname.split("/").pop() || url);
    } catch {
      return String(url);
    }
  }
  return "";
}

async function readArrayBuffer({ file, url, arrayBuffer, fetchImpl, signal }) {
  if (arrayBuffer) {
    if (arrayBuffer instanceof ArrayBuffer) return arrayBuffer;
    if (ArrayBuffer.isView(arrayBuffer)) {
      return arrayBuffer.buffer.slice(arrayBuffer.byteOffset, arrayBuffer.byteOffset + arrayBuffer.byteLength);
    }
  }
  if (file) {
    if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
    throw new Error("The selected file could not be read in this browser.");
  }
  if (url) {
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== "function") throw new Error("Fetching audio is not available here.");
    const res = await doFetch(url, { signal });
    if (res && res.ok === false) {
      throw new Error(`Could not download the audio (HTTP ${res.status}).`);
    }
    if (typeof res?.arrayBuffer !== "function") {
      throw new Error("Could not download the audio: unexpected response.");
    }
    return res.arrayBuffer();
  }
  throw new Error("Nothing to transcribe: pass a file or a url.");
}

function decodeWithContext(ctx, buffer) {
  // Promise form is standard; the callback form covers older Safari.
  const copy = buffer.slice(0);
  try {
    const result = ctx.decodeAudioData(copy);
    if (result && typeof result.then === "function") return result;
  } catch {
    // Fall through to the callback form below.
  }
  return new Promise((resolve, reject) => {
    ctx.decodeAudioData(buffer.slice(0), resolve, reject);
  });
}

/**
 * Decodes a file/url to mono 16 kHz Float32 samples.
 * Returns { samples, sampleRate: 16000, durationMs }.
 * Throws a plain-language error for containers/codecs the browser cannot
 * decode (commonly MKV, some HEVC/AC-3/DTS tracks, DRM-protected files).
 */
export async function decodeAudioToMono16k({ file, url, arrayBuffer, fetchImpl, signal } = {}) {
  throwIfAborted(signal);
  const buffer = await readArrayBuffer({ file, url, arrayBuffer, fetchImpl, signal });
  throwIfAborted(signal);
  if (!buffer || buffer.byteLength === 0) throw new Error("The audio file is empty.");

  const AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContextCtor) {
    throw new Error("This browser cannot decode audio for transcription (no Web Audio support).");
  }

  const name = sourceName(file, url);
  const ctx = new AudioContextCtor();
  let decoded;
  try {
    decoded = await decodeWithContext(ctx, buffer);
  } catch (cause) {
    const lower = name.toLowerCase();
    const hint = /\.(mkv|mka|avi|wmv|ts|m2ts)$/.test(lower)
      ? " Browsers usually cannot decode MKV/AVI-style containers or some of their audio tracks."
      : "";
    throw new Error(
      `Could not decode the audio${name ? ` in "${name}"` : ""} in this browser.${hint}` +
        " Try an MP4/WebM video or an MP3/M4A/WAV/OGG audio file, or extract the audio track first.",
      { cause }
    );
  } finally {
    try {
      await ctx.close?.();
    } catch {
      // Closing is best-effort.
    }
  }
  throwIfAborted(signal);
  if (!decoded || !decoded.length || !decoded.duration) {
    throw new Error("No audio track was found to transcribe.");
  }

  const durationMs = Math.round(decoded.duration * 1000);
  if (decoded.sampleRate === ASR_SAMPLE_RATE && decoded.numberOfChannels === 1) {
    return { samples: Float32Array.from(decoded.getChannelData(0)), sampleRate: ASR_SAMPLE_RATE, durationMs };
  }

  const OfflineCtor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (OfflineCtor) {
    const frames = Math.max(1, Math.ceil(decoded.duration * ASR_SAMPLE_RATE));
    const offline = new OfflineCtor(1, frames, ASR_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return { samples: Float32Array.from(rendered.getChannelData(0)), sampleRate: ASR_SAMPLE_RATE, durationMs };
  }

  // Fallback: pure-JS mixdown + resample (also the Node-testable path).
  const channels = [];
  for (let i = 0; i < decoded.numberOfChannels; i++) channels.push(decoded.getChannelData(i));
  const samples = resampleLinear(mixDownToMono(channels), decoded.sampleRate, ASR_SAMPLE_RATE);
  return { samples, sampleRate: ASR_SAMPLE_RATE, durationMs };
}

// ── Model loading + transcription ───────────────────────────────────────────

const transcriberCache = new Map();

/**
 * Lazily loads (once per model) the speech pipeline. The runtime import and
 * the model download happen here, never at module import time. Model download
 * progress events are passed through as { stage: "model", status, file,
 * progress, loaded, total, ... } exactly as the runtime reports them.
 */
export async function loadAsrTranscriber({ model = "tiny", onProgress, device, dtype = "q8", importImpl } = {}) {
  const entry = resolveAsrModel(model);
  const key = `${entry.model}|${device || "default"}|${dtype || "default"}`;
  const cached = transcriberCache.get(key);
  if (cached) {
    const transcriber = await cached;
    emitProgress(onProgress, { stage: "model", status: "ready", cached: true, model: entry.model });
    return transcriber;
  }

  const loading = (async () => {
    const runtime = importImpl
      ? await importImpl(TRANSFORMERS_CDN_URL)
      : await import(/* @vite-ignore */ TRANSFORMERS_CDN_URL);
    if (!runtime || typeof runtime.pipeline !== "function") {
      throw new Error("The speech runtime failed to load. Check the connection and try again.");
    }
    return runtime.pipeline("automatic-speech-recognition", entry.model, {
      dtype,
      ...(device ? { device } : {}),
      progress_callback: (event) => emitProgress(onProgress, { stage: "model", ...event })
    });
  })();

  transcriberCache.set(key, loading);
  try {
    const transcriber = await loading;
    emitProgress(onProgress, { stage: "model", status: "ready", cached: false, model: entry.model });
    return transcriber;
  } catch (err) {
    transcriberCache.delete(key);
    throw new Error(
      `Could not load the ${entry.id} speech model (${entry.sizeHint || "large download"}). ` +
        "Check the connection and available storage, then try again.",
      { cause: err }
    );
  }
}

/** Releases any loaded pipelines (frees model memory). */
export async function disposeAsrTranscribers() {
  const pending = [...transcriberCache.values()];
  transcriberCache.clear();
  for (const promise of pending) {
    try {
      const transcriber = await promise;
      await transcriber?.dispose?.();
    } catch {
      // Already failed to load; nothing to release.
    }
  }
}

/**
 * Transcribes a file/url into subtitle cues, entirely in the browser.
 * -> { cues: [{startMs, endMs, text}], text, model, durationMs }
 * Extra optional fields: device/dtype (runtime options), samples
 * (pre-decoded mono 16 kHz Float32Array, skips decoding).
 */
export async function transcribeAudio({
  file,
  url,
  arrayBuffer,
  samples: givenSamples,
  fetchImpl,
  model = "tiny",
  language,
  onProgress,
  signal,
  device,
  dtype,
  importImpl
} = {}) {
  throwIfAborted(signal);
  const entry = resolveAsrModel(model);

  let samples = givenSamples;
  let durationMs = samples ? Math.round((samples.length / ASR_SAMPLE_RATE) * 1000) : 0;
  if (!samples) {
    emitProgress(onProgress, { stage: "decode", status: "start" });
    const decoded = await decodeAudioToMono16k({ file, url, arrayBuffer, fetchImpl, signal });
    samples = decoded.samples;
    durationMs = decoded.durationMs;
    emitProgress(onProgress, { stage: "decode", status: "done", durationMs });
  }
  if (!samples?.length) throw new Error("No audio was found to transcribe.");
  throwIfAborted(signal);

  const transcriber = await loadAsrTranscriber({ model: entry.id, onProgress, device, dtype, importImpl });
  throwIfAborted(signal);

  emitProgress(onProgress, { stage: "transcribe", status: "start", durationMs });
  const lang = normalizeAsrLanguage(language);
  const output = await transcriber(samples, {
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5,
    task: "transcribe",
    ...(lang ? { language: lang } : {})
  });
  throwIfAborted(signal);

  const result = Array.isArray(output) ? output[0] || {} : output || {};
  let cues = normalizeAsrChunks(result.chunks || [], 0);
  const rawText = cleanCueText(result.text);
  if (!cues.length && rawText) {
    cues = normalizeAsrChunks(
      [{ text: rawText, timestamp: [0, Math.max(durationMs / 1000, 1)] }],
      0
    );
  }
  const text = cues.length ? cues.map((c) => c.text).join(" ") : rawText;
  emitProgress(onProgress, { stage: "done", status: "done", cueCount: cues.length });
  return { cues, text, model: entry.model, durationMs };
}
