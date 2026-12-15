/**
 * Year-end Wrapped stats queries, word/phrase analysis, catchphrase counter,
 * and monthly message sampling (FUR-339, FUR-359).
 *
 * Reads only the calling guild's SQLite database (`chat_messages`, `starboard`,
 * `message_reactions`, `people`) and guild-scoped curated phrases from
 * `settings.wrapped_phrases`.
 */
import { topEmojisFromCounts } from "./reactionTracker.js";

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
  // Articles, pronouns, determiners, prepositions, conjunctions, auxiliaries
  "a", "about", "above", "across", "after", "again", "against", "ain", "aint", "all",
  "almost", "alone", "along", "already", "also", "although", "always", "am", "among", "an",
  "and", "another", "any", "anybody", "anyone", "anything", "anyway", "anyways", "anywhere", "are",
  "aren", "arent", "around", "as", "at", "away", "back", "be", "became", "because",
  "become", "becomes", "becoming", "been", "before", "behind", "being", "below", "beside", "between",
  "beyond", "both", "but", "by", "can", "cannot", "cant", "could", "coulda", "couldnt",
  "did", "didn", "didnt", "do", "does", "doesn", "doesnt", "doing", "don", "done",
  "dont", "down", "during", "each", "either", "else", "enough", "etc", "even", "ever",
  "every", "everybody", "everyone", "everything", "everywhere", "except", "few", "for", "from", "further",
  "had", "hadnt", "has", "hasnt", "have", "havent", "having", "he", "hed", "hell",
  "her", "here", "heres", "hers", "herself", "hes", "him", "himself", "his", "how",
  "however", "hows", "i", "id", "if", "ill", "im", "in", "inside", "instead", "into",
  "is", "isnt", "it", "its", "itself", "ive", "just", "least", "less", "ll",
  "many", "may", "maybe", "me", "meanwhile", "might", "mightnt", "more", "most", "mostly",
  "much", "must", "musta", "mustnt", "my", "myself", "neither", "never", "no", "nobody",
  "none", "nor", "not", "nothing", "now", "nowhere", "of", "off", "often", "on",
  "once", "one", "only", "onto", "or", "other", "others", "otherwise", "ought", "oughta",
  "our", "ours", "ourselves", "out", "outside", "outta", "over", "own", "per", "perhaps",
  "plus", "rather", "re", "same", "several", "shall", "shant", "she", "shed", "shell",
  "shes", "should", "shoulda", "shouldnt", "since", "so", "some", "somebody", "someone", "something",
  "sometimes", "somewhere", "still", "such", "than", "that", "thats", "the", "their", "theirs",
  "them", "themselves", "then", "there", "therefore", "theres", "these", "they", "theyd", "theyll",
  "theyre", "theyve", "this", "tho", "those", "though", "through", "thru", "thus", "til",
  "till", "to", "too", "toward", "towards", "under", "unless", "until", "up", "upon",
  "us", "usually", "ve", "very", "via", "was", "wasnt", "we", "wed", "well",
  "were", "werent", "weve", "what", "whatever", "whats", "when", "whenever", "whens", "where",
  "wheres", "whether", "which", "while", "who", "whoever", "whole", "whom", "whos", "whose",
  "why", "whys", "will", "with", "within", "without", "wont", "would", "woulda", "wouldnt",
  "yall", "yet", "you", "youd", "youll", "your", "youre", "yours", "yourself", "yourselves",
  "youve",

  // Common conversational verbs & inflections
  "ask", "asked", "asking", "asks", "believe", "believed", "believes", "believing", "bring", "bringing",
  "brings", "brought", "call", "called", "calling", "calls", "came", "change", "changed", "changes",
  "changing", "check", "checked", "checking", "checks", "come", "comes", "coming", "dunno", "feel",
  "feeling", "feels", "felt", "find", "finding", "finds", "found", "gave", "get", "gets",
  "getting", "gimme", "give", "given", "gives", "giving", "go", "goes", "going", "gone",
  "gonna", "got", "gotta", "gotten", "guess", "guessed", "guessing", "guesses", "happen", "happened",
  "happening", "happens", "hear", "heard", "hearing", "hears", "held", "help", "helped", "helping",
  "helps", "hold", "holding", "holds", "hope", "hoped", "hopes", "hoping", "keep", "keeping",
  "keeps", "kept", "knew", "know", "knowing", "known", "knows", "leave", "leaves", "leaving",
  "left", "lemme", "let", "lets", "letting", "like", "liked", "likes", "liking", "live",
  "lived", "lives", "living", "look", "looked", "looking", "looks", "lose", "loses", "losing",
  "lost", "made", "make", "makes", "making", "mean", "meaning", "means", "meant", "meet",
  "meeting", "meets", "met", "move", "moved", "moves", "moving", "need", "needed", "needing",
  "needs", "paid", "pay", "paying", "pays", "play", "played", "playing", "plays", "put",
  "puts", "putting", "ran", "read", "reading", "reads", "remember", "remembered", "remembering", "remembers",
  "run", "running", "runs", "said", "sat", "saw", "say", "saying", "says", "see",
  "seeing", "seem", "seemed", "seeming", "seems", "seen", "sees", "send", "sending", "sends",
  "sent", "set", "sets", "setting", "show", "showed", "showing", "shown", "shows", "sit",
  "sits", "sitting", "spend", "spending", "spends", "spent", "stand", "standing", "stands", "start",
  "started", "starting", "starts", "stay", "stayed", "staying", "stays", "stood", "stop", "stopped",
  "stopping", "stops", "take", "taken", "takes", "taking", "tell", "telling", "tells", "think",
  "thinking", "thinks", "thought", "told", "took", "tried", "tries", "try", "trying", "turn",
  "turned", "turning", "turns", "use", "used", "uses", "using", "wait", "waited", "waiting",
  "waits", "wanna", "want", "wanted", "wanting", "wants", "watch", "watched", "watching", "watches",
  "went", "wish", "wished", "wishes", "wishing", "work", "worked", "working", "works",

  // Common filler adjectives, adverbs, quantifiers, and generic nouns
  "actually", "apparently", "awesome", "bad", "barely", "basically", "best", "bet", "better", "big",
  "bit", "bro", "case", "certainly", "channel", "chat", "completely", "cool", "couple", "definitely",
  "dude", "easy", "end", "especially", "exact", "exactly", "fact", "fair", "false", "fine",
  "folks", "free", "full", "fun", "good", "great", "guy", "guys", "half", "hard",
  "hardly", "high", "honestly", "idea", "kind", "kinda", "line", "link", "literally", "little",
  "long", "lot", "lots", "low", "man", "men", "message", "name", "nearly", "new",
  "nice", "number", "obviously", "old", "part", "people", "person", "place", "point", "possibly",
  "post", "pretty", "probably", "question", "quite", "real", "really", "reason", "right", "seriously",
  "server", "short", "side", "simply", "small", "sort", "sorta", "stuff", "super", "sure",
  "sweet", "thing", "things", "totally", "true", "type", "valid", "video", "way", "ways",
  "word", "words", "worse", "worst",

  // Common time, calendar, and number words
  "afternoon", "ago", "day", "days", "early", "eight", "evening", "first", "five", "four",
  "hour", "hours", "hundred", "last", "late", "later", "million", "minute", "minutes", "moment",
  "month", "months", "morning", "next", "nine", "second", "seconds", "seven", "six",
  "soon", "ten", "third", "thousand", "three", "time", "times", "today", "tomorrow", "tonight",
  "two", "week", "weekend", "weeks", "year", "years", "yesterday",

  // Common chat interjections, greetings, reactions, and internet slang
  "afaik", "ahh", "aight", "alright", "brb", "bruh", "btw", "bye", "cause", "cos",
  "cuz", "cya", "def", "fyi", "ggs", "gtg", "haha", "hahaha", "hahahaha", "heh",
  "hehe", "hello", "hey", "hiya", "hmm", "hmmm", "howdy", "idk", "ight", "iirc",
  "imho", "imo", "lmao", "lmfao", "lol", "lols", "lul", "meh", "nah", "ngl",
  "nope", "nvm", "obv", "oh", "ok", "okay", "omg", "omfg", "oof", "ooh",
  "oops", "please", "pls", "plz", "prob", "probs", "rip", "rofl", "smh", "sorry",
  "sry", "sup", "tbf", "tbh", "thank", "thanks", "thx", "ttyl", "ugh", "uhh",
  "umm", "welcome", "whoa", "whoops", "woah", "wow", "wtf", "wth", "yay", "yea",
  "yeah", "yeh", "yep", "yes", "yup",

  // URL, file extension, and Discord markup noise
  "amp", "attachments", "cdn", "com", "discord", "discordapp", "gif", "giphy", "htm", "html",
  "http", "https", "image", "img", "imgur", "jpeg", "jpg", "media", "mov", "mp3",
  "mp4", "net", "org", "pdf", "png", "reddit", "svg", "tenor", "twitter", "utm",
  "webm", "webp", "www", "youtu", "youtube",
]);

