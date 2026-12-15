import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MessageFlags } from "discord.js";
import {
  createFakeInteraction,
  createMapStore,
  formatSummary,
  runFixtureFile,
  summarizePayload,
} from "../scripts/control/execute.js";

describe("scripts/control/execute", () => {
  it("tracks ephemeral state across deferReply variants", async () => {
    const numFlag = createFakeInteraction();
    await numFlag.interaction.deferReply({ flags: MessageFlags.Ephemeral });
    assert.equal(numFlag.interaction.deferred, true);
    assert.equal(numFlag.state.deferredEphemeral, true);

    const arrFlag = createFakeInteraction();
    await arrFlag.interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    assert.equal(arrFlag.state.deferredEphemeral, true);

    const pub = createFakeInteraction();
    await pub.interaction.deferReply();
    assert.equal(pub.interaction.deferred, true);
    assert.equal(pub.state.deferredEphemeral, false);
  });

  it("tracks ephemeral state when reply is followed by editReply", async () => {
    const eph = createFakeInteraction();
    await eph.interaction.reply({ content: "working...", flags: MessageFlags.Ephemeral });
    assert.equal(eph.state.deferredEphemeral, true);

    const pub = createFakeInteraction();
    await pub.interaction.reply({ content: "working..." });
    assert.equal(pub.state.deferredEphemeral, false);
  });

  it("applies defaultEphemeral in summarizePayload for both string and object payloads", () => {
    assert.equal(
      summarizePayload("editReply", "done", { defaultEphemeral: true }).visibility,
      "ephemeral"
    );
    assert.equal(
      summarizePayload("editReply", { content: "done" }, { defaultEphemeral: true }).visibility,
      "ephemeral"
    );
    assert.equal(
      summarizePayload("editReply", "done", { defaultEphemeral: false }).visibility,
      "public"
    );
    assert.equal(
      summarizePayload(
        "editReply",
        { content: "done", flags: MessageFlags.Ephemeral },
        { defaultEphemeral: false }
      ).visibility,
      "ephemeral"
    );
  });

  it("formats ephemeral deferred editReply as [editReply · ephemeral] end-to-end", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bender-control-exec-test-"));
    const fixturePath = path.join(tmpDir, "bender-status.mjs");
    fs.writeFileSync(
      fixturePath,
      [
        "export default async function (ctx) {",
        '  await ctx.run("bender", { subcommand: "status", isOwner: true, booleans: { ping: false } });',
        "}",
      ].join("\n")
    );

    try {
      const { results } = await runFixtureFile(fixturePath);
      assert.equal(results.length, 1);
      assert.equal(results[0].replies.length, 1);
      assert.equal(results[0].replies[0].kind, "editReply");
      assert.equal(results[0].replies[0].visibility, "ephemeral");
      assert.match(formatSummary(results[0]), /\[editReply · ephemeral\]/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Enmap path arguments on createMapStore set, get, has, delete, and ensure", () => {
    const store = createMapStore({ g1: { prefix: "!" } });

    store.set("g1", "mix", "ai_unprompted_style");
    assert.deepEqual(store.get("g1"), { prefix: "!", ai_unprompted_style: "mix" });
    assert.equal(store.get("g1", "ai_unprompted_style"), "mix");
    assert.equal(store.has("g1", "ai_unprompted_style"), true);
    assert.equal(store.has("g1", "missing_prop"), false);

    // Dotted and array nested paths
    store.set("g1", "deep", "nested.branch");
    assert.equal(store.get("g1", "nested.branch"), "deep");
    assert.equal(store.has("g1", ["nested", "branch"]), true);

    // Setting a path on a missing key initializes an object
    store.set("g2", "chill", "ai_tone_preset");
    assert.deepEqual(store.get("g2"), { ai_tone_preset: "chill" });

    // Deleting a path removes only that property, preserving sibling keys
    assert.equal(store.delete("g1", "ai_unprompted_style"), true);
    assert.equal(store.has("g1"), true);
    assert.equal(store.has("g1", "ai_unprompted_style"), false);
    assert.equal(store.get("g1", "prefix"), "!");
    assert.equal(store.delete("g1", "ai_unprompted_style"), false);
    assert.equal(store.delete("nonexistent", "ai_unprompted_style"), false);

    // Deleting nested path
    assert.equal(store.delete("g1", "nested.branch"), true);
    assert.deepEqual(store.get("g1", "nested"), {});

    // Deleting without path removes the whole entry
    assert.equal(store.delete("g2"), true);
    assert.equal(store.has("g2"), false);

    // ensure with path
    assert.equal(store.ensure("g1", "defaultVal", "opt.key"), "defaultVal");
    assert.equal(store.ensure("g1", "otherVal", "opt.key"), "defaultVal");

    // Rejects prototype-polluting path segments
    assert.throws(() => store.set("g1", "bad", "__proto__.polluted"), /Unsafe Enmap path segment/);
    assert.throws(() => store.delete("g1", "constructor.prototype"), /Unsafe Enmap path segment/);
  });

  it("persists /config path mutations and resets across multi-step fixtures with a shared settings store", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bender-control-exec-config-"));
    const fixturePath = path.join(tmpDir, "config-chat-knobs.mjs");
    fs.writeFileSync(
      fixturePath,
      [
        "export default async function (ctx) {",
        '  const settings = ctx.stubs.mapStore({ default: { prefix: "!", markovLevel: "4", systemNotice: "true" } });',
        '  await ctx.run("config", { subcommand: "unpromptedstyle", strings: { style: "mix" }, isAdmin: true, clientExtras: { settings } });',
        '  await ctx.run("config", { subcommand: "list", isAdmin: true, clientExtras: { settings } });',
        '  await ctx.run("config", { subcommand: "resetchat", isAdmin: true, clientExtras: { settings } });',
        '  await ctx.run("config", { subcommand: "list", isAdmin: true, clientExtras: { settings } });',
        "}",
      ].join("\n")
    );

    try {
      const { results } = await runFixtureFile(fixturePath);
      assert.equal(results.length, 4);
      assert.match(results[0].replies[0].text, /Unprompted reply style set to: `mix`/);
      assert.match(results[1].replies[0].text, /unpromptedStyle.*\[Current: mix\]/);
      assert.match(results[2].replies[0].text, /Reset opt-in chat knobs to defaults/);
      assert.match(results[3].replies[0].text, /unpromptedStyle.*\[Current: markov \(default\)\]/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
