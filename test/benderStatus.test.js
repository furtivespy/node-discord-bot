import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PermissionsBitField } from "discord.js";
import Bender from "../slashcommands/util/bender.js";
import {
  collectBenderStatus,
  formatBenderStatusEmbed,
  isBenderOwner,
  pingGemini,
  readDeployedCommit,
  readInstalledPackageVersion,
  resolveOwnerUserId,
} from "../modules/benderStatus.js";
import { GEMINI_CHAT_MODEL, GEMINI_IMAGE_MODEL } from "../modules/geminiai.js";
import { assertEphemeral } from "./assertEphemeral.js";

function mockInteraction({
  userId = "owner-1",
  isAdmin = false,
  subcommand = "status",
  ping = null,
} = {}) {
  const calls = [];
  return {
    guild: { id: "guild-1", name: "Alpha Pub" },
    user: { id: userId },
    memberPermissions: {
      has(flag) {
        return isAdmin && flag === PermissionsBitField.Flags.Administrator;
      },
    },
    options: {
      getSubcommand() {
        return subcommand;
      },
      getBoolean(name) {
        return name === "ping" ? ping : null;
      },
    },
    calls,
    deferred: false,
    replied: false,
    async reply(payload) {
      this.replied = true;
      calls.push({ kind: "reply", payload });
      return payload;
    },
    async deferReply(payload) {
      this.deferred = true;
      calls.push({ kind: "deferReply", payload });
      return payload;
    },
    async editReply(payload) {
      calls.push({ kind: "editReply", payload });
      return payload;
    },
    async followUp(payload) {
      calls.push({ kind: "followUp", payload });
      return payload;
    },
  };
}

function mockClient({
  ownerId = "owner-1",
  admins = ["admin-1"],
  geminiKey = "AIzaSyFakeSecretKeyValue1234567890",
  generateContent = async () => ({ text: "OK" }),
  pingFn = null,
  guilds = [
    { id: "g1", name: "Server One" },
    { id: "g2", name: "Server Two" },
  ],
  uptime = 3_720_000,
} = {}) {
  return {
    config: {
      botOwnerId: ownerId,
      admins,
      adminIds: admins,
      geminiKey,
      token: "MTIzNDU2Nzg5MDEyMzQ1Njc4.XXXXXX.SuperSecretBotTokenValue123456",
    },
    uptime,
    readyAt: new Date(Date.now() - uptime),
    guilds: {
      cache: new Map(guilds.map((g) => [g.id, g])),
    },
    logger: { log() {} },
    geminiAI: pingFn
      ? { ping: pingFn }
      : {
          AI2: {
            models: {
              generateContent,
            },
          },
        },
  };
}

function embedText(embed) {
  const json = typeof embed?.toJSON === "function" ? embed.toJSON() : embed;
  const parts = [json.title || "", json.description || ""];
  for (const field of json.fields || []) {
    parts.push(`${field.name}: ${field.value}`);
  }
  if (json.footer?.text) parts.push(json.footer.text);
  return parts.join("\n");
}

describe("benderStatus owner gating", () => {
  it("resolves OWNER_USER_ID env var before config.botOwnerId and appInfo.owner.id", () => {
    const client = {
      config: { botOwnerId: "cfg-owner", admins: ["admin-1"] },
      appInfo: { owner: { id: "app-owner" } },
    };
    assert.equal(resolveOwnerUserId(client, { OWNER_USER_ID: "env-owner" }), "env-owner");
    assert.equal(resolveOwnerUserId(client, {}), "cfg-owner");
    assert.equal(resolveOwnerUserId({ config: {}, appInfo: { owner: { id: "app-owner" } } }, {}), "app-owner");
    assert.equal(resolveOwnerUserId({ config: {} }, {}), null);
  });

  it("allows only the configured owner and refuses admins, other users, and unconfigured state", () => {
    const client = mockClient({ ownerId: "owner-1", admins: ["admin-1"] });
    assert.equal(isBenderOwner(client, "owner-1", {}), true);
    assert.equal(isBenderOwner(client, "admin-1", {}), false);
    assert.equal(isBenderOwner(client, "rando-99", {}), false);
    assert.equal(isBenderOwner(client, "", {}), false);
    assert.equal(isBenderOwner(mockClient({ ownerId: "" }), "owner-1", {}), false);
  });
});