const LAUGH_OR_FILLER_RE = /^(?:(?:a?ha){2,}h*|(?:he){2,}h*|lo+l(?:o+l)*|lmf?a+o+|hm+|uh+|um+|ah+|oh+|eh+|er+)$/;

const PHRASE_CONNECTORS = new Set([
  "a", "an", "and", "at", "by", "for", "from", "in", "into", "of", "on", "or", "the", "to", "with",
]);

function matchesStopword(word) {
  return STOPWORDS.has(word) || LAUGH_OR_FILLER_RE.test(word);
}

function isStopword(word) {
  if (typeof word !== "string") return true;
  const normalized = word.trim().toLowerCase();
  if (!normalized || matchesStopword(normalized)) return true;
  if (/(.)\1{2,}/.test(normalized)) {
    return (
      matchesStopword(normalized.replace(/(.)\1{2,}/g, "$1")) ||
      matchesStopword(normalized.replace(/(.)\1{2,}/g, "$1$1"))
    );
  }
  return false;
}

function isContentWord(tok) {
  return tok.length >= 3 && !/^\d+$/.test(tok) && !isStopword(tok);
}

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
  "have fun",
  "good luck",
  "good job",
  "good call",
  "good point",
  "well done",
  "welcome back",
  "on my way",
  "let me know",
  "all good",
  "that works",
  "works for me",
  "fair enough",
  "same here",
  "no problem",
  "nice one",
  "wait what",
  "how are you",
  "doing well",
  "talk later",
]);

