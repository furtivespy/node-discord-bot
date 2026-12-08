import { EmbedBuilder } from "discord.js";

const PERSONALITY_NAMES = Object.freeze({
  bender: "Bender",
  detective: "Hardboiled AI Detective",
  zenmaster_nj: "Zen Master (New Jersey)",
  dwarf_craftsman: "Grumpy Dwarven Craftsman",
  ship_computer: "Ship's Computer",
  educator_joy: "Enthusiastic Educator",
  oracle_sigh: "Reluctant Oracle",
  shakespeare: "Shakespearean Actor",
  pirate_qm: "Pirate Quartermaster",
  anxious_philosopher: "Anxious Philosopher",
  chicago_pope: "The Chicago Pope",
});

const MENTION_COOLDOWN_KEYS = Object.freeze([
  "mentionCooldown",
  "mention_cooldown",
  "ai_mention_cooldown",
  "mentionCooldownMs",
]);

const DEFAULT_PERSONALITY = "bender";
const DEFAULT_UNPROMPTED_CHANCE = 5;
const DEFAULT_UNPROMPTED_COOLDOWN_SEC = 60;
const MAX_OFF_LIMITS_LENGTH = 300;
const MAX_UNPROMPTED_CHANNELS = 50;
const MAX_COOLDOWN_SEC = 3600;
const SETTINGS_KEY = "ai_personality_config";
const LEGACY_PERSONALITY_KEY = "ai_selected_personality";

const TONE_KNOBS = Object.freeze({
  snark: Object.freeze({
    label: "Snark level",
    default: "normal",
    choices: Object.freeze(["gentle", "normal", "full_roast"]),
    display: Object.freeze({
      gentle: "gentle",
      normal: "normal",
      full_roast: "full roast",
    }),
    aliases: Object.freeze({
      gentle: "gentle",
      normal: "normal",
      full_roast: "full_roast",
      "full roast": "full_roast",
      "full-roast": "full_roast",
      roast: "full_roast",
    }),
  }),
  verbosity: Object.freeze({
    label: "Verbosity",
    default: "normal",
    choices: Object.freeze(["one_liners", "normal", "detailed"]),
    display: Object.freeze({
      one_liners: "one-liners",
      normal: "normal",
      detailed: "detailed",
    }),
    aliases: Object.freeze({
      one_liners: "one_liners",
      "one-liners": "one_liners",
      "one liners": "one_liners",
      oneliners: "one_liners",
      normal: "normal",
      detailed: "detailed",
    }),
  }),
  profanity: Object.freeze({
    label: "Profanity",
    default: "mild",
    choices: Object.freeze(["clean", "mild", "uncensored"]),
    display: Object.freeze({
      clean: "clean",
      mild: "mild",
      uncensored: "uncensored",
    }),
    aliases: Object.freeze({
      clean: "clean",
      mild: "mild",
      uncensored: "uncensored",
    }),
  }),
  balance: Object.freeze({
    label: "Character vs helpful",
    default: "balanced",
    choices: Object.freeze(["answer_first", "balanced", "stay_in_bit"]),
    display: Object.freeze({
      answer_first: "answer first",
      balanced: "balanced",
      stay_in_bit: "stay in the bit",
    }),
    aliases: Object.freeze({
      answer_first: "answer_first",
      "answer first": "answer_first",
      "answer-first": "answer_first",
      balanced: "balanced",
      stay_in_bit: "stay_in_bit",
      "stay in the bit": "stay_in_bit",
      "stay in bit": "stay_in_bit",
      "stay-in-the-bit": "stay_in_bit",
      "stay-in-bit": "stay_in_bit",
    }),
  }),
  emoji: Object.freeze({
    label: "Emoji use",
    default: "some",
    choices: Object.freeze(["none", "some", "lots"]),
    display: Object.freeze({
      none: "none",
      some: "some",
      lots: "lots",
    }),
    aliases: Object.freeze({
      none: "none",
      some: "some",
      lots: "lots",
    }),
  }),
});

