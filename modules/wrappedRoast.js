/**
 * Gemini topic clustering + personality-aware year-end roast for Bender Wrapped (FUR-339).
 */
import { HarmBlockThreshold, HarmCategory, Type } from "@google/genai";
import { GEMINI_CHAT_MODEL } from "./geminiai.js";
import { scrubErrorMessage } from "./contextPacks.js";
import personalityAnxiousPhilosopher from "./prompt_components/personality_anxious_philosopher.js";
import personalityBender from "./prompt_components/personality_bender.js";
import personalityChicagoPope from "./prompt_components/personality_chicago_pope.js";
import personalityDetective from "./prompt_components/personality_detective.js";
import personalityDwarfCraftsman from "./prompt_components/personality_dwarf_craftsman.js";
import personalityEducatorJoy from "./prompt_components/personality_educator_joy.js";
import personalityOracleSigh from "./prompt_components/personality_oracle_sigh.js";
import personalityPirateQm from "./prompt_components/personality_pirate_qm.js";
import personalityShakespeare from "./prompt_components/personality_shakespeare.js";
import personalityShipComputer from "./prompt_components/personality_ship_computer.js";
import personalityZenmasterNj from "./prompt_components/personality_zenmaster_nj.js";
import roleFrame from "./prompt_components/role_frame.js";

const MAX_ROAST_CHARS = 1500;
const MAX_TOPICS = 5;

function getPersonalityPrompt(selectedPersonalityKey = "bender", guildName = "this server") {
  switch (selectedPersonalityKey) {
    case "detective":
      return personalityDetective;
    case "zenmaster_nj":
      return personalityZenmasterNj;
    case "dwarf_craftsman":
      return personalityDwarfCraftsman;
    case "ship_computer":
      return personalityShipComputer(guildName);
    case "educator_joy":
      return personalityEducatorJoy;
    case "oracle_sigh":
      return personalityOracleSigh;
    case "shakespeare":
      return personalityShakespeare;
    case "pirate_qm":
      return personalityPirateQm(guildName);
    case "anxious_philosopher":
      return personalityAnxiousPhilosopher;
    case "chicago_pope":
      return personalityChicagoPope;
    case "bender":
    default:
      return personalityBender;
  }
}

function safetySettings() {
  return [
    {
      category: HarmCategory.HARM_CATEGORY_HARASSMENT,
      threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
    },
    {
      category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
      threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
    },
    {
      category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
      threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
    },
    {
      category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
      threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
    },
  ];
}

function extractVisibleText(result) {
  const parts =
    result?.candidates?.[0]?.content?.parts ||
    result?.response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts) && parts.length > 0) {
    const visible = parts
      .filter((part) => part && !part.thought && typeof part.text === "string" && part.text.trim())
      .map((part) => part.text.trim())
      .join("\n")
      .trim();
    if (visible) return visible;
  }
  if (typeof result?.text === "string" && result.text.trim()) {
    return result.text.trim();
  }
  return "";
}

function parseTopicsJson(rawText) {
  if (!rawText) return [];
  const jsonText = rawText.match(/\{[\s\S]*\}/)?.[0] || rawText;
  try {
    const parsed = JSON.parse(jsonText);
    const list = Array.isArray(parsed?.topics) ? parsed.topics : [];
    return list
      .map((item) => ({
        title: String(item?.title || "").trim().slice(0, 80),
        summary: String(item?.summary || "").trim().slice(0, 180),
      }))
      .filter((item) => item.title)
      .slice(0, MAX_TOPICS);
  } catch {
    return [];
  }
}

function formatSamplesForPrompt(monthlySamples) {
  const blocks = [];
  for (const bucket of monthlySamples || []) {
    if (!bucket?.messages?.length) continue;
    const lines = bucket.messages.map((m) => `- ${m.author}: ${m.content}`);
    blocks.push(`### ${bucket.label} (${bucket.month})\n${lines.join("\n")}`);
  }
  return blocks.join("\n\n");
}

