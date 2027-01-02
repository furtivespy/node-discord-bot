import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Collection,
  ComponentType,
  ContainerBuilder,
  Embed,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  MessageFlagsBitField,
  PermissionsBitField,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import StarBoardAdd from "../events/StarBoardAdd.js";
import StarBoardRemove from "../events/StarBoardRemove.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  walkV2Components,
} from "../modules/DiscordV2.js";
import {
  DEFAULT_STARBOARD_DATA,
  buildStarboardLegacyPayload,
  buildStarboardV2Payload,
  extractStarredMessageContent,
  getStarboardConfig,
} from "../modules/starboard.js";
import StarboardCommand from "../slashcommands/util/starboard.js";

function makeMessage(overrides = {}) {
  return {
    id: "msg-1",
    url: "https://discord.com/channels/guild-1/chan-1/msg-1",
    content: "",
    createdAt: new Date("2026-12-01T12:00:00Z"),
    createdTimestamp: Date.parse("2026-12-01T12:00:00Z"),
    author: {
      username: "alice",
      displayName: "Alice",
      displayAvatarURL: () => "https://cdn.discordapp.com/avatars/1/abc.png",
    },
    member: { displayName: "Alice Display" },
    channel: { id: "chan-1", name: "general", nsfw: false },
    attachments: new Collection(),
    embeds: [],
    components: [],
    stickers: new Collection(),
    messageSnapshots: new Collection(),
    ...overrides,
  };
}

function collectMediaUrls(components) {
  const urls = [];
  walkV2Components(components, (comp) => {
    if (comp.type === ComponentType.MediaGallery && Array.isArray(comp.items)) {
      for (const item of comp.items) {
        if (item?.media?.url) urls.push(item.media.url);
      }
    }
  });
  return urls;
}

function collectLinkButtonUrls(components) {
  const urls = [];
  walkV2Components(components, (comp) => {
    if (comp.type === ComponentType.Button && comp.url) {
      urls.push(comp.url);
    }
  });
  return urls;
}

function makeStarboardHarness({
  starboardConfig = {
    starboardChannel: "starboard",
    starboardChannelId: "star-chan-1",
    starEmoji: "⭐",
    useAllEmoji: true,
    minimumStarCount: 3,
  },
  canSend = true,
  cachedChannel = true,
  existingPosts = new Map(),
  existingDbRows = [],
} = {}) {
  const sent = [];
  const edited = [];
  const deleted = [];
  const loggedErrors = [];
  const dbRows = [...existingDbRows];

  const db = {
    starboardFind(messageId, startype) {
      return dbRows.find((r) => r.message === messageId && r.startype === startype);
    },
    starboardAdd(row) {
      dbRows.push({ ...row });
    },
    starboardDelete(starMessageId) {
      const idx = dbRows.findIndex((r) => r.starMessage === starMessageId);
      if (idx >= 0) dbRows.splice(idx, 1);
    },
  };

  let nextSentId = 100;
  const starChan = {
    id: starboardConfig.starboardChannelId,
    name: starboardConfig.starboardChannel,
    permissionsFor: () => ({
      has: (flag) =>
        flag === PermissionsBitField.Flags.SendMessages ? canSend : true,
    }),
    send: async (payload) => {
      const id = `star-post-${nextSentId++}`;
      sent.push({ id, payload });
      const postObj = {
        id,
        flags: new MessageFlagsBitField(
          payload.flags ? [payload.flags] : []
        ),
        edit: async (editPayload) => {
          edited.push({ id, payload: editPayload });
        },
        delete: async () => {
          deleted.push(id);
        },
      };
      existingPosts.set(id, postObj);
      return postObj;
    },
    messages: {
      fetch: async (id) => {
        const found = existingPosts.get(id);
        if (!found) {
          const err = new Error("Unknown Message");
          err.code = 10008;
          throw err;
        }
        return found;
      },
    },
  };

  const cache = new Collection();
  if (cachedChannel && starChan.id) {
    cache.set(starChan.id, starChan);
  }

  const guild = {
    id: "guild-1",
    channels: {
      cache,
      fetch: async (id) => (id === starChan.id ? starChan : null),
    },
  };

  const client = {
    user: { id: "bot-1" },
    getGameData: () => ({ ...starboardConfig }),
    getDatabase: () => db,
    logger: {
      log: (err, level) => {
        if (level === "error") loggedErrors.push(err);
      },
    },
  };

  return {
    client,
    guild,
    starChan,
    db,
    dbRows,
    sent,
    edited,
    deleted,
    loggedErrors,
    existingPosts,
  };
}

