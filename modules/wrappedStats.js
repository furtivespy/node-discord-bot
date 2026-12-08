/**
 * Year-end Wrapped stats queries, word/phrase analysis, catchphrase counter,
 * and monthly message sampling (FUR-339).
 *
 * Reads only the calling guild's SQLite database (`chat_messages`, `starboard`,
 * `people`) and guild-scoped curated phrases from `settings.wrapped_phrases`.
 */

const MAX_CURATED_PHRASES = 25;
const MAX_PHRASE_LENGTH = 120;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const STOPWORDS = new Set([
  "a", "about", "above", "after", "again", "against", "all", "also", "am", "an",
  "and", "any", "are", "aren", "arent", "as", "at", "back", "be", "because",
  "been", "before", "being", "below", "between", "both", "but", "by", "can",
  "cant", "cannot", "could", "couldnt", "did", "didn", "didnt", "do", "does",
  "doesn", "doesnt", "doing", "don", "dont", "down", "during", "each", "even",
  "ever", "few", "for", "from", "further", "get", "gets", "getting", "got",
  "had", "hadnt", "has", "hasnt", "have", "havent", "having", "he", "hed",
  "hell", "her", "here", "heres", "hers", "herself", "hes", "him", "himself",
  "his", "how", "hows", "http", "https", "id", "if", "ill", "im", "in", "into",
  "is", "isnt", "it", "its", "itself", "ive", "just", "know", "like", "ll",
  "make", "may", "me", "might", "more", "most", "much", "must", "my", "myself",
  "need", "no", "nor", "not", "now", "of", "off", "oh", "ok", "okay", "on",
  "once", "one", "only", "or", "other", "ought", "our", "ours", "ourselves",
  "out", "over", "own", "really", "re", "right", "said", "same", "say", "see",
  "she", "shed", "shell", "shes", "should", "shouldnt", "so", "some", "still",
  "such", "sure", "take", "than", "that", "thats", "the", "their", "theirs",
  "them", "themselves", "then", "there", "theres", "these", "they", "theyd",
  "theyll", "theyre", "theyve", "think", "this", "those", "though", "through",
  "time", "to", "too", "under", "until", "up", "us", "ve", "very", "want",
  "was", "wasnt", "way", "we", "wed", "well", "were", "werent", "weve", "what",
  "whats", "when", "whens", "where", "wheres", "which", "while", "who", "whos",
  "whom", "why", "whys", "will", "with", "wont", "would", "wouldnt", "www",
  "yeah", "yep", "yes", "yet", "you", "youd", "youll", "your", "youre", "yours",
  "yourself", "yourselves", "youve", "lol", "lmao", "haha", "hahaha", "omg",
  "idk", "imo", "tbh", "btw", "com", "org", "net", "gif", "png", "jpg", "jpeg",
  "webp", "image", "tenor", "giphy", "discord", "discordapp", "cdn",
]);

const TRIVIAL_CATCHPHRASES = new Set([
  "good morning",
  "good night",
  "thank you",
  "thanks",
  "sounds good",
  "makes sense",
  "i think",
  "i know",
  "me too",
  "oh no",
  "oh nice",
  "no way",
  "for real",
  "see you",
  "happy birthday",
]);

const URL_RE = /https?:\/\/\S+/gi;
const MENTION_RE = /<@!?\d+>|<#\d+>|<@&\d+>/g;
const CUSTOM_EMOJI_RE = /<a?:[a-zA-Z0-9_]+:\d+>/g;
const IMAGE_PLACEHOLDER_RE = /\[image:[^\]]*\]/gi;

function rawSqlite(db) {
  return db?.db || db;
}

function yearBoundsUtc(year = new Date().getUTCFullYear()) {
  const safeYear = Number.isInteger(year) ? year : new Date().getUTCFullYear();
  const startMs = Date.UTC(safeYear, 0, 1, 0, 0, 0, 0);
  const endMs = Date.UTC(safeYear + 1, 0, 1, 0, 0, 0, 0);
  return { year: safeYear, startMs, endMs };
}

