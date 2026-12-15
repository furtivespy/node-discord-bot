import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PermissionsBitField } from "discord.js";
import Chatbot from "../commands/other/ChatBot.js";
import Config from "../slashcommands/util/config.js";
import SetPersonality from "../slashcommands/util/setpersonality.js";
import { createGeminiAI } from "../modules/geminiai.js";
import {
  CHAT_PERSONALITY_SETTING_KEYS,
  TONE_PRESETS,
  resolveUnpromptedStyle,
  resolveTonePreset,
  getTonePresetPrompt,
  isAiChatEnabled,
  shouldUseAiReply,
  resetChatPersonalitySettings,
} from "../modules/chatPersonalityConfig.js";
import {
  buildGuildSnapshot,
  formatOverviewText,
  formatOverviewJson,
} from "../modules/guildConfigOverview.js";
import { assertEphemeral } from "./assertEphemeral.js";

const BOT_ID = "bot-1";

function createInMemorySettingsStore(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, { ...v }]));
  return {
    has(key) {
      return store.has(key);
    },
    get(key) {
      return store.get(key);
    },
    set(key, value, path) {
      if (path !== undefined) {
        const obj = store.get(key) || {};
        obj[path] = value;
        store.set(key, obj);
      } else {
        store.set(key, value);
      }
    },
    delete(key, path) {
      if (!store.has(key)) return;
      if (path !== undefined) {
        const obj = store.get(key);
        if (obj && typeof obj === "object") {
          delete obj[path];
        }
      } else {
        store.delete(key);
      }
    },
    snapshot() {
      return Object.fromEntries([...store.entries()].map(([k, v]) => [k, { ...v }]));
    },
  };
}

function makeChatHarness({
  settings = { prefix: "!", randRspPct: 100, markovLevel: "4", ai_selected_personality: "bender" },
  skipChannels = [],
  nsfw = false,
  isMention = false,
  markovSentence = "bite my shiny metal markov",
  aiReply = "AI response text",
} = {}) {
  const sent = [];
  const markovInputs = [];
  const aiCalls = [];

  const client = {
    user: { id: BOT_ID },
    logger: {
      log() {},
      warn() {},
      error(err) {
        throw err instanceof Error ? err : new Error(String(err));
      },
    },
    getSkipChannels: () => skipChannels,
    getDatabase: () => ({
      markovInput(text) {
        markovInputs.push(text);
      },
      makeSentence(level) {
        return `${markovSentence} (lvl ${level})`;
      },
    }),
    geminiAI: {
      async buildContext(message, words) {
        aiCalls.push({ stage: "buildContext", words, settings: message.settings });
        return {
          contents: [{ role: "user", parts: [{ text: message.content }] }],
          snapshot: { displayNamesById: new Map() },
        };
      },
      async generateContent(contents, snapshot) {
        aiCalls.push({ stage: "generateContent", contents, snapshot });
        return { response: aiReply, imageResponse: null };
      },
    },
  };

  const message = {
    content: isMention ? `<@${BOT_ID}> hello there` : "hello everyone",
    system: false,
    guild: { id: "guild-1", name: "Test Guild" },
    channel: {
      id: "chan-1",
      nsfw,
      async send(payload) {
        sent.push(payload);
      },
    },
    settings,
    mentions: {
      users: {
        has: (id) => isMention && id === BOT_ID,
      },
    },
  };

  const chatbot = new Chatbot(client);
  return { chatbot, client, message, sent, markovInputs, aiCalls };
}

function makeAi() {
  return createGeminiAI({
    config: { geminiKey: "test-key" },
    logger: { log() {}, warn() {}, error() {} },
    user: { id: BOT_ID },
    getDatabase() {
      return {
        hasFileSearchReady: () => false,
        getFileSearchStore: () => null,
        listPeople: () => [],
        getPeopleMap: () => new Map(),
      };
    },
  });
}

