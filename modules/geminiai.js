import { GoogleGenAI, HarmCategory, HarmBlockThreshold, Type } from "@google/genai";
import { AttachmentBuilder } from "discord.js";
import { liveMessageText } from "./chatArchive.js";
import groundingRouter from "./prompt_components/grounding_router.js";
import personalityDetective from "./prompt_components/personality_detective.js";
import personalityZenmasterNj from "./prompt_components/personality_zenmaster_nj.js";
import personalityDwarfCraftsman from "./prompt_components/personality_dwarf_craftsman.js";
import personalityShipComputer from "./prompt_components/personality_ship_computer.js";
import personalityEducatorJoy from "./prompt_components/personality_educator_joy.js";
import personalityOracleSigh from "./prompt_components/personality_oracle_sigh.js";
import personalityShakespeare from "./prompt_components/personality_shakespeare.js";
import personalityPirateQm from "./prompt_components/personality_pirate_qm.js";
import personalityAnxiousPhilosopher from "./prompt_components/personality_anxious_philosopher.js";
import personalityChicagoPope from "./prompt_components/personality_chicago_pope.js";
import personalityBender from "./prompt_components/personality_bender.js";
import roleFrame from "./prompt_components/role_frame.js";
import identityTemplate from "./prompt_components/identity.js";
import chatInstructionsTemplate from "./prompt_components/chat_instructions.js";
import formattingInstructions from "./prompt_components/formatting_instructions.js";
import capabilitiesTemplate from "./prompt_components/capabilities.js";
import { extractImageCallout } from "./imageCallout.js";
import { createContextPackService, persistGuildPackStatus, scrubErrorMessage } from "./contextPacks.js";
import { recordImageGenResult } from "./guildHealth.js";
import { buildTonePromptBlock, resolvePersonalityConfig } from "./personalityConfig.js";

const GEMINI_CHAT_MODEL = "gemini-3.8-flash";
const GEMINI_IMAGE_MODEL = "gemini-nano-banana-2.1";
const GROUNDING_FILE_SEARCH = "file_search";
const GROUNDING_GOOGLE_SEARCH = "google_search";
const GROUNDING_NONE = "none";
const GROUNDING_CHOICES = new Set([
  GROUNDING_FILE_SEARCH,
  GROUNDING_GOOGLE_SEARCH,
  GROUNDING_NONE,
]);
const NON_SEQUITUR_PREFIX = "Please try to include an idea from this group of random thoughts:";

function isVisibleTextPart(part) {
  return part && !part.thought && typeof part.text === "string" && part.text.trim() !== "";
}

function cloneGoogleSearchTools() {
  return [{ googleSearch: {} }];
}

function snowflakeId(value) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function compareHistoryMessages(a, b) {
  const ia = snowflakeId(a?.id);
  const ib = snowflakeId(b?.id);
  if (ia != null && ib != null) {
    if (ia < ib) return -1;
    if (ia > ib) return 1;
    return 0;
  }
  if (ia != null) return -1;
  if (ib != null) return 1;
  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
}

function memberDisplayName(member) {
  return member?.displayName || member?.user?.globalName || member?.user?.username || "";
}

function snapshotDisplayNames(message) {
  const names = new Map();
  const cache = message?.guild?.members?.cache;
  if (cache && typeof cache.entries === "function") {
    for (const [id, member] of cache.entries()) {
      const nick = memberDisplayName(member);
      if (id != null && nick) names.set(String(id), nick);
    }
  }
  const author = message?.author;
  if (author?.id && !names.has(String(author.id))) {
    const nick = memberDisplayName(message.member) || author.globalName || author.username;
    if (nick) names.set(String(author.id), nick);
  }
  return names;
}

function frozenTriggerFromSnapshot(snapshot) {
  return {
    id: snapshot.triggerId,
    content: snapshot.content,
    author: snapshot.author,
    createdTimestamp: snapshot.createdTimestamp,
    createdAt: snapshot.createdAt,
  };
}

/**
 * Recent-history window for one reply: messages at or before the trigger
 * (by snowflake), including the trigger even if the fetch omitted it.
 * Later same-channel messages are excluded so overlapping replies cannot
 * adopt each other's question. A missing or unparseable trigger id never
 * falls back to the full fetch (that was the original leak) and does not
 * throw.
 */
