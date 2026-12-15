/**
 * Live per-message reaction tracking for Bender Wrapped (FUR-359).
 *
 * Tracks reaction add/remove/remove-emoji/remove-all and message deletes into
 * each guild's SQLite `message_reactions` table, independent of starboard.
 * Respects archive privacy rules (skips DMs, system messages, NSFW channels,
 * and `skipChannels`) and stores IDs and counts only — never message content.
 */

import { isChannelArchiveEligible } from "./chatArchive.js";

const EXPECTED_DISCORD_FETCH_CODES = new Set([403, 404, 10003, 10008, 50001, 50013]);
const MAX_TRACKED_SEQ_KEYS = 10_000;
let globalEventSeq = 0;
const latestMessageBarrierSeq = new Map();
const latestEmojiSeqByMessage = new Map();

function setBoundedMap(map, key, value) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TRACKED_SEQ_KEYS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function messageSeqKey(guildId, messageId) {
  return guildId && messageId ? `${guildId}:${messageId}` : null;
}

function canonicalEmojiToken(emoji) {
  if (!emoji) return null;
  if (emoji.id) return `id:${emoji.id}`;
  const name = emoji.name != null ? String(emoji.name).trim() : "";
  if (!name) return null;
  return `u:${normalizeUnicodeEmojiKey(name)}`;
}

function messageEmojiSeqKey(guildId, messageId, emoji) {
  const base = messageSeqKey(guildId, messageId);
  const token = canonicalEmojiToken(emoji);
  return base && token ? `${base}:${token}` : null;
}

function claimMessageBarrierSeq(guildId, messageId) {
  const key = messageSeqKey(guildId, messageId);
  if (!key) return null;
  globalEventSeq += 1;
  setBoundedMap(latestMessageBarrierSeq, key, globalEventSeq);
  return globalEventSeq;
}

function claimMessageEventSeq(guildId, messageId, emoji = null) {
  const emojiKey = messageEmojiSeqKey(guildId, messageId, emoji);
  if (emojiKey) {
    globalEventSeq += 1;
    setBoundedMap(latestEmojiSeqByMessage, emojiKey, globalEventSeq);
    return globalEventSeq;
  }
  return claimMessageBarrierSeq(guildId, messageId);
}

function isLatestMessageEventSeq(guildId, messageId, seq, emoji = null) {
  if (seq == null) return true;
  const msgKey = messageSeqKey(guildId, messageId);
  if (msgKey) {
    const barrier = latestMessageBarrierSeq.get(msgKey) || 0;
    if (barrier > seq) return false;
  }
  const emojiKey = messageEmojiSeqKey(guildId, messageId, emoji);
  if (emojiKey) {
    return latestEmojiSeqByMessage.get(emojiKey) === seq;
  }
  return true;
}

function isExpectedDiscordFetchError(error) {
  const code = error?.status ?? error?.httpStatus ?? error?.code;
  return EXPECTED_DISCORD_FETCH_CODES.has(code);
}

function formatReactionEmoji(emoji) {
  if (!emoji) return null;
  if (emoji.id) {
    return `<${emoji.animated ? "a" : ""}:${emoji.name || "emoji"}:${emoji.id}>`;
  }
  const name = emoji.name != null ? String(emoji.name).trim() : "";
  return name || null;
}

function normalizeUnicodeEmojiKey(key) {
  return String(key || "").replace(/\uFE0F/g, "");
}

function findMatchingEmojiKey(emojiCounts, emoji) {
  const key = formatReactionEmoji(emoji);
  if (key && Object.hasOwn(emojiCounts, key)) {
    return key;
  }
  if (emoji?.id) {
    const suffix = `:${emoji.id}>`;
    const match = Object.keys(emojiCounts).find((k) => k.endsWith(suffix));
    if (match) return match;
  } else if (key) {
    const normalized = normalizeUnicodeEmojiKey(key);
    const match = Object.keys(emojiCounts).find(
      (k) => !k.startsWith("<") && normalizeUnicodeEmojiKey(k) === normalized
    );
    if (match) return match;
  }
  return key;
}

function parseEmojiCounts(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const counts = {};
  for (const [key, value] of Object.entries(parsed)) {
    const n = Number(value);
    if (key && Number.isInteger(n) && n > 0) {
      counts[key] = n;
    }
  }
  return counts;
}

function topEmojisFromCounts(emojiCounts, limit = 3) {
  const counts = parseEmojiCounts(emojiCounts);
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(0, limit))
    .map(([emoji, count]) => ({ emoji, count }));
}

