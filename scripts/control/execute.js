/**
 * `execute`: run a fixture through real slash-command code without Discord.
 *
 * Uses a fake Discord interaction and in-memory / temp-dir stores. Nothing
 * talks to Discord. It proves what a command replies and logs, not how Discord
 * renders it or whether live external APIs respond.
 *
 * A fixture exports `export default async function (ctx) { ... }`.
 * See scripts/control-fixtures/.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Collection, MessageFlags, PermissionsBitField } from "discord.js";
import Database from "../../db/db.js";
import { extractV2Text, hasComponentsV2Flag } from "../../modules/DiscordV2.js";
import { loadCommands } from "./featureMap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");

function isEphemeral(payload) {
  const flags = payload?.flags;
  if (Array.isArray(flags)) return flags.includes(MessageFlags.Ephemeral);
  if (typeof flags === "number" || typeof flags === "bigint") {
    return (BigInt(flags) & BigInt(MessageFlags.Ephemeral)) !== 0n;
  }
  return false;
}

function embedPlainText(embed) {
  const raw = typeof embed?.toJSON === "function" ? embed.toJSON() : embed;
  if (!raw || typeof raw !== "object") return "";
  const parts = [];
  if (raw.title) parts.push(raw.title);
  if (raw.description) parts.push(raw.description);
  for (const field of raw.fields || []) {
    parts.push(`${field.name}: ${field.value}`);
  }
  if (raw.footer?.text) parts.push(raw.footer.text);
  return parts.join("\n").trim();
}

function summarizePayload(kind, payload, { defaultEphemeral = false } = {}) {
  if (typeof payload === "string") {
    return {
      kind,
      text: payload,
      embeds: [],
      componentsText: [],
      isComponentsV2: false,
      visibility: defaultEphemeral ? "ephemeral" : "public",
      components: 0,
      files: 0,
    };
  }
  return {
    kind,
    text: payload?.content ?? null,
    embeds: (payload?.embeds || []).map(embedPlainText).filter(Boolean),
    componentsText: extractV2Text(payload?.components),
    isComponentsV2: hasComponentsV2Flag(payload),
    visibility: defaultEphemeral || isEphemeral(payload) ? "ephemeral" : "public",
    components: payload?.components?.length ?? 0,
    files: payload?.files?.length ?? 0,
  };
}

const UNSAFE_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parsePath(propPath) {
  if (propPath === undefined || propPath === null) return null;
  const raw = Array.isArray(propPath) ? propPath.map(String) : String(propPath).split(".");
  const parts = raw.filter((segment) => segment.length > 0);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (UNSAFE_PATH_KEYS.has(part)) {
      throw new Error(`Unsafe Enmap path segment: "${part}"`);
    }
  }
  return parts;
}

function createMapStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  const store = {
    has: (k, propPath) => {
      const parts = parsePath(propPath);
      if (!parts) return map.has(k);
      if (!map.has(k)) return false;
      let cursor = map.get(k);
      for (const part of parts) {
        if (!cursor || typeof cursor !== "object" || !Object.prototype.hasOwnProperty.call(cursor, part)) {
          return false;
        }
        cursor = cursor[part];
      }
      return true;
    },
    get: (k, propPath) => {
      const parts = parsePath(propPath);
      if (!parts) return map.get(k);
      let cursor = map.get(k);
      for (const part of parts) {
        if (!cursor || typeof cursor !== "object" || !Object.prototype.hasOwnProperty.call(cursor, part)) {
          return undefined;
        }
        cursor = cursor[part];
      }
      return cursor;
    },
    set: (k, v, propPath) => {
      const parts = parsePath(propPath);
      if (!parts) {
        map.set(k, v);
        return store;
      }
      const existing = map.get(k);
      const root = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
      let cursor = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        const next = Object.prototype.hasOwnProperty.call(cursor, part) ? cursor[part] : undefined;
        if (!next || typeof next !== "object" || Array.isArray(next)) {
          cursor[part] = {};
        }
        cursor = cursor[part];
      }
      cursor[parts[parts.length - 1]] = v;
      map.set(k, root);
      return store;
    },
    delete: (k, propPath) => {
      const parts = parsePath(propPath);
      if (!parts) return map.delete(k);
      if (!map.has(k)) return false;
      let cursor = map.get(k);
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!cursor || typeof cursor !== "object" || !Object.prototype.hasOwnProperty.call(cursor, part)) {
          return false;
        }
        cursor = cursor[part];
      }
      const last = parts[parts.length - 1];
      if (!cursor || typeof cursor !== "object" || !Object.prototype.hasOwnProperty.call(cursor, last)) {
        return false;
      }
      delete cursor[last];
      return true;
    },
    ensure: (k, def, propPath) => {
      const parts = parsePath(propPath);
      if (!parts) {
        if (!map.has(k)) map.set(k, structuredClone(def));
        return map.get(k);
      }
      if (!store.has(k, parts)) {
        store.set(k, structuredClone(def), parts);
      }
      return store.get(k, parts);
    },
    entries: () => map.entries(),
    keys: () => map.keys(),
  };
  return store;
}

function createFakeInteraction(options = {}) {
  const {
    subcommand = null,
    subcommandGroup = null,
    strings = {},
    integers = {},
    numbers = {},
    booleans = {},
    users = {},
    channels = {},
    guild = { id: "control-guild", name: "Control Guild" },
    user = { id: "control-user", username: "control-user", tag: "control-user#0001" },
    channel = { id: "control-channel", name: "general", nsfw: Boolean(options.nsfw) },
    isAdmin = false,
    interactionExtras = {},
  } = options;

  const calls = { reply: [], editReply: [], followUp: [], channelSend: [], messageEdit: [] };
  const state = { deferredEphemeral: false };
  const createdTimestamp = Date.now();
  let nextMessageId = 1;
  const makeFakeMessage = () => {
    const id = `control-message-${nextMessageId++}`;
    return {
      id,
      url: `https://discord.com/channels/${guild?.id ?? "@me"}/${channel?.id ?? "control-channel"}/${id}`,
      createdTimestamp: createdTimestamp + 15,
      async edit(payload) {
        calls.messageEdit.push(payload);
        return this;
      },
      createMessageComponentCollector() {
        return { on() {}, stop() {} };
      },
    };
  };
  const message = makeFakeMessage();

  const channelObj = channel
    ? {
        ...channel,
        send:
          typeof channel.send === "function"
            ? async (payload) => {
                calls.channelSend.push(payload);
                return channel.send(payload);
              }
            : async (payload) => {
                calls.channelSend.push(payload);
                return makeFakeMessage();
              },
      }
    : null;

  const memberPermissions = new PermissionsBitField(
    isAdmin ? [PermissionsBitField.Flags.Administrator] : []
  );

  const interaction = {
    id: "control-interaction-1",
    createdTimestamp,
    guild,
    guildId: guild ? guild.id : null,
    user,
    member: guild ? { id: user.id, user, permissions: memberPermissions } : null,
    memberPermissions,
    channel: channelObj,
    channelId: channelObj ? channelObj.id : null,
    deferred: false,
    replied: false,
    options: {
      getSubcommand(required = true) {
        if (subcommand == null && required) throw new Error("No subcommand provided");
        return subcommand;
      },
      getSubcommandGroup(required = true) {
        if (subcommandGroup == null && required) throw new Error("No subcommand group provided");
        return subcommandGroup;
      },
      getString: (name) => (name in strings ? strings[name] : null),
      getInteger: (name) => (name in integers ? integers[name] : null),
      getNumber: (name) => (name in numbers ? numbers[name] : null),
      getBoolean: (name) => (name in booleans ? booleans[name] : null),
      getUser: (name) => (name in users ? users[name] : null),
      getChannel: (name) => (name in channels ? channels[name] : null),
    },
    async deferReply(payload) {
      this.deferred = true;
      state.deferredEphemeral = isEphemeral(payload);
      return { resource: { message } };
    },
    async reply(payload) {
      this.replied = true;
      if (isEphemeral(payload)) state.deferredEphemeral = true;
      calls.reply.push(payload);
      return payload?.withResponse ? { resource: { message } } : message;
    },
    async editReply(payload) {
      calls.editReply.push(payload);
      return message;
    },
    async followUp(payload) {
      calls.followUp.push(payload);
      return message;
    },
    ...interactionExtras,
  };

  return { interaction, calls, state };
}

async function loadSlashCollection(client) {
  const entries = await loadCommands();
  const collection = new Collection();
  for (const entry of entries) {
    const mod = await import(pathToFileURL(path.join(ROOT, entry.source)).href);
    const Command = mod.default;
    const instance = new Command(client);
    if (!instance.help.category) instance.help.category = entry.category;
    collection.set(entry.name, instance);
  }
  return collection;
}

async function runFixtureFile(filePath) {
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(ROOT, filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Fixture file not found: ${filePath}`);
  }
  const mod = await import(pathToFileURL(resolved).href);
  const fn = mod.default;
  if (typeof fn !== "function") {
    throw new Error(`Fixture ${filePath} must default-export an async function (ctx) => ...`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "control-bender-"));
  const openDbs = [];
  const results = [];

  try {
    async function run(name, options = {}) {
      const wanted = String(name).replace(/^\//, "");
      const entries = await loadCommands();
      const entry = entries.find((c) => c.name === wanted);
      if (!entry) {
        throw new Error(`Unknown slash command "${wanted}"`);
      }

      const logged = [];
      const recordLog = (level) => (msg, type) => {
        const eff = level === "log" ? type || "log" : level;
        if (eff !== "error" && eff !== "warn") return;
        logged.push({
          level: eff,
          message: msg instanceof Error ? msg.stack || msg.message : String(msg),
        });
      };

      const settings = createMapStore({
        default: {
          prefix: "!",
          markovLevel: "4",
          systemNotice: "true",
        },
        ...(options.settings || {}),
      });

      const dbs = new Map();
      const origCwd = process.cwd();
      const client = {
        config: {
          botOwnerId: options.isOwner ? "control-user" : "owner-id",
          google_key: "",
          google_cxid: "",
          ...(options.config || {}),
        },
        settings,
        exclusions: createMapStore(),
        gamedata: createMapStore(),
        skipChannels: createMapStore(),
        logger: {
          log: recordLog("log"),
          error: recordLog("error"),
          warn: recordLog("warn"),
        },
        getSettings(guild) {
          const store = this.settings || settings;
          const base = store.get("default") || {};
          if (!guild) return base;
          return { ...base, ...(store.get(guild.id) || {}) };
        },
        getDatabase(guildId) {
          const key = String(guildId);
          if (!dbs.has(key)) {
            fs.mkdirSync(path.join(tempDir, "data"), { recursive: true });
            process.chdir(tempDir);
            try {
              const db = new Database(key);
              dbs.set(key, db);
              openDbs.push(db);
            } finally {
              process.chdir(origCwd);
            }
          }
          return dbs.get(key);
        },
        ...(options.clientExtras || {}),
      };

      if (!client.slashcommands) {
        client.slashcommands = await loadSlashCollection(client);
      }

      if (typeof options.seed === "function") {
        await options.seed({ client });
      }

      const CommandMod = await import(pathToFileURL(path.join(ROOT, entry.source)).href);
      const command = new CommandMod.default(client);
      const { interaction, calls, state } = createFakeInteraction(options);

      await command.execute(interaction);

      const replies = [
        ...calls.reply.map((p) => summarizePayload("reply", p)),
        ...calls.editReply.map((p) =>
          summarizePayload("editReply", p, { defaultEphemeral: state.deferredEphemeral })
        ),
        ...calls.followUp.map((p) => summarizePayload("followUp", p)),
        ...calls.channelSend.map((p) => summarizePayload("channelSend", p)),
        ...calls.messageEdit.map((p) => summarizePayload("messageEdit", p)),
      ];

      const summary = {
        command: [
          `/${wanted}`,
          options.subcommandGroup,
          options.subcommand,
        ]
          .filter(Boolean)
          .join(" "),
        replies,
        logged,
      };
      results.push(summary);
      return summary;
    }

    const returned = await fn({ run, stubs: { mapStore: createMapStore } });
    return { results, returned };
  } finally {
    for (const db of openDbs) {
      try {
        db.db?.close();
      } catch {}
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function allText(results) {
  const chunks = [];
  for (const r of results) {
    for (const rep of r.replies) {
      if (rep.text) chunks.push(rep.text);
      for (const e of rep.embeds) chunks.push(e);
      for (const c of rep.componentsText || []) chunks.push(c);
    }
  }
  return chunks.join("\n");
}

function formatSummary(summary) {
  const lines = [`=== ${summary.command} ===`];
  if (!summary.replies.length) {
    lines.push("  (no replies)");
  }
  for (const r of summary.replies) {
    lines.push(`  [${r.kind} · ${r.visibility}]`);
    if (r.text) lines.push(`    ${r.text.replace(/\n/g, "\n    ")}`);
    for (const e of r.embeds) {
      lines.push(`    [embed] ${e.replace(/\n/g, "\n            ")}`);
    }
    for (const c of r.componentsText || []) {
      lines.push(`    [v2] ${c.replace(/\n/g, "\n         ")}`);
    }
    if (r.components) {
      lines.push(
        `    (${r.components} ${r.isComponentsV2 ? "v2 component(s)" : "component row(s)"})`
      );
    }
    if (r.files) lines.push(`    (${r.files} file(s))`);
  }
  for (const entry of summary.logged) {
    lines.push(`  LOGGED ${entry.level.toUpperCase()}: ${entry.message.split("\n")[0]}`);
  }
  return lines.join("\n");
}

export {
  allText,
  createFakeInteraction,
  createMapStore,
  formatSummary,
  runFixtureFile,
  summarizePayload,
};