function makeConfigClient(initialGuildSettings = {}) {
  const defaults = { prefix: "!", randRspPct: 2, markovLevel: "4", ai_selected_personality: "bender" };
  const settingsStore = createInMemorySettingsStore({
    default: defaults,
    "guild-1": initialGuildSettings,
  });

  return {
    config: { botOwnerId: "owner-1", defaultSettings: defaults },
    settings: settingsStore,
    getSettings(guild) {
      return {
        ...settingsStore.get("default"),
        ...(settingsStore.get(guild.id) || {}),
      };
    },
    getExclusions: () => [],
    getSkipChannels: () => [],
    getGameData: () => ({}),
    getDatabase: () => ({
      hasFileSearchReady: () => false,
      getTranscriptSummary: () => ({ uploaded: 0 }),
      getBackfillWorker: () => ({ status: "paused" }),
      listPeople: () => [],
    }),
    logger: { log() {}, warn() {}, error() {} },
  };
}

function makeConfigInteraction({ subcommand, strings = {}, booleans = {}, guildId = "guild-1", userId = "admin-1" }) {
  const replies = [];
  const interaction = {
    guild: { id: guildId, name: "Test Guild" },
    channel: { id: "chan-1" },
    user: { id: userId },
    options: {
      getSubcommand: () => subcommand,
      getString: (name) => (Object.prototype.hasOwnProperty.call(strings, name) ? strings[name] : null),
      getBoolean: (name) => (Object.prototype.hasOwnProperty.call(booleans, name) ? booleans[name] : null),
      getInteger: () => null,
    },
    async reply(payload) {
      replies.push(payload);
    },
  };
  return { interaction, replies };
}

describe("chatPersonalityConfig resolution helpers", () => {
  it("defaults to markov unprompted, unset tone preset, and AI chat enabled", () => {
    assert.equal(resolveUnpromptedStyle({}), "markov");
    assert.equal(resolveUnpromptedStyle(undefined), "markov");
    assert.equal(resolveTonePreset({}), null);
    assert.equal(getTonePresetPrompt({}), "");
    assert.equal(isAiChatEnabled({}), true);
    assert.equal(isAiChatEnabled(undefined), true);
  });

  it("validates unknown values safely back to defaults", () => {
    assert.equal(resolveUnpromptedStyle({ ai_unprompted_style: "bogus" }), "markov");
    assert.equal(resolveTonePreset({ ai_tone_preset: "bogus" }), null);
    assert.equal(getTonePresetPrompt({ ai_tone_preset: "bogus" }), "");
  });

  it("decides AI vs Markov replies across defaults, styles, mix, and AI-off", () => {
    // Defaults: mention -> AI, unprompted -> Markov
    assert.equal(shouldUseAiReply({ isMention: true, settings: {} }), true);
    assert.equal(shouldUseAiReply({ isMention: false, settings: {} }), false);

    // Unprompted style: markov / ai / mix
    assert.equal(
      shouldUseAiReply({ isMention: false, settings: { ai_unprompted_style: "markov" } }),
      false
    );
    assert.equal(
      shouldUseAiReply({ isMention: false, settings: { ai_unprompted_style: "ai" } }),
      true
    );
    assert.equal(
      shouldUseAiReply({
        isMention: false,
        settings: { ai_unprompted_style: "mix" },
        random: () => 0.1,
      }),
      true
    );
    assert.equal(
      shouldUseAiReply({
        isMention: false,
        settings: { ai_unprompted_style: "mix" },
        random: () => 0.9,
      }),
      false
    );

    // AI chat off: mentions AND unprompted replies use Markov
    assert.equal(
      shouldUseAiReply({ isMention: true, settings: { ai_chat_enabled: false } }),
      false
    );
    assert.equal(
      shouldUseAiReply({
        isMention: false,
        settings: { ai_chat_enabled: false, ai_unprompted_style: "ai" },
      }),
      false
    );
    assert.equal(
      shouldUseAiReply({
        isMention: false,
        settings: { ai_chat_enabled: false, ai_unprompted_style: "mix" },
        random: () => 0.1,
      }),
      false
    );
  });
});

