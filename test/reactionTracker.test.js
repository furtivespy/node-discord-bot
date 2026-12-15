import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sqlite from "better-sqlite3";
import Database from "../db/db.js";
import {
  formatReactionEmoji,
  handleGatewayReaction,
  parseEmojiCounts,
  topEmojisFromCounts,
  trackMessageDelete,
  trackMessageDeleteBulk,
  trackReactionAdd,
  trackReactionRemove,
  trackReactionRemoveAll,
  trackReactionRemoveEmoji,
} from "../modules/reactionTracker.js";
import { generateGuildWrapped } from "../modules/wrapped.js";
import { queryTopTrackedReactions } from "../modules/wrappedStats.js";

let dbSeq = 0;

function createRealGuildDb() {
  fs.mkdirSync("./data", { recursive: true });
  const guildId = `test-rx-${process.pid}-${Date.now()}-${dbSeq++}`;
  const dbPath = `./data/${guildId}.sqlite`;
  const db = new Database(guildId);
  return {
    guildId,
    db,
    cleanup() {
      try {
        db.db.close();
      } catch {}
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.rmSync(`${dbPath}${suffix}`, { force: true });
      }
    },
  };
}

function createMockClient({ db, skipChannels = [] } = {}) {
  const logs = [];
  return {
    logs,
    user: { id: "bot-1" },
    getDatabase: () => db,
    getSkipChannels: () => skipChannels,
    getSettings: () => ({}),
    getGameData: () => ({}), // No starboard configured
    logger: {
      log(msg, level) {
        logs.push({ msg, level });
      },
    },
  };
}

function makeMessage({
  id = "m-1",
  guildId = "g-1",
  channelId = "c-1",
  authorId = "u-1",
  isBot = false,
  createdTimestamp = Date.UTC(2026, 5, 15, 12, 0, 0),
  nsfw = false,
  parent = null,
  parentId = null,
  system = false,
  reactionsCache = null,
} = {}) {
  return {
    id,
    guildId,
    guild: guildId ? { id: guildId } : null,
    channel: channelId ? { id: channelId, nsfw, parent, parentId } : null,
    author: { id: authorId, bot: isBot },
    createdTimestamp,
    system,
    partial: false,
    reactions: {
      cache: reactionsCache || new Map(),
    },
  };
}

