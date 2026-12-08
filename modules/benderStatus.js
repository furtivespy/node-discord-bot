/**
 * Owner-only runtime status snapshot & formatter for `/bender status` (FUR-314).
 *
 * Shows configured Gemini models, runtime SDK/Node versions, bot uptime,
 * deployed commit/version, server count, and an optional bounded live
 * Gemini ping.
 *
 * Security invariants:
 *   - Restricted strictly to the bot owner (OWNER_USER_ID env var,
 *     config.botOwnerId, or appInfo.owner.id). Never hard-codes a user ID,
 *     and never admits guild admins or non-owner admin lists.
 *   - Never prints API keys, tokens, or secrets; all error details pass
 *     through `scrubHealthDetail`.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EmbedBuilder, version as discordJsVersion } from "discord.js";
import { GEMINI_CHAT_MODEL, getConfiguredGeminiModels } from "./geminiai.js";
import { formatDuration, scrubHealthDetail } from "./guildHealth.js";
import { formatDiscordTime } from "./contextPackFreshness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const DEFAULT_GEMINI_PING_TIMEOUT_MS = 8_000;
const STATUS_COLOR = {
  ok: 0x57f287,
  neutral: 0x5865f2,
  error: 0xed4245,
};

let cachedAppVersion;
let cachedGenaiVersion;
let cachedGitCommit;

function nonEmptyString(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

/**
 * Resolve the single Discord user ID permitted to run `/bender status`.
 * Precedence: OWNER_USER_ID env var -> client.config.botOwnerId -> client.appInfo.owner.id.
 * Returns null when unconfigured (fail-closed).
 */
function resolveOwnerUserId(client, env = process.env) {
  return (
    nonEmptyString(env?.OWNER_USER_ID) ||
    nonEmptyString(client?.config?.botOwnerId) ||
    nonEmptyString(client?.appInfo?.owner?.id) ||
    null
  );
}

function isBenderOwner(client, userId, env = process.env) {
  const uid = nonEmptyString(userId);
  const ownerId = resolveOwnerUserId(client, env);
  if (!uid || !ownerId) return false;
  return uid === ownerId;
}

/**
 * Read the actually installed package version at runtime by walking up from
 * the resolved ESM entrypoint to the package's own `package.json`.
 * Works even when a package's `exports` map does not expose `./package.json`.
 */
function readInstalledPackageVersion(
  packageName,
  { resolve = (name) => import.meta.resolve(name) } = {}
) {
  try {
    const resolved = resolve(packageName);
    const entryPath = resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;
    let dir = path.dirname(entryPath);
    for (let depth = 0; depth < 12; depth += 1) {
      const pkgPath = path.join(dir, "package.json");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg?.name === packageName && typeof pkg.version === "string" && pkg.version.trim()) {
          return pkg.version.trim();
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // fall through
  }
  return "unknown";
}

function readAppVersion() {
  if (cachedAppVersion !== undefined) return cachedAppVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    cachedAppVersion = nonEmptyString(pkg?.version);
  } catch {
    cachedAppVersion = null;
  }
  return cachedAppVersion;
}

function getInstalledGenaiVersion() {
  if (cachedGenaiVersion !== undefined) return cachedGenaiVersion;
  cachedGenaiVersion = readInstalledPackageVersion("@google/genai");
  return cachedGenaiVersion;
}

function formatCommitToken(raw) {
  const text = nonEmptyString(raw);
  if (!text) return null;
  if (/^[0-9a-f]{40}$/i.test(text)) return text.slice(0, 7);
  // Strip any registry host/path from FLY_IMAGE_REF and keep only the tag/short digest
  if (text.includes("/") && (text.includes(":") || text.includes("@"))) {
    const tail = text.split("/").pop() || "";
    const tagOrDigest = tail.includes(":") ? tail.split(":").pop() : tail;
    if (tagOrDigest) return tagOrDigest.slice(0, 24);
  }
  return text.slice(0, 24);
}

function readDeployedCommit({ env = process.env, execGit } = {}) {
  for (const key of ["GIT_COMMIT", "GIT_SHA", "SOURCE_COMMIT", "COMMIT_SHA", "FLY_IMAGE_REF"]) {
    const formatted = formatCommitToken(env?.[key]);
    if (formatted) return formatted;
  }

  if (typeof execGit === "function") {
    try {
      return formatCommitToken(execGit());
    } catch {
      return null;
    }
  }

  if (cachedGitCommit !== undefined) return cachedGitCommit;
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    cachedGitCommit = formatCommitToken(sha);
  } catch {
    cachedGitCommit = null;
  }
  return cachedGitCommit;
}