describe("ChatBot runtime behavior with FUR-357 knobs", () => {
  it("keeps default behavior identical: unprompted -> Markov, mention -> AI with non-sequitur", async () => {
    const unprompted = makeChatHarness({ isMention: false });
    await unprompted.chatbot.run(unprompted.message);
    assert.deepEqual(unprompted.markovInputs, ["hello everyone"]);
    assert.equal(unprompted.aiCalls.length, 0);
    assert.deepEqual(unprompted.sent, ["bite my shiny metal markov (lvl 4)"]);

    const mention = makeChatHarness({ isMention: true });
    await mention.chatbot.run(mention.message);
    assert.equal(mention.aiCalls.length, 2);
    assert.equal(mention.aiCalls[0].words, "bite my shiny metal markov (lvl 4)");
    assert.equal(mention.sent.length, 1);
    assert.equal(mention.sent[0].content, "AI response text");
  });

  it("preserves Markov skip channels, NSFW skipping, and randRspPct gating", async () => {
    const nsfwRun = makeChatHarness({
      nsfw: true,
      settings: { prefix: "!", randRspPct: 0, markovLevel: "4" },
    });
    await nsfwRun.chatbot.run(nsfwRun.message);
    assert.equal(nsfwRun.markovInputs.length, 0);
    assert.equal(nsfwRun.sent.length, 0);

    const skipRun = makeChatHarness({
      skipChannels: ["chan-1"],
      settings: { prefix: "!", randRspPct: 0, markovLevel: "4" },
    });
    await skipRun.chatbot.run(skipRun.message);
    assert.equal(skipRun.markovInputs.length, 0);
    assert.equal(skipRun.sent.length, 0);

    // randRspPct: 0 never fires unprompted even when ai_unprompted_style is "ai"
    const zeroPct = makeChatHarness({
      isMention: false,
      settings: { prefix: "!", randRspPct: 0, markovLevel: "4", ai_unprompted_style: "ai" },
    });
    await zeroPct.chatbot.run(zeroPct.message);
    assert.equal(zeroPct.aiCalls.length, 0);
    assert.equal(zeroPct.sent.length, 0);
  });

  it("sends AI reply for unprompted trigger when unprompted style is ai", async () => {
    const harness = makeChatHarness({
      isMention: false,
      settings: { prefix: "!", randRspPct: 100, markovLevel: "4", ai_unprompted_style: "ai" },
    });
    await harness.chatbot.run(harness.message);
    assert.equal(harness.aiCalls.length, 2);
    assert.equal(harness.aiCalls[0].words, "bite my shiny metal markov (lvl 4)");
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].content, "AI response text");
  });

  it("sends a Markov reply (not silence) on @mention when AI chat is turned off", async () => {
    const harness = makeChatHarness({
      isMention: true,
      settings: { prefix: "!", randRspPct: 0, markovLevel: "4", ai_chat_enabled: false },
    });
    await harness.chatbot.run(harness.message);
    assert.equal(harness.aiCalls.length, 0);
    assert.deepEqual(harness.sent, ["bite my shiny metal markov (lvl 4)"]);
  });

  it("uses Markov for unprompted replies when AI chat is off even if unprompted style is ai", async () => {
    const harness = makeChatHarness({
      isMention: false,
      settings: {
        prefix: "!",
        randRspPct: 100,
        markovLevel: "4",
        ai_unprompted_style: "ai",
        ai_chat_enabled: false,
      },
    });
    await harness.chatbot.run(harness.message);
    assert.equal(harness.aiCalls.length, 0);
    assert.deepEqual(harness.sent, ["bite my shiny metal markov (lvl 4)"]);
  });
});