function sumCounts(emojiCounts) {
  let total = 0;
  for (const value of Object.values(emojiCounts)) {
    const n = Number(value);
    if (Number.isInteger(n) && n > 0) {
      total += n;
    }
  }
  return total;
}

function isTrackableReactionMessage(client, message) {
  if (!message?.id || !message?.guild?.id || !message?.channel?.id) return false;
  if (message.system) return false;
  return isChannelArchiveEligible(client, message.guild, message.channel);
}

async function resolveReactionMessage(reaction, logger = null) {
  if (!reaction) return null;
  if (reaction.partial && typeof reaction.fetch === "function") {
    try {
      await reaction.fetch();
    } catch (error) {
      if (!isExpectedDiscordFetchError(error)) {
        logger?.log?.(error, "warn");
      }
      return null;
    }
  }

  let message = reaction.message || null;
  if (message?.partial && typeof message.fetch === "function") {
    try {
      message = await message.fetch();
    } catch (error) {
      if (!isExpectedDiscordFetchError(error)) {
        logger?.log?.(error, "warn");
      }
      return null;
    }
  }
  return message;
}

function seedEmojiCountsFromMessage(message) {
  const counts = {};
  const cache = message?.reactions?.cache;
  if (!cache || typeof cache.values !== "function") return counts;
  for (const cached of cache.values()) {
    const count = Number(cached?.count || 0);
    if (!Number.isInteger(count) || count <= 0) continue;
    const key = formatReactionEmoji(cached.emoji || cached._emoji);
    if (key) counts[key] = count;
  }
  return counts;
}

function lookupCachedReactionCount(message, emoji) {
  const cachedCounts = seedEmojiCountsFromMessage(message);
  const matchedKey = findMatchingEmojiKey(cachedCounts, emoji);
  if (matchedKey && Object.hasOwn(cachedCounts, matchedKey)) {
    return cachedCounts[matchedKey];
  }
  return 0;
}

function resolveNextEmojiCount({ mode, reactionCount, cachedCount, prevCount }) {
  const hasPositiveReaction = Number.isInteger(reactionCount) && reactionCount > 0;
  if (mode === "add") {
    if (hasPositiveReaction) {
      // Guard against discord.js cache-key misses (e.g. U+FE0F mismatch) that create
      // a fresh stub reaction with count 1 even though the cache or DB already holds more.
      if (cachedCount > reactionCount) {
        return Math.max(cachedCount, prevCount + 1);
      }
      if (cachedCount === reactionCount) {
        return reactionCount;
      }
      if (prevCount > reactionCount) {
        return prevCount + 1;
      }
      return reactionCount;
    }
    return cachedCount > 0 ? Math.max(cachedCount, prevCount + 1) : prevCount + 1;
  }

  if (hasPositiveReaction) {
    return cachedCount > reactionCount ? cachedCount : reactionCount;
  }
  if (reactionCount === 0) {
    return cachedCount > 0 ? cachedCount : 0;
  }
  return Math.max(0, prevCount - 1);
}

function saveMessageReactionRow(
  db,
  { messageId, guildId, channelId, authorId, isBot, createdAt, emojiCounts }
) {
  const totalCount = sumCounts(emojiCounts);
  if (totalCount <= 0) {
    db.deleteMessageReaction(messageId);
    return true;
  }
  db.upsertMessageReaction({
    message_id: String(messageId),
    guild_id: String(guildId),
    channel_id: String(channelId),
    author_id: String(authorId),
    is_bot: isBot ? 1 : 0,
    created_at: createdAt,
    total_count: totalCount,
    emoji_counts: JSON.stringify(emojiCounts),
    updated_at: Date.now(),
  });
  return true;
}

