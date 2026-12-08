import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PermissionsBitField } from "discord.js";
import {
  DEFAULT_PERSONALITY,
  DEFAULT_UNPROMPTED_CHANCE,
  DEFAULT_UNPROMPTED_COOLDOWN_SEC,
  MAX_OFF_LIMITS_LENGTH,
  SETTINGS_KEY,
  autocompleteKnobValues,
  buildPersonalityEmbed,
  buildTonePromptBlock,
  evaluateUnpromptedReply,
  normalizeKnobInput,
  resolvePersonalityConfig,
} from "../modules/personalityConfig.js";
import { createGeminiAI } from "../modules/geminiai.js";
import roleFrame from "../modules/prompt_components/role_frame.js";
import Chatbot from "../commands/other/ChatBot.js";
import Personality, { canManagePersonality } from "../slashcommands/util/personality.js";
import SetPersonality from "../slashcommands/util/setpersonality.js";
import Config from "../slashcommands/util/config.js";
import {
  buildGuildSnapshot,
  formatOverviewText,
} from "../modules/guildConfigOverview.js";
import { assertEphemeral } from "./assertEphemeral.js";

function createSettingsStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    has: (k) => data.has(k),
    get: (k) => data.get(k),
    set(k, v, prop) {
      if (prop !== undefined) {
        const cur = data.get(k) || {};
        cur[prop] = v;
        data.set(k, cur);
      } else {
        data.set(k, v);
      }
    },
    delete(k, prop) {
      if (prop !== undefined) {
        const cur = data.get(k);
        if (cur && typeof cur === "object") delete cur[prop];
      } else {
        data.delete(k);
      }
    },
  };
}

function makeClient(guildSettings = {}, extras = {}) {
  const settings = createSettingsStore({
    default: { prefix: "!", randRspPct: 2, markovLevel: "4" },
    ...guildSettings,
  });
  return {
    config: { botOwnerId: "owner-1", defaultSettings: { prefix: "!", randRspPct: 2, markovLevel: "4" } },
    logger: { log() {}, warn() {}, error() {} },
    settings,
    getSettings(guild) {
      const def = settings.get("default") || {};
      const over = guild ? settings.get(guild.id) || {} : {};
      return { ...def, ...over };
    },
    ...extras,
  };
}

function makeInteraction({
  subcommand = "view",
  subcommandGroup = null,
  strings = {},
  channels = {},
  guild = { id: "g1", name: "Alpha Pub" },
  userId = "admin-1",
  permissions = [PermissionsBitField.Flags.Administrator],
} = {}) {
  const replies = [];
  return {
    guild,
    user: { id: userId },
    memberPermissions: new PermissionsBitField(permissions),
    options: {
      getSubcommand: () => subcommand,
      getSubcommandGroup: () => subcommandGroup,
      getString: (name) => (Object.prototype.hasOwnProperty.call(strings, name) ? strings[name] : null),
      getChannel: (name) => (Object.prototype.hasOwnProperty.call(channels, name) ? channels[name] : null),
      getFocused: (full) => (full ? { name: "value", value: strings._focused || "" } : strings._focused || ""),
    },
    replies,
    replied: false,
    deferred: false,
    async reply(payload) {
      this.replied = true;
      replies.push(payload);
      return payload;
    },
    async followUp(payload) {
      replies.push(payload);
      return payload;
    },
    async respond(choices) {
      replies.push(choices);
      return choices;
    },
  };
}

