import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MessageFlags } from "discord.js";
import {
  createFakeInteraction,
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
});
