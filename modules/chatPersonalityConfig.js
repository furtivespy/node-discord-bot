/**
 * Opt-in per-guild chat/personality knobs (FUR-357).
 *
 * All knobs are unset by default and stored in the existing `settings` Enmap.
 * When unset, Bender behaves identically to master:
 * - Unprompted replies use Markov sentences (`markov`)
 * - No extra tone line is added to the AI system prompt (`unset`)
 * - AI chat on mentions is enabled (`on`)
 */

const CHAT_PERSONALITY_SETTING_KEYS = Object.freeze([
  "ai_unprompted_style",
  "ai_tone_preset",
  "ai_chat_enabled",
]);

const UNPROMPTED_STYLES = Object.freeze({
  markov: {
    value: "markov",
    label: "Markov (default)",
    description: "Unprompted replies use Markov sentences",
  },
  ai: {
    value: "ai",
    label: "AI",
    description: "Unprompted replies use AI",
  },
  mix: {
    value: "mix",
    label: "Mix (random Markov or AI)",
    description: "Unprompted replies randomly pick Markov or AI",
  },
});

const UNPROMPTED_STYLE_CHOICES = Object.freeze(
  Object.values(UNPROMPTED_STYLES).map(({ label, value }) => ({
    name: label,
    value,
  }))
);

const TONE_PRESETS = Object.freeze({
  chill: {
    value: "chill",
    label: "Chill",
    prompt:
      "Tone preset (chill): keep it relaxed, warm, and easygoing — light banter over sharp barbs.",
  },
  classic: {
    value: "classic",
    label: "Classic",
    prompt:
      "Tone preset (classic): balanced group-chat banter — dry wit and playful teasing without going overboard.",
  },
  roast: {
    value: "roast",
    label: "Roast",
    prompt:
      "Tone preset (roast): dial up the playful sarcasm and punchy roasts during casual banter, while still staying genuinely helpful on real questions.",
  },
});

const TONE_PRESET_CHOICES = Object.freeze([
  { name: "None (default)", value: "unset" },
  ...Object.values(TONE_PRESETS).map(({ label, value }) => ({
    name: label,
    value,
  })),
]);

function normalizeKey(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function resolveUnpromptedStyle(settings = {}) {
  const raw = normalizeKey(settings?.ai_unprompted_style);
  if (raw === "ai" || raw === "mix" || raw === "markov") return raw;
  return "markov";
}

function resolveTonePreset(settings = {}) {
  const raw = normalizeKey(settings?.ai_tone_preset);
  if (Object.prototype.hasOwnProperty.call(TONE_PRESETS, raw)) return raw;
  return null;
}

function getTonePresetPrompt(settings = {}) {
  const key = resolveTonePreset(settings);
  return key ? TONE_PRESETS[key].prompt : "";
}

function isAiChatEnabled(settings = {}) {
  const raw = settings?.ai_chat_enabled;
  if (raw === undefined || raw === null || raw === "") return true;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  const normalized = normalizeKey(String(raw));
  if (normalized === "false" || normalized === "off" || normalized === "0" || normalized === "no") {
    return false;
  }
  return true;
}

function shouldUseAiReply({ isMention = false, settings = {}, random = Math.random } = {}) {
  if (!isAiChatEnabled(settings)) return false;
  if (isMention) return true;
  const style = resolveUnpromptedStyle(settings);
  if (style === "ai") return true;
  if (style === "mix") return random() < 0.5;
  return false;
}

function resetChatPersonalitySettings(settingsStore, guildId) {
  if (!settingsStore || !guildId || !settingsStore.has(guildId)) return [];
  const current = settingsStore.get(guildId) || {};
  const cleared = [];
  for (const key of CHAT_PERSONALITY_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(current, key)) {
      settingsStore.delete(guildId, key);
      cleared.push(key);
    }
  }
  return cleared;
}

export {
  CHAT_PERSONALITY_SETTING_KEYS,
  UNPROMPTED_STYLES,
  UNPROMPTED_STYLE_CHOICES,
  TONE_PRESETS,
  TONE_PRESET_CHOICES,
  resolveUnpromptedStyle,
  resolveTonePreset,
  getTonePresetPrompt,
  isAiChatEnabled,
  shouldUseAiReply,
  resetChatPersonalitySettings,
};