const TUNE_KNOB_CHOICES = Object.freeze([
  { name: "Snark level (gentle / normal / full roast)", value: "snark" },
  { name: "Verbosity (one-liners / normal / detailed)", value: "verbosity" },
  { name: "Profanity (clean / mild / uncensored)", value: "profanity" },
  { name: "Balance (answer first / balanced / stay in the bit)", value: "balance" },
  { name: "Emoji use (none / some / lots)", value: "emoji" },
  { name: "Off-limits topics (short list, or 'none' to clear)", value: "off_limits" },
  { name: "Unprompted reply chance (0-100%)", value: "unprompted_chance" },
  { name: "Unprompted cooldown (0-3600 seconds)", value: "unprompted_cooldown" },
]);

const TONE_PROMPT_LINES = Object.freeze({
  snark: Object.freeze({
    gentle: "Snark: keep jabs very light and friendly; avoid harsh roasting.",
    full_roast:
      "Snark: turn up the sarcasm and playful roasting in banter, while still answering real questions clearly.",
  }),
  verbosity: Object.freeze({
    one_liners:
      "Verbosity: keep replies punchy and brief (1-2 sentences unless a question genuinely requires steps or code).",
    detailed:
      "Verbosity: give thorough, well-explained replies with helpful context when appropriate.",
  }),
  profanity: Object.freeze({
    clean: "Profanity: keep language completely clean (no swearing).",
    uncensored:
      "Profanity: casual adult profanity is fine when it fits the voice (still no slurs or hate speech).",
  }),
  balance: Object.freeze({
    answer_first:
      "Balance: prioritize direct, plain helpful answers first and keep character flavor subtle.",
    stay_in_bit:
      "Balance: lean heavier into the character voice and bits while keeping facts, steps, and serious moments accurate and helpful.",
  }),
  emoji: Object.freeze({
    none: "Emoji: do not use emoji.",
    lots: "Emoji: use expressive emoji liberally to match the tone.",
  }),
});

function asPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value;
}

function normalizeToken(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseEnumKnob(knobName, rawValue) {
  const spec = Object.hasOwn(TONE_KNOBS, knobName) ? TONE_KNOBS[knobName] : null;
  if (!spec) return null;
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return spec.default;
  }
  const token = normalizeToken(rawValue);
  return Object.hasOwn(spec.aliases, token) ? spec.aliases[token] : spec.default;
}

function parseOffLimits(rawValue) {
  if (typeof rawValue !== "string") return "";
  const cleaned = rawValue.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  if (lower === "none" || lower === "clear" || lower === "off") return "";
  return cleaned.slice(0, MAX_OFF_LIMITS_LENGTH);
}

function parseBoundedInt(rawValue, { min, max, stripSuffixRe = null }) {
  if (rawValue === undefined || rawValue === null || rawValue === "") return null;
  let text = String(rawValue).trim();
  if (stripSuffixRe) text = text.replace(stripSuffixRe, "").trim();
  if (!/^\d+$/.test(text)) return null;
  const num = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(num)) return null;
  if (num < min || num > max) return null;
  return num;
}