const URL_RE = /https?:\/\/\S+/gi;
const MENTION_RE = /<@!?\d+>|<#\d+>|<@&\d+>/g;
const CUSTOM_EMOJI_RE = /<a?:[a-zA-Z0-9_]+:\d+>/g;
const IMAGE_PLACEHOLDER_RE = /\[image:[^\]]*\]/gi;

function rawSqlite(db) {
  return db?.db || db;
}

function hasTable(sqlite, tableName) {
  const row = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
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
 * Return items reordered by progressive binary subdivision so any prefix of
 * length k is evenly spread across the full chronological range instead of
 * clustering at the start or end.
 */
function orderEvenly(items) {
  if (items.length <= 2) return [...items];
  const result = [];
  const queue = [[0, items.length - 1]];
  let head = 0;
  while (head < queue.length) {
    const [lo, hi] = queue[head++];
    if (lo > hi) continue;
    const mid = Math.floor((lo + hi) / 2);
    result.push(items[mid]);
    if (lo <= mid - 1) queue.push([lo, mid - 1]);
    if (mid + 1 <= hi) queue.push([mid + 1, hi]);
  }
  return result;
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(item);
  }
  return map;
}

/**
 * Interleave rows round-robin across active months, ordering months evenly
 * across the calendar year so any prefix spans the full year rather than
 * clustering in recent (or early) months.
 */