async function trackReactionAdd(client, reaction, { eventSeq = null } = {}) {
  const initialGuildId = reaction?.message?.guild?.id || reaction?.message?.guildId || null;
  const initialMessageId = reaction?.message?.id || null;
  const initialEmoji = reaction?.emoji || reaction?._emoji || null;
  const seq = eventSeq ?? claimMessageEventSeq(initialGuildId, initialMessageId, initialEmoji);

  const message = await resolveReactionMessage(reaction, client?.logger);
  if (!isTrackableReactionMessage(client, message)) return false;

  const emoji = reaction.emoji || reaction._emoji || initialEmoji;
  if (
    !isLatestMessageEventSeq(
      initialGuildId || message.guild.id,
      initialMessageId || message.id,
      seq,
      emoji
    )
  ) {
    return false;
  }

  const emojiKey = formatReactionEmoji(emoji);
  if (!emojiKey) return false;

  const db = client.getDatabase(message.guild.id);
  const existing = db.getMessageReaction(message.id);
  const emojiCounts = existing
    ? parseEmojiCounts(existing.emoji_counts)
    : seedEmojiCountsFromMessage(message);

  const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
  const storedPrevCount = existing && matchedKey ? emojiCounts[matchedKey] || 0 : 0;
  if (matchedKey && matchedKey !== emojiKey) {
    delete emojiCounts[matchedKey];
  }

  const cachedCount = lookupCachedReactionCount(message, emoji);
  emojiCounts[emojiKey] = resolveNextEmojiCount({
    mode: "add",
    reactionCount: reaction.count,
    cachedCount,
    prevCount: storedPrevCount,
  });

  if (sumCounts(emojiCounts) <= 0) {
    db.deleteMessageReaction(message.id);
    return true;
  }

  const authorId = message.author?.id || existing?.author_id || null;
  if (!authorId) return false;

  const createdAt = Number.isFinite(message.createdTimestamp)
    ? message.createdTimestamp
    : (existing?.created_at ?? Date.now());
  const isBot = message.author ? Boolean(message.author.bot) : Boolean(existing?.is_bot);

  return saveMessageReactionRow(db, {
    messageId: message.id,
    guildId: message.guild.id,
    channelId: message.channel.id,
    authorId,
    isBot,
    createdAt,
    emojiCounts,
  });
}

async function trackReactionRemove(client, reaction, { eventSeq = null } = {}) {
  const fallbackGuildId = reaction?.message?.guild?.id || reaction?.message?.guildId || null;
  const fallbackMessageId = reaction?.message?.id || null;
  const emoji = reaction?.emoji || reaction?._emoji || null;
  const seq = eventSeq ?? claimMessageEventSeq(fallbackGuildId, fallbackMessageId, emoji);

  const message = await resolveReactionMessage(reaction, client?.logger);
  const guildId = message?.guild?.id || message?.guildId || fallbackGuildId;
  const messageId = message?.id || fallbackMessageId;
  if (!guildId || !messageId) return false;

  if (
    !isLatestMessageEventSeq(
      fallbackGuildId || guildId,
      fallbackMessageId || messageId,
      seq,
      emoji
    )
  ) {
    return false;
  }

  const db = client.getDatabase(guildId);
  const existing = db.getMessageReaction(messageId);

  if (!existing) {
    if (!message || !isTrackableReactionMessage(client, message)) return false;
    const emojiKey = formatReactionEmoji(emoji);
    const emojiCounts = seedEmojiCountsFromMessage(message);
    if (emojiKey) {
      const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
      const prevCount = matchedKey ? emojiCounts[matchedKey] || 0 : 0;
      const cachedCount = lookupCachedReactionCount(message, emoji);
      const nextCount = resolveNextEmojiCount({
        mode: "remove",
        reactionCount: reaction.count,
        cachedCount,
        prevCount,
      });
      if (matchedKey && matchedKey !== emojiKey) delete emojiCounts[matchedKey];
      if (nextCount > 0) emojiCounts[emojiKey] = nextCount;
      else delete emojiCounts[emojiKey];
    }
    if (sumCounts(emojiCounts) <= 0) return false;
    const authorId = message.author?.id || null;
    if (!authorId) return false;
    return saveMessageReactionRow(db, {
      messageId,
      guildId,
      channelId: message.channel.id,
      authorId,
      isBot: Boolean(message.author.bot),
      createdAt: Number.isFinite(message.createdTimestamp) ? message.createdTimestamp : Date.now(),
      emojiCounts,
    });
  }

  const emojiCounts = parseEmojiCounts(existing.emoji_counts);
  const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
  if (matchedKey) {
    const prevCount = emojiCounts[matchedKey] || 0;
    const cachedCount = lookupCachedReactionCount(message, emoji);
    const nextCount = resolveNextEmojiCount({
      mode: "remove",
      reactionCount: reaction.count,
      cachedCount,
      prevCount,
    });
    if (nextCount <= 0) {
      delete emojiCounts[matchedKey];
    } else {
      emojiCounts[matchedKey] = nextCount;
    }
  }

  return saveMessageReactionRow(db, {
    messageId: existing.message_id,
    guildId: existing.guild_id,
    channelId: message?.channel?.id || existing.channel_id,
    authorId: message?.author?.id || existing.author_id,
    isBot: message?.author ? Boolean(message.author.bot) : Boolean(existing.is_bot),
    createdAt: Number.isFinite(message?.createdTimestamp)
      ? message.createdTimestamp
      : existing.created_at,
    emojiCounts,
  });
}