describe("personalityConfig parsing & migration", () => {
  it("preserves existing ai_selected_personality and fills defaults when ai_personality_config is absent", () => {
    const config = resolvePersonalityConfig({ ai_selected_personality: "detective" });
    assert.equal(config.personality, "detective");
    assert.equal(config.personality_name, "Hardboiled AI Detective");
    assert.equal(config.snark, "normal");
    assert.equal(config.verbosity, "normal");
    assert.equal(config.profanity, "mild");
    assert.equal(config.balance, "balanced");
    assert.equal(config.emoji, "some");
    assert.equal(config.off_limits, "");
    assert.deepEqual(config.unprompted_channels, []);
    assert.equal(config.unprompted_chance, DEFAULT_UNPROMPTED_CHANCE);
    assert.equal(config.unprompted_cooldown_sec, DEFAULT_UNPROMPTED_COOLDOWN_SEC);
  });

  it("falls back to bender for missing or unknown personality keys", () => {
    assert.equal(resolvePersonalityConfig({}).personality, DEFAULT_PERSONALITY);
    assert.equal(resolvePersonalityConfig({ ai_selected_personality: "does_not_exist" }).personality, DEFAULT_PERSONALITY);
  });

  it("folds legacy randRspPct and mentionCooldown into unprompted defaults unless overridden", () => {
    const legacy = resolvePersonalityConfig({ randRspPct: 12, mentionCooldown: "90s" });
    assert.equal(legacy.unprompted_chance, 12);
    assert.equal(legacy.unprompted_chance_source, "legacy_randRspPct");
    assert.equal(legacy.unprompted_cooldown_sec, 90);
    assert.equal(legacy.unprompted_cooldown_source, "legacy_cooldown");

    const legacyMs = resolvePersonalityConfig({ mentionCooldownMs: 45000 });
    assert.equal(legacyMs.unprompted_cooldown_sec, 45);

    const overridden = resolvePersonalityConfig({
      randRspPct: 12,
      mentionCooldown: "90s",
      [SETTINGS_KEY]: { unprompted_chance: 0, unprompted_cooldown_sec: 0 },
    });
    assert.equal(overridden.unprompted_chance, 0);
    assert.equal(overridden.unprompted_chance_source, "override");
    assert.equal(overridden.unprompted_cooldown_sec, 0);
    assert.equal(overridden.unprompted_cooldown_source, "override");
  });

  it("normalizes tone and chattiness knob inputs and rejects invalid values", () => {
    assert.equal(normalizeKnobInput("snark", "full roast").value, "full_roast");
    assert.equal(normalizeKnobInput("verbosity", "one-liners").value, "one_liners");
    assert.equal(normalizeKnobInput("balance", "stay in the bit").value, "stay_in_bit");
    assert.equal(normalizeKnobInput("balance", "answer first").value, "answer_first");
    assert.equal(normalizeKnobInput("profanity", "CLEAN").value, "clean");
    assert.equal(normalizeKnobInput("emoji", "lots").value, "lots");
    assert.equal(normalizeKnobInput("unprompted_chance", "25%").value, 25);
    assert.equal(normalizeKnobInput("unprompted_cooldown", "120s").value, 120);
    assert.equal(normalizeKnobInput("off_limits", "politics, spoilers").value, "politics, spoilers");
    assert.equal(normalizeKnobInput("off_limits", "none").value, "");

    assert.equal(normalizeKnobInput("snark", "mega").ok, false);
    assert.equal(normalizeKnobInput("snark", "constructor").ok, false);
    assert.equal(normalizeKnobInput("snark", "__proto__").ok, false);
    assert.equal(normalizeKnobInput("snark", "toString").ok, false);
    assert.equal(resolvePersonalityConfig({ [SETTINGS_KEY]: { snark: "constructor" } }).snark, "normal");
    assert.equal(normalizeKnobInput("unprompted_chance", "150").ok, false);
    assert.equal(normalizeKnobInput("unprompted_chance", "0.4").ok, false);
    assert.equal(normalizeKnobInput("unprompted_chance", "-0.4").ok, false);
    assert.equal(normalizeKnobInput("unprompted_cooldown", "-5").ok, false);
    assert.equal(normalizeKnobInput("unprompted_cooldown", "12.5").ok, false);
    assert.equal(normalizeKnobInput("off_limits", "x".repeat(MAX_OFF_LIMITS_LENGTH + 1)).ok, false);
    assert.equal(normalizeKnobInput("unknown_knob", "val").ok, false);
  });
});