function interleaveByMonth(rows, prepareMonthRows = orderEvenly) {
  const byMonth = groupBy(rows, (row) => row.month || "unknown");
  const monthOrder = orderEvenly([...byMonth.keys()].sort());
  const queues = monthOrder.map((m) => prepareMonthRows(byMonth.get(m)));
  const result = [];
  let round = 0;
  while (true) {
    let pushed = false;
    for (const q of queues) {
      if (round < q.length) {
        result.push(q[round]);
        pushed = true;
      }
    }
    if (!pushed) break;
    round += 1;
  }
  return result;
}

/**
 * Candidate messages for runtime reaction fetching:
 * 1) Starboard history joined with chat_messages for the target year,
 *    prioritizing multi-emoji starboard hits and stratified evenly across
 *    all active months so recent posts cannot crowd out earlier months.
 * 2) High-activity burst messages diversified across each month's busiest
 *    15-minute windows and capped per bucket before taking extra messages
 *    from the same conversation.
 */
function queryReactionCandidates(
  db,
  { year, maxCandidates = 40, beforeMs = null, excludeTracked = false } = {}
) {
  const cap = Math.floor(Number(maxCandidates));
  if (!Number.isFinite(cap) || cap <= 0) return [];
  const sqlite = rawSqlite(db);
  const { startMs, endMs } = yearBoundsUtc(year);
  const effectiveEndMs = Number.isFinite(beforeMs) ? Math.min(endMs, beforeMs) : endMs;
  if (effectiveEndMs <= startMs) return [];

  const filterTracked = Boolean(excludeTracked) && hasTable(sqlite, "message_reactions");
  const notTrackedSql = filterTracked
    ? "AND NOT EXISTS (SELECT 1 FROM message_reactions mr WHERE mr.message_id = cm.id)"
    : "";
  const notTrackedPlainSql = filterTracked
    ? "AND NOT EXISTS (SELECT 1 FROM message_reactions mr WHERE mr.message_id = chat_messages.id)"
    : "";

  const seen = new Set();
  const candidates = [];

  // Reserve at least 25% of slots for high-activity burst posts so a busy
  // starboard cannot crowd out non-starboard reactions.
  const reservedBurstSlots = cap >= 4 ? Math.max(1, Math.floor(cap * 0.25)) : 0;
  const starboardInitialCap = Math.max(1, cap - reservedBurstSlots);

  const allStarboardRows = sqlite
    .prepare(
      `SELECT cm.id, cm.channel_id, cm.author_id, cm.author_name, cm.content, cm.created_at,
              strftime('%Y-%m', cm.created_at / 1000, 'unixepoch') AS month,
              COUNT(DISTINCT COALESCE(s.startype, '')) AS star_count
       FROM starboard s
       JOIN chat_messages cm ON cm.id = s.message
       WHERE cm.created_at >= ? AND cm.created_at < ? AND cm.is_bot = 0
         ${notTrackedSql}
       GROUP BY cm.id, cm.channel_id, cm.author_id, cm.author_name, cm.content, cm.created_at
       ORDER BY cm.created_at ASC, cm.id ASC`
    )
    .all(startMs, effectiveEndMs);

  // Group starboard rows by distinct-emoji hit count (descending) so posts that
  // crossed the starboard threshold on multiple distinct emojis are fetched first,
  // while spreading candidates evenly across all active months within each tier.
  const byStarCount = groupBy(allStarboardRows, (row) => Number(row.star_count || 1));
  const starTiers = [...byStarCount.keys()].sort((a, b) => b - a);
  const orderedStarboardRows = [];
  for (const tier of starTiers) {
    orderedStarboardRows.push(...interleaveByMonth(byStarCount.get(tier), orderEvenly));
  }

  const toCandidate = (row, source) => ({
    id: row.id,
    channel_id: row.channel_id,
    author_id: row.author_id,
    author_name: row.author_name,
    content: row.content,
    created_at: row.created_at,
    source,
  });

  const overflowStarboard = [];
  for (const row of orderedStarboardRows) {
    if (seen.has(row.id)) continue;
    if (candidates.length < starboardInitialCap) {
      seen.add(row.id);
      candidates.push(toCandidate(row, "starboard"));
    } else {
      overflowStarboard.push(row);
    }
  }

  const remaining = cap - candidates.length;
  if (remaining > 0) {
    // High-activity 15-minute buckets diversified across months (up to 5 busiest
    // buckets per month with at least one substantive message) and interleaved so
    // one busy window cannot consume all slots.
    const burstRows = sqlite
      .prepare(
        `WITH bucket_stats AS (
           SELECT channel_id,
                  (created_at / 900000) AS bucket,
                  strftime('%Y-%m', MIN(created_at) / 1000, 'unixepoch') AS month,
                  COUNT(*) AS bucket_count
           FROM chat_messages
           WHERE created_at >= ? AND created_at < ? AND is_bot = 0
             ${notTrackedPlainSql}
           GROUP BY channel_id, bucket
           HAVING SUM(CASE WHEN LENGTH(TRIM(content)) >= 15 THEN 1 ELSE 0 END) > 0
         ),
         ranked_buckets AS (
           SELECT channel_id, bucket, month, bucket_count,
                  ROW_NUMBER() OVER (
                    PARTITION BY month
                    ORDER BY bucket_count DESC, bucket ASC
                  ) AS month_bucket_rank
           FROM bucket_stats
         ),
         top_buckets AS (
           SELECT channel_id, bucket, month, bucket_count
           FROM ranked_buckets
           WHERE month_bucket_rank <= 5
         ),
         ranked_messages AS (
           SELECT cm.id, cm.channel_id, cm.author_id, cm.author_name, cm.content, cm.created_at,
                  tb.month, tb.bucket_count,
                  ROW_NUMBER() OVER (
                    PARTITION BY cm.channel_id, tb.bucket
                    ORDER BY LENGTH(cm.content) DESC, cm.created_at ASC, cm.id ASC
                  ) AS bucket_msg_rank
           FROM top_buckets tb
           JOIN chat_messages cm
             ON cm.channel_id = tb.channel_id
            AND cm.created_at >= tb.bucket * 900000
            AND cm.created_at < (tb.bucket + 1) * 900000
           WHERE cm.created_at >= ? AND cm.created_at < ?
             AND cm.is_bot = 0
             AND LENGTH(TRIM(cm.content)) >= 15
             ${notTrackedSql}
         )
         SELECT id, channel_id, author_id, author_name, content, created_at, month, bucket_count, bucket_msg_rank
         FROM ranked_messages
         WHERE bucket_msg_rank <= ?
         ORDER BY bucket_msg_rank ASC, bucket_count DESC, LENGTH(content) DESC, created_at ASC, id ASC`
      )
      .all(startMs, effectiveEndMs, startMs, effectiveEndMs, remaining);

    const orderedBurstRows = interleaveByMonth(burstRows, (monthRows) => monthRows);
    for (const row of orderedBurstRows) {
      if (candidates.length >= cap) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      candidates.push(toCandidate(row, "high_activity"));
    }
  }

  // If high-activity bursts did not fill the remaining budget, top up with overflow starboard rows.
  for (const row of overflowStarboard) {
    if (candidates.length >= cap) break;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    candidates.push(toCandidate(row, "starboard"));
  }

  return candidates;
}