describe("/bender status command", () => {
  it("is a hidden Bot Owner command with Administrator default permissions and status subcommand", () => {
    const cmd = new Bender(mockClient());
    assert.equal(cmd.help.name, "bender");
    assert.equal(cmd.help.category, "admin");
    assert.equal(cmd.conf.hidden, true);
    assert.equal(cmd.conf.permLevel, "Bot Owner");

    const json = cmd.data.toJSON();
    assert.equal(
      json.default_member_permissions,
      String(PermissionsBitField.Flags.Administrator)
    );
    const statusSub = (json.options || []).find((opt) => opt.name === "status");
    assert.ok(statusSub, "expected status subcommand");
    const pingOpt = (statusSub.options || []).find((opt) => opt.name === "ping");
    assert.ok(pingOpt, "expected optional ping boolean option");
    assert.equal(pingOpt.required, false);
  });

  it("refuses non-owners and server admins with an ephemeral reply and leaks nothing", async () => {
    const client = mockClient({ ownerId: "owner-1", admins: ["admin-1"] });
    let pingCalled = false;
    client.geminiAI.AI2.models.generateContent = async () => {
      pingCalled = true;
      return { text: "OK" };
    };
    const cmd = new Bender(client);

    for (const interaction of [
      mockInteraction({ userId: "rando-1", isAdmin: false }),
      mockInteraction({ userId: "admin-1", isAdmin: true }),
    ]) {
      await cmd.execute(interaction);
      assert.equal(interaction.deferred, false);
      assert.equal(interaction.calls.length, 1);
      assert.equal(interaction.calls[0].kind, "reply");
      assertEphemeral(interaction.calls[0].payload);
      assert.match(interaction.calls[0].payload.content, /not allowed/i);
      assert.equal(interaction.calls[0].payload.embeds, undefined);
    }
    assert.equal(pingCalled, false);
  });

  it("defers ephemerally for the owner and edits with a secret-free status embed", async () => {
    const client = mockClient({ ownerId: "owner-1" });
    const cmd = new Bender(client);
    const interaction = mockInteraction({ userId: "owner-1" });

    await cmd.execute(interaction);

    assert.equal(interaction.deferred, true);
    assert.equal(interaction.calls[0].kind, "deferReply");
    assertEphemeral(interaction.calls[0].payload);

    const edit = interaction.calls.find((c) => c.kind === "editReply");
    assert.ok(edit, "expected editReply call");
    assert.equal(edit.payload.embeds?.length, 1);

    const text = embedText(edit.payload.embeds[0]);
    assert.match(text, new RegExp(GEMINI_CHAT_MODEL));
    assert.match(text, new RegExp(GEMINI_IMAGE_MODEL));
    assert.match(text, /@google\/genai:/);
    assert.match(text, /discord\.js:/);
    assert.match(text, new RegExp(process.version.replace(".", "\\.")));
    assert.match(text, /Servers: 2/);
    assert.match(text, /pass/i);
    assert.doesNotMatch(text, /smoke/i);
    assert.ok(!text.includes(client.config.geminiKey), "must not leak geminiKey");
    assert.ok(!text.includes(client.config.token), "must not leak bot token");
  });

  it("still answers when the Gemini ping times out or fails with a secret in the error", async () => {
    const timeoutClient = mockClient({
      ownerId: "owner-1",
      pingFn: () => new Promise(() => {}),
    });
    const timeoutResult = await pingGemini(timeoutClient, { timeoutMs: 25 });
    assert.equal(timeoutResult.status, "timeout");

    const errorClient = mockClient({
      ownerId: "owner-1",
      pingFn: async () => {
        throw new Error("Request failed with key AIzaSySecretKey1234567890abcdef and Bearer secret-tok");
      },
    });
    const failSnapshot = await collectBenderStatus(errorClient, {
      ping: true,
      timeoutMs: 100,
    });
    assert.equal(failSnapshot.geminiPing.status, "fail");
    const text = embedText(formatBenderStatusEmbed(failSnapshot));
    assert.match(text, /fail/i);
    assert.doesNotMatch(text, /smoke/i);
    assert.ok(!text.includes("AIzaSySecretKey1234567890abcdef"), "must redact API key from ping error");
    assert.ok(!text.includes("secret-tok"), "must redact Bearer token from ping error");
  });

  it("skips live Gemini ping when ping:false is passed", async () => {
    let pingCalled = false;
    const client = mockClient({
      ownerId: "owner-1",
      pingFn: async () => {
        pingCalled = true;
        return { text: "OK" };
      },
    });
    const cmd = new Bender(client);
    const interaction = mockInteraction({ userId: "owner-1", ping: false });

    await cmd.execute(interaction);

    assert.equal(pingCalled, false);
    const edit = interaction.calls.find((c) => c.kind === "editReply");
    const text = embedText(edit.payload.embeds[0]);
    assert.match(text, /skipped/i);
  });
});