function historyWindowFromFetch(history, triggerMessage) {
  const values = history?.values ? history.values() : history || [];
  const triggerId = snowflakeId(triggerMessage?.id);
  if (triggerId == null) {
    return triggerMessage ? [triggerMessage] : [];
  }
  const inWindow = [];
  for (const msg of values) {
    const id = snowflakeId(msg?.id);
    if (id == null) continue;
    if (id <= triggerId) inWindow.push(msg);
  }
  const triggerKey = String(triggerMessage.id);
  if (!inWindow.some((msg) => String(msg.id) === triggerKey)) {
    inWindow.push(triggerMessage);
  }
  inWindow.sort(compareHistoryMessages);
  return inWindow;
}

function describeError(error) {
  const parts = [error?.message || String(error)];
  const cause = error?.cause;
  if (cause) {
    const detail = [cause.code, cause.syscall, cause.hostname, cause.message].filter(Boolean).join(" ");
    if (detail) parts.push(`cause: ${detail}`);
  }
  return parts.join(" | ");
}

function isNetworkFetchError(error) {
  const message = `${error?.message || ""} ${error?.cause?.message || ""}`;
  return /fetch failed|HeadersTimeoutError|UND_ERR|ECONNRESET|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|certificate/i.test(message);
}

function getConfiguredGeminiModels() {
  return {
    chat: GEMINI_CHAT_MODEL,
    image: GEMINI_IMAGE_MODEL,
  };
}

const createGeminiAI = (client) => {
    return new GeminiAI(client)
}

class GeminiAI {
    constructor(client) {
        this.client = client
        // @google/genai 3.x defaults Gemini Developer API to v1. Pinned models
        // plus googleSearch/File Search/image generateContent are v1-supported
        // (FUR-187); set apiVersion: "v1beta" if a path 404s.
        this.AI2 = new GoogleGenAI({apiKey: this.client.config.geminiKey})
        this.contextPacks = createContextPackService({
            logger: this.client.logger,
            persistPackStatus: (guildId, packName, status) => {
                persistGuildPackStatus(this.client, guildId, packName, status);
            },
        })
    }