function parseLegacyCooldownSec(settings) {
  for (const key of MENTION_COOLDOWN_KEYS) {
    const raw = settings?.[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (key === "mentionCooldownMs") {
      const ms = parseBoundedInt(raw, { min: 0, max: MAX_COOLDOWN_SEC * 1000, stripSuffixRe: /ms$/i });
      if (ms !== null) return Math.round(ms / 1000);
      continue;
    }
    const sec = parseBoundedInt(raw, { min: 0, max: MAX_COOLDOWN_SEC, stripSuffixRe: /(sec|secs|seconds|s)$/i });
    if (sec !== null) return sec;
  }
  return null;
}

function normalizeChannelList(rawChannels) {
  if (!Array.isArray(rawChannels)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of rawChannels) {
    const id = String(entry ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_UNPROMPTED_CHANNELS) break;
  }
  return out;
}

function resolvePersonalityConfig(settings = {}) {
  const merged = asPlainObject(settings);
  const raw = asPlainObject(merged[SETTINGS_KEY]);

  const rawPersonality = merged[LEGACY_PERSONALITY_KEY];
  const personality =
    typeof rawPersonality === "string" && Object.prototype.hasOwnProperty.call(PERSONALITY_NAMES, rawPersonality)
      ? rawPersonality
      : DEFAULT_PERSONALITY;

  const explicitChance = parseBoundedInt(raw.unprompted_chance, {
    min: 0,
    max: 100,
    stripSuffixRe: /%$/,
  });
  const legacyChance = parseBoundedInt(merged.randRspPct, {
    min: 0,
    max: 100,
    stripSuffixRe: /%$/,
  });
  let unprompted_chance = DEFAULT_UNPROMPTED_CHANCE;
  let unprompted_chance_source = "default";
  if (explicitChance !== null) {
    unprompted_chance = explicitChance;
    unprompted_chance_source = "override";
  } else if (legacyChance !== null) {
    unprompted_chance = legacyChance;
    unprompted_chance_source = "legacy_randRspPct";
  }

  const explicitCooldown = parseBoundedInt(raw.unprompted_cooldown_sec, {
    min: 0,
    max: MAX_COOLDOWN_SEC,
    stripSuffixRe: /(sec|secs|seconds|s)$/i,
  });
  const legacyCooldown = parseLegacyCooldownSec(merged);
  let unprompted_cooldown_sec = DEFAULT_UNPROMPTED_COOLDOWN_SEC;
  let unprompted_cooldown_source = "default";
  if (explicitCooldown !== null) {
    unprompted_cooldown_sec = explicitCooldown;
    unprompted_cooldown_source = "override";
  } else if (legacyCooldown !== null) {
    unprompted_cooldown_sec = legacyCooldown;
    unprompted_cooldown_source = "legacy_cooldown";
  }

  return {
    personality,
    personality_name: PERSONALITY_NAMES[personality] || PERSONALITY_NAMES[DEFAULT_PERSONALITY],
    snark: parseEnumKnob("snark", raw.snark),
    verbosity: parseEnumKnob("verbosity", raw.verbosity),
    profanity: parseEnumKnob("profanity", raw.profanity),
    balance: parseEnumKnob("balance", raw.balance),
    emoji: parseEnumKnob("emoji", raw.emoji),
    off_limits: parseOffLimits(raw.off_limits),
    unprompted_channels: normalizeChannelList(raw.unprompted_channels),
    unprompted_chance,
    unprompted_chance_source,
    unprompted_cooldown_sec,
    unprompted_cooldown_source,
  };
}

function normalizeKnobInput(knob, rawValue) {
  const key = normalizeToken(knob);
  if (Object.hasOwn(TONE_KNOBS, key)) {
    const spec = TONE_KNOBS[key];
    const token = normalizeToken(rawValue);
    const normalized = Object.hasOwn(spec.aliases, token) ? spec.aliases[token] : null;
    if (!normalized) {
      const validList = spec.choices.map((c) => `\`${spec.display[c]}\``).join(", ");
      return {
        ok: false,
        error: `Invalid value for **${spec.label}**. Choose one of: ${validList}.`,
      };
    }
    return {
      ok: true,
      storageKey: key,
      label: spec.label,
      value: normalized,
      display: spec.display[normalized],
    };
  }

  if (key === "off_limits") {
    const rawText = String(rawValue ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    if (rawText.length > MAX_OFF_LIMITS_LENGTH) {
      return {
        ok: false,
        error: `Off-limits topics must be ${MAX_OFF_LIMITS_LENGTH} characters or fewer (got ${rawText.length}).`,
      };
    }
    const cleaned = parseOffLimits(rawText);
    return {
      ok: true,
      storageKey: "off_limits",
      label: "Off-limits topics",
      value: cleaned,
      display: cleaned || "none (cleared)",
    };
  }

  if (key === "unprompted_chance" || key === "chance") {
    const parsed = parseBoundedInt(rawValue, { min: 0, max: 100, stripSuffixRe: /%$/ });
    if (parsed === null) {
      return {
        ok: false,
        error: "Unprompted reply chance must be a whole number between `0` and `100` (percent).",
      };
    }
    return {
      ok: true,
      storageKey: "unprompted_chance",
      label: "Unprompted reply chance",
      value: parsed,
      display: `${parsed}%`,
    };
  }

  if (key === "unprompted_cooldown" || key === "unprompted_cooldown_sec" || key === "cooldown") {
    const parsed = parseBoundedInt(rawValue, {
      min: 0,
      max: MAX_COOLDOWN_SEC,
      stripSuffixRe: /(sec|secs|seconds|s)$/i,
    });
    if (parsed === null) {
      return {
        ok: false,
        error: `Unprompted cooldown must be a whole number between \`0\` and \`${MAX_COOLDOWN_SEC}\` seconds.`,
      };
    }
    return {
      ok: true,
      storageKey: "unprompted_cooldown_sec",
      label: "Unprompted cooldown",
      value: parsed,
      display: `${parsed}s`,
    };
  }

  return {
    ok: false,
    error: `Unknown knob \`${knob}\`.`,
  };
}

function autocompleteKnobValues(knob, focused = "") {
  const key = normalizeToken(knob);
  const query = normalizeToken(focused);
  let suggestions = [];

  if (Object.prototype.hasOwnProperty.call(TONE_KNOBS, key)) {
    const spec = TONE_KNOBS[key];
    suggestions = spec.choices.map((choice) => ({
      name: choice === spec.default ? `${spec.display[choice]} (default)` : spec.display[choice],
      value: choice,
    }));
  } else if (key === "off_limits") {
    suggestions = [{ name: "none (clear off-limits list)", value: "none" }];
  } else if (key === "unprompted_chance") {
    suggestions = [
      { name: "0% (disabled)", value: "0" },
      { name: "5%", value: "5" },
      { name: "10%", value: "10" },
      { name: "25%", value: "25" },
      { name: "50%", value: "50" },
    ];
  } else if (key === "unprompted_cooldown") {
    suggestions = [
      { name: "30 seconds", value: "30" },
      { name: "60 seconds (default)", value: "60" },
      { name: "120 seconds (2 min)", value: "120" },
      { name: "300 seconds (5 min)", value: "300" },
    ];
  }

  if (!query) return suggestions.slice(0, 25);
  return suggestions
    .filter((item) => item.name.toLowerCase().includes(query) || item.value.toLowerCase().includes(query))
    .slice(0, 25);
}

function buildTonePromptBlock(config) {
  if (!config || typeof config !== "object") return "";
  const lines = [];
  for (const knobName of Object.keys(TONE_KNOBS)) {
    const value = config[knobName];
    const line = TONE_PROMPT_LINES[knobName]?.[value];
    if (line) lines.push(`- ${line}`);
  }
  if (config.off_limits) {
    lines.push(
      `- Off-limits topics (politely decline and steer away if asked): ${config.off_limits}.`
    );
  }
  if (!lines.length) return "";
  return `Server tone settings:\n${lines.join("\n")}`;
}

function evaluateUnpromptedReply({
  config,
  channelId,
  now = Date.now(),
  lastReplyAt = 0,
  random = Math.random,
}) {
  if (!config || !channelId) {
    return { allow: false, reason: "channel_not_listed" };
  }
  const channels = Array.isArray(config.unprompted_channels) ? config.unprompted_channels : [];
  if (!channels.includes(String(channelId))) {
    return { allow: false, reason: "channel_not_listed" };
  }
  const chance = Number(config.unprompted_chance) || 0;
  if (chance <= 0) {
    return { allow: false, reason: "chance_zero" };
  }
  const cooldownMs = (Number(config.unprompted_cooldown_sec) || 0) * 1000;
  if (cooldownMs > 0 && lastReplyAt > 0 && now - lastReplyAt < cooldownMs) {
    return { allow: false, reason: "cooldown" };
  }
  const roll = Math.floor(random() * 100);
  if (roll < chance) {
    return { allow: true, reason: "triggered" };
  }
  return { allow: false, reason: "roll_missed" };
}

function formatKnobDisplay(knobName, value) {
  const spec = TONE_KNOBS[knobName];
  if (!spec) return String(value ?? "");
  const label = spec.display[value] || value;
  return value === spec.default ? `${label} (default)` : `**${label}**`;
}

function summarizeNonDefaultTone(config) {
  const parts = [];
  for (const knobName of Object.keys(TONE_KNOBS)) {
    const spec = TONE_KNOBS[knobName];
    if (config[knobName] && config[knobName] !== spec.default) {
      parts.push(`${knobName}: ${spec.display[config[knobName]] || config[knobName]}`);
    }
  }
  if (config.off_limits) {
    parts.push("off-limits set");
  }
  return parts;
}

function formatChannelListForEmbed(channels, maxChars = 700) {
  if (!channels.length) return "none (mention-only everywhere)";
  const shown = [];
  let length = 0;
  for (let i = 0; i < channels.length; i++) {
    const mention = `<#${channels[i]}>`;
    const sep = shown.length ? 2 : 0;
    const remaining = channels.length - (i + 1);
    const suffixReserve = remaining > 0 ? 52 : 0;
    if (length + sep + mention.length + suffixReserve > maxChars) {
      const hidden = channels.length - shown.length;
      return `${shown.join(", ")} … and ${hidden} more (use \`/personality channels list\`)`;
    }
    shown.push(mention);
    length += sep + mention.length;
  }
  return shown.join(", ");
}

function buildPersonalityEmbed(config, { guildName } = {}) {
  const toneLines = [
    `• **Snark:** ${formatKnobDisplay("snark", config.snark)}`,
    `• **Verbosity:** ${formatKnobDisplay("verbosity", config.verbosity)}`,
    `• **Profanity:** ${formatKnobDisplay("profanity", config.profanity)}`,
    `• **Balance:** ${formatKnobDisplay("balance", config.balance)}`,
    `• **Emoji:** ${formatKnobDisplay("emoji", config.emoji)}`,
  ];

  const channelList = formatChannelListForEmbed(config.unprompted_channels);
  const chanceSuffix =
    config.unprompted_chance_source === "legacy_randRspPct"
      ? " (from server randRspPct; listed channels only)"
      : " (listed channels only)";
  const cooldownSuffix =
    config.unprompted_cooldown_source === "legacy_cooldown"
      ? " per channel (from legacy cooldown)"
      : " per channel";

  const chattinessLines = [
    `• **Channels:** ${channelList}`,
    `• **Reply chance:** ${config.unprompted_chance}%${chanceSuffix}`,
    `• **Cooldown:** ${config.unprompted_cooldown_sec}s${cooldownSuffix}`,
  ];

  const baseLabel =
    config.personality === DEFAULT_PERSONALITY
      ? `${config.personality_name} (default)`
      : `**${config.personality_name}**`;

  const title = guildName ? `AI Personality Config — ${guildName}` : "AI Personality Config";

  return new EmbedBuilder()
    .setTitle(title)
    .setColor(0xe67e22)
    .addFields(
      { name: "Base Personality", value: baseLabel, inline: false },
      { name: "Tone Knobs", value: toneLines.join("\n"), inline: false },
      {
        name: "Off-Limits Topics",
        value: config.off_limits || "none",
        inline: false,
      },
      {
        name: "Unprompted Chat",
        value: chattinessLines.join("\n"),
        inline: false,
      }
    )
    .setFooter({
      text: "Use /personality set, /personality tune, /personality channels, or /personality reset",
    });
}

function readGuildPersonalityConfig(client, guild) {
  const settings = client?.getSettings ? client.getSettings(guild) : {};
  return resolvePersonalityConfig(settings);
}

function updateGuildPersonalityConfig(client, guildId, updater) {
  if (!client.settings.has(guildId)) {
    client.settings.set(guildId, {});
  }
  const existingGuild = asPlainObject(client.settings.get(guildId));
  const current = asPlainObject(existingGuild[SETTINGS_KEY]);
  const next = updater({ ...current });
  client.settings.set(guildId, next, SETTINGS_KEY);
  return next;
}

export {
  PERSONALITY_NAMES,
  MENTION_COOLDOWN_KEYS,
  DEFAULT_PERSONALITY,
  DEFAULT_UNPROMPTED_CHANCE,
  DEFAULT_UNPROMPTED_COOLDOWN_SEC,
  MAX_OFF_LIMITS_LENGTH,
  MAX_UNPROMPTED_CHANNELS,
  MAX_COOLDOWN_SEC,
  SETTINGS_KEY,
  LEGACY_PERSONALITY_KEY,
  TONE_KNOBS,
  TUNE_KNOB_CHOICES,
  resolvePersonalityConfig,
  normalizeKnobInput,
  autocompleteKnobValues,
  buildTonePromptBlock,
  evaluateUnpromptedReply,
  summarizeNonDefaultTone,
  buildPersonalityEmbed,
  readGuildPersonalityConfig,
  updateGuildPersonalityConfig,
};