describe("benderStatus runtime version & embed formatting", () => {
  it("reads the actually installed @google/genai version at runtime", () => {
    const installed = readInstalledPackageVersion("@google/genai");
    assert.match(installed, /^\d+\.\d+\.\d+/);
  });

  it("reads GIT_SHA from env, shortens 40-char SHAs, and falls back when empty", () => {
    assert.equal(
      readDeployedCommit({
        env: { GIT_SHA: "0123456789abcdef0123456789abcdef01234567" },
        execGit: () => "fallback",
      }),
      "0123456"
    );
    assert.equal(
      readDeployedCommit({
        env: { GIT_SHA: "", FLY_IMAGE_REF: "registry.fly.io/bender-bot:deployment-01JABC" },
        execGit: () => "fallback",
      }),
      "deployment-01JABC"
    );
    assert.equal(
      readDeployedCommit({
        env: { GIT_SHA: "   " },
        execGit: () => "deadbee",
      }),
      "deadbee"
    );
  });

  it("includes the deployed GIT_SHA in the /bender status embed", async () => {
    const snapshot = await collectBenderStatus(mockClient({ ownerId: "owner-1" }), {
      ping: false,
      env: { GIT_SHA: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" },
    });
    assert.equal(snapshot.runtime.commit, "a1b2c3d");
    const text = embedText(formatBenderStatusEmbed(snapshot));
    assert.match(text, /Deploy: .*`a1b2c3d`/);
  });

  it("formats version, commit, and runtime fields without any smoke-test field", () => {
    const snapshot = {
      models: { chat: GEMINI_CHAT_MODEL, image: GEMINI_IMAGE_MODEL },
      versions: { genai: "3.6.1", discordJs: "14.28.0", node: process.version },
      runtime: { uptimeMs: 65_000, readyAtMs: null, version: "1.0.0", commit: "abc1234", serverCount: 3 },
      geminiPing: { status: "skipped", reason: "disabled by option", model: GEMINI_CHAT_MODEL },
    };
    const embed = formatBenderStatusEmbed(snapshot);
    const json = embed.toJSON();
    assert.deepEqual(
      json.fields.map((f) => f.name),
      ["Gemini models", "Runtime versions", "Bot & deploy", "Live Gemini ping"]
    );
    const text = embedText(embed);
    assert.match(text, /v1\.0\.0 \(`abc1234`\)/);
    assert.doesNotMatch(text, /smoke/i);
  });
});