describe("tone prompt block & GeminiAI integration", () => {
  it("returns an empty string when all tone knobs are at defaults", () => {
    const config = resolvePersonalityConfig({});
    assert.equal(buildTonePromptBlock(config), "");
  });

  it("builds a concise prompt block for non-default knobs and off-limits topics", () => {
    const config = resolvePersonalityConfig({
      [SETTINGS_KEY]: {
        snark: "full_roast",
        verbosity: "one_liners",
        profanity: "clean",
        balance: "answer_first",
        emoji: "none",
        off_limits: "politics, religion",
      },
    });
    const block = buildTonePromptBlock(config);
    assert.match(block, /^Server tone settings:/);
    assert.match(block, /Snark:/);
    assert.match(block, /Verbosity:/);
    assert.match(block, /Profanity:.*clean/i);
    assert.match(block, /Balance:.*direct/i);
    assert.match(block, /Emoji:.*do not use emoji/i);
    assert.match(block, /Off-limits topics.*politics, religion/);
  });

  it("injects the tone block after the personality while keeping roleFrame first", () => {
    const ai = createGeminiAI({
      config: { geminiKey: "test-key" },
      logger: { log() {}, warn() {}, error() {} },
      user: { id: "bot-1" },
      getDatabase: () => ({ listPeople: () => [], getPeopleMap: () => new Map(), hasFileSearchReady: () => false }),
    });
    const snapshot = ai.snapshotReply({
      id: "100",
      content: "hello",
      author: { id: "u1", username: "alice" },
      guild: { id: "g1", name: "Alpha", members: { cache: new Map() } },
      settings: {
        prefix: "!",
        ai_selected_personality: "detective",
        [SETTINGS_KEY]: {
          snark: "gentle",
          verbosity: "one_liners",
          off_limits: "spoilers",
        },
      },
    });
    const instructions = ai.getSystemInstructions(snapshot);
    assert.ok(instructions.startsWith(roleFrame), "roleFrame must remain first");
    const personalityAt = instructions.indexOf("hardboiled detective");
    const toneAt = instructions.indexOf("Server tone settings:");
    assert.ok(personalityAt > roleFrame.length);
    assert.ok(toneAt > personalityAt, "tone block must appear after the personality");
    assert.match(instructions, /spoilers/);
  });
});