/**
 * Read persisted tracking start timestamp (epoch ms) from `reaction_tracking_meta`.
 * Returns null if the table or row does not exist.
 */
function getReactionTrackingStartedAt(db) {
  if (typeof db?.getReactionTrackingStartedAt === "function") {
    return db.getReactionTrackingStartedAt();
  }
  const sqlite = rawSqlite(db);
  if (!sqlite || typeof sqlite.prepare !== "function") return null;
  if (!hasTable(sqlite, "reaction_tracking_meta")) return null;
  const row = sqlite.prepare("SELECT started_at FROM reaction_tracking_meta WHERE id = 1").get();
  return row && Number.isFinite(row.started_at) ? Number(row.started_at) : null;
}

/**
 * True only when live reaction tracking started on or before the start of `year`
 * (UTC Jan 1 00:00:00), meaning `message_reactions` covers the entire year and
 * legacy candidate sampling is not needed.
 */
function isYearFullyTrackedForReactions(db, year) {
  const startedAt = getReactionTrackingStartedAt(db);
  if (!Number.isFinite(startedAt)) return false;
  const { startMs } = yearBoundsUtc(year);
  return startedAt <= startMs;
}

/**
 * Return the subset of `messageIds` already present in `message_reactions`
 * so partial-year fallback runs avoid re-fetching already-tracked messages.
 */
