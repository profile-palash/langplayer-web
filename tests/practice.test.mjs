import test from "node:test";
import assert from "node:assert/strict";

// In-memory localStorage so the answer log + fallback word store work in Node.
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  clear: () => storage.clear(),
};

const learning = await import("../js/learning.js");
const wordstore = await import("../js/wordstore.js");

const {
  mapPracticeTab,
  clampGameFontScale,
  normalizeLanguages,
  filterWordsByStudyLang,
  filterAndSortWords,
  countWordsByStatus,
  computePracticeStats,
  buildProgressSeries,
} = learning;

const WORDS = [
  { id: "1", word: "banana", status: "new", correctCount: 0, wrongCount: 0, consecutiveCorrect: 0, studyLang: "en", createdAt: "2026-12-20T10:00:00.000Z", cues: ["", "", "A banana split", "", ""], dictDef: "noun: a long curved fruit" },
  { id: "2", word: "apple", status: "learning", correctCount: 2, wrongCount: 2, consecutiveCorrect: 1, studyLang: "en-US", createdAt: "2026-12-22T10:00:00.000Z", cues: ["", "", "An apple a day", "", ""], dictDef: "a round fruit" },
  { id: "3", word: "cherry", status: "mastered", correctCount: 5, wrongCount: 1, consecutiveCorrect: 3, studyLang: "es", createdAt: "2026-12-21T10:00:00.000Z", cues: ["", "", "Cherry pie", "", ""], dictDef: "a small stone fruit" },
  { id: "4", word: "date", status: "learning", correctCount: 0, wrongCount: 3, consecutiveCorrect: 0, createdAt: "2026-12-23T10:00:00.000Z", cues: ["", "", "Save the date", "", ""], dictDef: "a sweet fruit" },
];

test("practice tabs: match/recall/list/stats with saved/weak backward compat", () => {
  assert.deepEqual(mapPracticeTab("match"), { tab: "match" });
  assert.deepEqual(mapPracticeTab("recall"), { tab: "recall" });
  assert.deepEqual(mapPracticeTab("list"), { tab: "list" });
  assert.deepEqual(mapPracticeTab("stats"), { tab: "stats" });
  assert.deepEqual(mapPracticeTab("saved"), { tab: "list", listFilter: "all" });
  assert.deepEqual(mapPracticeTab("weak"), { tab: "list", listFilter: "weakest" });
  assert.deepEqual(mapPracticeTab(undefined), { tab: "match" });
  assert.deepEqual(mapPracticeTab("nonsense"), { tab: "match" });
});

test("game font scale: clamps to 80-140, steps of 10, accepts ratios", () => {
  assert.equal(clampGameFontScale(100), 100);
  assert.equal(clampGameFontScale(80), 80);
  assert.equal(clampGameFontScale(140), 140);
  assert.equal(clampGameFontScale(50), 80);
  assert.equal(clampGameFontScale(200), 140);
  assert.equal(clampGameFontScale(113), 110);
  assert.equal(clampGameFontScale(1.2), 120);
  assert.equal(clampGameFontScale(0.8), 80);
  assert.equal(clampGameFontScale("nope"), 100);
  assert.equal(clampGameFontScale(undefined, 120), 120);
});

test("languages: normalises pairs, objects and strings", () => {
  assert.deepEqual(normalizeLanguages([["en", "English"], ["es", "Spanish"]]), [
    { code: "en", name: "English" },
    { code: "es", name: "Spanish" },
  ]);
  assert.deepEqual(normalizeLanguages([{ code: "fr", name: "French" }, { value: "de", label: "German" }, "ja"]), [
    { code: "fr", name: "French" },
    { code: "de", name: "German" },
    { code: "ja", name: "ja" },
  ]);
  assert.ok(normalizeLanguages([]).length > 0, "falls back to defaults");
  assert.ok(normalizeLanguages(undefined).some((l) => l.code === "en"));
});

