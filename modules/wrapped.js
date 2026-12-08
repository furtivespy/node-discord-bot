/**
 * Orchestrator and embed renderer for Bender Wrapped (FUR-339).
 *
 * Produces four embeds — one per section:
 *   1. The year in numbers + people awards
 *   2. Most reacted posts
 *   3. Words of the year + catchphrase counter
 *   4. Bender's roast of the year (with big topics)
 */
import { EmbedBuilder } from "discord.js";
import { fetchTopReactedMessages } from "./wrappedReactions.js";
import { generateWrappedTopicsAndRoast } from "./wrappedRoast.js";
import {
  analyzeWordsAndCatchphrases,
  listCuratedPhrases,
  queryReactionCandidates,
  queryYearMessages,
  queryYearStats,
  sampleMessagesByMonth,
  yearBoundsUtc,
} from "./wrappedStats.js";

const COLORS = {
  numbers: 0xe67e22,
  reactions: 0xf1c40f,
  words: 0x3498db,
  roast: 0x9b59b6,
};

const MAX_COMBINED_EMBED_CHARS = 5800;

function truncateInline(text, max) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function truncateMultiline(text, max) {
  const s = String(text || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function embedCharCount(embed) {
  const json = typeof embed?.toJSON === "function" ? embed.toJSON() : embed || {};
  let total = 0;
  if (json.title) total += json.title.length;
  if (json.description) total += json.description.length;
  if (json.footer?.text) total += json.footer.text.length;
  if (json.author?.name) total += json.author.name.length;
  for (const field of json.fields || []) {
    if (field.name) total += field.name.length;
    if (field.value) total += field.value.length;
  }
  return total;
}

/**
 * Ensure the combined character count of all embeds stays within Discord's
 * 6,000-character message embed limit by trimming long descriptions if needed.
 */
function enforceCombinedEmbedLimit(embeds, maxTotal = MAX_COMBINED_EMBED_CHARS) {
  let total = embeds.reduce((sum, e) => sum + embedCharCount(e), 0);
  if (total <= maxTotal) return embeds;

  // Trim from the largest descriptions first (roast, then reactions) while preserving newlines.
  const order = [3, 1, 2, 0];
  for (const idx of order) {
    if (total <= maxTotal) break;
    const embed = embeds[idx];
    if (!embed) continue;
    const json = embed.toJSON();
    const desc = json.description || "";
    if (desc.length > 200) {
      const overflow = total - maxTotal;
      const targetLen = Math.max(200, desc.length - overflow);
      const trimmed = truncateMultiline(desc, targetLen);
      embed.setDescription(trimmed);
      total -= desc.length - trimmed.length;
    }
  }
  return embeds;
}

function buildNumbersEmbed({ guildName, year, stats, isPreview }) {
  const safeGuild = truncateInline(guildName, 80);
  const embed = new EmbedBuilder()
    .setColor(COLORS.numbers)
    .setTitle(`📊 ${safeGuild} Wrapped ${year} — The Year in Numbers`)
    .setDescription(
      isPreview
        ? `Year-to-date preview from archived channels in **${safeGuild}**.`
        : `A look back at **${year}** in **${safeGuild}** (from tracked/backfilled channels).`
    );

  const statLines = [
    `• **Total messages:** ${formatNumber(stats.totalMessages)}`,
    stats.busiestDay
      ? `• **Busiest day:** ${stats.busiestDay.date} (**${formatNumber(stats.busiestDay.count)}** messages)`
      : null,
    stats.busiestChannel
      ? `• **Busiest channel:** <#${stats.busiestChannel.channelId}> (**${formatNumber(stats.busiestChannel.count)}** messages)`
      : null,
    stats.quietestMonth
      ? `• **Quietest month:** ${stats.quietestMonth.label} (**${formatNumber(stats.quietestMonth.count)}** messages)`
      : null,
    stats.peakHour
      ? `• **Peak hour:** ${stats.peakHour.label} (**${formatNumber(stats.peakHour.count)}** messages)`
      : null,
    stats.busiestWeekday
      ? `• **Busiest weekday:** ${stats.busiestWeekday.label} (**${formatNumber(stats.busiestWeekday.count)}** messages)`
      : null,
  ].filter(Boolean);

  embed.addFields({
    name: "📈 Server Stats",
    value: truncateMultiline(statLines.join("\n") || "No stats available.", 900),
  });

  const awardLines = [
    stats.chattiestPoster
      ? `🏆 **Chattiest poster:** **${truncateInline(stats.chattiestPoster.name, 60)}** (${formatNumber(stats.chattiestPoster.count)} messages)`
      : null,
    stats.mostTaggedBender
      ? `🤖 **Most often tagged Bender:** **${truncateInline(stats.mostTaggedBender.name, 60)}** (${formatNumber(stats.mostTaggedBender.count)} times)`
      : "🤖 **Most often tagged Bender:** Nobody tagged Bender yet this year!",
  ].filter(Boolean);

  embed.addFields({
    name: "🏅 People Awards",
    value: truncateMultiline(awardLines.join("\n"), 900),
  });

  return embed;
}

function buildReactionsEmbed({ year, reactions }) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.reactions)
    .setTitle(`🔥 Most Reacted Posts of ${year}`);

  const items = reactions?.items || [];
  if (items.length === 0) {
    embed.setDescription(
      "No reacted messages were found among starboard and high-activity candidates for this year."
    );
    return embed;
  }

  const lines = items.map((item, idx) => {
    const emojis = item.topEmojis?.length
      ? ` (${item.topEmojis.map((e) => `${e.emoji} ${e.count}`).join(", ")})`
      : "";
    const snippet = item.content ? `"${truncateInline(item.content, 110)}"` : "*(attachment / embed)*";
    return `**${idx + 1}.** **${item.totalReactions}** reactions${emojis} — **${truncateInline(item.authorName, 60)}**\n> ${snippet}\n[Jump to message](${item.jumpUrl})`;
  });

  embed.setDescription(truncateMultiline(lines.join("\n\n"), 1800));
  return embed;
}