function formatHourUtc(hour) {
  const h = Number(hour);
  if (!Number.isInteger(h) || h < 0 || h > 23) return "unknown";
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${period} UTC`;
}

function formatMonthLabel(monthKey) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || ""));
  if (!match) return String(monthKey || "unknown");
  const idx = Number(match[2]) - 1;
  return MONTH_NAMES[idx] || monthKey;
}

function resolveDisplayName(authorId, fallbackName, peopleMap, guildMembersCache) {
  const id = authorId != null ? String(authorId) : "";
  if (id && peopleMap instanceof Map && peopleMap.has(id)) {
    return peopleMap.get(id);
  }
  if (id && guildMembersCache && typeof guildMembersCache.get === "function") {
    const member = guildMembersCache.get(id);
    const nick = member?.displayName || member?.user?.globalName || member?.user?.username;
    if (nick) return nick;
  }
  if (fallbackName && String(fallbackName).trim()) {
    return String(fallbackName).trim();
  }
  return id ? `<@${id}>` : "Unknown";
}

function stripDiscordNoise(text) {
  return String(text || "")
    .replace(URL_RE, " ")
    .replace(MENTION_RE, " ")
    .replace(CUSTOM_EMOJI_RE, " ")
    .replace(IMAGE_PLACEHOLDER_RE, " ");
}

function normalizePhrase(text) {
  return stripDiscordNoise(text)
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Canonicalize contractions and close conversational variants so phrases like
 * "why is no one talking", "why isn't anyone talking?", and "why is nobody
 * talking" map to the same fuzzy key.
 */
function fuzzyPhraseKey(text) {
  // Expand apostrophe contractions BEFORE stripping punctuation so past-tense
  // words like "were" are never confused with "we're".
  const expanded = stripDiscordNoise(text)
    .toLowerCase()
    .replace(/\bwe['’]re\b/g, "we are")
    .replace(/\bi['’]m\b/g, "i am")
    .replace(/\byou['’]re\b/g, "you are")
    .replace(/\bthey['’]re\b/g, "they are")
    .replace(/\bit['’]s\b/g, "it is");

  let s = ` ${normalizePhrase(expanded)} `;
  if (s.trim() === "") return "";

  const replacements = [
    [/\bisnt\b/g, "is not"],
    [/\barent\b/g, "are not"],
    [/\bdont\b/g, "do not"],
    [/\bdoesnt\b/g, "does not"],
    [/\bdidnt\b/g, "did not"],
    [/\bcant\b/g, "can not"],
    [/\bcannot\b/g, "can not"],
    [/\bwont\b/g, "will not"],
    [/\bwhats\b/g, "what is"],
    [/\bwhys\b/g, "why is"],
    [/\bwheres\b/g, "where is"],
    [/\bwhos\b/g, "who is"],
    [/\btheres\b/g, "there is"],
    [/\bthats\b/g, "that is"],
    [/\bheres\b/g, "here is"],
    [/\byoure\b/g, "you are"],
    [/\btheyre\b/g, "they are"],
    [/\bim\b/g, "i am"],
    [/\bno one\b/g, "nobody"],
    [/\bnoone\b/g, "nobody"],
    [/\bnot anyone\b/g, "nobody"],
    [/\bnot anybody\b/g, "nobody"],
    [/\banybody\b/g, "anyone"],
    [/\bchatting\b/g, "talking"],
    [/\bsaying anything\b/g, "talking"],
    [/\bwhy is not anyone\b/g, "why is nobody"],
    [/\bwhy are not anyone\b/g, "why is nobody"],
    [/\bwhy is anyone not\b/g, "why is nobody"],
  ];

  for (const [pattern, replacement] of replacements) {
    s = s.replace(pattern, replacement);
  }
  return s.replace(/\s+/g, " ").trim();
}

function tokenSetSimilarity(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let shared = 0;
  for (const tok of setA) {
    if (setB.has(tok)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  return union > 0 ? shared / union : 0;
}

function matchPreparedPhrase(
  normMsg,
  getFuzzyMsg,
  { normTarget, fuzzyTarget, targetTokens }
) {
  if (!normMsg || !normTarget) return false;

  // Direct substring match on normalized text (bounded by word edges).
  if (` ${normMsg} `.includes(` ${normTarget} `)) return true;

  if (!fuzzyTarget) return false;
  const fuzzy = getFuzzyMsg();
  if (!fuzzy.key) return false;
  if (` ${fuzzy.key} `.includes(` ${fuzzyTarget} `)) return true;

  // Token-overlap check for multi-word phrases (handles minor word swaps/insertions).
  if (targetTokens.length >= 3 && fuzzy.tokens.length >= targetTokens.length - 1) {
    // Compare against whole message if close in length, or sliding window.
    if (fuzzy.tokens.length <= targetTokens.length + 3) {
      if (tokenSetSimilarity(fuzzy.tokens, targetTokens) >= 0.75) return true;
    } else {
      const winSize = targetTokens.length + 1;
      for (let i = 0; i <= fuzzy.tokens.length - targetTokens.length; i += 1) {
        const windowTokens = fuzzy.tokens.slice(i, i + winSize);
        if (tokenSetSimilarity(windowTokens, targetTokens) >= 0.8) return true;
      }
    }
  }
  return false;
}

function phrasesFuzzyMatch(messageText, targetPhrase) {
  const normMsg = normalizePhrase(messageText);
  const normTarget = normalizePhrase(targetPhrase);
  if (!normMsg || !normTarget) return false;
  const fuzzyTarget = fuzzyPhraseKey(targetPhrase);
  const targetTokens = fuzzyTarget ? fuzzyTarget.split(" ").filter(Boolean) : [];
  let cachedFuzzy = null;
  const getFuzzyMsg = () => {
    if (!cachedFuzzy) {
      const key = fuzzyPhraseKey(messageText);
      cachedFuzzy = { key, tokens: key ? key.split(" ").filter(Boolean) : [] };
    }
    return cachedFuzzy;
  };
  return matchPreparedPhrase(normMsg, getFuzzyMsg, { normTarget, fuzzyTarget, targetTokens });
}

function queryYearStats(db, { year, botUserId = null, peopleMap = null, guildMembersCache = null } = {}) {
  const sqlite = rawSqlite(db);
  const { year: resolvedYear, startMs, endMs } = yearBoundsUtc(year);
  const resolvedPeople =
    peopleMap instanceof Map
      ? peopleMap
      : typeof db?.getPeopleMap === "function"
        ? db.getPeopleMap()
        : new Map();

  const totalRow = sqlite
    .prepare(
      `SELECT COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0`
    )
    .get(startMs, endMs);

  const totalMessages = Number(totalRow?.count || 0);
  if (totalMessages === 0) {
    return {
      year: resolvedYear,
      totalMessages: 0,
      busiestDay: null,
      busiestChannel: null,
      quietestMonth: null,
      peakHour: null,
      busiestWeekday: null,
      chattiestPoster: null,
      mostTaggedBender: null,
    };
  }

  const busiestDayRow = sqlite
    .prepare(
      `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day,
              COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       GROUP BY day
       ORDER BY count DESC, day ASC
       LIMIT 1`
    )
    .get(startMs, endMs);

  const busiestChannelRow = sqlite
    .prepare(
      `SELECT channel_id, COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       GROUP BY channel_id
       ORDER BY count DESC, channel_id ASC
       LIMIT 1`
    )
    .get(startMs, endMs);

  const quietestMonthRow = sqlite
    .prepare(
      `SELECT strftime('%Y-%m', created_at / 1000, 'unixepoch') AS month,
              COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       GROUP BY month
       ORDER BY count ASC, month ASC
       LIMIT 1`
    )
    .get(startMs, endMs);

  const peakHourRow = sqlite
    .prepare(
      `SELECT CAST(strftime('%H', created_at / 1000, 'unixepoch') AS INTEGER) AS hour,
              COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       GROUP BY hour
       ORDER BY count DESC, hour ASC
       LIMIT 1`
    )
    .get(startMs, endMs);

  const busiestWeekdayRow = sqlite
    .prepare(
      `SELECT CAST(strftime('%w', created_at / 1000, 'unixepoch') AS INTEGER) AS weekday,
              COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       GROUP BY weekday
       ORDER BY count DESC, weekday ASC
       LIMIT 1`
    )
    .get(startMs, endMs);

  const chattiestRow = sqlite
    .prepare(
      `SELECT author_id, MAX(author_name) AS author_name, COUNT(*) AS count
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       GROUP BY author_id
       ORDER BY count DESC, author_id ASC
       LIMIT 1`
    )
    .get(startMs, endMs);

  let mostTaggedBender = null;
  if (botUserId) {
    const plainMention = `%<@${botUserId}>%`;
    const nickMention = `%<@!${botUserId}>%`;
    const taggedRow = sqlite
      .prepare(
        `SELECT author_id, MAX(author_name) AS author_name, COUNT(*) AS count
         FROM chat_messages
         WHERE created_at >= ? AND created_at < ? AND is_bot = 0
           AND (content LIKE ? OR content LIKE ?)
         GROUP BY author_id
         ORDER BY count DESC, author_id ASC
         LIMIT 1`
      )
      .get(startMs, endMs, plainMention, nickMention);
    if (taggedRow && taggedRow.count > 0) {
      mostTaggedBender = {
        authorId: taggedRow.author_id,
        name: resolveDisplayName(
          taggedRow.author_id,
          taggedRow.author_name,
          resolvedPeople,
          guildMembersCache
        ),
        count: Number(taggedRow.count),
      };
    }
  }

  return {
    year: resolvedYear,
    totalMessages,
    busiestDay: busiestDayRow
      ? { date: busiestDayRow.day, count: Number(busiestDayRow.count) }
      : null,
    busiestChannel: busiestChannelRow
      ? { channelId: busiestChannelRow.channel_id, count: Number(busiestChannelRow.count) }
      : null,
    quietestMonth: quietestMonthRow
      ? {
          month: quietestMonthRow.month,
          label: formatMonthLabel(quietestMonthRow.month),
          count: Number(quietestMonthRow.count),
        }
      : null,
    peakHour: peakHourRow
      ? {
          hour: Number(peakHourRow.hour),
          label: formatHourUtc(peakHourRow.hour),
          count: Number(peakHourRow.count),
        }
      : null,
    busiestWeekday: busiestWeekdayRow
      ? {
          weekday: Number(busiestWeekdayRow.weekday),
          label: WEEKDAY_NAMES[Number(busiestWeekdayRow.weekday)] || "Unknown",
          count: Number(busiestWeekdayRow.count),
        }
      : null,
    chattiestPoster: chattiestRow
      ? {
          authorId: chattiestRow.author_id,
          name: resolveDisplayName(
            chattiestRow.author_id,
            chattiestRow.author_name,
            resolvedPeople,
            guildMembersCache
          ),
          count: Number(chattiestRow.count),
        }
      : null,
    mostTaggedBender,
  };
}

function queryYearMessages(db, { year } = {}) {
  const sqlite = rawSqlite(db);
  const { startMs, endMs } = yearBoundsUtc(year);
  return sqlite
    .prepare(
      `SELECT id, channel_id, author_id, author_name, content, created_at, is_bot
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
       ORDER BY created_at ASC, id ASC`
    )
    .all(startMs, endMs);
}

/**
 * Candidate messages for runtime reaction fetching:
 * 1) Starboard history joined with chat_messages for the target year.
 * 2) High-activity burst messages from the busiest 15-minute windows of the year.
 */
function queryReactionCandidates(db, { year, maxCandidates = 40 } = {}) {
  const sqlite = rawSqlite(db);
  const { startMs, endMs } = yearBoundsUtc(year);
  const seen = new Set();
  const candidates = [];

  // Reserve at least 25% of slots for high-activity burst posts so a busy
  // starboard cannot crowd out non-starboard reactions.
  const reservedBurstSlots = maxCandidates >= 4 ? Math.max(1, Math.floor(maxCandidates * 0.25)) : 0;
  const starboardInitialCap = Math.max(1, maxCandidates - reservedBurstSlots);

  const allStarboardRows = sqlite
    .prepare(
      `SELECT DISTINCT cm.id, cm.channel_id, cm.author_id, cm.author_name, cm.content, cm.created_at
       FROM starboard s
       JOIN chat_messages cm ON cm.id = s.message
       WHERE cm.created_at >= ? AND cm.created_at < ? AND cm.is_bot = 0
       ORDER BY cm.created_at DESC
       LIMIT ?`
    )
    .all(startMs, endMs, maxCandidates);

  const overflowStarboard = [];
  for (const row of allStarboardRows) {
    if (seen.has(row.id)) continue;
    if (candidates.length < starboardInitialCap) {
      seen.add(row.id);
      candidates.push({ ...row, source: "starboard" });
    } else {
      overflowStarboard.push(row);
    }
  }

  const remaining = maxCandidates - candidates.length;
  if (remaining > 0) {
    // High-activity 15-minute buckets (channel + 900_000ms bucket) ranked by message density.
    const burstRows = sqlite
      .prepare(
        `WITH busy_buckets AS (
           SELECT channel_id, (created_at / 900000) AS bucket, COUNT(*) AS bucket_count
           FROM chat_messages
           WHERE created_at >= ? AND created_at < ? AND is_bot = 0
           GROUP BY channel_id, bucket
           ORDER BY bucket_count DESC, bucket DESC
           LIMIT 20
         )
         SELECT cm.id, cm.channel_id, cm.author_id, cm.author_name, cm.content, cm.created_at,
                bb.bucket_count
         FROM chat_messages cm
         JOIN busy_buckets bb
           ON cm.channel_id = bb.channel_id AND (cm.created_at / 900000) = bb.bucket
         WHERE cm.created_at >= ? AND cm.created_at < ? AND cm.is_bot = 0
           AND LENGTH(TRIM(cm.content)) >= 15
         ORDER BY bb.bucket_count DESC, LENGTH(cm.content) DESC, cm.created_at DESC
         LIMIT ?`
      )
      .all(startMs, endMs, startMs, endMs, remaining * 2);

    for (const row of burstRows) {
      if (candidates.length >= maxCandidates) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      candidates.push({
        id: row.id,
        channel_id: row.channel_id,
        author_id: row.author_id,
        author_name: row.author_name,
        content: row.content,
        created_at: row.created_at,
        source: "high_activity",
      });
    }
  }

  // If high-activity bursts did not fill the remaining budget, top up with overflow starboard rows.
  for (const row of overflowStarboard) {
    if (candidates.length >= maxCandidates) break;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    candidates.push({ ...row, source: "starboard" });
  }

  return candidates;
}

function analyzeWordsAndCatchphrases(
  messages,
  {
    curatedPhrases = [],
    peopleMap = new Map(),
    guildMembersCache = null,
    topWordsLimit = 10,
    topPhrasesLimit = 5,
    topCatchphrasesLimit = 5,
    minAutoCatchphraseCount = 3,
  } = {}
) {
  const wordCounts = new Map();
  const bigramCounts = new Map();
  const authorPhraseBuckets = new Map(); // authorId -> Map(fuzzyKey -> { count, samples: Map(norm -> count), authorName })
  const curatedTrackers = curatedPhrases
    .map((phrase) => String(phrase || "").trim())
    .filter(Boolean)
    .map((phrase) => {
      const normTarget = normalizePhrase(phrase);
      const fuzzyKey = fuzzyPhraseKey(phrase);
      return {
        phrase,
        normTarget,
        fuzzyKey,
        fuzzyTarget: fuzzyKey,
        targetTokens: fuzzyKey ? fuzzyKey.split(" ").filter(Boolean) : [],
        totalCount: 0,
        byAuthor: new Map(), // authorId -> { count, authorName }
      };
    });

  for (const msg of messages || []) {
    if (!msg || msg.is_bot) continue;
    const rawContent = String(msg.content || "");
    if (!rawContent.trim()) continue;

    const norm = normalizePhrase(rawContent);
    if (!norm) continue;

    const tokens = norm.split(" ").filter(Boolean);
    const contentWords = tokens.filter(
      (tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !STOPWORDS.has(tok)
    );

    for (const word of contentWords) {
      wordCounts.set(word, (wordCounts.get(word) || 0) + 1);
    }

    for (let i = 0; i < contentWords.length - 1; i += 1) {
      const a = contentWords[i];
      const b = contentWords[i + 1];
      if (a === b) continue;
      const bigram = `${a} ${b}`;
      if (TRIVIAL_CATCHPHRASES.has(bigram)) continue;
      bigramCounts.set(bigram, (bigramCounts.get(bigram) || 0) + 1);
    }

    // Curated phrase matching (lazy-cache fuzzy key once per message across all trackers)
    let cachedFuzzyMsg = null;
    const getFuzzyMsg = () => {
      if (!cachedFuzzyMsg) {
        const key = fuzzyPhraseKey(rawContent);
        cachedFuzzyMsg = { key, tokens: key ? key.split(" ").filter(Boolean) : [] };
      }
      return cachedFuzzyMsg;
    };
    for (const tracker of curatedTrackers) {
      if (matchPreparedPhrase(norm, getFuzzyMsg, tracker)) {
        tracker.totalCount += 1;
        const entry = tracker.byAuthor.get(msg.author_id) || {
          count: 0,
          authorName: msg.author_name,
        };
        entry.count += 1;
        if (!entry.authorName && msg.author_name) entry.authorName = msg.author_name;
        tracker.byAuthor.set(msg.author_id, entry);
      }
    }

    // Auto-discovered personal catchphrases: bucket by exact fuzzyPhraseKey in O(1)
    // per message, then merge close token variants across top frequent keys below.
    if (tokens.length >= 2 && tokens.length <= 12 && norm.length >= 8 && !TRIVIAL_CATCHPHRASES.has(norm)) {
      const { key: fKey, tokens: fTokens } = getFuzzyMsg();
      if (!fKey || fTokens.length < 2) continue;

      let authorMap = authorPhraseBuckets.get(msg.author_id);
      if (!authorMap) {
        authorMap = new Map();
        authorPhraseBuckets.set(msg.author_id, authorMap);
      }

      const bucket = authorMap.get(fKey) || {
        count: 0,
        samples: new Map(),
        authorName: msg.author_name,
      };
      bucket.count += 1;
      bucket.samples.set(norm, (bucket.samples.get(norm) || 0) + 1);
      if (!bucket.authorName && msg.author_name) bucket.authorName = msg.author_name;
      authorMap.set(fKey, bucket);
    }
  }

  const topWords = [...wordCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topWordsLimit)
    .map(([word, count]) => ({ word, count }));

  const topPhrases = [...bigramCounts.entries()]
    .filter(([, count]) => count >= 3)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topPhrasesLimit)
    .map(([phrase, count]) => ({ phrase, count }));

  const curatedHits = curatedTrackers
    .filter((t) => t.totalCount > 0)
    .map((t) => {
      const rankedAuthors = [...t.byAuthor.entries()]
        .map(([authorId, info]) => ({
          authorId,
          name: resolveDisplayName(authorId, info.authorName, peopleMap, guildMembersCache),
          count: info.count,
        }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      return {
        phrase: t.phrase,
        fuzzyKey: t.fuzzyKey,
        totalCount: t.totalCount,
        topAuthor: rankedAuthors[0] || null,
        authors: rankedAuthors,
      };
    })
    .sort((a, b) => b.totalCount - a.totalCount || a.phrase.localeCompare(b.phrase));

  const MAX_FUZZY_CANDIDATE_BUCKETS = 50;
  const autoCatchphrases = [];
  for (const [authorId, authorMap] of authorPhraseBuckets.entries()) {
    // Take only the top-K most frequent exact fuzzy keys per author so fuzzy
    // merging stays bounded even for prolific posters with 10k+ messages.
    const rankedBuckets = [...authorMap.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .slice(0, MAX_FUZZY_CANDIDATE_BUCKETS);

    const merged = [];
    for (const [fKey, bucket] of rankedBuckets) {
      const fTokens = fKey.split(" ");
      let target = null;
      if (fTokens.length >= 3) {
        for (const group of merged) {
          if (group.tokens.length >= 3 && tokenSetSimilarity(fTokens, group.tokens) >= 0.75) {
            target = group;
            break;
          }
        }
      }
      if (target) {
        target.count += bucket.count;
        for (const [sample, sCount] of bucket.samples.entries()) {
          target.samples.set(sample, (target.samples.get(sample) || 0) + sCount);
        }
        if (!target.authorName && bucket.authorName) target.authorName = bucket.authorName;
      } else {
        merged.push({
          fKey,
          tokens: fTokens,
          count: bucket.count,
          samples: new Map(bucket.samples),
          authorName: bucket.authorName,
        });
      }
    }

    let best = null;
    for (const group of merged) {
      if (group.count < minAutoCatchphraseCount) continue;
      let bestSample = group.fKey;
      let bestSampleCount = -1;
      for (const [sample, sCount] of group.samples.entries()) {
        if (sCount > bestSampleCount) {
          bestSample = sample;
          bestSampleCount = sCount;
        }
      }
      const overlapsCurated = curatedHits.some(
        (hit) => hit.fuzzyKey === group.fKey || phrasesFuzzyMatch(bestSample, hit.phrase)
      );
      if (overlapsCurated) continue;
      if (!best || group.count > best.count) {
        best = {
          authorId,
          name: resolveDisplayName(authorId, group.authorName, peopleMap, guildMembersCache),
          phrase: bestSample,
          fuzzyKey: group.fKey,
          count: group.count,
        };
      }
    }
    if (best) autoCatchphrases.push(best);
  }

  autoCatchphrases.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  return {
    topWords,
    topPhrases,
    curatedHits,
    autoCatchphrases: autoCatchphrases.slice(0, topCatchphrasesLimit),
  };
}

/**
 * Sample substantive human messages evenly across each month of the year
 * so Gemini can cluster the big topics without exceeding prompt budgets.
 */
function sampleMessagesByMonth(
  db,
  { year, perMonth = 18, maxTotal = 180, peopleMap = null, guildMembersCache = null } = {}
) {
  const sqlite = rawSqlite(db);
  const { startMs, endMs } = yearBoundsUtc(year);
  const resolvedPeople =
    peopleMap instanceof Map
      ? peopleMap
      : typeof db?.getPeopleMap === "function"
        ? db.getPeopleMap()
        : new Map();

  const rows = sqlite
    .prepare(
      `SELECT id, channel_id, author_id, author_name, content, created_at,
              strftime('%Y-%m', created_at / 1000, 'unixepoch') AS month
       FROM chat_messages
       WHERE created_at >= ? AND created_at < ? AND is_bot = 0
         AND LENGTH(TRIM(content)) >= 20
       ORDER BY created_at ASC, id ASC`
    )
    .all(startMs, endMs);

  const byMonth = new Map();
  for (const row of rows) {
    const cleaned = stripDiscordNoise(row.content).replace(/\s+/g, " ").trim();
    if (cleaned.length < 15) continue;
    const list = byMonth.get(row.month) || [];
    list.push({
      author: resolveDisplayName(row.author_id, row.author_name, resolvedPeople, guildMembersCache),
      content: cleaned.slice(0, 220),
      channelId: row.channel_id,
      createdAt: row.created_at,
    });
    byMonth.set(row.month, list);
  }

  const months = [...byMonth.keys()].sort();
  if (months.length === 0) return [];

  const effectivePerMonth = Math.max(3, Math.min(perMonth, Math.floor(maxTotal / months.length)));
  const result = [];
  for (const month of months) {
    const list = byMonth.get(month);
    const sampled = [];
    if (list.length <= effectivePerMonth) {
      sampled.push(...list);
    } else {
      const step = list.length / effectivePerMonth;
      for (let i = 0; i < effectivePerMonth; i += 1) {
        sampled.push(list[Math.floor(i * step)]);
      }
    }
    result.push({
      month,
      label: formatMonthLabel(month),
      messages: sampled,
    });
  }
  return result;
}

function listCuratedPhrases(settings) {
  const raw = settings?.wrapped_phrases;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item || "").trim()).filter(Boolean);
}

function validateCuratedPhrase(rawPhrase) {
  const raw = String(rawPhrase || "");
  if (/[\n\r]/.test(raw)) {
    return { error: "Phrase must be a single line." };
  }
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return { error: "Phrase cannot be empty." };
  if (trimmed.length > MAX_PHRASE_LENGTH) {
    return { error: `Phrase must be ${MAX_PHRASE_LENGTH} characters or fewer.` };
  }
  if (!normalizePhrase(trimmed)) {
    return { error: "Phrase must include at least one letter or number." };
  }
  return { phrase: trimmed };
}

function addCuratedPhrase(existing, rawPhrase) {
  const checked = validateCuratedPhrase(rawPhrase);
  if (checked.error) return { error: checked.error };
  const list = listCuratedPhrases({ wrapped_phrases: existing });
  const targetNorm = normalizePhrase(checked.phrase);
  if (list.some((item) => normalizePhrase(item) === targetNorm)) {
    return { error: `Phrase "${checked.phrase}" is already tracked.` };
  }
  if (list.length >= MAX_CURATED_PHRASES) {
    return {
      error: `This server already tracks the maximum of ${MAX_CURATED_PHRASES} curated phrases. Remove one first.`,
    };
  }
  return { phrases: [...list, checked.phrase], phrase: checked.phrase, added: true };
}

function removeCuratedPhrase(existing, rawPhrase) {
  const trimmed = String(rawPhrase || "").replace(/\s+/g, " ").trim();
  if (!trimmed) return { error: "Provide the phrase to remove." };
  const list = listCuratedPhrases({ wrapped_phrases: existing });
  const targetNorm = normalizePhrase(trimmed);
  const idx = list.findIndex(
    (item) => item.toLowerCase() === trimmed.toLowerCase() || normalizePhrase(item) === targetNorm
  );
  if (idx === -1) {
    return { error: `No curated phrase matching "${trimmed}" was found.` };
  }
  const removed = list[idx];
  const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
  return { phrases: next, phrase: removed, removed: true };
}

export {
  MAX_CURATED_PHRASES,
  MAX_PHRASE_LENGTH,
  STOPWORDS,
  addCuratedPhrase,
  analyzeWordsAndCatchphrases,
  formatHourUtc,
  formatMonthLabel,
  fuzzyPhraseKey,
  listCuratedPhrases,
  normalizePhrase,
  phrasesFuzzyMatch,
  queryReactionCandidates,
  queryYearMessages,
  queryYearStats,
  removeCuratedPhrase,
  resolveDisplayName,
  sampleMessagesByMonth,
  validateCuratedPhrase,
  yearBoundsUtc,
};