test("study language filter: matching base language plus words without a language", () => {
  assert.deepEqual(filterWordsByStudyLang(WORDS, "en").map((w) => w.id), ["1", "2", "4"]);
  assert.deepEqual(filterWordsByStudyLang(WORDS, "es").map((w) => w.id), ["3", "4"]);
  assert.equal(filterWordsByStudyLang(WORDS, "").length, 4);
  assert.equal(filterWordsByStudyLang(WORDS, "all").length, 4);
});

test("word list: counts, status filters, weakest filter/sort, search, sorts", () => {
  assert.deepEqual(countWordsByStatus(WORDS), {
    total: 4, new: 1, learning: 2, mastered: 1, weakest: 3,
  });
  assert.deepEqual(
    filterAndSortWords(WORDS, { filter: "all", sort: "recent" }).map((w) => w.word),
    ["date", "apple", "cherry", "banana"]
  );
  assert.deepEqual(
    filterAndSortWords(WORDS, { filter: "all", sort: "alpha" }).map((w) => w.word),
    ["apple", "banana", "cherry", "date"]
  );
  // Weakest = wrongCount > 0, weakest first (date 3/3 wrong, apple 2/4, cherry 1/6).
  assert.deepEqual(
    filterAndSortWords(WORDS, { filter: "weakest", sort: "recent" }).map((w) => w.word),
    ["date", "apple", "cherry"]
  );
  assert.deepEqual(
    filterAndSortWords(WORDS, { filter: "all", sort: "weakest" }).map((w) => w.word),
    ["date", "apple", "cherry", "banana"]
  );
  assert.deepEqual(
    filterAndSortWords(WORDS, { filter: "learning" }).map((w) => w.word),
    ["date", "apple"]
  );
  assert.deepEqual(
    filterAndSortWords(WORDS, { query: "banana split" }).map((w) => w.word),
    ["banana"]
  );
  assert.equal(filterAndSortWords(WORDS, { query: "zzz" }).length, 0);
});

test("stats: counts, overall accuracy, session score/streak", () => {
  const stats = computePracticeStats(WORDS, { score: 35, streak: 2, bestStreak: 4, attempts: 3, correct: 2 });
  assert.equal(stats.total, 4);
  assert.equal(stats.new, 1);
  assert.equal(stats.learning, 2);
  assert.equal(stats.mastered, 1);
  assert.equal(stats.right, 7);
  assert.equal(stats.wrong, 6);
  assert.equal(stats.accuracyPct, 54);
  assert.equal(stats.sessionScore, 35);
  assert.equal(stats.sessionStreak, 2);
  assert.equal(stats.sessionBestStreak, 4);
  assert.equal(stats.bestWordStreak, 3);
  assert.equal(computePracticeStats([], {}).accuracyPct, null);
});

test("progress series: cumulative saved words + answers per range", () => {
  const now = new Date("2026-12-25T12:00:00.000Z").getTime();
  const answers = [
    { at: "2026-12-24T12:00:00.000Z", correct: true },
    { at: "2026-12-25T09:00:00.000Z", correct: false },
    { at: "2026-12-25T10:00:00.000Z", correct: true },
  ];
  const week = buildProgressSeries(WORDS, answers, "week", now);
  assert.equal(week.length, 8); // baseline + 7 daily buckets
  const lastWeek = week[week.length - 1];
  assert.deepEqual(
    { saved: lastWeek.saved, answers: lastWeek.answers, correct: lastWeek.correct },
    { saved: 4, answers: 3, correct: 2 }
  );
  for (let i = 1; i < week.length; i++) {
    assert.ok(week[i].saved >= week[i - 1].saved, "saved is cumulative");
    assert.ok(week[i].answers >= week[i - 1].answers, "answers are cumulative");
  }

  const all = buildProgressSeries(WORDS, answers, "all", now);
  assert.equal(all[all.length - 1].saved, 4);
  assert.equal(all[0].t, new Date("2026-12-20T10:00:00.000Z").getTime());

  const today = buildProgressSeries(WORDS, answers, "today", now);
  assert.equal(today.length, 13);
  // Baseline at local midnight already includes all 4 saved words and the
  // answer from yesterday; by "now" all 3 answers are counted.
  assert.equal(today[0].saved, 4);
  assert.equal(today[today.length - 1].answers, 3);

  const empty = buildProgressSeries([], [], "month", now);
  assert.equal(empty[empty.length - 1].saved, 0);
  assert.equal(empty[empty.length - 1].answers, 0);
});