describe("unprompted channel gating & Chatbot", () => {
  it("never allows unprompted replies outside listed channels", () => {
    const config = resolvePersonalityConfig({
      randRspPct: 100,
      [SETTINGS_KEY]: {
        unprompted_channels: ["chan-allowed"],
        unprompted_chance: 100,
        unprompted_cooldown_sec: 0,
      },
    });
    const outside = evaluateUnpromptedReply({
      config,
      channelId: "chan-other",
      now: 10_000,
      lastReplyAt: 0,
      random: () => 0,
    });
    assert.equal(outside.allow, false);
    assert.equal(outside.reason, "channel_not_listed");

    const inside = evaluateUnpromptedReply({
      config,
      channelId: "chan-allowed",
      now: 10_000,
      lastReplyAt: 0,
      random: () => 0,
    });
    assert.equal(inside.allow, true);
    assert.equal(inside.reason, "triggered");
  });

  it("enforces per-channel cooldown and chance inside listed channels", () => {
    const config = resolvePersonalityConfig({
      [SETTINGS_KEY]: {
        unprompted_channels: ["c1"],
        unprompted_chance: 50,
        unprompted_cooldown_sec: 60,
      },
    });
    const cooling = evaluateUnpromptedReply({
      config,
      channelId: "c1",
      now: 30_000,
      lastReplyAt: 10_000,
      random: () => 0,
    });
    assert.equal(cooling.allow, false);
    assert.equal(cooling.reason, "cooldown");

    const missed = evaluateUnpromptedReply({
      config,
      channelId: "c1",
      now: 100_000,
      lastReplyAt: 10_000,
      random: () => 0.75,
    });
    assert.equal(missed.allow, false);
    assert.equal(missed.reason, "roll_missed");

    const allowed = evaluateUnpromptedReply({
      config,
      channelId: "c1",
      now: 100_000,
      lastReplyAt: 10_000,
      random: () => 0.1,
    });
    assert.equal(allowed.allow, true);
  });

  it("Chatbot replies unprompted only in listed channels and replies when mentioned anywhere", async () => {
    const sent = [];
    const aiCalls = [];
    const client = {
      user: { id: "bot-1" },
      logger: { log() {}, error() {} },
      getDatabase: () => ({
        markovInput() {},
        makeSentence: () => "markov seed",
      }),
      getSkipChannels: () => [],
      geminiAI: {
        async buildContext(msg) {
          aiCalls.push(msg.channel.id);
          return {
            contents: [],
            snapshot: { displayNamesById: new Map() },
          };
        },
        async generateContent() {
          return { response: "Hey there!", imageResponse: null };
        },
      },
    };
    const chatbot = new Chatbot(client);
    const settings = {
      markovLevel: "4",
      randRspPct: 100,
      [SETTINGS_KEY]: {
        unprompted_channels: ["chan-chat"],
        unprompted_chance: 100,
        unprompted_cooldown_sec: 60,
      },
    };

    // Unprompted in unlisted channel -> no reply
    await chatbot.run({
      system: false,
      content: "hello world",
      guild: { id: "g1" },
      channel: { id: "chan-quiet", nsfw: false, async send(p) { sent.push(p); } },
      mentions: { users: { has: () => false } },
      settings,
    });
    assert.equal(sent.length, 0);
    assert.equal(aiCalls.length, 0);

    // Mentioned in unlisted channel -> AI reply
    await chatbot.run({
      system: false,
      content: "<@bot-1> hi",
      guild: { id: "g1" },
      channel: { id: "chan-quiet", nsfw: false, async send(p) { sent.push(p); } },
      mentions: { users: { has: (id) => id === "bot-1" } },
      settings,
    });
    assert.equal(sent.length, 1);
    assert.deepEqual(aiCalls, ["chan-quiet"]);

    // Unprompted in listed channel -> AI reply
    await chatbot.run({
      system: false,
      content: "anyone around?",
      guild: { id: "g1" },
      channel: { id: "chan-chat", nsfw: false, async send(p) { sent.push(p); } },
      mentions: { users: { has: () => false } },
      settings,
    });
    assert.equal(sent.length, 2);
    assert.deepEqual(aiCalls, ["chan-quiet", "chan-chat"]);

    // Second unprompted message immediately in same listed channel -> blocked by cooldown
    await chatbot.run({
      system: false,
      content: "still here?",
      guild: { id: "g1" },
      channel: { id: "chan-chat", nsfw: false, async send(p) { sent.push(p); } },
      mentions: { users: { has: () => false } },
      settings,
    });
    assert.equal(sent.length, 2);
  });
});