describe("reactionTracker live tracking (FUR-359)", () => {
  it("tracks reaction add, multi-emoji counts, remove decrement, and deletes row at zero without starboard", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const message = makeMessage({ id: "m-quiet-1", guildId, channelId: "c-quiet", authorId: "u-1" });

      // Add unicode emoji (count 1 -> 2)
      assert.equal(
        await trackReactionAdd(client, { partial: false, message, emoji: { name: "😂" }, count: 1 }),
        true
      );
      assert.equal(
        await trackReactionAdd(client, { partial: false, message, emoji: { name: "😂" }, count: 2 }),
        true
      );
      // Add custom animated emoji (count 1)
      assert.equal(
        await trackReactionAdd(client, {
          partial: false,
          message,
          emoji: { id: "987654321", name: "party", animated: true },
          count: 1,
        }),
        true
      );

      let row = db.getMessageReaction("m-quiet-1");
      assert.ok(row);
      assert.equal(row.guild_id, guildId);
      assert.equal(row.channel_id, "c-quiet");
      assert.equal(row.author_id, "u-1");
      assert.equal(row.is_bot, 0);
      assert.equal(row.total_count, 3);
      assert.deepEqual(parseEmojiCounts(row.emoji_counts), {
        "😂": 2,
        "<a:party:987654321>": 1,
      });

      // Remove one unicode reaction (2 -> 1)
      assert.equal(
        await trackReactionRemove(client, { partial: false, message, emoji: { name: "😂" }, count: 1 }),
        true
      );
      row = db.getMessageReaction("m-quiet-1");
      assert.equal(row.total_count, 2);
      assert.deepEqual(parseEmojiCounts(row.emoji_counts), {
        "😂": 1,
        "<a:party:987654321>": 1,
      });

      // Remove last unicode reaction (1 -> 0)
      await trackReactionRemove(client, { partial: false, message, emoji: { name: "😂" }, count: 0 });
      row = db.getMessageReaction("m-quiet-1");
      assert.equal(row.total_count, 1);
      assert.deepEqual(parseEmojiCounts(row.emoji_counts), {
        "<a:party:987654321>": 1,
      });

      // Remove last custom reaction -> row removed completely
      await trackReactionRemove(client, {
        partial: false,
        message,
        emoji: { id: "987654321", name: "party", animated: true },
        count: 0,
      });
      assert.equal(db.getMessageReaction("m-quiet-1"), null);
    } finally {
      cleanup();
    }
  });

  it("handles remove-emoji, remove-all, message delete, and bulk delete", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const m1 = makeMessage({ id: "m-1", guildId });
      const m2 = makeMessage({ id: "m-2", guildId });
      const m3 = makeMessage({ id: "m-3", guildId });

      await trackReactionAdd(client, { partial: false, message: m1, emoji: { name: "🔥" }, count: 3 });
      await trackReactionAdd(client, {
        partial: false,
        message: m1,
        emoji: { id: "555", name: "oldname", animated: false },
        count: 2,
      });
      await trackReactionAdd(client, { partial: false, message: m2, emoji: { name: "👍" }, count: 4 });
      await trackReactionAdd(client, { partial: false, message: m3, emoji: { name: "🎉" }, count: 5 });

      // Remove-emoji matches custom emoji by ID even if renamed
      assert.equal(
        trackReactionRemoveEmoji(client, {
          message: { id: "m-1", guildId },
          emoji: { id: "555", name: "renamed", animated: false },
        }),
        true
      );
      assert.equal(db.getMessageReaction("m-1").total_count, 3);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-1").emoji_counts), { "🔥": 3 });

      // Remove-all clears m-1 even on a partial message stub
      assert.equal(trackReactionRemoveAll(client, { id: "m-1", guildId }), true);
      assert.equal(db.getMessageReaction("m-1"), null);

      // Single message delete clears m-2
      assert.equal(trackMessageDelete(client, { id: "m-2", guildId }), true);
      assert.equal(db.getMessageReaction("m-2"), null);

      // Bulk delete clears remaining m-3
      const bulkMap = new Map([["m-3", { id: "m-3", guildId }]]);
      assert.equal(trackMessageDeleteBulk(client, bulkMap, { guildId }), 1);
      assert.equal(db.getMessageReaction("m-3"), null);
    } finally {
      cleanup();
    }
  });

  it("handles partial reactions and partial messages from before restart", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const fullMessage = makeMessage({
        id: "m-old-1",
        guildId,
        channelId: "c-general",
        authorId: "u-old",
        createdTimestamp: Date.UTC(2026, 2, 10, 8, 0, 0),
        reactionsCache: new Map([
          ["😂", { count: 4, emoji: { name: "😂" } }],
          ["🔥", { count: 1, emoji: { name: "🔥" } }],
        ]),
      });

      const partialMessage = {
        id: "m-old-1",
        guildId,
        partial: true,
        async fetch() {
          return fullMessage;
        },
      };

      const partialReaction = {
        partial: true,
        emoji: { name: "🔥" },
        count: null,
        message: partialMessage,
        async fetch() {
          this.partial = false;
          this.count = 1;
          return this;
        },
      };

      assert.equal(await trackReactionAdd(client, partialReaction), true);
      const row = db.getMessageReaction("m-old-1");
      assert.ok(row);
      assert.equal(row.total_count, 5);
      assert.deepEqual(parseEmojiCounts(row.emoji_counts), { "😂": 4, "🔥": 1 });

      // Expected 404 / Unknown Message (10008) on partial fetch returns false cleanly without logging error
      const deletedPartial = {
        partial: true,
        emoji: { name: "🔥" },
        message: { id: "m-gone", guildId },
        async fetch() {
          const err = new Error("Unknown Message");
          err.code = 10008;
          throw err;
        },
      };
      assert.equal(await trackReactionAdd(client, deletedPartial), false);
      assert.equal(client.logs.length, 0);
    } finally {
      cleanup();
    }
  });

  it("keeps ❤️ (U+2764 U+FE0F) and ❤ (U+2764) as separate keys matching Discord", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const msg1 = makeMessage({ id: "m-fe0f-1", guildId, channelId: "c-general", authorId: "u-1" });

      // Sequence 1: add ❤️, add ❤, remove ❤
      await trackReactionAdd(client, { partial: false, message: msg1, emoji: { name: "❤️" }, count: 1 });
      assert.equal(db.getMessageReaction("m-fe0f-1").total_count, 1);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-1").emoji_counts), { "❤️": 1 });

      await trackReactionAdd(client, { partial: false, message: msg1, emoji: { name: "❤" }, count: 1 });
      assert.equal(db.getMessageReaction("m-fe0f-1").total_count, 2);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-1").emoji_counts), {
        "❤️": 1,
        "❤": 1,
      });

      await trackReactionRemove(client, { partial: false, message: msg1, emoji: { name: "❤" }, count: 0 });
      assert.equal(db.getMessageReaction("m-fe0f-1").total_count, 1);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-1").emoji_counts), { "❤️": 1 });

      // Sequence 2 (reverse): add ❤, add ❤️, remove ❤️
      const msg2 = makeMessage({ id: "m-fe0f-2", guildId, channelId: "c-general", authorId: "u-1" });
      await trackReactionAdd(client, { partial: false, message: msg2, emoji: { name: "❤" }, count: 1 });
      assert.equal(db.getMessageReaction("m-fe0f-2").total_count, 1);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-2").emoji_counts), { "❤": 1 });

      await trackReactionAdd(client, { partial: false, message: msg2, emoji: { name: "❤️" }, count: 1 });
      assert.equal(db.getMessageReaction("m-fe0f-2").total_count, 2);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-2").emoji_counts), {
        "❤": 1,
        "❤️": 1,
      });

      await trackReactionRemove(client, { partial: false, message: msg2, emoji: { name: "❤️" }, count: 0 });
      assert.equal(db.getMessageReaction("m-fe0f-2").total_count, 1);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-2").emoji_counts), { "❤": 1 });

      // removeEmoji on ❤ clears only ❤ and leaves ❤️ intact
      await trackReactionAdd(client, { partial: false, message: msg2, emoji: { name: "❤️" }, count: 2 });
      assert.equal(
        trackReactionRemoveEmoji(client, { message: { id: "m-fe0f-2", guildId }, emoji: { name: "❤" } }),
        true
      );
      assert.equal(db.getMessageReaction("m-fe0f-2").total_count, 2);
      assert.deepEqual(parseEmojiCounts(db.getMessageReaction("m-fe0f-2").emoji_counts), { "❤️": 2 });
    } finally {
      cleanup();
    }
  });

  it("does not erase counts when MessageReaction.fetch misses cache.get and resolves with count 0", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });

      // Simulate discord.js MessageReaction.fetch() when message.reactions.cache stores custom emoji
      // under its old cache key while the gateway partial misses cache.get and resolves with count: 0.
      const fetchedMessageWithCustom = makeMessage({
        id: "m-cache-miss",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
        reactionsCache: new Map([
          ["oldkey", { count: 4, emoji: { id: "777", name: "oldname", animated: false } }],
        ]),
      });

      const partialAddCacheMiss = {
        partial: true,
        emoji: { id: "777", name: "newname", animated: false },
        count: 0,
        message: {
          id: "m-cache-miss",
          guildId,
          partial: true,
          async fetch() {
            return fetchedMessageWithCustom;
          },
        },
        async fetch() {
          const msg = await this.message.fetch();
          this.message = msg;
          this.partial = false;
          // Mimics discord.js: msg.reactions.cache.get(this.emoji.id ?? this.emoji.name) ?? this
          const hit = msg.reactions.cache.get(this.emoji.id ?? this.emoji.name);
          this.count = hit ? hit.count : 0;
          return hit ?? this;
        },
      };

      assert.equal(await trackReactionAdd(client, partialAddCacheMiss), true);
      let row = db.getMessageReaction("m-cache-miss");
      assert.ok(row);
      assert.equal(row.total_count, 4);
      assert.deepEqual(parseEmojiCounts(row.emoji_counts), { "<:newname:777>": 4 });

      // On remove with count: 0 due to cache key miss, positive matching custom-emoji cache count (3) is preserved
      const fetchedMessageAfterRemove = makeMessage({
        id: "m-cache-miss",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
        reactionsCache: new Map([
          ["oldkey", { count: 3, emoji: { id: "777", name: "oldname", animated: false } }],
        ]),
      });
      const partialRemoveCacheMiss = {
        partial: true,
        emoji: { id: "777", name: "newname", animated: false },
        count: 0,
        message: {
          id: "m-cache-miss",
          guildId,
          partial: true,
          async fetch() {
            return fetchedMessageAfterRemove;
          },
        },
        async fetch() {
          const msg = await this.message.fetch();
          this.message = msg;
          this.partial = false;
          const hit = msg.reactions.cache.get(this.emoji.id ?? this.emoji.name);
          this.count = hit ? hit.count : 0;
          return hit ?? this;
        },
      };

      assert.equal(await trackReactionRemove(client, partialRemoveCacheMiss), true);
      row = db.getMessageReaction("m-cache-miss");
      assert.ok(row);
      assert.equal(row.total_count, 3);

      // On add when cache has NO entry at all and count resolves to 0, falls back to prev + 1 (3 -> 4)
      const emptyCacheMessage = makeMessage({
        id: "m-cache-miss",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
        reactionsCache: new Map(),
      });
      assert.equal(
        await trackReactionAdd(client, {
          partial: false,
          message: emptyCacheMessage,
          emoji: { id: "777", name: "newname", animated: false },
          count: 0,
        }),
        true
      );
      assert.equal(db.getMessageReaction("m-cache-miss").total_count, 4);

      // On remove when cache has NO positive match and count is 0, emoji is treated as gone
      assert.equal(
        await trackReactionRemove(client, {
          partial: false,
          message: emptyCacheMessage,
          emoji: { id: "777", name: "newname", animated: false },
          count: 0,
        }),
        true
      );
      assert.equal(db.getMessageReaction("m-cache-miss"), null);
    } finally {
      cleanup();
    }
  });

  it("does not drop stored total to 1 on non-partial custom-emoji cache miss with stub count 1", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const cachedTenCustom = makeMessage({
        id: "m-custom-10",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
        reactionsCache: new Map([
          ["oldkey", { count: 10, emoji: { id: "888", name: "oldname", animated: false } }],
        ]),
      });

      // Non-partial add where cache holds 10 for custom emoji ID 888 and stub arrives with count: 1
      assert.equal(
        await trackReactionAdd(client, {
          partial: false,
          message: cachedTenCustom,
          emoji: { id: "888", name: "newname", animated: false },
          count: 1,
        }),
        true
      );
      let row = db.getMessageReaction("m-custom-10");
      assert.ok(row);
      assert.ok(row.total_count >= 10, `expected total_count >= 10, got ${row.total_count}`);

      // Another stub with count: 1 when DB already has 10 must not fall to 1
      assert.equal(
        await trackReactionAdd(client, {
          partial: false,
          message: cachedTenCustom,
          emoji: { id: "888", name: "newname", animated: false },
          count: 1,
        }),
        true
      );
      row = db.getMessageReaction("m-custom-10");
      assert.equal(row.total_count, 11);
    } finally {
      cleanup();
    }
  });

  it("trusts agreeing gateway and cache counts on add even when lower than stored count", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const initialMsg = makeMessage({
        id: "m-offline-drop",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
        reactionsCache: new Map([["🔥", { count: 10, emoji: { name: "🔥" } }]]),
      });

      await trackReactionAdd(client, {
        partial: false,
        message: initialMsg,
        emoji: { name: "🔥" },
        count: 10,
      });
      assert.equal(db.getMessageReaction("m-offline-drop").total_count, 10);

      // Reactions were removed while bot was offline; next add arrives with both Discord and cache at 4
      const updatedMsg = makeMessage({
        id: "m-offline-drop",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
        reactionsCache: new Map([["🔥", { count: 4, emoji: { name: "🔥" } }]]),
      });
      assert.equal(
        await trackReactionAdd(client, {
          partial: false,
          message: updatedMsg,
          emoji: { name: "🔥" },
          count: 4,
        }),
        true
      );
      const row = db.getMessageReaction("m-offline-drop");
      assert.equal(row.total_count, 4);
      assert.deepEqual(parseEmojiCounts(row.emoji_counts), { "🔥": 4 });
    } finally {
      cleanup();
    }
  });

  it("drops a stale slow partial fetch in the gateway handler order after a newer add or delete", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      let releaseSlowFetch;
      const slowGate = new Promise((resolve) => {
        releaseSlowFetch = resolve;
      });

      const slowFetchedMsg = makeMessage({
        id: "m-race-1",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
      });
      const slowPartial = {
        partial: true,
        emoji: { name: "🔥" },
        count: null,
        message: { id: "m-race-1", guildId, partial: true, async fetch() { return slowFetchedMsg; } },
        async fetch() {
          await slowGate;
          this.partial = false;
          this.count = 2;
          this.message = slowFetchedMsg;
          return this;
        },
      };

      // Gateway handler claims sequence BEFORE awaiting reaction.fetch()
      const slowPromise = handleGatewayReaction(client, slowPartial, "add");

      // Newer non-partial add arrives and commits count: 5 while slow gateway fetch is in flight
      await handleGatewayReaction(
        client,
        {
          partial: false,
          message: slowFetchedMsg,
          emoji: { name: "🔥" },
          count: 5,
        },
        "add"
      );
      assert.equal(db.getMessageReaction("m-race-1").total_count, 5);

      // Release slow gateway fetch — stale count: 2 must be dropped and NOT overwrite 5
      releaseSlowFetch();
      assert.equal(await slowPromise, true);
      assert.equal(db.getMessageReaction("m-race-1").total_count, 5);

      // Now test slow gateway partial fetch vs messageDelete (must not resurrect deleted row)
      let releaseDeleteRace;
      const deleteGate = new Promise((resolve) => {
        releaseDeleteRace = resolve;
      });
      const deleteRacePartial = {
        partial: true,
        emoji: { name: "🔥" },
        count: null,
        message: { id: "m-race-1", guildId, partial: true, async fetch() { return slowFetchedMsg; } },
        async fetch() {
          await deleteGate;
          this.partial = false;
          this.count = 6;
          this.message = slowFetchedMsg;
          return this;
        },
      };

      const slowDeleteRacePromise = handleGatewayReaction(client, deleteRacePartial, "add");
      trackMessageDelete(client, { id: "m-race-1", guildId });
      assert.equal(db.getMessageReaction("m-race-1"), null);

      releaseDeleteRace();
      await slowDeleteRacePromise;
      assert.equal(db.getMessageReaction("m-race-1"), null);
    } finally {
      cleanup();
    }
  });

  it("scopes removeEmoji sequence invalidation to the cleared emoji only", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      const fetchedMsg = makeMessage({
        id: "m-emoji-race",
        guildId,
        channelId: "c-general",
        authorId: "u-1",
      });

      // 1. No-op removeEmoji for a DIFFERENT emoji (👍) must NOT drop a slow add of 🔥
      let releaseFireAdd;
      const fireGate = new Promise((resolve) => {
        releaseFireAdd = resolve;
      });
      const slowFirePartial = {
        partial: true,
        emoji: { name: "🔥" },
        count: null,
        message: { id: "m-emoji-race", guildId, partial: true, async fetch() { return fetchedMsg; } },
        async fetch() {
          await fireGate;
          this.partial = false;
          this.count = 3;
          this.message = fetchedMsg;
          return this;
        },
      };

      const firePromise = handleGatewayReaction(client, slowFirePartial, "add");
      assert.equal(
        trackReactionRemoveEmoji(client, {
          message: { id: "m-emoji-race", guildId },
          emoji: { name: "👍" },
        }),
        false
      );
      releaseFireAdd();
      await firePromise;
      assert.equal(db.getMessageReaction("m-emoji-race")?.total_count, 3);

      // 2. Clearing the SAME emoji (🔥) while a slow add of 🔥 is in flight MUST beat the slow add
      let releaseClearedFire;
      const clearedGate = new Promise((resolve) => {
        releaseClearedFire = resolve;
      });
      const slowClearedFirePartial = {
        partial: true,
        emoji: { name: "🔥" },
        count: null,
        message: { id: "m-emoji-race", guildId, partial: true, async fetch() { return fetchedMsg; } },
        async fetch() {
          await clearedGate;
          this.partial = false;
          this.count = 4;
          this.message = fetchedMsg;
          return this;
        },
      };

      const clearedPromise = handleGatewayReaction(client, slowClearedFirePartial, "add");
      assert.equal(
        trackReactionRemoveEmoji(client, {
          message: { id: "m-emoji-race", guildId },
          emoji: { name: "🔥" },
        }),
        true
      );
      assert.equal(db.getMessageReaction("m-emoji-race"), null);

      releaseClearedFire();
      await clearedPromise;
      assert.equal(db.getMessageReaction("m-emoji-race"), null);
    } finally {
      cleanup();
    }
  });

  it("enforces archive privacy rules and stores no message content", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db, skipChannels: ["c-private"] });

      // Schema check: no content column in message_reactions
      const columns = db.db.prepare("PRAGMA table_info(message_reactions)").all().map((c) => c.name);
      assert.ok(!columns.includes("content"), "message_reactions must not store message content");

      const cases = [
        makeMessage({ id: "m-dm", guildId: null, channelId: "dm-1" }),
        makeMessage({ id: "m-sys", guildId, system: true }),
        makeMessage({ id: "m-nsfw", guildId, channelId: "c-nsfw", nsfw: true }),
        makeMessage({ id: "m-nsfw-thread", guildId, channelId: "t-1", parent: { nsfw: true } }),
        makeMessage({ id: "m-skip", guildId, channelId: "c-private" }),
        makeMessage({ id: "m-skip-thread", guildId, channelId: "t-2", parentId: "c-private" }),
      ];

      for (const message of cases) {
        const tracked = await trackReactionAdd(client, {
          partial: false,
          message,
          emoji: { name: "🔥" },
          count: 3,
        });
        assert.equal(tracked, false, `expected ${message.id} to be ignored`);
        assert.equal(db.getMessageReaction(message.id), null);
      }
    } finally {
      cleanup();
    }
  });

  it("formats emojis and sorts topEmojis deterministically", () => {
    assert.equal(formatReactionEmoji({ name: "⭐" }), "⭐");
    assert.equal(formatReactionEmoji({ id: "123", name: "bender", animated: false }), "<:bender:123>");
    assert.equal(formatReactionEmoji({ id: "123", name: "bender", animated: true }), "<a:bender:123>");
    assert.deepEqual(topEmojisFromCounts({ "👍": 2, "🔥": 5, "😂": 5, "❤️": 1 }, 3), [
      { emoji: "🔥", count: 5 },
      { emoji: "😂", count: 5 },
      { emoji: "👍", count: 2 },
    ]);
  });
});