test("answer log: normalize, append, merge and cap helpers", () => {
  const { normalizeAnswerLog, appendAnswerLog, mergeAnswerLogs, ANSWER_LOG_CAP } = wordstore;
  assert.equal(ANSWER_LOG_CAP, 5000);
  assert.deepEqual(normalizeAnswerLog("nope"), []);
  assert.deepEqual(
    normalizeAnswerLog([
      { at: "2026-12-25T10:00:00.000Z", correct: 1 },
      { at: 1766650800000, correct: false }, // epoch ms accepted
      { at: "junk", correct: true },
      null,
    ]).map((e) => e.correct),
    [false, true] // sorted oldest first
  );
  const appended = appendAnswerLog([], true, "2026-12-25T10:00:00.000Z");
  assert.deepEqual(appended, [{ at: "2026-12-25T10:00:00.000Z", correct: true }]);
  const merged = mergeAnswerLogs(appended, [
    { at: "2026-12-25T10:00:00.000Z", correct: true }, // duplicate
    { at: "2026-12-25T11:00:00.000Z", correct: false },
  ]);
  assert.equal(merged.length, 2);

  const many = Array.from({ length: ANSWER_LOG_CAP + 25 }, (_, i) => ({
    at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    correct: i % 2 === 0,
  }));
  const capped = normalizeAnswerLog(many);
  assert.equal(capped.length, ANSWER_LOG_CAP);
  assert.equal(capped[capped.length - 1].at, many[many.length - 1].at);
});

test("answer log: recordAnswer persists, export/import round-trips, clear wipes", async () => {
  storage.clear();
  await wordstore.clearLibrary();
  assert.deepEqual(wordstore.getAnswerLog(), []);

  const saved = await wordstore.saveWord({
    word: "hello",
    studyLang: "en",
    cues: ["", "", "Hello there", "", ""],
    dictDef: "a greeting",
  });
  await wordstore.recordAnswer(saved.id, true);
  await wordstore.recordAnswer(saved.id, false);
  await wordstore.recordAnswer("missing-id", true); // no word: not logged

  const log = wordstore.getAnswerLog();
  assert.equal(log.length, 2);
  assert.deepEqual(log.map((e) => e.correct), [true, false]);
  assert.ok(log.every((e) => typeof e.at === "string" && !Number.isNaN(Date.parse(e.at))));
  assert.equal(
    JSON.parse(storage.get(wordstore.ANSWER_LOG_STORAGE_KEY)).length,
    2,
    "persisted under langplayer_answer_log_v1"
  );

  const exported = JSON.parse(await wordstore.exportLibraryJson());
  assert.equal(exported.words.length, 1);
  assert.equal(exported.answers.length, 2);

  await wordstore.clearLibrary();
  assert.deepEqual(wordstore.getAnswerLog(), []);
  assert.equal((await wordstore.getAllWords()).length, 0);

  const result = await wordstore.importLibraryJson(JSON.stringify(exported));
  assert.equal(result.added, 1);
  assert.equal(result.answers, 2);
  assert.deepEqual(wordstore.getAnswerLog().map((e) => e.correct), [true, false]);

  // Importing the same export again does not duplicate answers.
  const again = await wordstore.importLibraryJson(JSON.stringify(exported));
  assert.equal(again.answers, 0);
  assert.equal(wordstore.getAnswerLog().length, 2);
});
