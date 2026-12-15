import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChannelType, PermissionsBitField } from "discord.js";
import Chatbot from "../commands/other/ChatBot.js";
import {
  DEFAULT_EXCHANGE_WINDOW_MS,
  createChatExchangeTracker,
  formatThreadName,
} from "../modules/chatExchangeTracker.js";

const BOT_ID = "bot-1";

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makePerms(flags = [
  PermissionsBitField.Flags.SendMessages,
  PermissionsBitField.Flags.CreatePublicThreads,
  PermissionsBitField.Flags.SendMessagesInThreads,
]) {
  return new PermissionsBitField(flags);
}

function makeHarness({
  windowMs = DEFAULT_EXCHANGE_WINDOW_MS,
  startTime = 1_700_000_000_000,
  channelType = ChannelType.GuildText,
  channelIsThread = false,
  perms = makePerms(),
  startThreadImpl = null,
  channelThreadsCreateImpl = null,
  generateImpl = null,
} = {}) {
  let currentTime = startTime;
  let nextMsgId = 1000;
  let nextThreadId = 1;
  const warnings = [];
  const errors = [];
  const createdThreads = [];

  const tracker = createChatExchangeTracker({
    windowMs,
    now: () => currentTime,
  });

  const client = {
    user: { id: BOT_ID },
    chatExchanges: tracker,
    logger: {
      log(msg, type) {
        if (type === "warn") warnings.push(String(msg));
        if (type === "error") errors.push(msg instanceof Error ? msg : new Error(String(msg)));
      },
      warn(msg) {
        warnings.push(String(msg));
      },
      error(msg) {
        errors.push(msg instanceof Error ? msg : new Error(String(msg)));
      },
    },
    getSkipChannels() {
      return [];
    },
    getDatabase() {
      return {
        markovInput() {},
        makeSentence: () => "markov sentence",
      };
    },
    geminiAI: {
      async buildContext(message) {
        const displayNamesById = new Map();
        const name =
          message.member?.displayName ||
          message.author?.globalName ||
          message.author?.username ||
          "user";
        displayNamesById.set(String(message.author.id), name);
        return {
          contents: [{ role: "user", parts: [{ text: message.content }] }],
          snapshot: { displayNamesById },
        };
      },
      async generateContent(contents, snapshot) {
        if (typeof generateImpl === "function") {
          return generateImpl(contents, snapshot);
        }
        return {
          response: `Reply to: ${contents[0].parts[0].text}`,
          imageResponse: null,
        };
      },
    },
  };

  const bot = new Chatbot(client);

  function makeThread(name) {
    const threadId = `thread-${nextThreadId++}`;
    const sent = [];
    const thread = {
      id: threadId,
      name,
      type: ChannelType.PublicThread,
      archived: false,
      locked: false,
      deleted: false,
      isThread: () => true,
      sent,
      async send(payload) {
        const id = String(nextMsgId++);
        sent.push({ id, payload });
        return { id };
      },
    };
    createdThreads.push(thread);
    return thread;
  }

  function makeChannel(id = "chan-1", overrides = {}) {
    const sent = [];
    const channel = {
      id,
      nsfw: false,
      type: channelIsThread ? ChannelType.PublicThread : channelType,
      isThread: () => channelIsThread,
      isDMBased: () => false,
      permissionsFor: () => perms,
      sent,
      threads: {
        create:
          channelThreadsCreateImpl ||
          (async ({ name }) => makeThread(name)),
      },
      async send(payload) {
        const idVal = String(nextMsgId++);
        sent.push({ id: idVal, payload });
        return { id: idVal };
      },
      ...overrides,
    };
    return channel;
  }

  const guild = {
    id: "guild-1",
    members: { me: { id: BOT_ID } },
  };

  function makeMessage({
    authorId = "user-1",
    displayName = "Alice",
    content = "<@bot-1> hi",
    mentionsBot = true,
    referenceMessageId = null,
    repliedUserId = null,
    channel,
    randRspPct = "0",
    settingsOverrides = {},
    startThread,
  }) {
    const msgId = String(nextMsgId++);
    const msg = {
      id: msgId,
      content,
      system: false,
      guild,
      channel,
      author: {
        id: authorId,
        username: displayName,
        globalName: displayName,
      },
      member: {
        displayName,
      },
      settings: {
        prefix: "!",
        randRspPct,
        markovLevel: "2",
        ...settingsOverrides,
      },
      reference: referenceMessageId ? { messageId: String(referenceMessageId) } : null,
      mentions: {
        users: {
          has: (id) => mentionsBot && String(id) === BOT_ID,
        },
        repliedUser: repliedUserId ? { id: String(repliedUserId) } : null,
      },
    };
    if (startThread !== undefined) {
      if (startThread !== null) msg.startThread = startThread;
    } else if (startThreadImpl) {
      msg.startThread = startThreadImpl;
    } else if (!channel.isThread?.()) {
      msg.startThread = async ({ name }) => makeThread(name);
    }
    return msg;
  }

  return {
    bot,
    client,
    tracker,
    guild,
    warnings,
    errors,
    createdThreads,
    makeChannel,
    makeMessage,
    makeThread,
    advanceTime(ms) {
      currentTime += ms;
    },
  };
}