async function pingGemini(
  client,
  {
    timeoutMs = DEFAULT_GEMINI_PING_TIMEOUT_MS,
    model = GEMINI_CHAT_MODEL,
    now = () => Date.now(),
  } = {}
) {
  const startedAt = now();

  const customPing = typeof client?.geminiAI?.ping === "function" ? client.geminiAI.ping : null;
  const generateContent =
    typeof client?.geminiAI?.AI2?.models?.generateContent === "function"
      ? (req) => client.geminiAI.AI2.models.generateContent(req)
      : null;

  if (!customPing) {
    if (!nonEmptyString(client?.config?.geminiKey)) {
      return { status: "skipped", reason: "Gemini API key not configured", model };
    }
    if (!generateContent) {
      return { status: "skipped", reason: "Gemini client unavailable", model };
    }
  }

  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`timed out after ${timeoutMs}ms`);
      err.code = "GEMINI_PING_TIMEOUT";
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });

  const pingPromise = Promise.resolve().then(() =>
    customPing
      ? customPing.call(client.geminiAI, { model, timeoutMs })
      : generateContent({
          model,
          contents: "Reply with OK.",
          config: {
            maxOutputTokens: 8,
            temperature: 0,
          },
        })
  );
  // Prevent late unhandled rejections if the timeout wins the race.
  pingPromise.catch(() => {});

  try {
    await Promise.race([pingPromise, timeoutPromise]);
    const latencyMs = Math.max(0, now() - startedAt);
    return { status: "pass", latencyMs, model };
  } catch (error) {
    const latencyMs = Math.max(0, now() - startedAt);
    if (error?.code === "GEMINI_PING_TIMEOUT") {
      return {
        status: "timeout",
        latencyMs,
        timeoutMs,
        model,
        error: `timed out after ${timeoutMs}ms`,
      };
    }
    return {
      status: "fail",
      latencyMs,
      model,
      error: scrubHealthDetail(error || "Gemini ping failed"),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectBenderStatus(
  client,
  {
    ping = true,
    timeoutMs = DEFAULT_GEMINI_PING_TIMEOUT_MS,
    env = process.env,
    now = () => Date.now(),
    resolvePackageVersion,
    readCommit,
  } = {}
) {
  const models = getConfiguredGeminiModels();
  const genaiVersion =
    typeof resolvePackageVersion === "function"
      ? resolvePackageVersion("@google/genai")
      : getInstalledGenaiVersion();
  const appVersion = readAppVersion();
  const commit =
    typeof readCommit === "function" ? readCommit() : readDeployedCommit({ env });

  const uptimeMs =
    typeof client?.uptime === "number" && Number.isFinite(client.uptime) && client.uptime >= 0
      ? client.uptime
      : Math.floor(process.uptime() * 1000);
  const readyAtMs =
    client?.readyAt instanceof Date
      ? client.readyAt.getTime()
      : typeof client?.readyTimestamp === "number"
        ? client.readyTimestamp
        : null;
  const serverCount = client?.guilds?.cache?.size ?? 0;

  const geminiPing = ping
    ? await pingGemini(client, { timeoutMs, model: models.chat, now })
    : { status: "skipped", reason: "disabled by option", model: models.chat };

  return {
    models,
    versions: {
      genai: genaiVersion || "unknown",
      discordJs: discordJsVersion || "unknown",
      node: process.version,
    },
    runtime: {
      uptimeMs,
      readyAtMs,
      version: appVersion,
      commit,
      serverCount,
    },
    geminiPing,
  };
}

function formatGeminiPingField(ping) {
  if (!ping || ping.status === "skipped") {
    const reason = ping?.reason ? ` (${ping.reason})` : "";
    return `⚪ skipped${reason}`;
  }
  if (ping.status === "pass") {
    return `✅ pass · ${ping.latencyMs}ms · \`${ping.model}\``;
  }
  if (ping.status === "timeout") {
    return `⏱️ fail (timeout after ${ping.timeoutMs}ms) · \`${ping.model}\``;
  }
  const detail = ping.error ? `\n${ping.error}` : "";
  return `❌ fail · ${ping.latencyMs}ms · \`${ping.model}\`${detail}`;
}

function pickStatusColor(snapshot) {
  const pingStatus = snapshot?.geminiPing?.status;
  if (pingStatus === "fail" || pingStatus === "timeout") return STATUS_COLOR.error;
  if (pingStatus === "pass") return STATUS_COLOR.ok;
  return STATUS_COLOR.neutral;
}

function formatBenderStatusEmbed(snapshot) {
  const { models, versions, runtime, geminiPing } = snapshot;

  const uptimeParts = [formatDuration(runtime.uptimeMs)];
  if (runtime.readyAtMs) {
    uptimeParts.push(`ready ${formatDiscordTime(runtime.readyAtMs, "R")}`);
  }

  let versionLine = "unknown";
  if (runtime.version && runtime.commit) {
    versionLine = `v${runtime.version} (\`${runtime.commit}\`)`;
  } else if (runtime.commit) {
    versionLine = `\`${runtime.commit}\``;
  } else if (runtime.version) {
    versionLine = `v${runtime.version}`;
  }

  return new EmbedBuilder()
    .setTitle("🤖 Bender Status")
    .setColor(pickStatusColor(snapshot))
    .addFields(
      {
        name: "Gemini models",
        value: `Chat: \`${models.chat}\`\nImage: \`${models.image}\``,
        inline: true,
      },
      {
        name: "Runtime versions",
        value: `@google/genai: \`${versions.genai}\`\ndiscord.js: \`${versions.discordJs}\`\nNode: \`${versions.node}\``,
        inline: true,
      },
      {
        name: "Bot & deploy",
        value: `Uptime: ${uptimeParts.join(" · ")}\nDeploy: ${versionLine}\nServers: ${runtime.serverCount}`,
        inline: false,
      },
      {
        name: "Live Gemini ping",
        value: formatGeminiPingField(geminiPing).slice(0, 1024),
        inline: false,
      }
    )
    .setFooter({ text: "Ephemeral · bot owner only · no secrets" })
    .setTimestamp();
}

export {
  DEFAULT_GEMINI_PING_TIMEOUT_MS,
  STATUS_COLOR,
  collectBenderStatus,
  formatBenderStatusEmbed,
  formatGeminiPingField,
  isBenderOwner,
  pingGemini,
  readAppVersion,
  readDeployedCommit,
  readInstalledPackageVersion,
  resolveOwnerUserId,
};