describe("modules/starboard extraction and payload building", () => {
  it("never mutates DEFAULT_STARBOARD_DATA across guilds", () => {
    const clientA = {
      getGameData: () => ({
        starboardChannel: "stars-a",
        starboardChannelId: "111",
        minimumStarCount: 5,
      }),
    };
    const clientB = {
      getGameData: () => ({}),
    };

    const configA = getStarboardConfig(clientA, { id: "a" });
    const configB = getStarboardConfig(clientB, { id: "b" });

    assert.equal(configA.starboardChannel, "stars-a");
    assert.equal(configA.minimumStarCount, 5);
    assert.equal(configB.starboardChannel, undefined);
    assert.equal(configB.minimumStarCount, 3);
    assert.equal(DEFAULT_STARBOARD_DATA.starboardChannel, undefined);
  });

  it("extracts text and images from Components V2 messages including Collapsible, MediaGallery, Thumbnail, and attachment:// URLs", () => {
    const attachments = new Collection([
      [
        "att-1",
        {
          name: "boxart.png",
          url: "https://cdn.discordapp.com/attachments/1/2/boxart.png",
          contentType: "image/png",
        },
      ],
    ]);

    const v2Container = new ContainerBuilder()
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent("### Wingspan (2019)")
          )
          .setThumbnailAccessory(
            new ThumbnailBuilder()
              .setURL("attachment://boxart.png")
              .setDescription("Box art")
          )
      )
      .addMediaGalleryComponents(
        new MediaGalleryBuilder().addItems(
          new MediaGalleryItemBuilder()
            .setURL("https://example.com/gallery-1.jpg")
            .setDescription("Board shot")
            .setSpoiler(true)
        )
      );

    const collapsible = {
      type: ComponentType.Collapsible,
      items: [
        {
          label: "Description",
          description: "Game overview",
          components: [
            {
              type: ComponentType.TextDisplay,
              content: "A competitive bird-collection engine-building game.",
            },
          ],
        },
      ],
    };

    const msg = makeMessage({
      flags: new MessageFlagsBitField([MessageFlags.IsComponentsV2]),
      attachments,
      components: [v2Container, collapsible],
    });

    const extracted = extractStarredMessageContent(msg);
    assert.match(extracted.text, /Wingspan \(2019\)/);
    assert.match(extracted.text, /Description/);
    assert.match(extracted.text, /bird-collection engine-building game/);
    assert.deepEqual(
      extracted.images.map((i) => i.url),
      [
        "https://cdn.discordapp.com/attachments/1/2/boxart.png",
        "https://example.com/gallery-1.jpg",
      ]
    );
    assert.equal(extracted.images[1].spoiler, true);
    assert.equal(extracted.images[1].description, "Board shot");

    const payload = buildStarboardV2Payload({
      message: msg,
      emoji: { name: "⭐", id: null },
      count: 4,
    });

    assert.equal(hasComponentsV2Flag(payload), true);
    assert.equal("content" in payload, false);
    assert.equal("embeds" in payload, false);
    assert.deepEqual(payload.allowedMentions, { parse: [] });

    const text = extractV2Text(payload.components).join("\n");
    assert.match(text, /⭐ × 4/);
    assert.match(text, /Alice Display/);
    assert.match(text, /#general/);
    assert.match(text, /Wingspan \(2019\)/);
    assert.deepEqual(collectMediaUrls(payload.components), [
      "https://cdn.discordapp.com/attachments/1/2/boxart.png",
      "https://example.com/gallery-1.jpg",
    ]);
    assert.deepEqual(collectLinkButtonUrls(payload.components), [msg.url]);
    assert.ok(countV2TextDisplayChars(payload.components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(payload.components) <= MAX_V2_COMPONENTS);
  });

  it("extracts legacy text, multiple image attachments, non-image attachments, embeds, stickers, and forwarded snapshots", () => {
    // 1. Multiple image attachments + non-image video attachment
    const multiAttMsg = makeMessage({
      content: "Look at these photos!",
      attachments: new Collection([
        [
          "1",
          {
            name: "photo1.png",
            url: "https://cdn.discordapp.com/attachments/1/photo1.png",
            contentType: "image/png",
          },
        ],
        [
          "2",
          {
            name: "photo2.webp",
            url: "https://cdn.discordapp.com/attachments/1/photo2.webp",
            contentType: null, // missing contentType, detected via extension
          },
        ],
        [
          "3",
          {
            name: "clip.mp4",
            url: "https://cdn.discordapp.com/attachments/1/clip.mp4",
            contentType: "video/mp4",
          },
        ],
      ]),
    });

    const attResult = extractStarredMessageContent(multiAttMsg);
    assert.match(attResult.text, /Look at these photos!/);
    assert.match(attResult.text, /\[clip\.mp4\]\(https:\/\/cdn\.discordapp\.com\/attachments\/1\/clip\.mp4\)/);
    assert.equal(attResult.images.length, 2);

    // 2. Embed-only message (e.g. bot embed with title, description, fields, image)
    const embedMsg = makeMessage({
      embeds: [
        {
          type: "rich",
          title: "Dune",
          url: "https://en.wikipedia.org/wiki/Dune",
          description: "A science fiction novel by Frank Herbert.",
          fields: [{ name: "Published", value: "1965" }],
          image: { url: "https://example.com/dune.jpg" },
        },
        {
          type: "image",
          url: "https://example.com/second-image.png",
        },
      ],
    });
    const embedResult = extractStarredMessageContent(embedMsg);
    assert.match(embedResult.text, /\*\*\[Dune\]\(https:\/\/en\.wikipedia\.org\/wiki\/Dune\)\*\*/);
    assert.match(embedResult.text, /Frank Herbert/);
    assert.match(embedResult.text, /\*\*Published:\*\* 1965/);
    assert.deepEqual(
      embedResult.images.map((i) => i.url),
      ["https://example.com/dune.jpg", "https://example.com/second-image.png"]
    );

    // 3. Forwarded message snapshot
    const forwardedMsg = makeMessage({
      messageSnapshots: new Collection([
        [
          "snap-1",
          {
            content: "Original forwarded quote",
            attachments: new Collection([
              [
                "f1",
                {
                  name: "meme.jpg",
                  url: "https://cdn.discordapp.com/attachments/9/meme.jpg",
                  contentType: "image/jpeg",
                },
              ],
            ]),
            embeds: [],
            components: [],
          },
        ],
      ]),
    });
    const fwdResult = extractStarredMessageContent(forwardedMsg);
    assert.match(fwdResult.text, /Forwarded/);
    assert.match(fwdResult.text, /Original forwarded quote/);
    assert.deepEqual(
      fwdResult.images.map((i) => i.url),
      ["https://cdn.discordapp.com/attachments/9/meme.jpg"]
    );

    // 4. Sticker-only message
    const stickerMsg = makeMessage({
      stickers: new Collection([
        [
          "st-1",
          {
            name: "party_parrot",
            format: 1, // PNG
            url: "https://cdn.discordapp.com/stickers/123.png",
          },
        ],
      ]),
    });
    const stickerResult = extractStarredMessageContent(stickerMsg);
    assert.deepEqual(
      stickerResult.images.map((i) => i.url),
      ["https://cdn.discordapp.com/stickers/123.png"]
    );
  });

  it("enforces Discord V2 4,000-char text limit, 40-component limit, and 10-image gallery cap", () => {
    const hugeV2 = new ContainerBuilder().addTextDisplayComponents(
      new TextDisplayBuilder().setContent("A".repeat(3900)),
      new TextDisplayBuilder().setContent("B".repeat(3900))
    );
    const attachments = new Collection();
    for (let i = 0; i < 15; i++) {
      attachments.set(`img-${i}`, {
        name: `img-${i}.png`,
        url: `https://example.com/img-${i}.png`,
        contentType: "image/png",
      });
    }

    const msg = makeMessage({
      components: [hugeV2],
      attachments,
    });

    const payload = buildStarboardV2Payload({
      message: msg,
      emoji: { name: "🔥", id: null },
      count: 12,
    });

    assert.equal(hasComponentsV2Flag(payload), true);
    assert.ok(
      countV2TextDisplayChars(payload.components) <= MAX_V2_TEXT_CHARS,
      `expected <= ${MAX_V2_TEXT_CHARS} chars, got ${countV2TextDisplayChars(payload.components)}`
    );
    assert.ok(
      countV2Components(payload.components) <= MAX_V2_COMPONENTS,
      `expected <= ${MAX_V2_COMPONENTS} components, got ${countV2Components(payload.components)}`
    );
    assert.equal(collectMediaUrls(payload.components).length, 10);
  });

  it("preserves NSFW privacy without mutating the original message object", () => {
    const originalEmbeds = [{ description: "secret nsfw text", image: { url: "https://example.com/nsfw.png" } }];
    const originalComponents = [
      new ContainerBuilder().addTextDisplayComponents(
        new TextDisplayBuilder().setContent("secret v2 nsfw text")
      ),
    ];
    const msg = makeMessage({
      content: "nsfw caption",
      channel: { id: "chan-nsfw", name: "spicy", nsfw: true },
      embeds: originalEmbeds,
      components: originalComponents,
      attachments: new Collection([
        [
          "1",
          {
            name: "secret.png",
            url: "https://example.com/secret.png",
            contentType: "image/png",
          },
        ],
      ]),
    });

    const payload = buildStarboardV2Payload({
      message: msg,
      emoji: { name: "⭐", id: null },
      count: 3,
    });

    const renderedText = extractV2Text(payload.components).join("\n");
    assert.match(renderedText, /\[NSFW Post\]/);
    assert.doesNotMatch(renderedText, /nsfw caption/);
    assert.doesNotMatch(renderedText, /secret v2 nsfw text/);
    assert.equal(collectMediaUrls(payload.components).length, 0);

    // Original message must remain untouched
    assert.equal(msg.content, "nsfw caption");
    assert.equal(msg.embeds.length, 1);
    assert.equal(msg.attachments.size, 1);
  });

  it("suppresses mentions and formats animated custom emojis cleanly", () => {
    const msg = makeMessage({
      content: "Hey @everyone and <@12345> check this out!",
    });

    const v2Payload = buildStarboardV2Payload({
      message: msg,
      emoji: { name: "party", id: "999888", animated: true },
      count: 5,
    });
    assert.deepEqual(v2Payload.allowedMentions, { parse: [] });
    assert.match(
      extractV2Text(v2Payload.components).join("\n"),
      /<a:party:999888> × 5/
    );

    const legacyPayload = buildStarboardLegacyPayload({
      message: msg,
      emoji: { name: "party", id: "999888", animated: true },
      count: 5,
    });
    assert.deepEqual(legacyPayload.allowedMentions, { parse: [] });
    assert.equal(legacyPayload.content, "<a:party:999888>x5");
  });
});