describe("Gemini system prompt tone preset injection", () => {
  it("produces byte-for-byte identical instructions when tone preset is unset", () => {
    const ai = makeAi();
    const baseMsg = {
      settings: { ai_selected_personality: "bender" },
      guild: { id: "g1", name: "Test Guild", members: { cache: new Map() } },
    };
    const withoutKey = ai.getSystemInstructions(ai.snapshotReply(baseMsg));
    const withNull = ai.getSystemInstructions(
      ai.snapshotReply({ ...baseMsg, settings: { ...baseMsg.settings, ai_tone_preset: null } })
    );
    assert.equal(withNull, withoutKey);
    assert.doesNotMatch(withoutKey, /Tone preset/);
  });

  it("injects each tone preset line immediately after personality and before identity", () => {
    const ai = makeAi();
    for (const [key, preset] of Object.entries(TONE_PRESETS)) {
      const snapshot = ai.snapshotReply({
        settings: { ai_selected_personality: "detective", ai_tone_preset: key },
        guild: { id: "g1", name: "Test Guild", members: { cache: new Map() } },
      });
      assert.equal(snapshot.settings.ai_tone_preset, key);
      const instructions = ai.getSystemInstructions(snapshot);
      const personalityAt = instructions.indexOf("hardboiled detective");
      const toneAt = instructions.indexOf(preset.prompt);
      const identityAt = instructions.indexOf("You go by many names");
      assert.ok(personalityAt >= 0, "personality text should be present");
      assert.ok(toneAt > personalityAt, `${key} tone line should appear after personality`);
      assert.ok(identityAt > toneAt, `${key} tone line should appear before identity`);
    }
  });
});

