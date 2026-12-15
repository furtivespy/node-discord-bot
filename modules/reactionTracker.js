/**
 * Live per-message reaction tracking for Bender Wrapped (FUR-359).
 *
 * Tracks reaction add/remove/remove-emoji/remove-all and message deletes into
 * each guild's SQLite `message_reactions` table, independent of starboard.
 * Respects archive privacy rules (skips DMs, system messages, NSFW channels,
 * and `skipChannels`) and stores IDs and counts only — never message content.
 */

const EXPECTED_DISCORD_FETCH_CODES = new Set([403, 404, 10003, 10008, 50001, 50013]);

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

function findMatchingEmojiKey(emojiCounts, emoji) {
  const key = formatReactionEmoji(emoji);
  if (key && Object.hasOwn(emojiCounts, key)) {
    return key;
  }
  if (emoji?.id) {
    const suffix = `:${emoji.id}>`;
    const match = Object.keys(emojiCounts).find((k) => k.endsWith(suffix));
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
  if (message.channel.nsfw || message.channel.parent?.nsfw) return false;
  const skipChannels =
    typeof client?.getSkipChannels === "function" ? client.getSkipChannels(message.guild) : [];
  if (skipChannels.includes(message.channel.id)) return false;
  if (message.channel.parentId && skipChannels.includes(message.channel.parentId)) return false;
  return true;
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

async function trackReactionAdd(client, reaction) {
  const message = await resolveReactionMessage(reaction, client?.logger);
  if (!isTrackableReactionMessage(client, message)) return false;

  const emoji = reaction.emoji || reaction._emoji;
  const emojiKey = formatReactionEmoji(emoji);
  if (!emojiKey) return false;

  const db = client.getDatabase(message.guild.id);
  const existing = db.getMessageReaction(message.id);
  const emojiCounts = existing
    ? parseEmojiCounts(existing.emoji_counts)
    : seedEmojiCountsFromMessage(message);

  const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
  const prevCount = matchedKey ? emojiCounts[matchedKey] || 0 : 0;
  if (matchedKey && matchedKey !== emojiKey) {
    delete emojiCounts[matchedKey];
  }

  const nextCount =
    Number.isInteger(reaction.count) && reaction.count >= 0 ? reaction.count : prevCount + 1;
  if (nextCount > 0) {
    emojiCounts[emojiKey] = nextCount;
  } else {
    delete emojiCounts[emojiKey];
  }

  const totalCount = sumCounts(emojiCounts);
  if (totalCount <= 0) {
    db.deleteMessageReaction(message.id);
    return true;
  }

  const authorId = message.author?.id || existing?.author_id || null;
  if (!authorId) return false;

  const createdAt = Number.isFinite(message.createdTimestamp)
    ? message.createdTimestamp
    : (existing?.created_at ?? Date.now());
  const isBot = message.author ? (message.author.bot ? 1 : 0) : (existing?.is_bot ?? 0);

  db.upsertMessageReaction({
    message_id: String(message.id),
    guild_id: String(message.guild.id),
    channel_id: String(message.channel.id),
    author_id: String(authorId),
    is_bot: isBot,
    created_at: createdAt,
    total_count: totalCount,
    emoji_counts: JSON.stringify(emojiCounts),
    updated_at: Date.now(),
  });
  return true;
}

async function trackReactionRemove(client, reaction) {
  const fallbackGuildId = reaction?.message?.guild?.id || reaction?.message?.guildId || null;
  const fallbackMessageId = reaction?.message?.id || null;
  const emoji = reaction?.emoji || reaction?._emoji;

  const message = await resolveReactionMessage(reaction, client?.logger);
  const guildId = message?.guild?.id || message?.guildId || fallbackGuildId;
  const messageId = message?.id || fallbackMessageId;
  if (!guildId || !messageId) return false;

  const db = client.getDatabase(guildId);
  const existing = db.getMessageReaction(messageId);

  if (!existing) {
    if (!message || !isTrackableReactionMessage(client, message)) return false;
    const emojiKey = formatReactionEmoji(emoji);
    const emojiCounts = seedEmojiCountsFromMessage(message);
    if (emojiKey) {
      const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
      if (Number.isInteger(reaction.count) && reaction.count >= 0) {
        if (matchedKey && matchedKey !== emojiKey) delete emojiCounts[matchedKey];
        if (reaction.count > 0) emojiCounts[emojiKey] = reaction.count;
        else delete emojiCounts[emojiKey];
      }
    }
    const totalCount = sumCounts(emojiCounts);
    if (totalCount <= 0) return false;
    const authorId = message.author?.id || null;
    if (!authorId) return false;
    db.upsertMessageReaction({
      message_id: String(messageId),
      guild_id: String(guildId),
      channel_id: String(message.channel.id),
      author_id: String(authorId),
      is_bot: message.author.bot ? 1 : 0,
      created_at: Number.isFinite(message.createdTimestamp) ? message.createdTimestamp : Date.now(),
      total_count: totalCount,
      emoji_counts: JSON.stringify(emojiCounts),
      updated_at: Date.now(),
    });
    return true;
  }

  const emojiCounts = parseEmojiCounts(existing.emoji_counts);
  const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
  if (matchedKey) {
    const prevCount = emojiCounts[matchedKey] || 0;
    const nextCount =
      Number.isInteger(reaction.count) && reaction.count >= 0
        ? reaction.count
        : Math.max(0, prevCount - 1);
    if (nextCount <= 0) {
      delete emojiCounts[matchedKey];
    } else {
      emojiCounts[matchedKey] = nextCount;
    }
  }

  const totalCount = sumCounts(emojiCounts);
  if (totalCount <= 0) {
    db.deleteMessageReaction(messageId);
    return true;
  }

  db.upsertMessageReaction({
    message_id: String(existing.message_id),
    guild_id: String(existing.guild_id),
    channel_id: String(message?.channel?.id || existing.channel_id),
    author_id: String(message?.author?.id || existing.author_id),
    is_bot: message?.author ? (message.author.bot ? 1 : 0) : existing.is_bot,
    created_at: Number.isFinite(message?.createdTimestamp)
      ? message.createdTimestamp
      : existing.created_at,
    total_count: totalCount,
    emoji_counts: JSON.stringify(emojiCounts),
    updated_at: Date.now(),
  });
  return true;
}

function trackReactionRemoveEmoji(client, reaction) {
  const guildId = reaction?.message?.guild?.id || reaction?.message?.guildId || null;
  const messageId = reaction?.message?.id || null;
  const emoji = reaction?.emoji || reaction?._emoji;
  if (!guildId || !messageId || !emoji) return false;

  const db = client.getDatabase(guildId);
  const existing = db.getMessageReaction(messageId);
  if (!existing) return false;

  const emojiCounts = parseEmojiCounts(existing.emoji_counts);
  const matchedKey = findMatchingEmojiKey(emojiCounts, emoji);
  if (!matchedKey || !Object.hasOwn(emojiCounts, matchedKey)) return false;

  delete emojiCounts[matchedKey];
  const totalCount = sumCounts(emojiCounts);
  if (totalCount <= 0) {
    db.deleteMessageReaction(messageId);
    return true;
  }

  db.upsertMessageReaction({
    message_id: String(existing.message_id),
    guild_id: String(existing.guild_id),
    channel_id: String(existing.channel_id),
    author_id: String(existing.author_id),
    is_bot: existing.is_bot,
    created_at: existing.created_at,
    total_count: totalCount,
    emoji_counts: JSON.stringify(emojiCounts),
    updated_at: Date.now(),
  });
  return true;
}

function trackReactionRemoveAll(client, message) {
  const guildId = message?.guild?.id || message?.guildId || null;
  const messageId = message?.id || null;
  if (!guildId || !messageId) return false;
  return client.getDatabase(guildId).deleteMessageReaction(messageId);
}

function trackMessageDelete(client, message) {
  const guildId = message?.guild?.id || message?.guildId || null;
  const messageId = message?.id || null;
  if (!guildId || !messageId) return false;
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
  return client.getDatabase(guildId).deleteMessageReactions(ids);
}

export {
  findMatchingEmojiKey,
  formatReactionEmoji,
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
