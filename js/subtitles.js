// js/subtitles.js — SRT / VTT / ASS / SSA parser + Intl.Segmenter tokenizer

export function parseTimestampToMs(raw) {
  const s = raw.trim().replace(",", ".");
  const parts = s.split(":");
  if (parts.length === 3) {
    const [h, m, sec] = parts;
    return Math.round((Number(h) * 3600 + Number(m) * 60 + Number(sec)) * 1000);
  }
  if (parts.length === 2) {
    const [m, sec] = parts;
    return Math.round((Number(m) * 60 + Number(sec)) * 1000);
  }
  return 0;
}

export function formatMs(ms) {
  const clamped = Math.max(0, Math.floor(ms));
  const totalSec = Math.floor(clamped / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function cleanSubtitleText(raw, isAss = false) {
  let text = String(raw || "").replace(/\u0000+$/g, "").trim();
  if (!text) return "";
  if (isAss) {
    text = text
      .replace(/\{\\[^}]*\}/g, "")
      .replace(/\\N/gi, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\h/g, " ");
  } else {
    text = text.replace(/<[^>]+>/g, "");
  }
  return text.trim();
}

export function parseSrtOrVtt(text) {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0])) continue;

    let timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;

    const timeLine = lines[timeIdx];
    const [rawStart, rawEndRest] = timeLine.split("-->");
    if (!rawStart || !rawEndRest) continue;
    const rawEnd = rawEndRest.trim().split(/\s+/)[0];

    const startMs = parseTimestampToMs(rawStart);
    const endMs = Math.max(startMs + 400, parseTimestampToMs(rawEnd));
    const body = cleanSubtitleText(lines.slice(timeIdx + 1).join("\n"), false);
    if (body) {
      cues.push({ id: cues.length + 1, startMs, endMs, text: body });
    }
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

export function parseAssOrSsa(text) {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  let formatCols = ["Layer", "Start", "End", "Style", "Name", "MarginL", "MarginR", "MarginV", "Effect", "Text"];
  const cues = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("Format:")) {
      formatCols = trimmed.slice(7).split(",").map((c) => c.trim());
      continue;
    }
    if (!trimmed.startsWith("Dialogue:")) continue;
    const raw = trimmed.slice(9).trim();
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < formatCols.length - 1; i++) {
      const comma = raw.indexOf(",", cursor);
      if (comma < 0) break;
      parts.push(raw.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    parts.push(raw.slice(cursor));

    const startIdx = formatCols.indexOf("Start");
    const endIdx = formatCols.indexOf("End");
    const textIdx = formatCols.indexOf("Text");
    if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;

    const startMs = parseTimestampToMs(parts[startIdx] || "0:00:00.00");
    const endMs = Math.max(startMs + 400, parseTimestampToMs(parts[endIdx] || "0:00:01.00"));
    const body = cleanSubtitleText(parts[textIdx] || "", true);
    if (body) {
      cues.push({ id: cues.length + 1, startMs, endMs, text: body });
    }
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

export function parseSubtitles(text, filename = "") {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".ass") || lower.endsWith(".ssa") || text.includes("[Events]")) {
    return parseAssOrSsa(text);
  }
  return parseSrtOrVtt(text);
}

export function tokenizeText(text, lang = "en") {
  if (!text) return [];
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    try {
      const seg = new Intl.Segmenter(lang || "en", { granularity: "word" });
      const tokens = [];
      for (const part of seg.segment(text)) {
        tokens.push({ text: part.segment, isWord: Boolean(part.isWordLike) });
      }
      return tokens;
    } catch {
      // Fallback below
    }
  }
  return text.split(/(\s+|[.,!?;:"'()[\]{}—–-]+)/).filter(Boolean).map((tok) => ({
    text: tok,
    isWord: /^[\p{L}\p{N}'’-]+$/u.test(tok)
  }));
}