describe("Wrapped reading from message_reactions (FUR-359)", () => {
  it("reads true top messages from message_reactions outside busy windows without live Discord fetches when full year is tracked", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      db.setReactionTrackingStartedAt(Date.UTC(2026, 0, 1, 0, 0, 0));
      db.setPersonName("u-1", "Real Name Shane");

      // Insert archived messages: a busy burst in March AND a quiet standalone message in August
      db.insertChatMessage({
        id: "m-busy-1",
        channel_id: "c-general",
        author_id: "u-2",
        author_name: "Alex",
        content: "busy window message with moderate reactions",
        created_at: Date.UTC(2026, 2, 14, 21, 0, 0),
        is_bot: 0,
      });
      db.insertChatMessage({
        id: "m-quiet-winner",
        channel_id: "c-quiet",
        author_id: "u-1",
        author_name: "shane_archived",
        content: "legendary quiet-night joke that everyone reacted to",
        created_at: Date.UTC(2026, 7, 3, 4, 30, 0),
        is_bot: 0,
      });
      db.insertChatMessage({
        id: "m-2025",
        channel_id: "c-general",
        author_id: "u-1",
        author_name: "shane_archived",
        content: "last year post should not leak into 2026",
        created_at: Date.UTC(2025, 11, 25, 12, 0, 0),
        is_bot: 0,
      });

      // Track reactions live: quiet message has 12, busy message has 4, bot message has 99, 2025 has 50
      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-quiet-winner",
          guildId,
          channelId: "c-quiet",
          authorId: "u-1",
          createdTimestamp: Date.UTC(2026, 7, 3, 4, 30, 0),
        }),
        emoji: { name: "😂" },
        count: 8,
      });
      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-quiet-winner",
          guildId,
          channelId: "c-quiet",
          authorId: "u-1",
          createdTimestamp: Date.UTC(2026, 7, 3, 4, 30, 0),
        }),
        emoji: { name: "🔥" },
        count: 4,
      });
      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-busy-1",
          guildId,
          channelId: "c-general",
          authorId: "u-2",
          createdTimestamp: Date.UTC(2026, 2, 14, 21, 0, 0),
        }),
        emoji: { name: "👍" },
        count: 4,
      });
      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-bot-99",
          guildId,
          channelId: "c-general",
          authorId: "bot-1",
          isBot: true,
          createdTimestamp: Date.UTC(2026, 6, 1, 12, 0, 0),
        }),
        emoji: { name: "🤖" },
        count: 99,
      });
      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-2025",
          guildId,
          channelId: "c-general",
          authorId: "u-1",
          createdTimestamp: Date.UTC(2025, 11, 25, 12, 0, 0),
        }),
        emoji: { name: "🎉" },
        count: 50,
      });

      const tracked = queryTopTrackedReactions(db, { year: 2026, limit: 5 });
      assert.equal(tracked.length, 2);
      assert.equal(tracked[0].id, "m-quiet-winner");
      assert.equal(tracked[0].totalReactions, 12);
      assert.deepEqual(tracked[0].topEmojis, [
        { emoji: "😂", count: 8 },
        { emoji: "🔥", count: 4 },
      ]);
      assert.equal(tracked[1].id, "m-busy-1");

      let fallbackCalled = false;
      const guild = {
        id: guildId,
        name: "No Starboard Server",
        channels: { cache: new Map() },
        members: { cache: new Map([["u-1", { displayName: "Captain Shane" }]]) },
      };

      const result = await generateGuildWrapped({
        client,
        guild,
        year: 2026,
        isPreview: true,
        delayMs: 0,
        reactionFetcher: async () => {
          fallbackCalled = true;
          return { items: [], fetchedCount: 0, candidateCount: 0 };
        },
        roastGenerator: async () => ({ topics: [], roast: "Great year." }),
      });

      assert.equal(fallbackCalled, false, "expected Wrapped to read message_reactions without live fallback");
      assert.equal(result.reactions.source, "tracked");
      assert.equal(result.reactions.fetchedCount, 0);
      assert.equal(result.reactions.items.length, 2);
      assert.equal(result.reactions.items[0].id, "m-quiet-winner");
      assert.equal(result.reactions.items[0].authorName, "Captain Shane");

      const reactionsDesc = result.embeds[1].toJSON().description;
      assert.match(reactionsDesc, /legendary quiet-night joke/);
      assert.match(reactionsDesc, /\*\*Captain Shane\*\*/);
      assert.match(reactionsDesc, /\*\*12\*\* reactions/);
    } finally {
      cleanup();
    }
  });

  it("merges tracked December rows with sampled Jan-Nov candidates for partial-year Wrapped 2026 without re-fetching tracked IDs", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      // Tracking started mid-December 2026 -> 2026 is only partially tracked
      db.setReactionTrackingStartedAt(Date.UTC(2026, 11, 14, 0, 0, 0));

      db.insertChatMessage({
        id: "m-jan-hit",
        channel_id: "c-general",
        author_id: "u-1",
        author_name: "Shane",
        content: "massive January hit from before live reaction tracking started",
        created_at: Date.UTC(2026, 0, 15, 20, 0, 0),
        is_bot: 0,
      });
      db.insertChatMessage({
        id: "m-dec-tracked",
        channel_id: "c-general",
        author_id: "u-2",
        author_name: "Will",
        content: "December message tracked live after rollout",
        created_at: Date.UTC(2026, 11, 15, 10, 0, 0),
        is_bot: 0,
      });

      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-dec-tracked",
          guildId,
          channelId: "c-general",
          authorId: "u-2",
          createdTimestamp: Date.UTC(2026, 11, 15, 10, 0, 0),
        }),
        emoji: { name: "🔥" },
        count: 5,
      });

      const fetchedCandidateIds = [];
      const guild = {
        id: guildId,
        name: "Partial Year Server",
        channels: { cache: new Map() },
        members: { cache: new Map() },
      };

      const result = await generateGuildWrapped({
        client,
        guild,
        year: 2026,
        isPreview: true,
        delayMs: 0,
        reactionFetcher: async ({ candidates }) => {
          fetchedCandidateIds.push(...candidates.map((c) => c.id));
          return {
            items: [
              {
                id: "m-jan-hit",
                channelId: "c-general",
                authorId: "u-1",
                authorName: "Shane",
                content: "massive January hit from before live reaction tracking started",
                totalReactions: 15,
                topEmojis: [{ emoji: "😂", count: 15 }],
                jumpUrl: `https://discord.com/channels/${guildId}/c-general/m-jan-hit`,
                createdAt: Date.UTC(2026, 0, 15, 20, 0, 0),
              },
              // Even if fetcher somehow returned a stale count for m-dec-tracked, tracked wins
              {
                id: "m-dec-tracked",
                channelId: "c-general",
                authorId: "u-2",
                authorName: "Will",
                content: "December message tracked live after rollout",
                totalReactions: 1,
                topEmojis: [{ emoji: "🔥", count: 1 }],
                jumpUrl: `https://discord.com/channels/${guildId}/c-general/m-dec-tracked`,
                createdAt: Date.UTC(2026, 11, 15, 10, 0, 0),
              },
            ],
            fetchedCount: candidates.length,
            candidateCount: candidates.length,
          };
        },
        roastGenerator: async () => ({ topics: [], roast: "Partial year merge works." }),
      });

      assert.deepEqual(
        fetchedCandidateIds,
        ["m-jan-hit"],
        "expected already-tracked December message to be skipped from live Discord fetches"
      );
      assert.equal(result.reactions.source, "merged");
      assert.equal(result.reactions.items.length, 2);
      assert.equal(result.reactions.items[0].id, "m-jan-hit");
      assert.equal(result.reactions.items[0].totalReactions, 15);
      assert.equal(result.reactions.items[1].id, "m-dec-tracked");
      assert.equal(result.reactions.items[1].totalReactions, 5);
    } finally {
      cleanup();
    }
  });

  it("applies the partial-year fallback cap only after filtering to pre-tracking untracked messages", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      db.setReactionTrackingStartedAt(Date.UTC(2026, 11, 1, 0, 0, 0));

      // Two pre-tracking untracked messages + one pre-tracking tracked message + one post-tracking message
      db.insertChatMessage({
        id: "m-jan-untracked",
        channel_id: "c-general",
        author_id: "u-1",
        author_name: "Shane",
        content: "January pre-tracking message that must keep its fallback slot",
        created_at: Date.UTC(2026, 0, 10, 20, 0, 0),
        is_bot: 0,
      });
      db.insertChatMessage({
        id: "m-feb-untracked",
        channel_id: "c-general",
        author_id: "u-1",
        author_name: "Shane",
        content: "February pre-tracking message that must also keep its fallback slot",
        created_at: Date.UTC(2026, 1, 10, 20, 0, 0),
        is_bot: 0,
      });
      db.insertChatMessage({
        id: "m-mar-already-tracked",
        channel_id: "c-general",
        author_id: "u-2",
        author_name: "Will",
        content: "March message already tracked via live reaction after restart",
        created_at: Date.UTC(2026, 2, 10, 20, 0, 0),
        is_bot: 0,
      });
      db.insertChatMessage({
        id: "m-dec-post-tracking",
        channel_id: "c-general",
        author_id: "u-2",
        author_name: "Will",
        content: "December post-tracking message should not consume pre-tracking fallback budget",
        created_at: Date.UTC(2026, 11, 10, 20, 0, 0),
        is_bot: 0,
      });
      // Starboard post on the post-tracking and already-tracked messages to ensure they don't steal slots
      db.starboardAdd({ message: "m-dec-post-tracking", starMessage: "s-1", startype: "⭐" });
      db.starboardAdd({ message: "m-mar-already-tracked", starMessage: "s-2", startype: "⭐" });

      await trackReactionAdd(client, {
        partial: false,
        message: makeMessage({
          id: "m-mar-already-tracked",
          guildId,
          channelId: "c-general",
          authorId: "u-2",
          createdTimestamp: Date.UTC(2026, 2, 10, 20, 0, 0),
        }),
        emoji: { name: "🔥" },
        count: 3,
      });

      const fetchedIds = [];
      await generateGuildWrapped({
        client,
        guild: {
          id: guildId,
          name: "Cap Test Server",
          channels: { cache: new Map() },
          members: { cache: new Map() },
        },
        year: 2026,
        isPreview: true,
        delayMs: 0,
        maxReactionFetches: 2,
        reactionFetcher: async ({ candidates }) => {
          fetchedIds.push(...candidates.map((c) => c.id));
          return { items: [], fetchedCount: candidates.length, candidateCount: candidates.length };
        },
        roastGenerator: async () => ({ topics: [], roast: "Cap preserved." }),
      });

      assert.deepEqual(
        fetchedIds.sort(),
        ["m-feb-untracked", "m-jan-untracked"],
        "expected both pre-tracking untracked messages to receive fallback slots without losing slots to tracked/post-tracking posts"
      );
    } finally {
      cleanup();
    }
  });

  it("falls back to sampling fetcher with no errors when there is no starboard and no tracked data", async () => {
    const { db, guildId, cleanup } = createRealGuildDb();
    try {
      const client = createMockClient({ db });
      db.insertChatMessage({
        id: "m-fallback-1",
        channel_id: "c-general",
        author_id: "u-1",
        author_name: "Will",
        content: "substantive message in a server with no starboard and no tracked reactions",
        created_at: Date.UTC(2026, 4, 10, 20, 0, 0),
        is_bot: 0,
      });

      let fallbackCalls = 0;
      const guild = {
        id: guildId,
        name: "Legacy Server",
        channels: { cache: new Map() },
        members: { cache: new Map() },
      };

      const result = await generateGuildWrapped({
        client,
        guild,
        year: 2026,
        isPreview: true,
        delayMs: 0,
        reactionFetcher: async ({ candidates }) => {
          fallbackCalls += 1;
          assert.equal(candidates.length, 1);
          assert.equal(candidates[0].id, "m-fallback-1");
          return {
            items: [
              {
                id: "m-fallback-1",
                channelId: "c-general",
                authorId: "u-1",
                authorName: "Will",
                content: candidates[0].content,
                totalReactions: 6,
                topEmojis: [{ emoji: "🔥", count: 6 }],
                jumpUrl: `https://discord.com/channels/${guildId}/c-general/m-fallback-1`,
                createdAt: candidates[0].created_at,
              },
            ],
            fetchedCount: 1,
            candidateCount: 1,
          };
        },
        roastGenerator: async () => ({ topics: [], roast: "Fallback works." }),
      });

      assert.equal(fallbackCalls, 1);
      assert.equal(result.reactions.items.length, 1);
      assert.equal(result.reactions.items[0].id, "m-fallback-1");
    } finally {
      cleanup();
    }
  });

  it("returns empty array cleanly when querying a legacy SQLite DB without message_reactions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bender-legacy-rx-"));
    const sqliteDb = new sqlite(path.join(dir, "guild.sqlite"));
    try {
      sqliteDb.exec("CREATE TABLE chat_messages (id TEXT PRIMARY KEY);");
      assert.deepEqual(queryTopTrackedReactions(sqliteDb, { year: 2026, limit: 5 }), []);
    } finally {
      sqliteDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