describe("/config opt-in chat knobs, persistence, reset, and overview", () => {
  it("keeps /config admin-only and leaves /setpersonality permissions and subcommands unchanged", () => {
    const configCmd = new Config({ config: {} });
    assert.equal(
      configCmd.data.default_member_permissions,
      String(PermissionsBitField.Flags.Administrator)
    );

    const setPersonalityCmd = new SetPersonality({ config: {} });
    assert.equal(setPersonalityCmd.data.default_member_permissions, undefined);
    const subNames = (setPersonalityCmd.data.options || []).map((opt) => opt.name);
    assert.deepEqual(subNames, ["set", "view", "reset"]);
  });

  it("sets, views, persists across fresh reads, and resets all three knobs without touching existing settings", async () => {
    const client = makeConfigClient({
      prefix: "?",
      randRspPct: 15,
      markovLevel: "5",
      ai_selected_personality: "detective",
    });
    const cmd = new Config(client);

    // Defaults shown when viewing unset knobs
    for (const [sub, expected] of [
      ["unpromptedstyle", /`markov` \(default\)/],
      ["tonepreset", /No tone preset is set \(default\)/],
      ["aichat", /`on` \(default\)/],
    ]) {
      const { interaction, replies } = makeConfigInteraction({ subcommand: sub });
      await cmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, expected);
    }

    // Set each knob
    {
      const { interaction, replies } = makeConfigInteraction({
        subcommand: "unpromptedstyle",
        strings: { style: "mix" },
      });
      await cmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /`mix`/);
    }
    {
      const { interaction, replies } = makeConfigInteraction({
        subcommand: "tonepreset",
        strings: { preset: "roast" },
      });
      await cmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /`roast`/);
    }
    {
      const { interaction, replies } = makeConfigInteraction({
        subcommand: "aichat",
        booleans: { enabled: false },
      });
      await cmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /disabled.*Markov/i);
    }

    // Simulate restart by reading persisted Enmap state into a new Config instance
    const persisted = client.settings.snapshot();
    assert.equal(persisted["guild-1"].ai_unprompted_style, "mix");
    assert.equal(persisted["guild-1"].ai_tone_preset, "roast");
    assert.equal(persisted["guild-1"].ai_chat_enabled, false);
    assert.equal(persisted["guild-1"].randRspPct, 15);
    assert.equal(persisted["guild-1"].markovLevel, "5");
    assert.equal(persisted["guild-1"].ai_selected_personality, "detective");

    const restartedClient = makeConfigClient(persisted["guild-1"]);
    const restartedCmd = new Config(restartedClient);

    // /config list shows current values without (default)
    {
      const { interaction, replies } = makeConfigInteraction({ subcommand: "list" });
      await restartedCmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /unpromptedStyle.*\[Current: mix\]/);
      assert.match(replies[0].content, /tonePreset.*\[Current: roast\]/);
      assert.match(replies[0].content, /aiChat.*\[Current: off\]/);
    }

    // /config tonepreset preset:unset clears just tone preset
    {
      const { interaction, replies } = makeConfigInteraction({
        subcommand: "tonepreset",
        strings: { preset: "unset" },
      });
      await restartedCmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /cleared/i);
      assert.equal(
        Object.prototype.hasOwnProperty.call(restartedClient.settings.get("guild-1"), "ai_tone_preset"),
        false
      );
    }

    // /config resetchat clears remaining knobs and preserves existing settings
    {
      const { interaction, replies } = makeConfigInteraction({ subcommand: "resetchat" });
      await restartedCmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /Reset opt-in chat knobs/);
    }

    const afterReset = restartedClient.settings.get("guild-1");
    for (const key of CHAT_PERSONALITY_SETTING_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(afterReset, key), false);
    }
    assert.equal(afterReset.prefix, "?");
    assert.equal(afterReset.randRspPct, 15);
    assert.equal(afterReset.markovLevel, "5");
    assert.equal(afterReset.ai_selected_personality, "detective");

    // Calling resetchat again reports already at defaults
    {
      const { interaction, replies } = makeConfigInteraction({ subcommand: "resetchat" });
      await restartedCmd.execute(interaction);
      assertEphemeral(replies[0]);
      assert.match(replies[0].content, /already at their defaults/i);
    }

    // Behavior after reset matches today's defaults
    const mergedAfterReset = restartedClient.getSettings({ id: "guild-1" });
    assert.equal(shouldUseAiReply({ isMention: false, settings: mergedAfterReset }), false);
    assert.equal(shouldUseAiReply({ isMention: true, settings: mergedAfterReset }), true);
    assert.equal(getTonePresetPrompt(mergedAfterReset), "");
  });

  it("surfaces the new knobs in /config overview marked (default) when unset and not in extras", () => {
    const defaultRow = buildGuildSnapshot({
      guildId: "111",
      guildName: "Default Guild",
      settings: { prefix: "!", randRspPct: 2, markovLevel: "4", ai_selected_personality: "bender" },
      overrides: {},
    });
    assert.equal(defaultRow.unpromptedStyle.value, "markov");
    assert.equal(defaultRow.unpromptedStyle.source, "default");
    assert.equal(defaultRow.tonePreset.value, "unset");
    assert.equal(defaultRow.tonePreset.source, "default");
    assert.equal(defaultRow.aiChat.value, "on");
    assert.equal(defaultRow.aiChat.source, "default");
    const defaultText = formatOverviewText([defaultRow]);
    assert.match(
      defaultText,
      /AI chat: on \(default\) · unprompted markov \(default\) · tone unset \(default\)/
    );

    const customOverrides = {
      ai_unprompted_style: "ai",
      ai_tone_preset: "chill",
      ai_chat_enabled: false,
    };
    const customRow = buildGuildSnapshot({
      guildId: "222",
      guildName: "Custom Guild",
      settings: {
        prefix: "!",
        randRspPct: 2,
        markovLevel: "4",
        ai_selected_personality: "bender",
        ...customOverrides,
      },
      overrides: customOverrides,
    });
    assert.equal(customRow.unpromptedStyle.value, "ai");
    assert.equal(customRow.unpromptedStyle.source, "override");
    assert.equal(customRow.tonePreset.value, "chill");
    assert.equal(customRow.tonePreset.source, "override");
    assert.equal(customRow.aiChat.value, "off");
    assert.equal(customRow.aiChat.source, "override");
    assert.equal(
      customRow.extras.some((item) => CHAT_PERSONALITY_SETTING_KEYS.includes(item.key)),
      false
    );
    const customText = formatOverviewText([customRow]);
    assert.match(customText, /AI chat: off · unprompted ai · tone chill/);
    assert.doesNotMatch(customText, /unprompted ai \(default\)/);
    const customJson = formatOverviewJson([customRow]);
    assert.match(customJson, /"unpromptedStyle"/);
    assert.match(customJson, /"tonePreset"/);
    assert.match(customJson, /"aiChat"/);
  });

  it("resetChatPersonalitySettings returns empty array when guild has no entry", () => {
    const store = createInMemorySettingsStore();
    assert.deepEqual(resetChatPersonalitySettings(store, "missing-guild"), []);
  });
});
