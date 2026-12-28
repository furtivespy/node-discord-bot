import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sqlite from "better-sqlite3";
import { InteractionContextType, PermissionsBitField } from "discord.js";
import Wrapped, { botCanPostInChannel } from "../slashcommands/util/wrapped.js";
import { buildReactionsEmbed, buildWrappedEmbeds, embedCharCount } from "../modules/wrapped.js";
import { assertEphemeral } from "./assertEphemeral.js";

function createTestDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bender-wrapped-cmd-"));
  const db = new sqlite(path.join(dir, "guild.sqlite"));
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
  db.prepare("INSERT INTO people VALUES (?, ?)").run("u1", "Shane");
  const ins = db.prepare(
    "INSERT INTO chat_messages (id, channel_id, author_id, author_name, content, created_at, is_bot) VALUES (?, ?, ?, ?, ?, ?, 0)"
  );
  ins.run("m1", "c1", "u1", "shane", "why is no one talking in chat tonight", Date.UTC(2026, 4, 10, 20, 0, 0));
  ins.run("m2", "c1", "u1", "shane", "why isn't anyone talking right now", Date.UTC(2026, 4, 11, 20, 0, 0));
  ins.run("m3", "c1", "u1", "shane", "Hey <@bot-1> what is for dinner tonight?", Date.UTC(2026, 4, 12, 20, 0, 0));

  return {
    db,
    getPeopleMap() {
      const m = new Map();
      for (const r of db.prepare("SELECT user_id, real_name FROM people").all()) {
        m.set(r.user_id, r.real_name);
      }
      return m;
    },
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function mockClient({ dbWrapper, qaUnlock = false } = {}) {
  const store = {};
  const logs = [];
  return {
    logs,
    user: { id: "bot-1" },
    config: { botOwnerId: "owner-1" },
    qaUnlockAdminCommands: qaUnlock,
    settings: {
      has: (id) => Boolean(store[id]),
      get: (id) => store[id],
      set: (id, value, key) => {
        if (!store[id]) store[id] = {};
        if (key) store[id][key] = value;
        else store[id] = value;
      },
    },
    getSettings: (guild) => store[guild.id] || {},
    getDatabase: () => dbWrapper,
    logger: {
      log(msg) {
        logs.push(String(msg));
      },
    },
    geminiAI: {
      AI2: {
        models: {
          async generateContent(req) {
            if (req.config?.responseMimeType === "application/json") {
              return {
                text: JSON.stringify({
                  topics: [{ title: "Quiet Nights", summary: "Checking if anyone is awake." }],
                }),
              };
            }
            return { text: "What a year, meatbags!" };
          },
        },
      },
    },
  };
}

function mockInteraction({
  subcommand,
  subcommandGroup = null,
  strings = {},
  integers = {},
  channels = {},
  isAdmin = true,
  userId = "admin-1",
  inGuild = true,
  channel = null,
} = {}) {
  const replies = [];
  const posted = [];
  const defaultChannel = channel || {
    id: "c1",
    guildId: "g1",
    async send(payload) {
      posted.push(payload);
      return { id: "posted-1", url: "https://discord.com/channels/g1/c1/posted-1" };
    },
  };
  return {
    guild: inGuild
      ? {
          id: "g1",
          name: "Alpha Pub",
          channels: { cache: new Map() },
          members: { cache: new Map() },
        }
      : null,
    channel: defaultChannel,
    user: { id: userId },
    memberPermissions: {
      has(flag) {
        return isAdmin && flag === PermissionsBitField.Flags.Administrator;
      },
    },
    options: {
      getSubcommandGroup: () => subcommandGroup,
      getSubcommand: () => subcommand,
      getString(name, required) {
        if (required && strings[name] == null) throw new Error(`missing ${name}`);
        return strings[name] ?? null;
      },
      getInteger: (name) => integers[name] ?? null,
      getChannel: (name) => channels[name] ?? null,
    },
    replies,
    posted,
    async reply(payload) {
      this.replied = true;
      replies.push(payload);
      return payload;
    },
    async deferReply(payload) {
      this.deferred = true;
      replies.push({ deferred: true, ...payload });
    },
    async editReply(payload) {
      replies.push(payload);
      return payload;
    },
    async followUp(payload) {
      replies.push(payload);
      return payload;
    },
  };
}

describe("/wrapped command", () => {
  it("registers admin-only guild slash command with preview, post, and phrase group", () => {
    const cmd = new Wrapped(mockClient());
    const json = cmd.data.toJSON();
    assert.equal(json.name, "wrapped");
    assert.deepEqual(json.contexts, [InteractionContextType.Guild]);
    assert.equal(json.dm_permission, undefined);
    assert.equal(json.default_member_permissions, String(PermissionsBitField.Flags.Administrator));
    const names = json.options.map((o) => o.name);
    assert.deepEqual(names, ["preview", "post", "phrase"]);
  });

  it("rejects non-admins and DMs with an ephemeral reply", async () => {
    const cmd = new Wrapped(mockClient());

    const nonAdmin = mockInteraction({ subcommand: "preview", isAdmin: false, userId: "regular-1" });
    await cmd.execute(nonAdmin);
    assertEphemeral(nonAdmin.replies[0]);
    assert.match(nonAdmin.replies[0].content, /administrators/i);

    const dm = mockInteraction({ subcommand: "preview", inGuild: false });
    await cmd.execute(dm);
    assertEphemeral(dm.replies[0]);
    assert.match(dm.replies[0].content, /in a server/i);
  });

  it("renders all four sections ephemerally for /wrapped preview", async () => {
    const dbWrapper = createTestDb();
    try {
      const client = mockClient({ dbWrapper });
      const cmd = new Wrapped(client);

      // Add a curated phrase first
      const addIx = mockInteraction({
        subcommandGroup: "phrase",
        subcommand: "add",
        strings: { phrase: "why is no one talking" },
      });
      await cmd.execute(addIx);
      assertEphemeral(addIx.replies[0]);
      assert.match(addIx.replies[0].content, /Added curated Wrapped phrase/i);

      // List curated phrases
      const listIx = mockInteraction({ subcommandGroup: "phrase", subcommand: "list" });
      await cmd.execute(listIx);
      assertEphemeral(listIx.replies[0]);
      assert.match(listIx.replies[0].content, /why is no one talking/i);

      // Preview
      const previewIx = mockInteraction({
        subcommand: "preview",
        integers: { year: 2026 },
      });
      await cmd.execute(previewIx);
      assert.equal(previewIx.replies[0].deferred, true);
      assertEphemeral(previewIx.replies[0]);
      const finalReply = previewIx.replies[1];
      assert.equal(finalReply.embeds.length, 4);
      const titles = finalReply.embeds.map((e) => e.toJSON().title);
      assert.match(titles[0], /Year in Numbers/);
      assert.match(titles[1], /Most Reacted Posts/);
      assert.match(titles[2], /Words of 2026/);
      assert.match(titles[3], /Roast of 2026/);

      const wordsJson = JSON.stringify(finalReply.embeds[2].toJSON());
      assert.match(wordsJson, /Shane/);
      assert.match(wordsJson, /why is no one talking/);

      const roastJson = JSON.stringify(finalReply.embeds[3].toJSON());
      assert.match(roastJson, /Quiet Nights/);
      assert.match(roastJson, /What a year, meatbags!/);

      // Remove curated phrase
      const rmIx = mockInteraction({
        subcommandGroup: "phrase",
        subcommand: "remove",
        strings: { phrase: "why is no one talking" },
      });
      await cmd.execute(rmIx);
      assertEphemeral(rmIx.replies[0]);
      assert.match(rmIx.replies[0].content, /Removed curated Wrapped phrase/i);
    } finally {
      dbWrapper.cleanup();
    }
  });

  it("posts all four embeds publicly to target channel on /wrapped post", async () => {
    const dbWrapper = createTestDb();
    try {
      const client = mockClient({ dbWrapper });
      const cmd = new Wrapped(client);
      const postedToTarget = [];
      const targetChannel = {
        id: "c-announcements",
        guildId: "g1",
        async send(payload) {
          postedToTarget.push(payload);
          return { id: "msg-99", url: "https://discord.com/channels/g1/c-announcements/msg-99" };
        },
      };

      const postIx = mockInteraction({
        subcommand: "post",
        integers: { year: 2026 },
        channels: { channel: targetChannel },
      });
      await cmd.execute(postIx);
      assert.equal(postedToTarget.length, 1);
      assert.equal(postedToTarget[0].embeds.length, 4);
      assert.match(postIx.replies[1].content, /Posted \*\*Alpha Pub Wrapped 2026\*\* to <#c-announcements>/);
      assert.match(postIx.replies[1].content, /Jump to post/);
    } finally {
      dbWrapper.cleanup();
    }
  });

  it("preserves newlines in multiline embeds and enforces the 6000-char combined embed budget", () => {
    const embeds = buildWrappedEmbeds({
      guildName: "Alpha Pub",
      year: 2026,
      stats: {
        totalMessages: 500,
        busiestDay: { date: "2026-03-14", count: 80 },
        busiestChannel: { channelId: "c1", count: 300 },
        quietestMonth: { month: "2026-02", label: "February", count: 12 },
        peakHour: { hour: 21, label: "9 PM UTC", count: 90 },
        busiestWeekday: { weekday: 6, label: "Saturday", count: 120 },
        chattiestPoster: { authorId: "u1", name: "Shane", count: 200 },
        mostTaggedBender: { authorId: "u2", name: "Will", count: 45 },
      },
      reactions: {
        items: Array.from({ length: 5 }, (_, i) => ({
          id: `m-${i}`,
          channelId: "c1",
          authorName: "Shane",
          content: `Line one of reaction ${i} `.repeat(10),
          totalReactions: 20 - i,
          topEmojis: [{ emoji: "🔥", count: 10 }],
          jumpUrl: `https://discord.com/channels/g1/c1/m-${i}`,
        })),
      },
      wordsAnalysis: {
        topWords: [{ word: "pizza", count: 42 }],
        topPhrases: [
          { phrase: "boardgame night", count: 10 },
          { phrase: "pizza time", count: 8 },
        ],
        curatedHits: [
          {
            phrase: "why is no one talking",
            totalCount: 14,
            topAuthor: { name: "Shane", count: 14 },
          },
        ],
        autoCatchphrases: [],
      },
      roastResult: {
        topics: [
          { title: "Boardgame Nights", summary: "Weekly Catan chaos." },
          { title: "Pizza Polls", summary: "Debating toppings every Friday." },
        ],
        roast: "Paragraph one of the roast.\n\nParagraph two of the roast.",
      },
      isPreview: true,
    });

    const statsField = embeds[0].toJSON().fields[0].value;
    assert.ok(statsField.includes("\n"), "expected newlines preserved in Server Stats field");

    const reactionsDesc = embeds[1].toJSON().description;
    assert.ok(reactionsDesc.includes("\n> "), "expected blockquote newlines preserved in Most Reacted");
    assert.ok(reactionsDesc.includes("\n\n"), "expected blank-line separators between reacted posts");

    const roastDesc = embeds[3].toJSON().description;
    assert.ok(roastDesc.includes("\n\n"), "expected paragraph break preserved in Roast");

    const totalChars = embeds.reduce((sum, e) => sum + embedCharCount(e), 0);
    assert.ok(totalChars <= 6000, `expected combined embed chars <= 6000, got ${totalChars}`);
  });

  it("requires SendMessagesInThreads when posting to a thread channel", () => {
    const client = mockClient();
    const threadMissingThreadPerm = {
      id: "t1",
      send() {},
      isThread: () => true,
      permissionsFor: () => ({
        has(flag) {
          return (
            flag === PermissionsBitField.Flags.SendMessages ||
            flag === PermissionsBitField.Flags.EmbedLinks
          );
        },
      }),
    };
    assert.equal(botCanPostInChannel(client, threadMissingThreadPerm), false);

    const threadWithThreadPerm = {
      id: "t1",
      send() {},
      isThread: () => true,
      permissionsFor: () => ({
        has(flag) {
          return (
            flag === PermissionsBitField.Flags.SendMessagesInThreads ||
            flag === PermissionsBitField.Flags.EmbedLinks
          );
        },
      }),
    };
    assert.equal(botCanPostInChannel(client, threadWithThreadPerm), true);
  });

  it("splits /wrapped phrase list into followUp chunks when exceeding 2000 characters", async () => {
    const client = mockClient();
    const longPhrases = Array.from({ length: 25 }, (_, i) => `curated phrase number ${i} ${"x".repeat(90)}`);
    client.settings.set("g1", longPhrases, "wrapped_phrases");
    const cmd = new Wrapped(client);

    const ix = mockInteraction({ subcommandGroup: "phrase", subcommand: "list" });
    await cmd.execute(ix);
    assert.ok(ix.replies.length >= 2, "expected list to split across reply + followUp");
    for (const r of ix.replies) {
      assertEphemeral(r);
      assert.ok(r.content.length <= 2000);
    }
  });

  it("keeps all 5 custom-emoji reaction jump links intact without mid-markdown truncation", () => {
    const customEmojis = [
      { emoji: "<:VarysTest:1234567890123456789>", count: 4 },
      { emoji: "<:die1:1234567890123456790>", count: 3 },
      { emoji: "<:die2:1234567890123456791>", count: 2 },
    ];
    const items = Array.from({ length: 5 }, (_, i) => ({
      id: `157972544047665158${i}`,
      channelId: "1579725440476651581",
      authorName: `Player Name Number ${i + 1}`,
      content: `Bender Wrapped QA post ${i + 1}: the canal era in Brass Birmingham took forty minutes and nobody built a single brewery all game`,
      totalReactions: 9 - i,
      topEmojis: customEmojis,
      jumpUrl: `https://discord.com/channels/545109131330191371/1579725440476651581/157972544047665158${i}`,
    }));

    const embed = buildReactionsEmbed({ year: 2026, reactions: { items } });
    const desc = embed.toJSON().description;
    const links = desc.match(/\[Jump to message\]\(https:\/\/discord\.com\/channels\/[^)]+\)/g) || [];
    const openLinks = desc.match(/\[Jump to message\]\(/g) || [];
    assert.equal(links.length, 5, `expected 5 complete jump links, got ${links.length}`);
    assert.equal(openLinks.length, links.length, "expected no truncated jump links");
    assert.ok(desc.length <= 4096);
  });

  it("enforces combined 5800-char budget under worst-case overflow without breaking reaction jump links", () => {
    const customEmojis = [
      { emoji: "<a:very_long_animated_custom_emoji_1:1234567890123456789>", count: 12 },
      { emoji: "<a:very_long_animated_custom_emoji_2:1234567890123456790>", count: 10 },
      { emoji: "<a:very_long_animated_custom_emoji_3:1234567890123456791>", count: 8 },
    ];
    const embeds = buildWrappedEmbeds({
      guildName: "A".repeat(80),
      year: 2026,
      stats: {
        totalMessages: 99999,
        busiestDay: { date: "2026-03-14", count: 880 },
        busiestChannel: { channelId: "123456789012345678", count: 30000 },
        quietestMonth: { month: "2026-02", label: "February", count: 120 },
        peakHour: { hour: 21, label: "9 PM UTC", count: 9000 },
        busiestWeekday: { weekday: 6, label: "Saturday", count: 12000 },
        chattiestPoster: { authorId: "u1", name: "N".repeat(60), count: 20000 },
        mostTaggedBender: { authorId: "u2", name: "M".repeat(60), count: 450 },
      },
      reactions: {
        items: Array.from({ length: 5 }, (_, i) => ({
          id: `157972544047665158${i}`,
          channelId: "1579725440476651581",
          authorName: "Author".repeat(10),
          content: "Really long message snippet text ".repeat(20),
          totalReactions: 30 - i,
          topEmojis: customEmojis,
          jumpUrl: `https://discord.com/channels/545109131330191371/1579725440476651581/157972544047665158${i}`,
        })),
      },
      wordsAnalysis: {
        topWords: Array.from({ length: 10 }, (_, i) => ({ word: `longword${i}abcdef`, count: 100 - i })),
        topPhrases: Array.from({ length: 10 }, (_, i) => ({ phrase: `recurring phrase number ${i} `.repeat(3), count: 50 - i })),
        curatedHits: Array.from({ length: 5 }, (_, i) => ({
          phrase: `curated running joke number ${i} `.repeat(3),
          totalCount: 100 - i,
          topAuthor: { name: "CuratedAuthor".repeat(5), count: 50 - i },
        })),
        autoCatchphrases: [
          { name: "AutoAuthor".repeat(5), phrase: "auto catchphrase text ".repeat(3), count: 25 },
        ],
      },
      roastResult: {
        topics: Array.from({ length: 5 }, (_, i) => ({
          title: `Big Topic Title Number ${i + 1} With Extra Words`,
          summary: "A detailed one sentence summary of this major server obsession from the year. ".repeat(3),
        })),
        roast: `${"Paragraph one of the roast with plenty of playful commentary. ".repeat(10)}\n\n${"Paragraph two of the roast with even more playful commentary. ".repeat(10)}`,
      },
      isPreview: true,
    });

    const totalChars = embeds.reduce((sum, e) => sum + embedCharCount(e), 0);
    assert.ok(totalChars <= 5800, `expected combined embed chars <= 5800, got ${totalChars}`);

    const reactionsDesc = embeds[1].toJSON().description;
    const completeLinks =
      reactionsDesc.match(/\[Jump to message\]\(https:\/\/discord\.com\/channels\/[^)]+\)/g) || [];
    const openLinks = reactionsDesc.match(/\[Jump to message\]\(/g) || [];
    assert.ok(completeLinks.length >= 1, "expected at least one reaction jump link preserved");
    assert.equal(
      openLinks.length,
      completeLinks.length,
      "expected enforceCombinedEmbedLimit to never truncate a jump link mid-markdown"
    );
  });

  it("uses server display names instead of /people real names in the Most Reacted embed", async () => {
    const dbWrapper = createTestDb();
    try {
      dbWrapper.db
        .prepare("INSERT INTO starboard (message, starMessage, startype) VALUES (?, ?, ?)")
        .run("m1", "star-1", "⭐");

      const client = mockClient({ dbWrapper });
      const cmd = new Wrapped(client);

      const previewIx = mockInteraction({
        subcommand: "preview",
        integers: { year: 2026 },
      });
      previewIx.guild.members.cache.set("u1", { displayName: "Captain Shane" });
      previewIx.guild.channels.cache.set("c1", {
        id: "c1",
        messages: {
          async fetch(id) {
            if (id !== "m1") {
              const err = new Error("Unknown Message");
              err.status = 404;
              throw err;
            }
            return {
              id: "m1",
              content: "why is no one talking in chat tonight",
              url: "https://discord.com/channels/g1/c1/m1",
              createdTimestamp: Date.UTC(2026, 4, 10, 20, 0, 0),
              author: { id: "u1", globalName: "ShaneGlobal", username: "shane_user" },
              reactions: {
                cache: new Map([["😂", { count: 8, emoji: { name: "😂" } }]]),
              },
            };
          },
        },
      });

      await cmd.execute(previewIx);
      const embeds = previewIx.replies[1].embeds;
      const reactionsDesc = embeds[1].toJSON().description;
      assert.match(reactionsDesc, /\*\*Captain Shane\*\*/);
      assert.doesNotMatch(reactionsDesc, /\*\*Shane\*\*/);
    } finally {
      dbWrapper.cleanup();
    }
  });
});