    chatSafetySettings() {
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

    fileSearchReady(message) {
      if (!message?.guild) return false;
      try {
        return this.client.getDatabase(message.guild.id).hasFileSearchReady();
      } catch (error) {
        this.client.logger.log(error, "warn");
        return false;
      }
    }

    chatTools(snapshot, grounding = GROUNDING_GOOGLE_SEARCH) {
      if (grounding === GROUNDING_NONE) return [];
      if (grounding === GROUNDING_FILE_SEARCH && snapshot?.fileSearchStore) {
        return [{ fileSearch: { fileSearchStoreNames: [snapshot.fileSearchStore] } }];
      }
      return cloneGoogleSearchTools();
    }

    snapshotReply(message) {
      const settings = message?.settings || {};
      const guild = message?.guild;
      const displayNamesById = snapshotDisplayNames(message);
      let botname = "Bender";
      try {
        botname =
          displayNamesById.get(String(this.client.user.id)) ||
          memberDisplayName(guild?.members?.cache?.get(this.client.user.id)) ||
          botname;
      } catch {
        // keep default
      }
      const contextPacks = Array.isArray(settings.context_packs)
        ? settings.context_packs.map((pack) => ({ ...pack }))
        : [];
      let fileSearchReady = false;
      let fileSearchStore = null;
      if (guild) {
        fileSearchReady = this.fileSearchReady(message);
        if (fileSearchReady) {
          try {
            fileSearchStore = this.client.getDatabase(guild.id).getFileSearchStore() || null;
          } catch (error) {
            this.client.logger.log(error, "warn");
          }
        }
      }
      const author = message?.author
        ? Object.freeze({
            id: message.author.id,
            username: message.author.username,
            globalName: message.author.globalName,
          })
        : null;
      const personalityConfig = resolvePersonalityConfig(settings);
      return Object.freeze({
        isReplySnapshot: true,
        triggerId: message?.id != null ? String(message.id) : "",
        content: message?.content ?? "",
        triggerText: liveMessageText(message),
        channelId: message?.channel?.id ?? null,
        authorId: author?.id ?? null,
        author,
        createdTimestamp: message?.createdTimestamp ?? 0,
        createdAt: message?.createdAt || new Date(message?.createdTimestamp || 0),
        guildId: guild?.id ?? message?.guildId ?? null,
        guildName: guild?.name ?? "Default Guild",
        guild: guild ? { id: guild.id, name: guild.name } : null,
        botname,
        clientId: this.client.user?.id,
        displayNamesById,
        peopleById: new Map(this.getPeopleMap(message)),
        peopleRoster: this.buildPeopleRoster(message),
        fileSearchReady,
        fileSearchStore,
        settings: Object.freeze({
          prefix: settings.prefix,
          ai_selected_personality: personalityConfig.personality,
          ai_personality_config: Object.freeze({
            ...personalityConfig,
            unprompted_channels: Object.freeze([...personalityConfig.unprompted_channels]),
          }),
          context_packs: Object.freeze(contextPacks),
        }),
      });
    }

    async generateContent(contents, snapshot) {
        // Grounding stays XOR (google_search OR file_search OR none). Guild CSV
        // packs are ordinary prompt text, attached after the router chooses.
        // `snapshot` is this reply's frozen bag from buildContext. Concurrent
        // replies never share it, and generation does not re-snapshot a live
        // Discord message.
        const grounding = snapshot.fileSearchReady
          ? await this.chooseGrounding(this.routerContents(contents))
          : GROUNDING_GOOGLE_SEARCH;
        const tools = this.chatTools(snapshot, grounding);
        const packed = await this.attachGuildContextPacks(contents, snapshot);
        try {
          return await this.generateContentWithTools(packed.contents, snapshot, tools, packed.note);
        } catch (error) {
          const hasFileSearch = tools.some((tool) => tool.fileSearch);
          if (hasFileSearch && !isNetworkFetchError(error)) {
            this.client.logger.log(
              `Gemini File Search request failed (${describeError(error)}); retrying without File Search`,
              "warn"
            );
            return await this.generateContentWithTools(
              packed.contents,
              snapshot,
              cloneGoogleSearchTools(),
              packed.note
            );
          }
          throw new Error(`Gemini request failed: ${describeError(error)}`, { cause: error });
        }
    }

    async attachGuildContextPacks(contents, message) {
      try {
        const packed = await this.contextPacks.attachIfNeeded(contents, message);
        if (packed?.attached?.length) {
          try {
            this.client.usagePulse?.recordEvent(
              message?.guild?.id || message?.guildId,
              "context_pack_inject"
            );
          } catch {}
        }
        return packed;
      } catch (error) {
        this.client.logger.log(`context pack attach failed (${scrubErrorMessage(error)})`, "warn");
        return { contents, attached: [], note: "" };
      }
    }

    routerContents(contents) {
      return contents.map((turn) => {
        const text = turn?.parts?.[0]?.text;
        if (turn.role !== "user" || !text || !text.includes(NON_SEQUITUR_PREFIX)) return turn;
        const stripped = text.split(`\n\n${NON_SEQUITUR_PREFIX}`)[0];
        return { ...turn, parts: [{ ...turn.parts[0], text: stripped }] };
      });
    }

    async chooseGrounding(contents) {
      try {
        const result = await this.AI2.models.generateContent({
          model: GEMINI_CHAT_MODEL,
          contents,
          config: {
            maxOutputTokens: 128,
            thinkingConfig: { thinkingLevel: "low" },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                grounding: {
                  type: Type.STRING,
                  enum: [GROUNDING_FILE_SEARCH, GROUNDING_GOOGLE_SEARCH, GROUNDING_NONE],
                  description: "Which grounding to use for the reply.",
                },
              },
              required: ["grounding"],
            },
            safetySettings: this.chatSafetySettings(),
            systemInstruction: groundingRouter,
          },
        });
        const raw = this.routerResponsePreview(result);
        const choice = this.parseGroundingChoice(raw.text);
        if (choice) {
          this.client.logger.log(`grounding router chose ${choice}`, "log");
          return choice;
        }
        this.client.logger.log(
          `grounding router returned an invalid choice; defaulting to google_search. response: ${raw.preview}`,
          "warn"
        );
      } catch (error) {
        this.client.logger.log(
          `grounding router failed (${describeError(error)}); defaulting to google_search`,
          "warn"
        );
      }
      return GROUNDING_GOOGLE_SEARCH;
    }

    routerResponseText(result) {
      const parts = result?.candidates?.[0]?.content?.parts
        || result?.response?.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts) && parts.length > 0) {
        return parts.filter(isVisibleTextPart).map((part) => part.text.trim()).join("").trim();
      }
      if (typeof result?.text === "string" && result.text.trim()) return result.text.trim();
      return "";
    }

    routerResponsePreview(result) {
      const text = this.routerResponseText(result);
      const candidate = result?.candidates?.[0];
      const preview = text
        ? text.slice(0, 500)
        : JSON.stringify({
            finishReason: candidate?.finishReason,
            blockReason: result?.promptFeedback?.blockReason,
            partKeys: candidate?.content?.parts?.map((part) => Object.keys(part)),
          });
      return { text, preview };
    }

    parseGroundingChoice(text) {
      if (!text) return null;
      const jsonText = text.match(/\{[\s\S]*\}/)?.[0] || text;
      try {
        const parsed = JSON.parse(jsonText);
        const value = String(parsed?.grounding || "").trim();
        return GROUNDING_CHOICES.has(value) ? value : null;
      } catch {
        return null;
      }
    }

    async generateContentWithTools(contents, snapshot, tools, extraInstruction = "") {
        const config = {
          safetySettings: this.chatSafetySettings(),
          systemInstruction: this.getSystemInstructions(snapshot, tools, extraInstruction),
        };
        if (tools.length > 0) config.tools = tools;
        const result = await this.AI2.models.generateContent({
          model: GEMINI_CHAT_MODEL,
          contents,
          config,
        })
        return await this.processResponse(result, snapshot.botname, { guildId: snapshot.guildId })
    }

    getSystemInstructions(snapshot, tools = [], extraInstruction = "") {
      const botname = snapshot.botname;
      const clientId = snapshot.clientId;

      // New block for loading personality based on ai_selected_personality setting
      const selectedPersonalityKey = snapshot.settings?.ai_selected_personality || "bender";
      let personality;

      switch (selectedPersonalityKey) {
        case "detective":
          personality = personalityDetective;
          break;
        case "zenmaster_nj":
          personality = personalityZenmasterNj;
          break;
        case "dwarf_craftsman":
          personality = personalityDwarfCraftsman;
          break;
        case "ship_computer":
          personality = personalityShipComputer(snapshot.guildName || "Default Guild"); // Added a fallback for guild name
          break;
        case "educator_joy":
          personality = personalityEducatorJoy;
          break;
        case "oracle_sigh":
          personality = personalityOracleSigh;
          break;
        case "shakespeare": // New case
          personality = personalityShakespeare;
          break;
        case "pirate_qm": // New case
          personality = personalityPirateQm(snapshot.guildName || "Default Guild");
          break;
        case "anxious_philosopher": // New case
          personality = personalityAnxiousPhilosopher;
          break;
        case "chicago_pope": // New case
          personality = personalityChicagoPope;
          break;
        case "bender":
        default: // Fallback to bender if key is invalid or explicitly bender
          personality = personalityBender;
          break;
      }
      // End of new block
      const personalityConfig = resolvePersonalityConfig(snapshot.settings);
      const toneBlock = buildTonePromptBlock(personalityConfig);
      const identity = identityTemplate(botname, clientId, snapshot.peopleRoster);
      const chatInstructions = chatInstructionsTemplate(tools);
      const capabilities = capabilitiesTemplate(tools);

      // Role frame first so helpfulness outranks the character (FUR-106).
      const instructions = [
        roleFrame,
        personality,
        toneBlock,
        identity,
        chatInstructions,
        capabilities,
        formattingInstructions,
        extraInstruction,
      ].filter(Boolean).join(' ');

      return instructions;
    }

    buildPeopleRoster(message) {
      if (!message?.guild) return "";
      const people = this.client.getDatabase(message.guild.id).listPeople();
      if (people.length === 0) return "";
      return people.map((person) => `- <@${person.user_id}> is ${person.real_name}`).join("\n");
    }

    getPeopleMap(message) {
      if (!message?.guild) return new Map();
      return this.client.getDatabase(message.guild.id).getPeopleMap();
    }

    async buildContext(message, nonSequitur) {
      // Snapshot settings/author/channel/personality/nicks before any await so a
      // concurrent reply cannot clobber this request's view of the trigger.
      const snapshot = this.snapshotReply(message);
      const frozenTrigger = frozenTriggerFromSnapshot(snapshot);
      const history = await message.channel.messages.fetch({ limit: 40 });
      const chronological = historyWindowFromFetch(history, frozenTrigger).map((msg) =>
        snapshot.triggerId && String(msg.id) === snapshot.triggerId ? frozenTrigger : msg
      );
      const botId = snapshot.clientId;
      const peopleById = snapshot.peopleById;
      const turns = [];

      for (const discordMessage of chronological) {
        if (discordMessage.content && discordMessage.content[0] == snapshot.settings.prefix) continue;
        const isTrigger = snapshot.triggerId && String(discordMessage.id) === snapshot.triggerId;
        const text = isTrigger ? snapshot.triggerText : liveMessageText(discordMessage);
        if (!text) continue;

        const role = discordMessage.author?.id === botId ? "model" : "user";
        const line = this.formatHistoryLine(snapshot, discordMessage, role, peopleById, text);
        const last = turns[turns.length - 1];

        if (last && last.role === role) {
          last.parts[0].text += `\n${line}`;
        } else {
          turns.push({ role, parts: [{ text: line }] });
        }
      }

      if (turns.length === 0) {
        turns.push({
          role: "user",
          parts: [{
            text: this.formatHistoryLine(
              snapshot,
              frozenTrigger,
              "user",
              peopleById,
              snapshot.triggerText
            ),
          }],
        });
      }

      this.attachNonSequitur(turns, nonSequitur);
      this.ensureValidTurnSequence(turns);
      return { contents: turns, snapshot };
    }

    formatHistoryLine(snapshot, discordMessage, role, peopleById = new Map(), text) {
      if (text === undefined) text = liveMessageText(discordMessage);
      if (role === "model") {
        return text;
      }
      const authorId = discordMessage.author?.id;
      const name =
        snapshot?.displayNamesById?.get(String(authorId)) ||
        discordMessage.author?.globalName ||
        discordMessage.author?.username;
      const realName = peopleById.get(authorId);
      const speaker = realName
        ? `${name} (${realName}, id: <@${discordMessage.author.id}>)`
        : name
          ? `${name} (id: <@${discordMessage.author.id}>)`
          : `(id: <@${discordMessage.author.id}>)`;
      const createdAt = discordMessage.createdAt || new Date(discordMessage.createdTimestamp || 0);
      return `[${createdAt.toLocaleString()}] ${speaker}: ${text}`;
    }

    attachNonSequitur(turns, nonSequitur) {
      if (!nonSequitur) return;
      const spice = `${NON_SEQUITUR_PREFIX} "${nonSequitur}"`;
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === "user") {
          turns[i].parts[0].text += `\n\n${spice}`;
          return;
        }
      }
      turns.push({ role: "user", parts: [{ text: spice }] });
    }

    ensureValidTurnSequence(turns) {
      if (turns.length === 0) return;
      if (turns[0].role === "model") {
        turns.unshift({
          role: "user",
          parts: [{ text: "(conversation already in progress)" }],
        });
      }
      if (turns[turns.length - 1].role === "model") {
        turns.push({
          role: "user",
          parts: [{ text: "Please continue the conversation." }],
        });
      }
    }

    async explainCode(code, language) {
        const prompt = ` In chunks of 2000 characters or less, Please explain the following ${language} code: \
        \`\`\`${language} \
        ${code} \
        \`\`\`  \
        Provide a clear and concise explanation of what this code does, its purpose, and any notable features or potential issues. \
        \n\nThe response needs to be broken into chunks of 2000 characters or less. use markdown when appropriate, \
      and use the text "||SEPARATE||" to indicate where one chunk ends and another begins.`

        try {
            const result = await this.AI2.models.generateContent({
                model: GEMINI_CHAT_MODEL,
                contents: prompt,
            });
            const {response} = await this.processResponse(result, "Bender");
            return response.split('||SEPARATE||').map(chunk => chunk.trim());
        } catch (error) {
            this.client.logger.error(error);
            return '';
        }
    }

    buildBasicPrompt(prompt) {
      let fullPrompt = prompt
      fullPrompt += `\n\nThe response needs to be broken into chunks of 2000 characters or less. use markdown when appropriate, \
      and use the text "||SEPARATE||" to indicate where one chunk ends and another begins.`
      return fullPrompt
    }

    async runPrompt(prompt){
      try {
        //const result = await this.model.generateContent(this.buildBasicPrompt(prompt));
        const result = await this.AI2.models.generateContent({
          model: GEMINI_CHAT_MODEL,
          contents: this.buildBasicPrompt(prompt),
        })
        const {response, imageResponse} = await this.processResponse(result, "Bender")
        
        return response.split('||SEPARATE||').map(chunk => chunk.trim());
      } catch (error) {
        this.client.logger.error(error);
        return ['An error occurred while processing your request.'];
      }
    }

    async generateImage(prompt) {
      return this.generateImageNew(prompt);
    }

    /**
     * Generate an image with Nano Banana 2.1 (Imagen 4 endpoints were shut down).
     */
    async generateImageNew(prompt, options = {}) {
      try {
        const aspectRatio = options.aspectRatio || "1:1";
        console.log("Generating image with prompt: ", prompt);

        const result = await this.AI2.models.generateContent({
          model: GEMINI_IMAGE_MODEL,
          contents: prompt,
          config: {
            responseModalities: ["IMAGE"],
            imageConfig: {
              aspectRatio,
            },
            safetySettings: [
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
            ],
          },
        });

        const parts = result?.candidates?.[0]?.content?.parts;
        if (!parts) {
          console.error("No candidates or parts found in image response");
          recordImageGenResult(this.client, {
            ok: false,
            error: "no image candidates",
            guildId: options.guildId,
          });
          return null;
        }

        const inlineDataPart = parts.find((part) => part.inlineData);
        if (!inlineDataPart) {
          console.error("No inlineData found in image response parts");
          recordImageGenResult(this.client, {
            ok: false,
            error: "no image data",
            guildId: options.guildId,
          });
          return null;
        }

        recordImageGenResult(this.client, { ok: true, guildId: options.guildId });
        return this.createAttachmentFromInlineData(inlineDataPart.inlineData);
      } catch (error) {
        console.error("Error generating image:", error);
        recordImageGenResult(this.client, {
          ok: false,
          error,
          guildId: options.guildId,
        });
        return null;
      }
    }

    createAttachmentFromInlineData(imageData) {
      if (!imageData?.data || !imageData?.mimeType) {
        console.error('Missing required image data or mime type');
        return null;
      }

      try {
        const buffer = Buffer.from(imageData.data, "base64");
        const ext = imageData.mimeType === "image/png" ? "png" : "jpg";
        return new AttachmentBuilder(buffer, { name: `generated_image.${ext}` });
      } catch (error) {
        console.error('Error creating attachment:', error);
        return null;
      }
    }

    formatGroundingSource(chunk) {
      if (chunk?.web?.uri) {
        return `[${chunk.web.title || chunk.web.uri}](<${chunk.web.uri}>)`;
      }
      const ctx = chunk?.retrievedContext;
      if (!ctx) return null;
      const meta = Object.fromEntries(
        (ctx.customMetadata || []).map((item) => [item.key, item.stringValue ?? item.numericValue])
      );
      if (meta.channel_id && meta.period_key) {
        return `<#${meta.channel_id}> ${meta.period_key}`;
      }
      return ctx.title || null;
    }

    async processResponse(result, botname, { guildId } = {}) {
  let responseText = "Error: Could not extract AI response text."; // Default error message
  let candidate = null;

  // --- Start: Flexible path to candidate object ---
  if (result && result.response && result.response.candidates && result.response.candidates.length > 0) {
    candidate = result.response.candidates[0];
    // this.client.logger.log("GeminiAI: Found candidate via result.response.candidates[0]", "debug");
  } else if (result && result.candidates && result.candidates.length > 0) {
    candidate = result.candidates[0];
    // this.client.logger.log("GeminiAI: Found candidate via result.candidates[0]", "debug");
  }
  // --- End: Flexible path to candidate object ---

  // --- Start: Modified text extraction to concatenate ALL text parts ---
  if (candidate) {
    if (candidate.content && candidate.content.parts && candidate.content.parts.length > 0) {
      const textParts = candidate.content.parts.filter(isVisibleTextPart);

      if (textParts.length > 0) {
        // Concatenate the text from all found text parts, separated by a space
        responseText = textParts.map(part => part.text.trim()).join(' ').trim();
        // this.client.logger.log(`GeminiAI: Successfully concatenated text parts: "${responseText}"`, "debug");
      } else {
        this.client.logger.warn("GeminiAI: No suitable text parts found in API response candidate's parts.", { parts: JSON.stringify(candidate.content.parts), candidateKeys: Object.keys(candidate) });
        // responseText remains the default error message
      }
    } else {
      this.client.logger.warn("GeminiAI: API response candidate missing content or parts.", { candidateKeys: Object.keys(candidate), contentKeys: candidate.content ? Object.keys(candidate.content) : 'null' });
      // responseText remains the default error message
    }
  } else {
    this.client.logger.error("GeminiAI: Invalid or incomplete API response structure (no valid candidate found).", { resultKeys: result ? Object.keys(result).join(', ') : 'null' });
    // responseText remains the default error message
  }
  // --- End: Modified text extraction ---

  // Note: Regex-based reasoning stripping is intentionally removed.

  let image = null;
  // Image prompt extraction - also strips the callout from user-visible text.
  if (!responseText.startsWith("Error:")) {
    const extracted = extractImageCallout(responseText);
    responseText = extracted.text;
    image = extracted.imagePrompt;
  }

  // Standard cleanup - operates on the extracted responseText
  // Only apply cleanup if not an error message, or be selective
  if (!responseText.startsWith("Error:")) {
    if (responseText.endsWith('||SEPARATE||')) {
      responseText = responseText.slice(0, -12);
    }
    const userIdTag = "<@" + this.client.user.id + ">";
    if (responseText.startsWith(userIdTag)) {
      responseText = responseText.replace(userIdTag + ": ", "");
    }
    if (botname && responseText.startsWith(botname + ": ")) {
      responseText = responseText.replace(botname + ": ", "");
    }
    if (responseText.startsWith('"') && responseText.endsWith('"')) {
      responseText = responseText.substring(1, responseText.length - 1);
    }
  }

  let finalResponseText = responseText;

  if (candidate && candidate.groundingMetadata?.groundingChunks && !finalResponseText.startsWith("Error:")) {
    const sources = [];
    const seen = new Set();
    for (const chunk of candidate.groundingMetadata.groundingChunks) {
      const source = this.formatGroundingSource(chunk);
      if (!source || seen.has(source)) continue;
      seen.add(source);
      sources.push(source);
    }
    if (sources.length > 0) {
      if (!finalResponseText.includes("||SEPARATE||Sources:")) {
        finalResponseText += "||SEPARATE||Sources: ";
      } else if (!finalResponseText.endsWith(" ")) {
        finalResponseText += " ";
      }
      finalResponseText += sources.join(" ");
    }
  }

  let imageResponse = null;
  if (image) {
    imageResponse = await this.generateImageNew(`generate an image of ${image}`, { guildId });
    try {
      this.client.usagePulse?.recordEvent(
        guildId,
        imageResponse ? "image_gen_success" : "image_gen_fail"
      );
    } catch {}
  }

  return { response: finalResponseText, imageResponse };
}
}

export {
  GEMINI_CHAT_MODEL,
  GEMINI_IMAGE_MODEL,
  createGeminiAI,
  getConfiguredGeminiModels,
  historyWindowFromFetch,
};