function queryTrackedReactionIds(db, messageIds = []) {
  const tracked = new Set();
  if (!Array.isArray(messageIds) || messageIds.length === 0) return tracked;
  const sqlite = rawSqlite(db);
  if (!sqlite || typeof sqlite.prepare !== "function") return tracked;
  if (!hasTable(sqlite, "message_reactions")) return tracked;

  const uniqueIds = [...new Set(messageIds.filter(Boolean).map(String))];
  if (uniqueIds.length === 0) return tracked;

  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = sqlite
    .prepare(`SELECT message_id FROM message_reactions WHERE message_id IN (${placeholders})`)
    .all(...uniqueIds);
  for (const row of rows) {
    tracked.add(row.message_id);
  }
  return tracked;
}

/**
 * Read top reacted human messages for the target year directly from the live
 * `message_reactions` table (FUR-359), LEFT JOINed with `chat_messages` for
 * optional snippet/author metadata. Returns an empty array when the table has
 * no tracked data for the year (or does not exist in legacy fixtures).
 */
function queryTopTrackedReactions(db, { year, limit = 5 } = {}) {
  const cap = Math.floor(Number(limit));
  if (!Number.isFinite(cap) || cap <= 0) return [];
  const sqlite = rawSqlite(db);
  if (!sqlite || typeof sqlite.prepare !== "function") return [];
  if (!hasTable(sqlite, "message_reactions")) return [];

  const { startMs, endMs } = yearBoundsUtc(year);
  const rows = sqlite
    .prepare(
      `SELECT mr.message_id AS id,
              mr.guild_id,
              mr.channel_id,
              mr.author_id,
              mr.created_at,
              mr.total_count,
              mr.emoji_counts,
              cm.author_name,
              cm.content
       FROM message_reactions mr
       LEFT JOIN chat_messages cm ON cm.id = mr.message_id
       WHERE mr.created_at >= ? AND mr.created_at < ?
         AND mr.is_bot = 0
         AND mr.total_count > 0
       ORDER BY mr.total_count DESC, mr.created_at DESC, mr.message_id ASC
       LIMIT ?`
    )
    .all(startMs, endMs, cap);

  return rows.map((row) => ({
    id: row.id,
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    author_id: row.author_id,
    author_name: row.author_name || null,
    content: String(row.content || "").trim(),
    created_at: Number(row.created_at || 0),
    totalReactions: Number(row.total_count || 0),
    topEmojis: topEmojisFromCounts(row.emoji_counts, 3),
  }));
}