describe("formatThreadName", () => {
  it("formats a normal display name", () => {
    assert.equal(formatThreadName("Alice"), "Bender chat with Alice");
  });

  it("strips mentions and markdown characters", () => {
    assert.equal(
      formatThreadName("**<@12345> _@everyone_ `Will` #cool | > ~hi~**"),
      "Bender chat with Will cool hi"
    );
  });

  it("trims to Discord's 100-character limit", () => {
    const longName = "A".repeat(120);
    const name = formatThreadName(longName);
    assert.equal(name.length, 100);
    assert.ok(name.startsWith("Bender chat with A"));
  });

  it("falls back to 'user' when nothing remains after stripping", () => {
    assert.equal(formatThreadName("<@12345> ***"), "Bender chat with user");
    assert.equal(formatThreadName(""), "Bender chat with user");
  });
});

describe("chatExchangeTracker + Chatbot", () => {
  it("posts replies 1 and 2 in channel, creates a public thread on reply 3, and continues in that thread", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    // Reply 1: in channel
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> first" }), [], 0);
    assert.equal(h.errors.length, 0);
    assert.equal(h.createdThreads.length, 0);
    assert.equal(channel.sent.length, 1);
    assert.match(channel.sent[0].payload.content, /first/);

    // Reply 2: in channel
    h.advanceTime(30_000);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> second" }), [], 0);
    assert.equal(h.createdThreads.length, 0);
    assert.equal(channel.sent.length, 2);
    assert.match(channel.sent[1].payload.content, /second/);

    // Reply 3: creates public thread and posts reply 3 there + pointer in channel
    h.advanceTime(30_000);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> third", displayName: "Alice" }), [], 0);
    assert.equal(h.createdThreads.length, 1);
    const thread = h.createdThreads[0];
    assert.equal(thread.name, "Bender chat with Alice");
    assert.equal(thread.sent.length, 1);
    assert.match(thread.sent[0].payload.content, /third/);
    assert.equal(channel.sent.length, 3);
    assert.equal(channel.sent[2].payload.content, `Continuing in <#${thread.id}>`);

    // Reply 4: user follows up in the thread WITHOUT a mention
    h.advanceTime(30_000);
    await h.bot.run(
      h.makeMessage({ channel: thread, content: "fourth in thread", mentionsBot: false }),
      [],
      0
    );
    assert.equal(h.createdThreads.length, 1);
    assert.equal(thread.sent.length, 2);
    assert.match(thread.sent[1].payload.content, /fourth in thread/);

    // Reply 5: user mentions Bender in parent channel within window -> still routes to same thread
    h.advanceTime(30_000);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> fifth from parent" }), [], 0);
    assert.equal(h.createdThreads.length, 1);
    assert.equal(thread.sent.length, 3);
    assert.match(thread.sent[2].payload.content, /fifth from parent/);
    assert.equal(h.errors.length, 0);
  });

  it("continues an exchange when the user replies to Bender's message without @mentioning him", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> turn 1" }), [], 0);
    const botReply1Id = channel.sent[0].id;

    // Reply to Bender's message without mentioning Bender
    await h.bot.run(
      h.makeMessage({
        channel,
        content: "turn 2 via reply",
        mentionsBot: false,
        referenceMessageId: botReply1Id,
      }),
      [],
      0
    );
    assert.equal(channel.sent.length, 2);
    assert.match(channel.sent[1].payload.content, /turn 2 via reply/);
    const botReply2Id = channel.sent[1].id;

    // 3rd turn via reply -> creates thread
    await h.bot.run(
      h.makeMessage({
        channel,
        content: "turn 3 via reply",
        mentionsBot: false,
        referenceMessageId: botReply2Id,
      }),
      [],
      0
    );
    assert.equal(h.createdThreads.length, 1);
    assert.equal(h.createdThreads[0].sent.length, 1);
    assert.match(h.createdThreads[0].sent[0].payload.content, /turn 3 via reply/);
  });

  it("resets the count after the time window lapses and stops unmentioned replies in expired thread", async () => {
    const h = makeHarness({ windowMs: 10 * 60 * 1000 });
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    assert.equal(h.createdThreads.length, 0);

    // Advance past 10-minute window
    h.advanceTime(10 * 60 * 1000 + 1);

    // Next mention should be reply 1 of a fresh exchange, NOT reply 3
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> fresh 1" }), [], 0);
    assert.equal(h.createdThreads.length, 0);
    assert.equal(channel.sent.length, 3);

    // Two more within window -> reply 3 creates thread
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> fresh 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> fresh 3" }), [], 0);
    assert.equal(h.createdThreads.length, 1);
    const thread = h.createdThreads[0];

    // Expire the thread window: unmentioned message in thread should not trigger reply
    h.advanceTime(10 * 60 * 1000 + 1);
    await h.bot.run(
      h.makeMessage({ channel: thread, content: "after expiry", mentionsBot: false }),
      [],
      0
    );
    assert.equal(thread.sent.length, 1);
  });

  it("starts a fresh exchange and can open a new thread after the previous thread is archived or deleted", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    assert.equal(h.createdThreads.length, 1);

    // Archive the thread
    h.createdThreads[0].archived = true;
    h.tracker.endByThreadId(h.createdThreads[0].id);

    // New exchange in channel: 1, 2 in channel, 3 opens a new thread
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> new 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> new 2" }), [], 0);
    assert.equal(h.createdThreads.length, 1);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> new 3" }), [], 0);
    assert.equal(h.createdThreads.length, 2);
  });

  it("tracks exchanges separately per user and ignores intervening messages from other users", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    // Alice reply 1 & 2
    await h.bot.run(h.makeMessage({ channel, authorId: "u-alice", displayName: "Alice", content: "<@bot-1> a1" }), [], 0);
    // Bob casual message (no mention) in between
    await h.bot.run(h.makeMessage({ channel, authorId: "u-bob", displayName: "Bob", content: "hey everyone", mentionsBot: false }), [], 0);
    // Bob reply 1
    await h.bot.run(h.makeMessage({ channel, authorId: "u-bob", displayName: "Bob", content: "<@bot-1> b1" }), [], 0);
    // Alice reply 2
    await h.bot.run(h.makeMessage({ channel, authorId: "u-alice", displayName: "Alice", content: "<@bot-1> a2" }), [], 0);
    // Bob reply 2
    await h.bot.run(h.makeMessage({ channel, authorId: "u-bob", displayName: "Bob", content: "<@bot-1> b2" }), [], 0);
    assert.equal(h.createdThreads.length, 0);

    // Alice reply 3 -> Alice's thread
    await h.bot.run(h.makeMessage({ channel, authorId: "u-alice", displayName: "Alice", content: "<@bot-1> a3" }), [], 0);
    assert.equal(h.createdThreads.length, 1);
    assert.equal(h.createdThreads[0].name, "Bender chat with Alice");

    // Bob reply 3 -> Bob's own separate thread
    await h.bot.run(h.makeMessage({ channel, authorId: "u-bob", displayName: "Bob", content: "<@bot-1> b3" }), [], 0);
    assert.equal(h.createdThreads.length, 2);
    assert.equal(h.createdThreads[1].name, "Bender chat with Bob");
  });

  it("does not start or advance an exchange on unprompted Markov replies", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    // 3 unprompted Markov replies (randRspPct = 100, mentionsBot = false)
    for (let i = 0; i < 3; i++) {
      await h.bot.run(
        h.makeMessage({ channel, content: `chatter ${i}`, mentionsBot: false, randRspPct: "100" }),
        [],
        0
      );
    }
    assert.equal(channel.sent.length, 3);
    assert.equal(h.createdThreads.length, 0);
    assert.equal(h.tracker.getExchange("guild-1", "chan-1", "user-1"), null);

    // First real mention is still reply 1, not reply 4
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> real 1" }), [], 0);
    assert.equal(h.createdThreads.length, 0);
    assert.equal(h.tracker.getExchange("guild-1", "chan-1", "user-1").replyCount, 1);
  });

  it("never creates a nested thread when already in a thread", async () => {
    const h = makeHarness({ channelIsThread: true });
    const existingThread = h.makeChannel("existing-thread");
    let startThreadCalled = false;
    const failStartThread = async () => {
      startThreadCalled = true;
      throw new Error("should never be called");
    };

    for (let i = 1; i <= 4; i++) {
      await h.bot.run(
        h.makeMessage({
          channel: existingThread,
          content: `<@bot-1> thread msg ${i}`,
          startThread: failStartThread,
        }),
        [],
        0
      );
    }

    assert.equal(startThreadCalled, false);
    assert.equal(h.createdThreads.length, 0);
    assert.equal(existingThread.sent.length, 4);
    assert.equal(h.errors.length, 0);
  });

  it("falls back to channel reply and logs a warning when missing thread permissions", async () => {
    const h = makeHarness({
      perms: makePerms([PermissionsBitField.Flags.SendMessages]),
    });
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 4" }), [], 0);

    assert.equal(h.createdThreads.length, 0);
    assert.equal(channel.sent.length, 4);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0], /missing CreatePublicThreads or SendMessagesInThreads/i);
    assert.equal(h.errors.length, 0);
  });

  it("falls back to channel.threads.create if message.startThread fails, and to channel reply if both fail", async () => {
    // Case 1: startThread throws, threads.create succeeds
    const h1 = makeHarness({
      startThreadImpl: async () => {
        throw new Error("starter thread failed");
      },
    });
    const chan1 = h1.makeChannel("chan-1");
    await h1.bot.run(h1.makeMessage({ channel: chan1, content: "<@bot-1> 1" }), [], 0);
    await h1.bot.run(h1.makeMessage({ channel: chan1, content: "<@bot-1> 2" }), [], 0);
    await h1.bot.run(h1.makeMessage({ channel: chan1, content: "<@bot-1> 3" }), [], 0);
    assert.equal(h1.createdThreads.length, 1);
    assert.equal(h1.createdThreads[0].sent.length, 1);

    // Case 2: both startThread and threads.create fail -> channel fallback + warning
    const h2 = makeHarness({
      startThreadImpl: async () => {
        throw new Error("startThread boom");
      },
      channelThreadsCreateImpl: async () => {
        throw new Error("threads.create boom");
      },
    });
    const chan2 = h2.makeChannel("chan-2");
    await h2.bot.run(h2.makeMessage({ channel: chan2, content: "<@bot-1> 1" }), [], 0);
    await h2.bot.run(h2.makeMessage({ channel: chan2, content: "<@bot-1> 2" }), [], 0);
    await h2.bot.run(h2.makeMessage({ channel: chan2, content: "<@bot-1> 3" }), [], 0);
    assert.equal(h2.createdThreads.length, 0);
    assert.equal(chan2.sent.length, 3);
    assert.equal(h2.warnings.length, 1);
    assert.equal(h2.errors.length, 0);
  });

  it("falls back to normal reply in unsupported channel types (announcement / forum)", async () => {
    const h = makeHarness({ channelType: ChannelType.GuildAnnouncement });
    const channel = h.makeChannel("news-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);

    assert.equal(h.createdThreads.length, 0);
    assert.equal(channel.sent.length, 3);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0], /unsupported channel type/i);
  });

  it("counts split replies and images as one reply and delivers all parts to the same place", async () => {
    const fakeImage = { name: "pic.png" };
    const h = makeHarness({
      generateImpl: async (contents) => ({
        response: `Part A for ${contents[0].parts[0].text}||SEPARATE||Part B`,
        imageResponse: fakeImage,
      }),
    });
    const channel = h.makeChannel("chan-1");

    // Reply 1: 2 text parts + 1 image -> all in channel, counts as 1 reply
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> m1" }), [], 0);
    assert.equal(channel.sent.length, 3);
    assert.deepEqual(channel.sent[2].payload, { files: [fakeImage] });
    assert.equal(h.createdThreads.length, 0);

    // Reply 2: still in channel, counts as 2nd reply
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> m2" }), [], 0);
    assert.equal(channel.sent.length, 6);
    assert.equal(h.createdThreads.length, 0);

    // Reply 3: thread created, both text parts + image go into the thread
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> m3" }), [], 0);
    assert.equal(h.createdThreads.length, 1);
    const thread = h.createdThreads[0];
    assert.equal(thread.sent.length, 3);
    assert.match(thread.sent[0].payload.content, /Part A/);
    assert.equal(thread.sent[1].payload.content, "Part B");
    assert.deepEqual(thread.sent[2].payload, { files: [fakeImage] });
  });

  it("does not create two threads when replies 3 and 4 arrive concurrently", async () => {
    const threadGate = deferred();
    let startThreadCalls = 0;
    const h = makeHarness({
      startThreadImpl: async ({ name }) => {
        startThreadCalls += 1;
        await threadGate.promise;
        return h.makeThread(name);
      },
    });
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);

    // Fire 3rd and 4th concurrently
    const p3 = h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    const p4 = h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 4" }), [], 0);

    // Let both reach thread creation, then release
    await new Promise((r) => setImmediate(r));
    threadGate.resolve();
    await Promise.all([p3, p4]);

    assert.equal(startThreadCalls, 1);
    assert.equal(h.createdThreads.length, 1);
    assert.equal(h.createdThreads[0].sent.length, 2);
  });

  it("falls back to channel reply if sending to an existing thread throws an archived/deleted error", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    const thread = h.createdThreads[0];

    // Simulate Discord rejecting send with 50083 (Thread is archived)
    thread.send = async () => {
      const err = new Error("Thread is archived");
      err.code = 50083;
      throw err;
    };

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 4" }), [], 0);
    assert.equal(h.warnings.length, 1);
    assert.equal(h.errors.length, 0);
    // Reply 4 was delivered to fallback channel instead of being dropped
    assert.match(channel.sent[channel.sent.length - 1].payload.content, /4/);
  });

  it("continues the exchange when the user replies to the 'Continuing in <#thread>' pointer without mentioning Bender", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    const thread = h.createdThreads[0];
    const pointerEntry = channel.sent[channel.sent.length - 1];
    assert.equal(pointerEntry.payload.content, `Continuing in <#${thread.id}>`);

    // User replies to the pointer message without mentioning Bender
    await h.bot.run(
      h.makeMessage({
        channel,
        content: "follow up on pointer",
        mentionsBot: false,
        referenceMessageId: pointerEntry.id,
      }),
      [],
      0
    );

    assert.equal(thread.sent.length, 2);
    assert.match(thread.sent[1].payload.content, /follow up on pointer/);
    assert.equal(h.errors.length, 0);
  });

  it("keeps the thread active after a transient send error (429/network) instead of marking it permanently failed", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    const thread = h.createdThreads[0];

    const origSend = thread.send.bind(thread);
    let failOnce = true;
    thread.send = async (payload) => {
      if (failOnce) {
        failOnce = false;
        const err = new Error("Rate limited");
        err.status = 429;
        throw err;
      }
      return origSend(payload);
    };

    // Reply 4 hits transient 429 -> delivered to fallback channel, warning logged
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 4" }), [], 0);
    assert.equal(h.warnings.length, 1);
    assert.equal(h.errors.length, 0);
    assert.match(channel.sent[channel.sent.length - 1].payload.content, /4/);

    // Reply 5 still goes to the same thread because the error was transient
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 5" }), [], 0);
    assert.equal(thread.sent.length, 2);
    assert.match(thread.sent[1].payload.content, /5/);
  });

  it("does not split a reply across thread and parent on a mid-split transient error", async () => {
    const h = makeHarness({
      generateImpl: async (contents) => ({
        response: `Chunk 1 for ${contents[0].parts[0].text}||SEPARATE||Chunk 2`,
        imageResponse: null,
      }),
    });
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    const thread = h.createdThreads[0];
    const channelCountBefore = channel.sent.length;

    const origSend = thread.send.bind(thread);
    let sends = 0;
    thread.send = async (payload) => {
      sends += 1;
      if (sends === 2) {
        const err = new Error("Transient 503");
        err.status = 503;
        throw err;
      }
      return origSend(payload);
    };

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 4" }), [], 0);
    // Chunk 2 must NOT spill into the parent channel on a transient error
    assert.equal(channel.sent.length, channelCountBefore);
    assert.equal(h.errors.length, 1);
    // And the thread remains attached for later replies
    assert.equal(h.tracker.getExchange("guild-1", "chan-1", "user-1").thread, thread);
  });

  it("delivers to the parent channel when sending fails for a message already inside the exchange thread", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 1" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 2" }), [], 0);
    await h.bot.run(h.makeMessage({ channel, content: "<@bot-1> 3" }), [], 0);
    const thread = h.createdThreads[0];

    // Simulate thread becoming archived right as the user posts inside it
    thread.send = async () => {
      const err = new Error("Thread is archived");
      err.code = 50083;
      throw err;
    };

    await h.bot.run(
      h.makeMessage({
        channel: thread,
        content: "message inside archived thread",
        mentionsBot: false,
      }),
      [],
      0
    );

    assert.equal(h.warnings.length, 1);
    assert.equal(h.errors.length, 0);
    assert.match(channel.sent[channel.sent.length - 1].payload.content, /message inside archived thread/);
  });

  it("does not start an exchange or create a thread when ai_chat_enabled is false", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    for (const n of ["1", "2", "3"]) {
      await h.bot.run(
        h.makeMessage({
          channel,
          content: `<@bot-1> ${n}`,
          settingsOverrides: { ai_chat_enabled: false },
        }),
        [],
        0
      );
    }

    assert.equal(h.createdThreads.length, 0);
    assert.equal(h.tracker.getExchange("guild-1", "chan-1", "user-1"), null);
    assert.equal(channel.sent.length, 3);
    assert.deepEqual(
      channel.sent.map((entry) => entry.payload),
      ["markov sentence", "markov sentence", "markov sentence"]
    );
    assert.equal(h.errors.length, 0);
  });

  it("does not start or advance an exchange on unprompted AI replies when ai_unprompted_style is ai", async () => {
    const h = makeHarness();
    const channel = h.makeChannel("chan-1");

    for (const n of ["1", "2", "3"]) {
      await h.bot.run(
        h.makeMessage({
          channel,
          content: `ambient message ${n}`,
          mentionsBot: false,
          randRspPct: "100",
          settingsOverrides: { ai_unprompted_style: "ai" },
        }),
        [],
        0
      );
    }

    assert.equal(h.createdThreads.length, 0);
    assert.equal(h.tracker.getExchange("guild-1", "chan-1", "user-1"), null);
    assert.equal(channel.sent.length, 3);
    assert.match(channel.sent[2].payload.content, /ambient message 3/);
    assert.equal(h.errors.length, 0);
  });
});
