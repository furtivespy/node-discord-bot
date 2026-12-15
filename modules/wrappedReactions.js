/**
 * Reaction formatter and legacy runtime Discord reaction fetcher for Bender
 * Wrapped (FUR-339, FUR-359).
 *
 * For years fully covered by live tracking (`message_reactions`), Wrapped formats
 * tracked rows directly without fetching messages from Discord. For pre-tracking
 * periods (e.g. Wrapped 2026 before tracking started), `fetchTopReactedMessages`
 * fetches reaction counts politely for untracked candidate messages and merges
 * them with tracked results for the duration of a single Wrapped run.
 */

const DEFAULT_MAX_FETCHES = 40;
const DEFAULT_DELAY_MS = 100;
const DEFAULT_TOP_LIMIT = 5;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nonEmptyString(value) {
  const trimmed = value != null ? String(value).trim() : "";
  return trimmed || null;
}

function extractMemberDisplayName(member) {
  return (
    nonEmptyString(member?.displayName) ||
    nonEmptyString(member?.nickname) ||
    nonEmptyString(member?.user?.displayName) ||
    nonEmptyString(member?.user?.globalName) ||
    nonEmptyString(member?.user?.username) ||
    null
  );
}

async function resolveServerAuthorName({
  authorId,
  discordMessage,
  guild,
  candidate,
  memberCache = new Map(),
  delayMs = DEFAULT_DELAY_MS,
  onMemberFetch = null,
} = {}) {
  const id = nonEmptyString(authorId) || "";

  const messageMemberName = extractMemberDisplayName(discordMessage?.member);
  if (messageMemberName) return messageMemberName;

  if (id && typeof guild?.members?.cache?.get === "function") {
    const cachedMemberName = extractMemberDisplayName(guild.members.cache.get(id));
    if (cachedMemberName) return cachedMemberName;
  }

  if (id && typeof guild?.members?.fetch === "function") {
    let member;
    if (memberCache.has(id)) {
      member = memberCache.get(id);
    } else {
      if (typeof onMemberFetch === "function") {
        await onMemberFetch(delayMs);
      }
      try {
        member = await guild.members.fetch(id);
      } catch {
        member = null;
      }
      memberCache.set(id, member || null);
    }
    const fetchedMemberName = extractMemberDisplayName(member);
    if (fetchedMemberName) return fetchedMemberName;
  }

  const archivedName = nonEmptyString(candidate?.author_name);
  if (archivedName) return archivedName;

  const userName =
    nonEmptyString(discordMessage?.author?.displayName) ||
    nonEmptyString(discordMessage?.author?.globalName) ||
    nonEmptyString(discordMessage?.author?.username);
  if (userName) return userName;

  return id ? `<@${id}>` : "Unknown";
}

function summarizeMessageReactions(discordMessage) {
  const reactions = discordMessage?.reactions?.cache;
  if (!reactions || typeof reactions.values !== "function") {
    return { totalReactions: 0, topEmojis: [] };
  }
  let totalReactions = 0;
  const breakdown = [];
  for (const reaction of reactions.values()) {
    const count = Number(reaction?.count || 0);
    if (count <= 0) continue;
    totalReactions += count;
    const emoji = reaction.emoji;
    const display = emoji?.id
      ? `<${emoji.animated ? "a" : ""}:${emoji.name || "emoji"}:${emoji.id}>`
      : emoji?.name || "⭐";
    breakdown.push({ emoji: display, count });
  }
  breakdown.sort((a, b) => b.count - a.count);
  return { totalReactions, topEmojis: breakdown.slice(0, 3) };
}