describe("/personality slash command", () => {
  it("requires Administrator or ManageGuild (or bot admin / QA unlock)", async () => {
    const client = makeClient();
    const cmd = new Personality(client);
    const json = cmd.data.toJSON();
    assert.equal(json.dm_permission, false);
    assert.equal(
      new PermissionsBitField(json.default_member_permissions).has(
        PermissionsBitField.Flags.ManageGuild
      ),
      true
    );
    assert.equal(
      new PermissionsBitField(json.default_member_permissions).has(
        PermissionsBitField.Flags.Administrator
      ),
      false
    );

    const denied = makeInteraction({ permissions: [], userId: "regular-user" });
    await cmd.execute(denied);
    assertEphemeral(denied.replies[0]);
    assert.match(denied.replies[0].content, /administrators/i);

    const legacyCmd = new SetPersonality(client);
    const legacyJson = legacyCmd.data.toJSON();
    assert.equal(legacyJson.dm_permission, false);
    assert.equal(
      new PermissionsBitField(legacyJson.default_member_permissions).has(
        PermissionsBitField.Flags.ManageGuild
      ),
      true
    );
    const legacyDenied = makeInteraction({ subcommand: "set", strings: { personality: "detective" }, permissions: [], userId: "regular-user" });
    await legacyCmd.execute(legacyDenied);
    assertEphemeral(legacyDenied.replies[0]);
    assert.match(legacyDenied.replies[0].content, /administrators/i);

    assert.equal(
      canManagePersonality(client, makeInteraction({ permissions: [PermissionsBitField.Flags.ManageGuild], userId: "mod-1" })),
      true
    );
    assert.equal(
      canManagePersonality(client, makeInteraction({ permissions: [], userId: "owner-1" })),
      true
    );
    assert.equal(
      canManagePersonality({ ...client, qaUnlockAdminCommands: true }, makeInteraction({ permissions: [], userId: "qa-1" })),
      true
    );
  });

  it("caps the embed channel list so 50 19-digit snowflakes never exceed Discord's 1024-char field limit", () => {
    const fiftyChannels = Array.from({ length: 50 }, (_, i) => String(1000000000000000000n + BigInt(i)));
    const config = resolvePersonalityConfig({
      [SETTINGS_KEY]: {
        unprompted_channels: fiftyChannels,
        off_limits: "x".repeat(MAX_OFF_LIMITS_LENGTH),
      },
    });
    const embedJson = buildPersonalityEmbed(config, { guildName: "Big Server" }).toJSON();
    for (const field of embedJson.fields) {
      assert.ok(
        field.value.length <= 1024,
        `embed field "${field.name}" length ${field.value.length} exceeds 1024`
      );
    }
    const unpromptedField = embedJson.fields.find((f) => f.name === "Unprompted Chat");
    assert.match(unpromptedField.value, /and \d+ more/);
  });

  it("supports set, tune, channels add/remove/list, view embed, and reset", async () => {
    const client = makeClient();
    const cmd = new Personality(client);

    // set
    const setInt = makeInteraction({ subcommand: "set", strings: { personality: "pirate_qm" } });
    await cmd.execute(setInt);
    assertEphemeral(setInt.replies[0]);
    assert.match(setInt.replies[0].content, /Pirate Quartermaster/);

    // tune
    const tuneSnark = makeInteraction({ subcommand: "tune", strings: { knob: "snark", value: "full roast" } });
    await cmd.execute(tuneSnark);
    assert.match(tuneSnark.replies[0].content, /full roast/);

    const tuneOff = makeInteraction({ subcommand: "tune", strings: { knob: "off_limits", value: "politics, spoilers" } });
    await cmd.execute(tuneOff);
    assert.match(tuneOff.replies[0].content, /politics, spoilers/);

    const tuneChance = makeInteraction({ subcommand: "tune", strings: { knob: "unprompted_chance", value: "15" } });
    await cmd.execute(tuneChance);
    assert.match(tuneChance.replies[0].content, /15%/);
    assert.equal(client.settings.get("g1").randRspPct, 15);

    // channels add & list
    const addChan = makeInteraction({
      subcommandGroup: "channels",
      subcommand: "add",
      channels: { channel: { id: "chan-1" } },
    });
    await cmd.execute(addChan);
    assert.match(addChan.replies[0].content, /<#chan-1>/);

    const listChan = makeInteraction({ subcommandGroup: "channels", subcommand: "list" });
    await cmd.execute(listChan);
    assert.match(listChan.replies[0].content, /<#chan-1>/);

    // view shows everything in one embed
    const viewInt = makeInteraction({ subcommand: "view" });
    await cmd.execute(viewInt);
    assertEphemeral(viewInt.replies[0]);
    assert.equal(viewInt.replies[0].embeds.length, 1);
    const embedJson = viewInt.replies[0].embeds[0].toJSON();
    const fieldText = embedJson.fields.map((f) => `${f.name}: ${f.value}`).join("\n");
    assert.match(fieldText, /Pirate Quartermaster/);
    assert.match(fieldText, /full roast/);
    assert.match(fieldText, /politics, spoilers/);
    assert.match(fieldText, /<#chan-1>/);
    assert.match(fieldText, /15%/);

    // channels remove
    const removeChan = makeInteraction({
      subcommandGroup: "channels",
      subcommand: "remove",
      channels: { channel: { id: "chan-1" } },
    });
    await cmd.execute(removeChan);
    assert.match(removeChan.replies[0].content, /Removed <#chan-1>/);

    // reset clears both ai_selected_personality and ai_personality_config
    const resetInt = makeInteraction({ subcommand: "reset" });
    await cmd.execute(resetInt);
    assert.match(resetInt.replies[0].content, /reset to defaults/i);
    assert.equal(client.settings.get("g1").ai_selected_personality, undefined);
    assert.equal(client.settings.get("g1")[SETTINGS_KEY], undefined);
  });

  it("provides autocomplete choices for tune values", async () => {
    const client = makeClient();
    const cmd = new Personality(client);
    const autoInt = makeInteraction({ strings: { knob: "snark", _focused: "roast" } });
    await cmd.autocomplete(autoInt);
    assert.equal(autoInt.replies[0].length, 1);
    assert.equal(autoInt.replies[0][0].value, "full_roast");
    assert.ok(autocompleteKnobValues("verbosity").length === 3);
  });

  it("surfaces personality config in /config overview without leaking into Other overrides", () => {
    const row = buildGuildSnapshot({
      guildId: "111",
      guildName: "Alpha Pub",
      settings: {
        prefix: "!",
        randRspPct: 2,
        markovLevel: "4",
        ai_selected_personality: "detective",
        [SETTINGS_KEY]: {
          snark: "full_roast",
          unprompted_channels: ["c1", "c2"],
          unprompted_chance: 20,
          unprompted_cooldown_sec: 90,
        },
      },
      overrides: {
        ai_selected_personality: "detective",
        [SETTINGS_KEY]: {
          snark: "full_roast",
          unprompted_channels: ["c1", "c2"],
          unprompted_chance: 20,
          unprompted_cooldown_sec: 90,
        },
      },
    });
    assert.equal(
      row.extras.some((item) => item.key === SETTINGS_KEY),
      false
    );
    const text = formatOverviewText([row]);
    assert.match(text, /Personality: Hardboiled AI Detective · snark: full roast/);
    assert.match(text, /Unprompted chat: 2 channels · 20% · 90s cooldown/);
    assert.ok(buildPersonalityEmbed(resolvePersonalityConfig({})).toJSON().fields.length === 4);
  });

  it("keeps /config randomresponsepercent and /config list in sync with unprompted_chance", async () => {
    const client = makeClient({
      g1: { [SETTINGS_KEY]: { unprompted_chance: 30 } },
    });
    const configCmd = new Config(client);

    const listInt = makeInteraction({ subcommand: "list" });
    await configCmd.execute(listInt);
    assert.match(listInt.replies[0].content, /\[Current: 30%\]/);

    const setInt = {
      ...makeInteraction({ subcommand: "randomresponsepercent" }),
      options: {
        getSubcommand: () => "randomresponsepercent",
        getInteger: (name) => (name === "percent" ? 12 : null),
      },
    };
    await configCmd.execute(setInt);
    assert.equal(resolvePersonalityConfig(client.getSettings({ id: "g1" })).unprompted_chance, 12);
    assert.match(setInt.replies[0].content, /12%/);
  });
});