function buildWordsEmbed({ year, wordsAnalysis }) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.words)
    .setTitle(`💬 Words of ${year} & Catchphrases`);

  const topWords = wordsAnalysis?.topWords || [];
  const topPhrases = wordsAnalysis?.topPhrases || [];

  const wordText = topWords.length
    ? topWords.map((w, i) => `**${i + 1}.** \`${w.word}\` (${formatNumber(w.count)})`).join(" · ")
    : "Not enough messages yet to calculate top words.";

  embed.addFields({
    name: "🗣️ Top Words",
    value: truncateInline(wordText, 800),
  });

  if (topPhrases.length) {
    const phraseText = topPhrases
      .map((p) => `• "${truncateInline(p.phrase, 60)}" (${formatNumber(p.count)})`)
      .join("\n");
    embed.addFields({
      name: "🔁 Recurring Phrases",
      value: truncateMultiline(phraseText, 800),
    });
  }

  const catchphraseLines = [];
  for (const hit of (wordsAnalysis?.curatedHits || []).slice(0, 5)) {
    if (hit.topAuthor) {
      const extra =
        hit.totalCount > hit.topAuthor.count
          ? ` (${formatNumber(hit.totalCount)} server-wide)`
          : "";
      catchphraseLines.push(
        `• **${truncateInline(hit.topAuthor.name, 60)}** posted "${truncateInline(hit.phrase, 70)}" **${formatNumber(hit.topAuthor.count)}** times${extra}.`
      );
    }
  }
  for (const auto of (wordsAnalysis?.autoCatchphrases || []).slice(0, 5)) {
    if (catchphraseLines.length >= 6) break;
    catchphraseLines.push(
      `• **${truncateInline(auto.name, 60)}** repeated "${truncateInline(auto.phrase, 70)}" **${formatNumber(auto.count)}** times.`
    );
  }

  embed.addFields({
    name: "🎯 Catchphrase Counter",
    value: truncateMultiline(
      catchphraseLines.length
        ? catchphraseLines.join("\n")
        : "No recurring catchphrases stood out yet. Admins can add running jokes with `/wrapped phrase add`.",
      900
    ),
  });

  return embed;
}

