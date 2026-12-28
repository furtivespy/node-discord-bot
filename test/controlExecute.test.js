import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ComponentType,
  ContainerBuilder,
  EmbedBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
} from "discord.js";
import {
  allText,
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

  it("extracts and formats Components V2 text including nested Container, Section, TextDisplay, and Collapsible while keeping legacy embeds working", () => {
    const v2Payload = {
      flags: MessageFlags.IsComponentsV2,
      components: [
        new ContainerBuilder().addTextDisplayComponents(
          new TextDisplayBuilder().setContent("Top container heading")
        ),
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent("Section summary text"))
          .setButtonAccessory((btn) => btn.setCustomId("v2-btn").setLabel("Details").setStyle(1)),
        {
          type: ComponentType.Container,
          components: [
            {
              type: ComponentType.Collapsible,
              items: [
                {
                  label: "Collapsible header",
                  description: "Collapsible subtext",
                  components: [
                    {
                      type: ComponentType.TextDisplay,
                      content: "Hidden collapsible body",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const legacyPayload = {
      embeds: [
        new EmbedBuilder()
          .setTitle("Legacy Embed Title")
          .setDescription("Legacy embed body")
          .setFooter({ text: "Legacy footer" }),
      ],
    };

    const v2Summary = summarizePayload("reply", v2Payload);
    assert.equal(v2Summary.isComponentsV2, true);
    assert.deepEqual(v2Summary.componentsText, [
      "Top container heading",
      "Section summary text",
      "Collapsible header",
      "Collapsible subtext",
      "Hidden collapsible body",
    ]);

    const legacySummary = summarizePayload("reply", legacyPayload);
    assert.equal(legacySummary.isComponentsV2, false);
    assert.deepEqual(legacySummary.componentsText, []);
    assert.match(legacySummary.embeds[0], /Legacy Embed Title/);
    assert.match(legacySummary.embeds[0], /Legacy embed body/);

    const combined = allText([
      { command: "/test", replies: [v2Summary, legacySummary], logged: [] },
    ]);
    assert.ok(combined.includes("Top container heading"));
    assert.ok(combined.includes("Section summary text"));
    assert.ok(combined.includes("Collapsible header"));
    assert.ok(combined.includes("Collapsible subtext"));
    assert.ok(combined.includes("Hidden collapsible body"));
    assert.ok(combined.includes("Legacy Embed Title"));

    const formatted = formatSummary({
      command: "/test",
      replies: [v2Summary, legacySummary],
      logged: [],
    });
    assert.match(formatted, /\[v2\] Top container heading/);
    assert.match(formatted, /\[v2\] Hidden collapsible body/);
    assert.match(formatted, /3 v2 component\(s\)/);
    assert.match(formatted, /\[embed\] Legacy Embed Title/);
  });

  it("captures channel.send posts and message edits for both replies and channel messages", async () => {
    const { interaction, calls } = createFakeInteraction();

    const replyMsg = await interaction.reply({
      flags: MessageFlags.IsComponentsV2,
      components: [
        { type: ComponentType.TextDisplay, content: "Initial V2 reply" },
      ],
    });
    await replyMsg.edit({
      flags: MessageFlags.IsComponentsV2,
      components: [
        { type: ComponentType.TextDisplay, content: "Edited V2 reply" },
      ],
    });

    const channelMsg = await interaction.channel.send({
      flags: MessageFlags.IsComponentsV2,
      components: [
        {
          type: ComponentType.Collapsible,
          items: [
            {
              label: "Channel collapsible",
              components: [
                { type: ComponentType.TextDisplay, content: "Posted in channel" },
              ],
            },
          ],
        },
      ],
    });
    await channelMsg.edit({
      flags: MessageFlags.IsComponentsV2,
      components: [
        { type: ComponentType.TextDisplay, content: "Edited channel post" },
      ],
    });

    const replies = [
      ...calls.reply.map((p) => summarizePayload("reply", p)),
      ...calls.channelSend.map((p) => summarizePayload("channelSend", p)),
      ...calls.messageEdit.map((p) => summarizePayload("messageEdit", p)),
    ];
    const text = allText([{ command: "/demo", replies, logged: [] }]);

    assert.ok(text.includes("Initial V2 reply"));
    assert.ok(text.includes("Edited V2 reply"));
    assert.ok(text.includes("Channel collapsible"));
    assert.ok(text.includes("Posted in channel"));
    assert.ok(text.includes("Edited channel post"));
  });
});