function buildJumpUrl(guildId, channelId, messageId) {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

async function resolveChannel(guild, channelId, channelCache) {
  if (channelCache.has(channelId)) return channelCache.get(channelId);
  let channel = guild?.channels?.cache?.get?.(channelId) || null;
  if (!channel && typeof guild?.channels?.fetch === "function") {
    try {
      channel = await guild.channels.fetch(channelId);
    } catch {
      channel = null;
    }
  }
  channelCache.set(channelId, channel);
  return channel;
}

/**
 * Fetch reaction counts for candidate messages within a single Wrapped run.
 * Never persists results across runs.
 */
async function fetchTopReactedMessages({
  guild,
  candidates = [],
  limit = DEFAULT_TOP_LIMIT,
  maxFetches = DEFAULT_MAX_FETCHES,
  delayMs = DEFAULT_DELAY_MS,
  logger = null,
} = {}) {
  const runMessageCache = new Map();
  const runChannelCache = new Map();
  const runMemberCache = new Map();
  const deduped = [];
  const seen = new Set();

  for (const candidate of candidates) {
    if (!candidate?.id || !candidate?.channel_id) continue;
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    deduped.push(candidate);
    if (deduped.length >= maxFetches) break;
  }

  const scored = [];
  let fetchedCount = 0;
  let rateLimitHits = 0;

  for (let i = 0; i < deduped.length; i += 1) {
    const candidate = deduped[i];
    if (runMessageCache.has(candidate.id)) continue;

    const channel = await resolveChannel(guild, candidate.channel_id, runChannelCache);
    if (!channel || typeof channel?.messages?.fetch !== "function") {
      runMessageCache.set(candidate.id, null);
      continue;
    }

    if (fetchedCount > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    let discordMessage = null;
    try {
      discordMessage = await channel.messages.fetch(candidate.id);
      fetchedCount += 1;
    } catch (error) {
      fetchedCount += 1;
      const status = error?.status ?? error?.httpStatus ?? error?.code;
      // 403/404 / Unknown Message (10008) / Missing Access (50001) are expected for deleted/private posts.
      if (status === 429) {
        rateLimitHits += 1;
        if (rateLimitHits >= 2) {
          logger?.log?.(`wrapped reactions: hit Discord rate limit (stopping early after ${fetchedCount} fetches)`, "warn");
          break;
        }
        logger?.log?.(`wrapped reactions: hit Discord rate limit (backing off after ${fetchedCount} fetches)`, "warn");
        if (delayMs > 0) await sleep(Math.max(delayMs * 5, 1000));
        continue;
      }
      if (status !== 404 && status !== 403 && status !== 10008 && status !== 50001 && status !== 50013) {
        logger?.log?.(`wrapped reactions: failed to fetch ${candidate.id} (${error?.message || error})`, "warn");
      }
      runMessageCache.set(candidate.id, null);
      continue;
    }

    runMessageCache.set(candidate.id, discordMessage);
    if (!discordMessage) continue;

    const { totalReactions, topEmojis } = summarizeMessageReactions(discordMessage);
    if (totalReactions <= 0) continue;

    const authorId = candidate.author_id || discordMessage.author?.id;
    const content = String(discordMessage.content || candidate.content || "").trim();
    const jumpUrl =
      discordMessage.url || buildJumpUrl(guild?.id || "0", candidate.channel_id, candidate.id);

    scored.push({
      candidate,
      discordMessage,
      id: candidate.id,
      channelId: candidate.channel_id,
      authorId,
      content,
      totalReactions,
      topEmojis,
      jumpUrl,
      createdAt: candidate.created_at || discordMessage.createdTimestamp || 0,
    });
  }

  scored.sort((a, b) => b.totalReactions - a.totalReactions || b.createdAt - a.createdAt);

  const topEntries = scored.slice(0, Math.max(0, limit));
  let memberFetches = 0;
  const onMemberFetch = async (waitMs) => {
    if (memberFetches > 0 && waitMs > 0) {
      await sleep(waitMs);
    }
    memberFetches += 1;
  };

  const items = [];
  for (const entry of topEntries) {
    const authorName = await resolveServerAuthorName({
      authorId: entry.authorId,
      discordMessage: entry.discordMessage,
      guild,
      candidate: entry.candidate,
      memberCache: runMemberCache,
      delayMs,
      onMemberFetch,
    });
    items.push({
      id: entry.id,
      channelId: entry.channelId,
      authorId: entry.authorId,
      authorName,
      content: entry.content,
      totalReactions: entry.totalReactions,
      topEmojis: entry.topEmojis,
      jumpUrl: entry.jumpUrl,
      createdAt: entry.createdAt,
    });
  }

  return {
    items,
    fetchedCount,
    candidateCount: deduped.length,
  };
}

/**
 * Format rows read from `message_reactions` into the shape expected by
 * `buildReactionsEmbed`, resolving server display names without fetching
 * messages from Discord.
 */
async function formatTrackedReactedMessages({
  guild,
  rows = [],
  delayMs = DEFAULT_DELAY_MS,
} = {}) {
  const runMemberCache = new Map();
  let memberFetches = 0;
  const onMemberFetch = async (waitMs) => {
    if (memberFetches > 0 && waitMs > 0) {
      await sleep(waitMs);
    }
    memberFetches += 1;
  };

  const items = [];
  for (const row of rows) {
    if (!row?.id || !row?.channel_id) continue;
    const totalReactions = Number(row.totalReactions ?? row.total_count ?? 0);
    if (totalReactions <= 0) continue;

    const authorName = await resolveServerAuthorName({
      authorId: row.author_id,
      discordMessage: null,
      guild,
      candidate: row,
      memberCache: runMemberCache,
      delayMs,
      onMemberFetch,
    });

    items.push({
      id: row.id,
      channelId: row.channel_id,
      authorId: row.author_id,
      authorName,
      content: String(row.content || "").trim(),
      totalReactions,
      topEmojis: Array.isArray(row.topEmojis) ? row.topEmojis : [],
      jumpUrl: buildJumpUrl(guild?.id || row.guild_id || "0", row.channel_id, row.id),
      createdAt: Number(row.created_at || 0),
    });
  }

  return {
    items,
    fetchedCount: 0,
    candidateCount: rows.length,
    source: "tracked",
  };
}

export {
  DEFAULT_DELAY_MS,
  DEFAULT_MAX_FETCHES,
  DEFAULT_TOP_LIMIT,
  buildJumpUrl,
  extractMemberDisplayName,
  fetchTopReactedMessages,
  formatTrackedReactedMessages,
  resolveServerAuthorName,
  summarizeMessageReactions,
};