function trackReactionRemoveEmoji(client, reaction) {
  const guildId = reaction?.message?.guild?.id || reaction?.message?.guildId || null;
  const messageId = reaction?.message?.id || null;
  const emoji = reaction?.emoji || reaction?._emoji;
  if (!guildId || !messageId || !emoji) return false;

  // Scope sequence claim to this emoji only so clearing emoji E beats an
  // in-flight add/remove of E without invalidating other emojis on the message.
  claimMessageEventSeq(guildId, messageId, emoji);
  const db = client.getDatabase(guildId);
  const existing = db.getMessageReaction(messageId);
  if (!existing) return false;

  const emojiCounts = parseEmojiCounts(existing.emoji_counts);
  const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
  if (!matchedKey || !Object.hasOwn(emojiCounts, matchedKey)) return false;

  delete emojiCounts[matchedKey];
  return saveMessageReactionRow(db, {
    messageId: existing.message_id,
    guildId: existing.guild_id,
    channelId: existing.channel_id,
    authorId: existing.author_id,
    isBot: Boolean(existing.is_bot),
    createdAt: existing.created_at,
    emojiCounts,
  });
}

function trackReactionRemoveAll(client, message) {
  const guildId = message?.guild?.id || message?.guildId || null;
  const messageId = message?.id || null;
  if (!guildId || !messageId) return false;
  claimMessageBarrierSeq(guildId, messageId);
  return client.getDatabase(guildId).deleteMessageReaction(messageId);
}

function trackMessageDelete(client, message) {
  const guildId = message?.guild?.id || message?.guildId || null;
  const messageId = message?.id || null;
  if (!guildId || !messageId) return false;
  claimMessageBarrierSeq(guildId, messageId);
  return client.getDatabase(guildId).deleteMessageReaction(messageId);
}

function trackMessageDeleteBulk(client, messages, channel = null) {
  if (!messages) return 0;
  let guildId = channel?.guild?.id || channel?.guildId || null;
  const ids = [];

  if (typeof messages.values === "function") {
    for (const msg of messages.values()) {
      if (typeof msg === "string") {
        ids.push(msg);
      } else if (msg?.id) {
        ids.push(String(msg.id));
        if (!guildId) guildId = msg.guild?.id || msg.guildId || null;
      }
    }
  } else if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (typeof msg === "string") {
        ids.push(msg);
      } else if (msg?.id) {
        ids.push(String(msg.id));
        if (!guildId) guildId = msg.guild?.id || msg.guildId || null;
      }
    }
  }

  if (!guildId || ids.length === 0) return 0;
  for (const id of ids) {
    claimMessageBarrierSeq(guildId, id);
  }
  return client.getDatabase(guildId).deleteMessageReactions(ids);
}

async function handleGatewayReaction(client, reaction, mode) {
  const guildId = reaction?.message?.guild?.id || reaction?.message?.guildId || null;
  const messageId = reaction?.message?.id || null;
  const emoji = reaction?.emoji || reaction?._emoji || null;
  const eventSeq = claimMessageEventSeq(guildId, messageId, emoji);

  if (reaction?.partial && typeof reaction.fetch === "function") {
    try {
      await reaction.fetch();
    } catch (error) {
      if (!isExpectedDiscordFetchError(error)) {
        client?.logger?.log?.(error, "warn");
      }
      return false;
    }
  }

  try {
    if (mode === "add") {
      await trackReactionAdd(client, reaction, { eventSeq });
    } else {
      await trackReactionRemove(client, reaction, { eventSeq });
    }
  } catch (error) {
    client?.logger?.log?.(error, "error");
  }
  return true;
}

export {
  claimMessageEventSeq,
  findMatchingEmojiKey,
  formatReactionEmoji,
  handleGatewayReaction,
  isTrackableReactionMessage,
  parseEmojiCounts,
  resolveReactionMessage,
  sumCounts,
  topEmojisFromCounts,
  trackMessageDelete,
  trackMessageDeleteBulk,
  trackReactionAdd,
  trackReactionRemove,
  trackReactionRemoveAll,
  trackReactionRemoveEmoji,
};