function buildRoastEmbed({ year, roastResult, isPreview }) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.roast)
    .setTitle(`🤖 Bender's Roast of ${year}`);

  const topics = roastResult?.topics || [];
  if (topics.length) {
    const topicLines = topics.map(
      (t, i) =>
        `**${i + 1}. ${truncateInline(t.title, 70)}**${t.summary ? ` — ${truncateInline(t.summary, 140)}` : ""}`
    );
    embed.addFields({
      name: "🗂️ Big Topics of the Year",
      value: truncateMultiline(topicLines.join("\n"), 950),
    });
  }

  const roastBody =
    roastResult?.roast ||
    roastResult?.fallback ||
    "No roast was generated for this run.";
  embed.setDescription(truncateMultiline(roastBody, 1400));

  embed.setFooter({
    text: isPreview
      ? `Ephemeral preview · run /wrapped post to publish · Wrapped ${year}`
      : `Bender Wrapped ${year}`,
  });

  return embed;
}

function buildWrappedEmbeds({
  guildName,
  year,
  stats,
  reactions,
  wordsAnalysis,
  roastResult,
  isPreview = false,
}) {
  const embeds = [
    buildNumbersEmbed({ guildName, year, stats, isPreview }),
    buildReactionsEmbed({ year, reactions }),
    buildWordsEmbed({ year, wordsAnalysis }),
    buildRoastEmbed({ year, roastResult, isPreview }),
  ];
  return enforceCombinedEmbedLimit(embeds);
}

async function generateGuildWrapped({
  client,
  guild,
  year = new Date().getUTCFullYear(),
  isPreview = false,
  delayMs,
  maxReactionFetches,
  reactionFetcher = fetchTopReactedMessages,
  roastGenerator = generateWrappedTopicsAndRoast,
} = {}) {
  const { year: resolvedYear } = yearBoundsUtc(year);
  const db = client.getDatabase(guild.id);
  const settings = client.getSettings(guild) || {};
  const peopleMap = typeof db.getPeopleMap === "function" ? db.getPeopleMap() : new Map();
  const guildMembersCache = guild?.members?.cache || null;

  const stats = queryYearStats(db, {
    year: resolvedYear,
    botUserId: client.user?.id || null,
    peopleMap,
    guildMembersCache,
  });

  if (stats.totalMessages === 0) {
    return {
      empty: true,
      year: resolvedYear,
      stats,
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.numbers)
          .setTitle(`📊 ${truncateInline(guild.name || "Server", 80)} Wrapped ${resolvedYear}`)
          .setDescription(
            `No archived human messages were found for **${resolvedYear}** in this server yet.\nRun \`/backfill status\` or \`/backfill start\` to archive channel history first.`
          ),
      ],
    };
  }

  const messages = queryYearMessages(db, { year: resolvedYear });
  const curatedPhrases = listCuratedPhrases(settings);
  const wordsAnalysis = analyzeWordsAndCatchphrases(messages, {
    curatedPhrases,
    peopleMap,
    guildMembersCache,
  });

  const candidates = queryReactionCandidates(db, {
    year: resolvedYear,
    maxCandidates: maxReactionFetches || 40,
  });

  const reactions = await reactionFetcher({
    guild,
    candidates,
    peopleMap,
    limit: 5,
    maxFetches: maxReactionFetches || 40,
    delayMs,
    logger: client.logger,
  });

  const monthlySamples = sampleMessagesByMonth(db, {
    year: resolvedYear,
    peopleMap,
    guildMembersCache,
  });

  const roastResult = await roastGenerator({
    geminiAI: client.geminiAI,
    guildName: guild.name || "this server",
    year: resolvedYear,
    personalityKey: settings.ai_selected_personality || "bender",
    stats,
    wordsAnalysis,
    monthlySamples,
    logger: client.logger,
  });

  const embeds = buildWrappedEmbeds({
    guildName: guild.name || "Server",
    year: resolvedYear,
    stats,
    reactions,
    wordsAnalysis,
    roastResult,
    isPreview,
  });

  return {
    empty: false,
    year: resolvedYear,
    stats,
    reactions,
    wordsAnalysis,
    roastResult,
    embeds,
  };
}

export {
  COLORS,
  MAX_COMBINED_EMBED_CHARS,
  buildNumbersEmbed,
  buildReactionsEmbed,
  buildRoastEmbed,
  buildWordsEmbed,
  buildWrappedEmbeds,
  embedCharCount,
  enforceCombinedEmbedLimit,
  generateGuildWrapped,
  truncateInline,
  truncateMultiline,
};