function analyzeWordsAndCatchphrases(
  messages,
  {
    curatedPhrases = [],
    peopleMap = new Map(),
    guildMembersCache = null,
    topWordsLimit = 10,
    topPhrasesLimit = 10,
    topCatchphrasesLimit = 5,
    minAutoCatchphraseCount = 3,
  } = {}
) {
  const wordCounts = new Map();
  const phraseCounts = new Map();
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
    const contentFlags = tokens.map((tok) => isContentWord(tok));

    for (let i = 0; i < tokens.length; i += 1) {
      if (!contentFlags[i]) continue;
      const word = tokens[i];
      wordCounts.set(word, (wordCounts.get(word) || 0) + 1);
    }

    // Extract recurring 2-word and 3-word phrases from adjacent tokens (deduped per message)
    // so stopwords don't glue unrelated words together and spammy single messages don't inflate counts.
    const seenPhrases = new Set();
    const recordPhrase = (phrase) => {
      if (TRIVIAL_CATCHPHRASES.has(phrase) || seenPhrases.has(phrase)) return;
      seenPhrases.add(phrase);
      phraseCounts.set(phrase, (phraseCounts.get(phrase) || 0) + 1);
    };
    for (let i = 0; i < tokens.length - 1; i += 1) {
      if (!contentFlags[i]) continue;
      const a = tokens[i];

      // Adjacent content-word bigram: e.g. "elden ring", "boardgame night"
      if (contentFlags[i + 1]) {
        const b = tokens[i + 1];
        if (a !== b) recordPhrase(`${a} ${b}`);
      }

      // 3-word phrase anchored by content words with a content word or short connector in the middle:
      // e.g. "roll for initiative", "elden ring dlc", "cup of coffee"
      if (i + 2 < tokens.length && contentFlags[i + 2]) {
        const mid = tokens[i + 1];
        const c = tokens[i + 2];
        const validMid = contentFlags[i + 1] || PHRASE_CONNECTORS.has(mid);
        if (validMid && a !== c && a !== mid && mid !== c) {
          recordPhrase(`${a} ${mid} ${c}`);
        }
      }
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

  const rankedPhrases = [...phraseCounts.entries()]
    .filter(([, count]) => count >= 3)
    .map(([phrase, count]) => ({ phrase, count, wordCount: phrase.split(" ").length }))
    .sort((a, b) => b.count - a.count || b.wordCount - a.wordCount || a.phrase.localeCompare(b.phrase));

  // Prefer fuller 3-word phrases over redundant 2-word sub-phrases, but only when
  // the parent 3-word phrase is actually selected into topPhrases. Re-select in rank
  // order whenever shadowed bigrams are excluded so freed slots backfill cleanly.
  const isShadowedByTrigram = (bigram, trigram) =>
    ` ${trigram.phrase} `.includes(` ${bigram.phrase} `) && bigram.count <= trigram.count * 1.25;

  const excludedBigrams = new Set();
  let selectedPhrases = [];
  while (true) {
    selectedPhrases = [];
    for (const candidate of rankedPhrases) {
      if (selectedPhrases.length >= topPhrasesLimit) break;
      if (candidate.wordCount === 2 && excludedBigrams.has(candidate.phrase)) continue;
      selectedPhrases.push(candidate);
    }

    let changed = false;
    for (const selected of selectedPhrases) {
      if (selected.wordCount <= 2) continue;
      for (const candidate of rankedPhrases) {
        if (
          candidate.wordCount === 2 &&
          !excludedBigrams.has(candidate.phrase) &&
          isShadowedByTrigram(candidate, selected)
        ) {
          excludedBigrams.add(candidate.phrase);
          changed = true;
        }
      }
    }

    if (!changed) {
      for (let idx = 0; idx < rankedPhrases.length; idx += 1) {
        const candidate = rankedPhrases[idx];
        if (candidate.wordCount <= 2 || selectedPhrases.includes(candidate)) continue;
        const shadowedSelected = selectedPhrases.filter(
          (selected) => selected.wordCount === 2 && isShadowedByTrigram(selected, candidate)
        );
        if (shadowedSelected.length === 0) continue;
        const shadowedSet = new Set(shadowedSelected.map((b) => b.phrase));
        const rankBeforeCandidate = rankedPhrases
          .slice(0, idx)
          .filter(
            (p) => !(p.wordCount === 2 && (excludedBigrams.has(p.phrase) || shadowedSet.has(p.phrase)))
          ).length;
        if (rankBeforeCandidate < topPhrasesLimit) {
          for (const phrase of shadowedSet) excludedBigrams.add(phrase);
          changed = true;
          break;
        }
      }
    }

    if (!changed) break;
  }
  const topPhrases = selectedPhrases.map(({ phrase, count }) => ({ phrase, count }));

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
  getReactionTrackingStartedAt,
  isStopword,
  isYearFullyTrackedForReactions,
  listCuratedPhrases,
  normalizePhrase,
  phrasesFuzzyMatch,
  queryReactionCandidates,
  queryTopTrackedReactions,
  queryTrackedReactionIds,
  queryYearMessages,
  queryYearStats,
  removeCuratedPhrase,
  resolveDisplayName,
  sampleMessagesByMonth,
  validateCuratedPhrase,
  yearBoundsUtc,
};
