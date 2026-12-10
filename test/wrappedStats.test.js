import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sqlite from "better-sqlite3";
import {
  addCuratedPhrase,
  analyzeWordsAndCatchphrases,
  fuzzyPhraseKey,
  isStopword,
  listCuratedPhrases,
  normalizePhrase,
  phrasesFuzzyMatch,
  queryReactionCandidates,
  queryYearMessages,
  queryYearStats,
  removeCuratedPhrase,
  sampleMessagesByMonth,
} from "../modules/wrappedStats.js";
import { fetchTopReactedMessages } from "../modules/wrappedReactions.js";
import { generateWrappedTopicsAndRoast, parseTopicsJson } from "../modules/wrappedRoast.js";

function createFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bender-wrapped-test-"));
  const dbPath = path.join(dir, "guild.sqlite");
  const db = new sqlite(dbPath);
  db.exec(`
    CREATE TABLE people (user_id TEXT PRIMARY KEY, real_name TEXT NOT NULL);
    CREATE TABLE starboard (_id INTEGER PRIMARY KEY AUTOINCREMENT, message VARCHAR(500) NOT NULL, starMessage VARCHAR(500) NOT NULL, startype VARCHAR(500));
    CREATE TABLE chat_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      is_bot INTEGER NOT NULL DEFAULT 0
    );
  `);

  const insertMsg = db.prepare(
    `INSERT INTO chat_messages (id, channel_id, author_id, author_name, content, created_at, is_bot)
     VALUES (@id, @channel_id, @author_id, @author_name, @content, @created_at, @is_bot)`
  );
  const insertPerson = db.prepare("INSERT INTO people (user_id, real_name) VALUES (?, ?)");
  const insertStar = db.prepare(
    "INSERT INTO starboard (message, starMessage, startype) VALUES (?, ?, ?)"
  );

  insertPerson.run("u1", "Shane");
  insertPerson.run("u2", "Will");

  const botId = "999";
  const rows = [
    // Previous year (must be excluded for 2026)
    {
      id: "m-2025-1",
      channel_id: "c-general",
      author_id: "u1",
      author_name: "shane_nick",
      content: "happy new year eve 2025 pizza party",
      created_at: Date.UTC(2025, 11, 31, 23, 0, 0),
      is_bot: 0,
    },
    // Bot messages (must be excluded from human stats & words)
    {
      id: "m-bot-1",
      channel_id: "c-general",
      author_id: botId,
      author_name: "Bender",
      content: "bite my shiny metal chassis botnoise botnoise botnoise",
      created_at: Date.UTC(2026, 2, 14, 20, 0, 0),
      is_bot: 1,
    },
    // Jan 2026 — 2 messages (quietest month = Feb has 1, wait let's make Feb quietest with 1)
    {
      id: "m-1",
      channel_id: "c-general",
      author_id: "u1",
      author_name: "shane_nick",
      content: "Why is no one talking in here tonight?",
      created_at: Date.UTC(2026, 0, 10, 21, 5, 0), // Saturday 21:05 UTC
      is_bot: 0,
    },
    {
      id: "m-2",
      channel_id: "c-games",
      author_id: "u2",
      author_name: "will_nick",
      content: "Hey <@999> what boardgame should we play this weekend? Catan or Azul?",
      created_at: Date.UTC(2026, 0, 10, 21, 10, 0),
      is_bot: 0,
    },
    // Feb 2026 — 1 message (quietest month!)
    {
      id: "m-3",
      channel_id: "c-general",
      author_id: "u3",
      author_name: "Alex",
      content: "Anyone up for Elden Ring co-op tonight or boardgames?",
      created_at: Date.UTC(2026, 1, 5, 19, 0, 0),
      is_bot: 0,
    },
    // Mar 14 2026 — Busiest day (Saturday, 21:xx UTC peak hour, c-general busiest channel)
    {
      id: "m-4",
      channel_id: "c-general",
      author_id: "u1",
      author_name: "shane_nick",
      content: "Why isn't anyone talking right now??",
      created_at: Date.UTC(2026, 2, 14, 21, 1, 0),
      is_bot: 0,
    },
    {
      id: "m-5",
      channel_id: "c-general",
      author_id: "u1",
      author_name: "shane_nick",
      content: "why is nobody talking today",
      created_at: Date.UTC(2026, 2, 14, 21, 2, 0),
      is_bot: 0,
    },
    {
      id: "m-6",
      channel_id: "c-general",
      author_id: "u1",
      author_name: "shane_nick",
      content: "pizza night boardgame tournament champion right here",
      created_at: Date.UTC(2026, 2, 14, 21, 3, 0),
      is_bot: 0,
    },
    {
      id: "m-7",
      channel_id: "c-general",
      author_id: "u2",
      author_name: "will_nick",
      content: "<@!999> settle this pizza topping debate for us right now",
      created_at: Date.UTC(2026, 2, 14, 21, 4, 0),
      is_bot: 0,
    },
    {
      id: "m-8",
      channel_id: "c-general",
      author_id: "u2",
      author_name: "will_nick",
      content: "<@999> roast our boardgame strategy from last night",
      created_at: Date.UTC(2026, 2, 14, 21, 5, 0),
      is_bot: 0,
    },
    // April 2026 — auto-catchphrase for Alex
    {
      id: "m-9",
      channel_id: "c-games",
      author_id: "u3",
      author_name: "Alex",
      content: "roll for initiative everyone!",
      created_at: Date.UTC(2026, 3, 2, 18, 0, 0),
      is_bot: 0,
    },
    {
      id: "m-10",
      channel_id: "c-games",
      author_id: "u3",
      author_name: "Alex",
      content: "roll for initiative everyone",
      created_at: Date.UTC(2026, 3, 9, 18, 0, 0),
      is_bot: 0,
    },
    {
      id: "m-11",
      channel_id: "c-games",
      author_id: "u3",
      author_name: "Alex",
      content: "Roll for initiative everyone!!",
      created_at: Date.UTC(2026, 3, 16, 18, 0, 0),
      is_bot: 0,
    },
  ];

  for (const row of rows) insertMsg.run(row);
  insertStar.run("m-6", "star-1", "⭐");
  insertStar.run("m-2025-1", "star-old", "⭐");

  const wrapper = {
    db,
    getPeopleMap() {
      const map = new Map();
      for (const r of db.prepare("SELECT user_id, real_name FROM people").all()) {
        map.set(r.user_id, r.real_name);
      }
      return map;
    },
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };

  return { wrapper, botId };
}