describe("StarBoardAdd and StarBoardRemove events", () => {
  it("posts a new V2 starboard message on StarBoardAdd and updates it as V2 on subsequent stars", async () => {
    const harness = makeStarboardHarness();
    const addEvent = new StarBoardAdd(harness.client);

    const starredMsg = makeMessage({
      components: [
        new ContainerBuilder().addTextDisplayComponents(
          new TextDisplayBuilder().setContent("Starred V2 message body")
        ),
      ],
    });

    const reaction = {
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: 3,
      message: {
        id: starredMsg.id,
        guild: harness.guild,
        channel: starredMsg.channel,
        fetch: async () => starredMsg,
      },
    };

    await addEvent.run(reaction);
    assert.equal(harness.loggedErrors.length, 0);
    assert.equal(harness.sent.length, 1);
    assert.equal(hasComponentsV2Flag(harness.sent[0].payload), true);
    assert.equal("content" in harness.sent[0].payload, false);
    assert.equal("embeds" in harness.sent[0].payload, false);
    assert.equal(harness.dbRows.length, 1);
    assert.equal(harness.dbRows[0].message, starredMsg.id);
    assert.equal(harness.dbRows[0].startype, "⭐");

    // Add a 4th star -> edits existing V2 starboard post as V2
    reaction.count = 4;
    await addEvent.run(reaction);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.edited.length, 1);
    assert.equal(hasComponentsV2Flag(harness.edited[0].payload), true);
    assert.match(
      extractV2Text(harness.edited[0].payload.components).join("\n"),
      /⭐ × 4/
    );
  });

  it("updates existing legacy starboard posts in legacy format and deletes them below threshold", async () => {
    const legacyEdited = [];
    const legacyDeleted = [];
    const legacyPost = {
      id: "legacy-star-1",
      flags: new MessageFlagsBitField([]), // NOT Components V2
      edit: async (payload) => legacyEdited.push(payload),
      delete: async () => legacyDeleted.push("legacy-star-1"),
    };

    const harness = makeStarboardHarness({
      existingPosts: new Map([["legacy-star-1", legacyPost]]),
      existingDbRows: [
        { message: "msg-legacy", starMessage: "legacy-star-1", startype: "⭐" },
      ],
    });

    const addEvent = new StarBoardAdd(harness.client);
    const removeEvent = new StarBoardRemove(harness.client);

    const starredMsg = makeMessage({
      id: "msg-legacy",
      content: "Classic legacy message",
    });

    const reaction = {
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: 5,
      message: {
        id: "msg-legacy",
        guild: harness.guild,
        channel: starredMsg.channel,
        fetch: async () => starredMsg,
      },
    };

    // Add star -> edits legacy post without adding IsComponentsV2
    await addEvent.run(reaction);
    assert.equal(legacyEdited.length, 1);
    assert.equal(hasComponentsV2Flag(legacyEdited[0]), false);
    assert.equal(legacyEdited[0].content, "⭐x5");
    assert.equal(legacyEdited[0].embeds.length, 1);
    assert.deepEqual(legacyEdited[0].allowedMentions, { parse: [] });

    // Remove star still above threshold -> edits legacy post
    reaction.count = 3;
    await removeEvent.run(reaction);
    assert.equal(legacyEdited.length, 2);
    assert.equal(legacyEdited[1].content, "⭐x3");
    assert.equal(legacyDeleted.length, 0);

    // Remove star below threshold -> deletes legacy post and removes DB row
    reaction.count = 2;
    await removeEvent.run(reaction);
    assert.equal(legacyDeleted.length, 1);
    assert.equal(harness.dbRows.length, 0);
  });

  it("updates and deletes V2 starboard posts on StarBoardRemove", async () => {
    const v2Edited = [];
    const v2Deleted = [];
    const v2Post = {
      id: "v2-star-1",
      flags: new MessageFlagsBitField([MessageFlags.IsComponentsV2]),
      edit: async (payload) => v2Edited.push(payload),
      delete: async () => v2Deleted.push("v2-star-1"),
    };

    const harness = makeStarboardHarness({
      existingPosts: new Map([["v2-star-1", v2Post]]),
      existingDbRows: [
        { message: "msg-v2", starMessage: "v2-star-1", startype: "⭐" },
      ],
    });
    const removeEvent = new StarBoardRemove(harness.client);
    const starredMsg = makeMessage({
      id: "msg-v2",
      components: [
        new ContainerBuilder().addTextDisplayComponents(
          new TextDisplayBuilder().setContent("V2 message")
        ),
      ],
    });

    const reaction = {
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: 4,
      message: {
        id: "msg-v2",
        guild: harness.guild,
        channel: starredMsg.channel,
        fetch: async () => starredMsg,
      },
    };

    await removeEvent.run(reaction);
    assert.equal(v2Edited.length, 1);
    assert.equal(hasComponentsV2Flag(v2Edited[0]), true);
    assert.match(
      extractV2Text(v2Edited[0].components).join("\n"),
      /⭐ × 4/
    );

    // Below threshold -> deletes post even if original message fetch would fail
    reaction.count = 2;
    reaction.message.fetch = async () => {
      throw new Error("Original message deleted");
    };
    await removeEvent.run(reaction);
    assert.equal(v2Deleted.length, 1);
    assert.equal(harness.dbRows.length, 0);
    assert.equal(harness.loggedErrors.length, 0);
  });

  it("cleans up stale DB rows when a starboard post was manually deleted", async () => {
    const harness = makeStarboardHarness({
      existingPosts: new Map(), // star-missing is gone
      existingDbRows: [
        { message: "msg-1", starMessage: "star-missing", startype: "⭐" },
      ],
    });
    const addEvent = new StarBoardAdd(harness.client);
    const starredMsg = makeMessage({ id: "msg-1", content: "Re-star me" });

    const reaction = {
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: 3,
      message: {
        id: "msg-1",
        guild: harness.guild,
        channel: starredMsg.channel,
        fetch: async () => starredMsg,
      },
    };

    await addEvent.run(reaction);
    assert.equal(harness.loggedErrors.length, 0);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.dbRows.length, 1);
    assert.equal(harness.dbRows[0].starMessage, harness.sent[0].id);
  });

  it("respects ignored reactions, useAllEmoji=false, SendMessages permission, and fetches uncached starboard channel", async () => {
    const harness = makeStarboardHarness({
      starboardConfig: {
        starboardChannel: "starboard",
        starboardChannelId: "star-chan-1",
        starEmoji: "⭐",
        useAllEmoji: false,
        minimumStarCount: 3,
      },
      cachedChannel: false,
    });
    const addEvent = new StarBoardAdd(harness.client);
    const starredMsg = makeMessage({ content: "Hello" });

    // Ignored reaction
    await addEvent.run({
      _emoji: { name: "🅰️", id: null },
      count: 5,
      message: { id: "msg-1", guild: harness.guild, channel: starredMsg.channel, fetch: async () => starredMsg },
    });
    // Non-matching emoji when useAllEmoji is false
    await addEvent.run({
      _emoji: { name: "🔥", id: null },
      count: 5,
      message: { id: "msg-1", guild: harness.guild, channel: starredMsg.channel, fetch: async () => starredMsg },
    });
    assert.equal(harness.sent.length, 0);

    // Matching emoji on uncached channel succeeds via guild.channels.fetch
    await addEvent.run({
      _emoji: { name: "⭐", id: null },
      count: 3,
      message: { id: "msg-1", guild: harness.guild, channel: starredMsg.channel, fetch: async () => starredMsg },
    });
    assert.equal(harness.sent.length, 1);

    // Missing SendMessages permission skips posting
    const noPermHarness = makeStarboardHarness({ canSend: false });
    const noPermAdd = new StarBoardAdd(noPermHarness.client);
    await noPermAdd.run({
      _emoji: { name: "⭐", id: null },
      count: 5,
      message: { id: "msg-1", guild: noPermHarness.guild, channel: starredMsg.channel, fetch: async () => starredMsg },
    });
    assert.equal(noPermHarness.sent.length, 0);
  });

  it("keeps /starboard slash command config viewing and updating unchanged", async () => {
    let saved = null;
    const replies = [];
    const client = {
      user: { id: "bot-1" },
      getGameData: () => ({}),
      setGameData: (_guild, key, val) => {
        saved = { key, val };
      },
      logger: { log: () => {} },
    };

    const cmd = new StarboardCommand(client);
    assert.equal(cmd.help.name, "starboard");
    assert.equal(cmd.conf.permLevel, "Administrator");

    const interaction = {
      guild: { id: "guild-1" },
      options: {
        getChannel: () => ({
          id: "chan-star",
          name: "starboard",
          permissionsFor: () => ({ has: () => true }),
        }),
        getString: () => "🌟",
        getBoolean: () => false,
        getInteger: () => 5,
      },
      reply: async (payload) => replies.push(payload),
    };

    await cmd.execute(interaction);
    assert.equal(saved.key, "STARBOARD");
    assert.deepEqual(saved.val, {
      starboardChannel: "starboard",
      starboardChannelId: "chan-star",
      starEmoji: "🌟",
      useAllEmoji: false,
      minimumStarCount: 5,
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].flags, MessageFlags.Ephemeral);
    assert.match(replies[0].content, /Updated starboard settings/);
  });

  it("serializes concurrent StarBoardAdd calls at threshold so only one starboard post is created", async () => {
    const harness = makeStarboardHarness();
    const addEvent = new StarBoardAdd(harness.client);
    const starredMsg = makeMessage({ id: "msg-race", content: "Concurrent star burst" });

    let releaseFetch;
    const fetchGate = new Promise((resolve) => {
      releaseFetch = resolve;
    });
    let fetchCalls = 0;

    const makeReaction = (count) => ({
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count,
      message: {
        id: starredMsg.id,
        guild: harness.guild,
        channel: starredMsg.channel,
        fetch: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) await fetchGate;
          return starredMsg;
        },
      },
    });

    const p1 = addEvent.run(makeReaction(3));
    const p2 = addEvent.run(makeReaction(4));
    releaseFetch();
    await Promise.all([p1, p2]);

    assert.equal(harness.loggedErrors.length, 0);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.edited.length, 1);
    assert.equal(harness.dbRows.length, 1);
    assert.match(
      extractV2Text(harness.edited[0].payload.components).join("\n"),
      /⭐ × 4/
    );
  });

  it("preserves DB row and logs error if starPost.delete() fails with a non-404 error", async () => {
    const failingPost = {
      id: "v2-star-fail",
      flags: new MessageFlagsBitField([MessageFlags.IsComponentsV2]),
      edit: async () => {},
      delete: async () => {
        const err = new Error("Missing Permissions");
        err.code = 50013;
        throw err;
      },
    };
    const harness = makeStarboardHarness({
      existingPosts: new Map([["v2-star-fail", failingPost]]),
      existingDbRows: [
        { message: "msg-del-fail", starMessage: "v2-star-fail", startype: "⭐" },
      ],
    });
    const removeEvent = new StarBoardRemove(harness.client);

    await removeEvent.run({
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: 2,
      message: {
        id: "msg-del-fail",
        guild: harness.guild,
        channel: { id: "chan-1", name: "general", nsfw: false },
        fetch: async () => makeMessage({ id: "msg-del-fail" }),
      },
    });

    assert.equal(harness.loggedErrors.length, 1);
    assert.equal(harness.dbRows.length, 1);
  });

  it("falls back to snake_case proxy_url when V2 attachment:// URL is not in msg.attachments", () => {
    const msg = makeMessage({
      components: [
        {
          type: ComponentType.Container,
          components: [
            {
              type: ComponentType.Section,
              components: [
                { type: ComponentType.TextDisplay, content: "Received V2 card" },
              ],
              accessory: {
                type: ComponentType.Thumbnail,
                media: {
                  url: "attachment://thumb.png",
                  proxy_url: "https://media.discordapp.net/attachments/1/2/thumb.png",
                },
              },
            },
            {
              type: ComponentType.MediaGallery,
              items: [
                {
                  media: {
                    url: "attachment://gallery.jpg",
                    proxy_url: "https://media.discordapp.net/attachments/1/2/gallery.jpg",
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    const extracted = extractStarredMessageContent(msg);
    assert.deepEqual(
      extracted.images.map((i) => i.url),
      [
        "https://media.discordapp.net/attachments/1/2/thumb.png",
        "https://media.discordapp.net/attachments/1/2/gallery.jpg",
      ]
    );
  });

  it("redacts messages inside threads whose parent channel is NSFW", () => {
    const threadMsg = makeMessage({
      content: "thread secret text",
      channel: {
        id: "thread-1",
        name: "spicy-thread",
        nsfw: false,
        parent: { id: "parent-nsfw", name: "spicy", nsfw: true },
      },
      attachments: new Collection([
        [
          "1",
          {
            name: "secret.png",
            url: "https://example.com/secret.png",
            contentType: "image/png",
          },
        ],
      ]),
    });

    const payload = buildStarboardV2Payload({
      message: threadMsg,
      emoji: { name: "⭐", id: null },
      count: 3,
    });
    const renderedText = extractV2Text(payload.components).join("\n");
    assert.match(renderedText, /\[NSFW Post\]/);
    assert.doesNotMatch(renderedText, /thread secret text/);
    assert.equal(collectMediaUrls(payload.components).length, 0);
  });

  it("ignores partial/unfetched reactions with null count on StarBoardRemove", async () => {
    const deleted = [];
    const post = {
      id: "v2-star-null",
      flags: new MessageFlagsBitField([MessageFlags.IsComponentsV2]),
      edit: async () => {},
      delete: async () => deleted.push("v2-star-null"),
    };
    const harness = makeStarboardHarness({
      existingPosts: new Map([["v2-star-null", post]]),
      existingDbRows: [
        { message: "msg-null", starMessage: "v2-star-null", startype: "⭐" },
      ],
    });
    const removeEvent = new StarBoardRemove(harness.client);

    await removeEvent.run({
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: null,
      message: {
        id: "msg-null",
        guild: harness.guild,
        channel: { id: "chan-1", name: "general", nsfw: false },
        fetch: async () => makeMessage({ id: "msg-null" }),
      },
    });

    assert.equal(deleted.length, 0);
    assert.equal(harness.dbRows.length, 1);
    assert.equal(harness.loggedErrors.length, 0);
  });

  it("extracts rich embed text alongside message content and image-type embed URLs from discord.js Embed instances", async () => {
    const richEmbed = new Embed({
      type: "rich",
      title: "T",
      description: "D",
      fields: [{ name: "Field", value: "Value" }],
    });
    const imageEmbed = new Embed({
      type: "image",
      url: "https://example.com/image-only-url.png",
    });
    const linkEmbed = new Embed({
      type: "link",
      title: "Link Preview Title",
      description: "Should not duplicate when content is present",
    });

    assert.equal(richEmbed.type, undefined);
    assert.equal(richEmbed.data.type, "rich");
    assert.equal(imageEmbed.type, undefined);
    assert.equal(imageEmbed.data.type, "image");

    const starredMsg = makeMessage({
      id: "msg-embed-types",
      content: "hello",
      embeds: [richEmbed, imageEmbed, linkEmbed],
    });

    const extracted = extractStarredMessageContent(starredMsg);
    assert.match(extracted.text, /hello/);
    assert.match(extracted.text, /\*\*T\*\*/);
    assert.match(extracted.text, /\bD\b/);
    assert.match(extracted.text, /\*\*Field:\*\* Value/);
    assert.doesNotMatch(extracted.text, /Link Preview Title/);
    assert.deepEqual(
      extracted.images.map((i) => i.url),
      ["https://example.com/image-only-url.png"]
    );

    const harness = makeStarboardHarness();
    const addEvent = new StarBoardAdd(harness.client);
    await addEvent.run({
      _emoji: { name: "⭐", id: null },
      emoji: { name: "⭐", id: null },
      count: 3,
      message: {
        id: starredMsg.id,
        guild: harness.guild,
        channel: starredMsg.channel,
        fetch: async () => starredMsg,
      },
    });

    assert.equal(harness.loggedErrors.length, 0);
    assert.equal(harness.sent.length, 1);
    const renderedText = extractV2Text(harness.sent[0].payload.components).join("\n");
    assert.match(renderedText, /hello/);
    assert.match(renderedText, /\*\*T\*\*/);
    assert.match(renderedText, /\bD\b/);
    assert.match(renderedText, /\*\*Field:\*\* Value/);
    assert.deepEqual(collectMediaUrls(harness.sent[0].payload.components), [
      "https://example.com/image-only-url.png",
    ]);
  });
});