function formatStatsSummaryForRoast({ guildName, year, stats, wordsAnalysis, topics }) {
  const lines = [`Server: ${guildName}`, `Year: ${year}`];
  if (stats) {
    lines.push(`Total messages: ${stats.totalMessages}`);
    if (stats.busiestDay) lines.push(`Busiest day: ${stats.busiestDay.date} (${stats.busiestDay.count} msgs)`);
    if (stats.quietestMonth) lines.push(`Quietest month: ${stats.quietestMonth.label} (${stats.quietestMonth.count} msgs)`);
    if (stats.peakHour) lines.push(`Peak hour: ${stats.peakHour.label}`);
    if (stats.busiestWeekday) lines.push(`Busiest weekday: ${stats.busiestWeekday.label}`);
    if (stats.chattiestPoster) lines.push(`Chattiest poster: ${stats.chattiestPoster.name} (${stats.chattiestPoster.count} msgs)`);
    if (stats.mostTaggedBender) lines.push(`Most often tagged Bender: ${stats.mostTaggedBender.name} (${stats.mostTaggedBender.count} times)`);
  }
  if (wordsAnalysis?.topWords?.length) {
    lines.push(
      `Top words: ${wordsAnalysis.topWords.slice(0, 8).map((w) => `${w.word} (${w.count})`).join(", ")}`
    );
  }
  const catchphrases = [
    ...(wordsAnalysis?.curatedHits || []).slice(0, 3).map((h) =>
      `${h.topAuthor?.name || "Everyone"} said "${h.phrase}" ${h.totalCount} times`
    ),
    ...(wordsAnalysis?.autoCatchphrases || []).slice(0, 3).map((c) =>
      `${c.name} repeated "${c.phrase}" ${c.count} times`
    ),
  ];
  if (catchphrases.length) {
    lines.push(`Running catchphrases: ${catchphrases.join("; ")}`);
  }
  if (topics?.length) {
    lines.push("Big topics of the year:");
    for (const t of topics) {
      lines.push(`- ${t.title}${t.summary ? `: ${t.summary}` : ""}`);
    }
  }
  return lines.join("\n");
}

async function generateWrappedTopicsAndRoast({
  geminiAI,
  guildName = "this server",
  year = new Date().getUTCFullYear(),
  personalityKey = "bender",
  stats,
  wordsAnalysis,
  monthlySamples = [],
  logger = null,
} = {}) {
  const modelsApi = geminiAI?.AI2?.models;
  if (!modelsApi || typeof modelsApi.generateContent !== "function") {
    return {
      topics: [],
      roast: null,
      fallback: "Gemini is not configured right now, so the topic summary and roast were skipped.",
    };
  }

  let topics = [];
  const sampleText = formatSamplesForPrompt(monthlySamples);
  if (sampleText) {
    try {
      const topicResult = await modelsApi.generateContent({
        model: GEMINI_CHAT_MODEL,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: [
                  `Below are sampled Discord messages from each month of ${year} in the friend server "${guildName}".`,
                  "Cluster and summarize them into the top 5 big topics, recurring obsessions, or moments of the year.",
                  "Keep every topic playful, safe, and lighthearted — skip any sensitive, personal, or mean-spirited topics.",
                  "Return JSON with a `topics` array of up to 5 items, each having a short `title` (3-6 words) and a 1-sentence `summary`.",
                  "",
                  sampleText,
                ].join("\n"),
              },
            ],
          },
        ],
        config: {
          maxOutputTokens: 700,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              topics: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    summary: { type: Type.STRING },
                  },
                  required: ["title", "summary"],
                },
              },
            },
            required: ["topics"],
          },
          safetySettings: safetySettings(),
        },
      });
      topics = parseTopicsJson(extractVisibleText(topicResult));
    } catch (error) {
      logger?.log?.(`wrapped topics failed (${scrubErrorMessage(error)})`, "warn");
    }
  }

  let roast = null;
  let fallback = null;
  try {
    const personality = getPersonalityPrompt(personalityKey, guildName);
    const systemInstruction = [
      roleFrame,
      personality,
      "You are writing the year-end Wrapped roast for this friend group's Discord server.",
      "Keep it playful and funny: roast the year, the server's habits, and the big topics.",
      "Never be mean-spirited or cruel about individuals, and avoid sensitive or divisive topics.",
      "Write 2 to 3 punchy short paragraphs (under 1,300 characters total). Do not use image generation callouts.",
    ].join(" ");

    const statsPrompt = formatStatsSummaryForRoast({
      guildName,
      year,
      stats,
      wordsAnalysis,
      topics,
    });

    const roastResult = await modelsApi.generateContent({
      model: GEMINI_CHAT_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Write a playful ${year} year-end roast for "${guildName}" based on these server stats and topics:\n\n${statsPrompt}`,
            },
          ],
        },
      ],
      config: {
        maxOutputTokens: 900,
        safetySettings: safetySettings(),
        systemInstruction,
      },
    });
    const text = extractVisibleText(roastResult);
    if (text) {
      roast = text.length > MAX_ROAST_CHARS ? `${text.slice(0, MAX_ROAST_CHARS - 1)}…` : text;
    } else {
      fallback = "Bender had nothing printable to say about this year. Try running `/wrapped preview` again.";
    }
  } catch (error) {
    logger?.log?.(`wrapped roast failed (${scrubErrorMessage(error)})`, "warn");
    fallback = "Could not generate the roast right now — Gemini returned an error.";
  }

  return { topics, roast, fallback };
}

export {
  MAX_ROAST_CHARS,
  MAX_TOPICS,
  extractVisibleText,
  formatSamplesForPrompt,
  formatStatsSummaryForRoast,
  generateWrappedTopicsAndRoast,
  getPersonalityPrompt,
  parseTopicsJson,
};