describe("wrappedStats SQLite queries", () => {
  it("computes year-filtered human stats, awards, and real names", () => {
    const { wrapper, botId } = createFixtureDb();
    try {
      const stats = queryYearStats(wrapper, { year: 2026, botUserId: botId });
      assert.equal(stats.year, 2026);
      assert.equal(stats.totalMessages, 11);
      assert.deepEqual(stats.busiestDay, { date: "2026-03-14", count: 5 });
      assert.deepEqual(stats.busiestChannel, { channelId: "c-general", count: 7 });
      assert.equal(stats.quietestMonth.month, "2026-02");
      assert.equal(stats.quietestMonth.label, "February");
      assert.equal(stats.quietestMonth.count, 1);
      assert.equal(stats.peakHour.hour, 21);
      assert.equal(stats.peakHour.label, "9 PM UTC");
      assert.equal(stats.busiestWeekday.label, "Saturday");
      assert.equal(stats.chattiestPoster.name, "Shane");
      assert.equal(stats.chattiestPoster.count, 4);
      assert.equal(stats.mostTaggedBender.name, "Will");
      assert.equal(stats.mostTaggedBender.count, 3);
    } finally {
      wrapper.cleanup();
    }
  });

  it("returns empty stats when no messages exist for a year", () => {
    const { wrapper, botId } = createFixtureDb();
    try {
      const stats = queryYearStats(wrapper, { year: 2024, botUserId: botId });
      assert.equal(stats.totalMessages, 0);
      assert.equal(stats.busiestDay, null);
      assert.equal(stats.chattiestPoster, null);
    } finally {
      wrapper.cleanup();
    }
  });

function createEmptyReactionDb(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new sqlite(path.join(dir, "guild.sqlite"));
  db.exec(`
    CREATE TABLE starboard (_id INTEGER PRIMARY KEY AUTOINCREMENT, message VARCHAR(500) NOT NULL, starMessage VARCHAR(500) NOT NULL, startype VARCHAR(500));
    CREATE TABLE chat_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      is_bot INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insMsg = db.prepare(
    "INSERT INTO chat_messages (id, channel_id, author_id, author_name, content, created_at, is_bot) VALUES (?, ?, ?, ?, ?, ?, 0)"
  );
  const insStar = db.prepare(
    "INSERT INTO starboard (message, starMessage, startype) VALUES (?, ?, ?)"
  );
  return {
    db,
    insMsg,
    insStar,
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

  it("seeds reaction candidates from starboard first, then high-activity bursts", () => {
    const { wrapper } = createFixtureDb();
    try {
      const candidates = queryReactionCandidates(wrapper, { year: 2026, maxCandidates: 10 });
      assert.ok(candidates.length >= 2);
      assert.equal(candidates[0].id, "m-6");
      assert.equal(candidates[0].source, "starboard");
      // 2025 starboard item must not appear in 2026 candidates
      assert.ok(!candidates.some((c) => c.id === "m-2025-1"));
      // High-activity burst messages from 2026-03-14 should be included
      assert.ok(candidates.some((c) => c.source === "high_activity"));
      assert.deepEqual(queryReactionCandidates(wrapper, { year: 2026, maxCandidates: 0 }), []);
      assert.deepEqual(queryReactionCandidates(wrapper, { year: 2026, maxCandidates: Number.NaN }), []);
    } finally {
      wrapper.cleanup();
    }
  });

  it("spreads starboard candidates across the entire year and prioritizes distinct multi-emoji hits", () => {
    const fixture = createEmptyReactionDb("bender-wrapped-year-spread-");
    try {
      // 60 starboard posts spread evenly across all 12 months (5 per month),
      // plus 15 non-starboard burst messages in December.
      for (let month = 0; month < 12; month += 1) {
        for (let day = 1; day <= 5; day += 1) {
          const id = `sb-${month + 1}-${day}`;
          fixture.insMsg.run(
            id,
            "c-general",
            "u1",
            "Shane",
            `Memorable starboard post from month ${month + 1} day ${day}`,
            Date.UTC(2026, month, day * 4, 20, 0, 0)
          );
          fixture.insStar.run(id, `star-${id}-1`, "⭐");
        }
      }
      // Give one January post a second distinct starboard emoji so it must rank first.
      fixture.insStar.run("sb-1-2", "star-sb-1-2-2", "😂");
      // Duplicate the SAME emoji on a December post (race condition); must NOT outrank sb-1-2.
      fixture.insStar.run("sb-12-5", "star-sb-12-5-dup1", "⭐");
      fixture.insStar.run("sb-12-5", "star-sb-12-5-dup2", "⭐");

      // Add a huge non-starboard burst in December to verify burst slots stay reserved.
      for (let i = 0; i < 15; i += 1) {
        fixture.insMsg.run(
          `dec-burst-${i}`,
          "c-general",
          "u2",
          "Will",
          `December non-starboard burst message number ${i} with plenty of text`,
          Date.UTC(2026, 11, 20, 21, 0, i * 20)
        );
      }

      const candidates = queryReactionCandidates({ db: fixture.db }, { year: 2026, maxCandidates: 40 });
      assert.equal(candidates.length, 40);

      // Multi-emoji January post must be prioritized ahead of duplicate-same-emoji December posts.
      assert.equal(candidates[0].id, "sb-1-2");
      assert.equal(candidates[0].source, "starboard");

      const starboardCandidates = candidates.filter((c) => c.source === "starboard");
      const burstCandidates = candidates.filter((c) => c.source === "high_activity");
      assert.equal(starboardCandidates.length, 30);
      assert.equal(burstCandidates.length, 10);

      // Every single month (0..11) must be represented in the 30 starboard candidates.
      const representedMonths = new Set(
        starboardCandidates.map((c) => new Date(c.created_at).getUTCMonth())
      );
      assert.equal(
        representedMonths.size,
        12,
        `expected starboard candidates across all 12 months, got ${[...representedMonths].sort((a, b) => a - b).join(",")}`
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("diversifies high-activity bursts across months, distinct buckets, and ignores short-only bursts", () => {
    const fixture = createEmptyReactionDb("bender-wrapped-burst-spread-");
    try {
      // Modest bursts in Jan, Apr, Aug (5 messages each in one 15-min window)
      for (const month of [0, 3, 7]) {
        for (let i = 0; i < 5; i += 1) {
          fixture.insMsg.run(
            `m-${month}-${i}`,
            "c-general",
            "u1",
            "Shane",
            `Substantive conversation message ${i} during month ${month + 1} burst`,
            Date.UTC(2026, month, 10, 20, i, 0)
          );
        }
      }
      // Huge recent burst in December (20 messages in one 15-min window)
      for (let i = 0; i < 20; i += 1) {
        fixture.insMsg.run(
          `m-11-${i}`,
          "c-general",
          "u2",
          "Will",
          `Very long December burst message ${i} that would otherwise dominate all candidate slots`,
          Date.UTC(2026, 11, 15, 21, 0, i * 20)
        );
      }

      const candidates = queryReactionCandidates({ db: fixture.db }, { year: 2026, maxCandidates: 12 });
      assert.equal(candidates.length, 12);
      const countsByMonth = new Map();
      for (const c of candidates) {
        const m = new Date(c.created_at).getUTCMonth();
        countsByMonth.set(m, (countsByMonth.get(m) || 0) + 1);
      }
      assert.deepEqual(
        [...countsByMonth.entries()].sort((a, b) => a[0] - b[0]),
        [
          [0, 3],
          [3, 3],
          [7, 3],
          [11, 3],
        ],
        "expected balanced burst candidates across all four active months"
      );
    } finally {
      fixture.cleanup();
    }

    // Multi-bucket-per-month + short-only-burst filtering test
    const multiBucket = createEmptyReactionDb("bender-wrapped-multi-bucket-");
    try {
      // 6 huge short-message-only bursts in May ("lol" x 30) that must NOT consume top-5 bucket slots.
      for (let b = 0; b < 6; b += 1) {
        for (let i = 0; i < 30; i += 1) {
          multiBucket.insMsg.run(
            `short-${b}-${i}`,
            "c-general",
            "u1",
            "Shane",
            "lol",
            Date.UTC(2026, 4, b + 1, 18, 0, i * 10)
          );
        }
      }
      // Two substantive buckets in May: bucket A (10 msgs) and bucket B (6 msgs).
      for (let i = 0; i < 10; i += 1) {
        multiBucket.insMsg.run(
          `may-a-${i}`,
          "c-general",
          "u1",
          "Shane",
          `May bucket A substantive discussion message number ${i}`,
          Date.UTC(2026, 4, 15, 20, 0, i * 20)
        );
      }
      for (let i = 0; i < 6; i += 1) {
        multiBucket.insMsg.run(
          `may-b-${i}`,
          "c-general",
          "u2",
          "Will",
          `May bucket B substantive discussion message number ${i}`,
          Date.UTC(2026, 4, 20, 20, 0, i * 20)
        );
      }

      const candidates = queryReactionCandidates({ db: multiBucket.db }, { year: 2026, maxCandidates: 2 });
      assert.equal(candidates.length, 2);
      // Must pick 1 message from bucket A and 1 from bucket B (distinct buckets first, ignoring short-only bursts).
      assert.ok(candidates.some((c) => c.id.startsWith("may-a-")), "expected a candidate from May bucket A");
      assert.ok(candidates.some((c) => c.id.startsWith("may-b-")), "expected a candidate from May bucket B");
    } finally {
      multiBucket.cleanup();
    }
  });

  it("samples substantive messages across months for topic clustering", () => {
    const { wrapper } = createFixtureDb();
    try {
      const samples = sampleMessagesByMonth(wrapper, { year: 2026, perMonth: 5 });
      const months = samples.map((s) => s.month);
      assert.deepEqual(months, ["2026-01", "2026-02", "2026-03", "2026-04"]);
      assert.ok(samples[0].messages.some((m) => m.author === "Shane"));
    } finally {
      wrapper.cleanup();
    }
  });
});

describe("wrappedStats words and catchphrase counter", () => {
  it("normalizes and fuzzy-matches conversational variants without corrupting past-tense 'were'", () => {
    assert.equal(normalizePhrase("Why isn't anyone talking?!"), "why isnt anyone talking");
    assert.equal(
      fuzzyPhraseKey("Why is no one talking?"),
      fuzzyPhraseKey("Why isn't anyone talking")
    );
    assert.equal(fuzzyPhraseKey("we were playing catan"), "we were playing catan");
    assert.equal(fuzzyPhraseKey("we're playing catan"), "we are playing catan");
    assert.ok(phrasesFuzzyMatch("Why isn't anyone talking right now??", "why is no one talking"));
    assert.ok(phrasesFuzzyMatch("why is nobody talking today", "why is no one talking"));
    assert.ok(!phrasesFuzzyMatch("let's play catan tonight", "why is no one talking"));
  });

  it("counts top words (excluding stopwords/bots), curated phrases, and auto catchphrases", () => {
    const { wrapper } = createFixtureDb();
    try {
      const messages = queryYearMessages(wrapper, { year: 2026 });
      const peopleMap = wrapper.getPeopleMap();
      const analysis = analyzeWordsAndCatchphrases(messages, {
        curatedPhrases: ["why is no one talking"],
        peopleMap,
      });

      // Bot word "botnoise" must not appear
      assert.ok(!analysis.topWords.some((w) => w.word === "botnoise"));
      // "boardgame" / "talking" / "initiative" / "pizza" should appear
      assert.ok(analysis.topWords.some((w) => w.word === "talking"));
      assert.ok(analysis.topWords.some((w) => w.word === "initiative"));

      // Curated phrase matches all 3 variants by Shane
      assert.equal(analysis.curatedHits.length, 1);
      assert.equal(analysis.curatedHits[0].phrase, "why is no one talking");
      assert.equal(analysis.curatedHits[0].totalCount, 3);
      assert.equal(analysis.curatedHits[0].topAuthor.name, "Shane");
      assert.equal(analysis.curatedHits[0].topAuthor.count, 3);

      // Auto-discovered catchphrase catches Alex's repeated "roll for initiative everyone"
      assert.ok(
        analysis.autoCatchphrases.some(
          (c) => c.name === "Alex" && c.phrase === "roll for initiative everyone" && c.count === 3
        )
      );
    } finally {
      wrapper.cleanup();
    }
  });

  it("validates, adds, lists, and removes curated phrases (rejecting multiline input)", () => {
    const multiline = addCuratedPhrase([], "line one\nline two");
    assert.ok(multiline.error);
    assert.match(multiline.error, /single line/i);

    const added = addCuratedPhrase([], "why is no one talking");
    assert.equal(added.added, true);
    assert.deepEqual(added.phrases, ["why is no one talking"]);

    const dup = addCuratedPhrase(added.phrases, "Why is no one talking?");
    assert.ok(dup.error);

    assert.deepEqual(listCuratedPhrases({ wrapped_phrases: added.phrases }), [
      "why is no one talking",
    ]);

    const removed = removeCuratedPhrase(added.phrases, "why is no one talking");
    assert.equal(removed.removed, true);
    assert.deepEqual(removed.phrases, []);
  });

  it("filters common conversational words, laughs, and elongated stopwords from topWords", () => {
    assert.equal(isStopword("going"), true);
    assert.equal(isStopword("Going"), true);
    assert.equal(isStopword(111), true);
    assert.equal(isStopword(null), true);
    assert.equal(isStopword("gonna"), true);
    assert.equal(isStopword("something"), true);
    assert.equal(isStopword("hahahaha"), true);
    assert.equal(isStopword("ahahaha"), true);
    assert.equal(isStopword("loooool"), true);
    assert.equal(isStopword("lmaooo"), true);
    assert.equal(isStopword("yeaaaah"), true);
    assert.equal(isStopword("goooood"), true);
    assert.equal(isStopword("catan"), false);
    assert.equal(isStopword("pizzzza"), false);

    const messages = [
      { author_id: "u1", author_name: "Shane", is_bot: 0, content: "gonna be pretty good today guys hahahaha yeaaaah catan" },
      { author_id: "u1", author_name: "Shane", is_bot: 0, content: "really think something is going to happen tonight loooool catan" },
      { author_id: "u2", author_name: "Will", is_bot: 0, content: "actually maybe people want good stuff tomorrow lmaooo catan" },
      { author_id: "u2", author_name: "Will", is_bot: 0, content: "thanks everyone see ya later goooood espresso" },
    ];
    const analysis = analyzeWordsAndCatchphrases(messages);
    const words = analysis.topWords.map((w) => w.word);
    assert.deepEqual(words, ["catan", "espresso"]);
  });

  it("extracts up to 10 recurring 2-word and 3-word phrases without cross-stopword noise or sub-phrase clutter", () => {
    const phraseSeeds = [
      "elden ring dlc",
      "roll for initiative",
      "brass birmingham",
      "catan expansion",
      "cup of coffee",
      "terraforming mars",
      "wingspan tournament",
      "sushi burrito",
      "draft beer",
      "spicy ramen",
      "pickleball league",
    ];
    const messages = [];
    // Give the first 10 phrases 4 occurrences each and the 11th phrase 3 occurrences.
    phraseSeeds.forEach((phrase, idx) => {
      const repeat = idx < 10 ? 4 : 3;
      for (let i = 0; i < repeat; i += 1) {
        messages.push({
          author_id: `u${(i % 2) + 1}`,
          author_name: i % 2 === 0 ? "Shane" : "Will",
          is_bot: 0,
          content: `we are going to have ${phrase} tonight`,
        });
      }
    });
    // Add one spam message repeating a phrase 5 times in a single message (must only count once).
    messages.push({
      author_id: "u1",
      author_name: "Shane",
      is_bot: 0,
      content: "taco tuesday taco tuesday taco tuesday taco tuesday taco tuesday",
    });
    // Add messages where two content words are separated by non-connector stopwords (must not glue into a phrase).
    for (let i = 0; i < 4; i += 1) {
      messages.push({
        author_id: "u2",
        author_name: "Will",
        is_bot: 0,
        content: "barbecue was really super awesome tonight and then karaoke",
      });
    }

    const analysis = analyzeWordsAndCatchphrases(messages);
    assert.equal(analysis.topPhrases.length, 10);
    const phrases = analysis.topPhrases.map((p) => p.phrase);
    assert.ok(phrases.includes("elden ring dlc"), "expected 3-word content phrase");
    assert.ok(phrases.includes("roll for initiative"), "expected 3-word connector phrase");
    assert.ok(phrases.includes("cup of coffee"), "expected 3-word connector phrase");
    assert.ok(!phrases.includes("elden ring"), "expected redundant 2-word sub-phrase to be shadowed");
    assert.ok(!phrases.includes("taco tuesday"), "expected single-message spam not to reach count 3");
    assert.ok(!phrases.includes("barbecue karaoke"), "expected non-adjacent content words not to bridge across stopwords");
  });

  it("shadows bigrams only against selected trigrams and backfills freed slots in rank order", () => {
    const pushRepeated = (list, content, count) => {
      for (let i = 0; i < count; i += 1) {
        list.push({ author_id: "u1", author_name: "Shane", is_bot: 0, content });
      }
    };

    // Case 1: An unselected count-4 trigram must NOT shadow a count-5 bigram when
    // competing count-5 phrases keep the trigram out of topPhrasesLimit=2.
    const unselectedTrigramMsgs = [];
    pushRepeated(unselectedTrigramMsgs, "elden ring dlc", 4);
    pushRepeated(unselectedTrigramMsgs, "elden ring", 1); // total "elden ring" = 5
    pushRepeated(unselectedTrigramMsgs, "spicy ramen", 5);
    pushRepeated(unselectedTrigramMsgs, "taco tuesday", 5);
    const keptOverUnselected = analyzeWordsAndCatchphrases(unselectedTrigramMsgs, { topPhrasesLimit: 2 });
    assert.deepEqual(
      keptOverUnselected.topPhrases.map((p) => p.phrase),
      ["elden ring", "spicy ramen"]
    );

    // Case 2: When a count-4 trigram evicts TWO shadowed count-5 bigrams at topPhrasesLimit=3,
    // a skipped count-5 phrase ("taco tuesday") fills the freed slot in rank order instead of
    // under-filling or promoting a count-3 phrase ("zebra cake").
    const twoBigramEvictionMsgs = [];
    pushRepeated(twoBigramEvictionMsgs, "alpha beta gamma", 4);
    pushRepeated(twoBigramEvictionMsgs, "alpha beta", 1); // total "alpha beta" = 5
    pushRepeated(twoBigramEvictionMsgs, "beta gamma", 1); // total "beta gamma" = 5
    pushRepeated(twoBigramEvictionMsgs, "boardgame night", 7);
    pushRepeated(twoBigramEvictionMsgs, "taco tuesday", 5);
    pushRepeated(twoBigramEvictionMsgs, "zebra cake", 3);
    const backfilled = analyzeWordsAndCatchphrases(twoBigramEvictionMsgs, { topPhrasesLimit: 3 });
    assert.deepEqual(
      backfilled.topPhrases.map((p) => p.phrase),
      ["boardgame night", "taco tuesday", "alpha beta gamma"]
    );

    // Case 3: A bigram exceeding 1.25x its parent trigram count is NOT shadowed.
    const independentBigramMsgs = [];
    pushRepeated(independentBigramMsgs, "elden ring dlc", 4);
    pushRepeated(independentBigramMsgs, "elden ring", 2); // total 6 > 4 * 1.25
    pushRepeated(independentBigramMsgs, "boardgame night", 7);
    const independent = analyzeWordsAndCatchphrases(independentBigramMsgs, { topPhrasesLimit: 2 });
    assert.deepEqual(
      independent.topPhrases.map((p) => p.phrase),
      ["boardgame night", "elden ring"]
    );
  });
});

describe("wrappedReactions runtime fetcher", () => {
  it("fetches reactions politely, skips missing messages, sorts top 5, and caches within run", async () => {
    let fetchCalls = 0;
    const messageStore = new Map([
      [
        "m-1",
        {
          id: "m-1",
          content: "Best joke of the year",
          url: "https://discord.com/channels/g1/c1/m-1",
          createdTimestamp: 1000,
          reactions: {
            cache: new Map([
              ["😂", { count: 7, emoji: { name: "😂" } }],
              ["⭐", { count: 3, emoji: { name: "⭐" } }],
            ]),
          },
        },
      ],
      [
        "m-2",
        {
          id: "m-2",
          content: "Second best post",
          url: "https://discord.com/channels/g1/c1/m-2",
          createdTimestamp: 2000,
          reactions: {
            cache: new Map([["🔥", { count: 4, emoji: { name: "🔥" } }]]),
          },
        },
      ],
    ]);

    const guild = {
      id: "g1",
      channels: {
        cache: new Map([
          [
            "c1",
            {
              id: "c1",
              messages: {
                async fetch(id) {
                  fetchCalls += 1;
                  const msg = messageStore.get(id);
                  if (!msg) {
                    const err = new Error("Unknown Message");
                    err.status = 404;
                    throw err;
                  }
                  return msg;
                },
              },
            },
          ],
        ]),
      },
    };

    const result = await fetchTopReactedMessages({
      guild,
      candidates: [
        { id: "m-2", channel_id: "c1", author_id: "u2", author_name: "will_server", content: "Second best post", created_at: 2000 },
        { id: "m-missing", channel_id: "c1", author_id: "u1", author_name: "shane_server", content: "gone", created_at: 1500 },
        { id: "m-1", channel_id: "c1", author_id: "u1", author_name: "shane_server", content: "Best joke of the year", created_at: 1000 },
        // Duplicate candidate id should be deduplicated within run
        { id: "m-1", channel_id: "c1", author_id: "u1", author_name: "shane_server", content: "Best joke of the year", created_at: 1000 },
      ],
      peopleMap: new Map([["u1", "Shane Real"], ["u2", "Will Real"]]),
      delayMs: 0,
    });

    assert.equal(fetchCalls, 3);
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].id, "m-1");
    assert.equal(result.items[0].totalReactions, 10);
    assert.equal(result.items[0].authorName, "shane_server");
    assert.equal(result.items[0].jumpUrl, "https://discord.com/channels/g1/c1/m-1");
    assert.equal(result.items[1].id, "m-2");
    assert.equal(result.items[1].authorName, "will_server");
    assert.equal(result.items[1].totalReactions, 4);
  });

  it("uses live server nicknames over real names and only fetches uncached winners once", async () => {
    const fetchedMemberIds = [];
    const messageStore = new Map([
      [
        "m-member",
        {
          id: "m-member",
          content: "Has message.member",
          url: "https://discord.com/channels/g1/c1/m-member",
          createdTimestamp: 5000,
          member: { displayName: "Captain Shane" },
          author: { id: "u1", globalName: "ShaneGlobal", username: "shane123" },
          reactions: { cache: new Map([["🔥", { count: 12, emoji: { name: "🔥" } }]]) },
        },
      ],
      [
        "m-cached",
        {
          id: "m-cached",
          content: "In guild.members.cache",
          url: "https://discord.com/channels/g1/c1/m-cached",
          createdTimestamp: 4000,
          author: { id: "u2", globalName: "WillGlobal", username: "will123" },
          reactions: { cache: new Map([["🔥", { count: 9, emoji: { name: "🔥" } }]]) },
        },
      ],
      [
        "m-fetched-1",
        {
          id: "m-fetched-1",
          content: "Uncached winner 1",
          url: "https://discord.com/channels/g1/c1/m-fetched-1",
          createdTimestamp: 3000,
          author: { id: "u3", globalName: "AlexGlobal", username: "alex123" },
          reactions: { cache: new Map([["🔥", { count: 7, emoji: { name: "🔥" } }]]) },
        },
      ],
      [
        "m-fetched-2",
        {
          id: "m-fetched-2",
          content: "Uncached winner 2 same author",
          url: "https://discord.com/channels/g1/c1/m-fetched-2",
          createdTimestamp: 2500,
          author: { id: "u3", globalName: "AlexGlobal", username: "alex123" },
          reactions: { cache: new Map([["🔥", { count: 6, emoji: { name: "🔥" } }]]) },
        },
      ],
      [
        "m-departed",
        {
          id: "m-departed",
          content: "Author left server",
          url: "https://discord.com/channels/g1/c1/m-departed",
          createdTimestamp: 2000,
          author: { id: "u4", globalName: "PatGlobal", username: "pat123" },
          reactions: { cache: new Map([["🔥", { count: 5, emoji: { name: "🔥" } }]]) },
        },
      ],
      [
        "m-outside-limit",
        {
          id: "m-outside-limit",
          content: "Below top 5 cutoff",
          url: "https://discord.com/channels/g1/c1/m-outside-limit",
          createdTimestamp: 1000,
          author: { id: "u5", globalName: "NonWinner", username: "nonwinner" },
          reactions: { cache: new Map([["🔥", { count: 1, emoji: { name: "🔥" } }]]) },
        },
      ],
    ]);

    const guild = {
      id: "g1",
      channels: {
        cache: new Map([
          [
            "c1",
            {
              id: "c1",
              messages: {
                async fetch(id) {
                  return messageStore.get(id);
                },
              },
            },
          ],
        ]),
      },
      members: {
        cache: new Map([["u2", { displayName: "DJ Will" }]]),
        async fetch(id) {
          fetchedMemberIds.push(id);
          if (id === "u3") return { displayName: "Sir Alex" };
          const err = new Error("Unknown Member");
          err.code = 10007;
          throw err;
        },
      },
    };

    const result = await fetchTopReactedMessages({
      guild,
      candidates: [
        { id: "m-member", channel_id: "c1", author_id: "u1", author_name: "old_shane", content: "Has message.member", created_at: 5000 },
        { id: "m-cached", channel_id: "c1", author_id: "u2", author_name: "old_will", content: "In guild.members.cache", created_at: 4000 },
        { id: "m-fetched-1", channel_id: "c1", author_id: "u3", author_name: "old_alex", content: "Uncached winner 1", created_at: 3000 },
        { id: "m-fetched-2", channel_id: "c1", author_id: "u3", author_name: "old_alex", content: "Uncached winner 2 same author", created_at: 2500 },
        { id: "m-departed", channel_id: "c1", author_id: "u4", author_name: "PatServerOld", content: "Author left server", created_at: 2000 },
        { id: "m-outside-limit", channel_id: "c1", author_id: "u5", author_name: "NonWinner", content: "Below top 5 cutoff", created_at: 1000 },
      ],
      peopleMap: new Map([
        ["u1", "Shane Real"],
        ["u2", "Will Real"],
        ["u3", "Alex Real"],
        ["u4", "Pat Real"],
      ]),
      limit: 5,
      delayMs: 0,
    });

    assert.deepEqual(
      result.items.map((item) => item.authorName),
      ["Captain Shane", "DJ Will", "Sir Alex", "Sir Alex", "PatServerOld"]
    );
    // u3 fetched once (cached for second winning post), u4 fetched once (failed -> fallback), u5 never fetched (outside top 5)
    assert.deepEqual(fetchedMemberIds, ["u3", "u4"]);
  });
});

describe("wrappedRoast Gemini topic clustering and roast", () => {
  it("parses structured topics JSON and generates a personality-framed roast", async () => {
    const calls = [];
    const geminiAI = {
      AI2: {
        models: {
          async generateContent(req) {
            calls.push(req);
            if (req.config?.responseMimeType === "application/json") {
              return {
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            topics: [
                              { title: "Boardgame Nights", summary: "Endless Catan and Azul debates." },
                              { title: "Pizza Toppings", summary: "Heated weekly pizza polls." },
                            ],
                          }),
                        },
                      ],
                    },
                  },
                ],
              };
            }
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      { thought: true, text: "internal reasoning should be stripped" },
                      { text: "What a glorious year of boardgames and pizza, meatbags!" },
                    ],
                  },
                },
              ],
            };
          },
        },
      },
    };

    const result = await generateWrappedTopicsAndRoast({
      geminiAI,
      guildName: "Alpha Pub",
      year: 2026,
      personalityKey: "bender",
      stats: { totalMessages: 42 },
      wordsAnalysis: { topWords: [{ word: "pizza", count: 9 }], curatedHits: [], autoCatchphrases: [] },
      monthlySamples: [
        { month: "2026-01", label: "January", messages: [{ author: "Shane", content: "Let's play boardgames and order pizza tonight!" }] },
      ],
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].config.thinkingConfig?.thinkingLevel, "low");
    assert.equal(calls[1].config.thinkingConfig?.thinkingLevel, "low");
    assert.equal(result.topics.length, 2);
    assert.equal(result.topics[0].title, "Boardgame Nights");
    assert.equal(result.roast, "What a glorious year of boardgames and pizza, meatbags!");
    assert.ok(!result.roast.includes("internal reasoning"));
  });

  it("handles missing Gemini gracefully without throwing", async () => {
    const result = await generateWrappedTopicsAndRoast({ geminiAI: null, guildName: "Alpha Pub", year: 2026 });
    assert.deepEqual(result.topics, []);
    assert.equal(result.roast, null);
    assert.ok(result.fallback);
    assert.deepEqual(parseTopicsJson("not json"), []);
  });
});
