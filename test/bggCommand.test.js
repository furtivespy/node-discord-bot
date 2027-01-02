import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ComponentType, MessageFlags } from "discord.js";
import BoardGameGeek from "../modules/boardgamegeek.js";
import BGG from "../slashcommands/info/bgg.js";
import { assertEphemeral } from "./assertEphemeral.js";

const originalCreateAndLoad = BoardGameGeek.CreateAndLoad;
const loadedDetails = [];

afterEach(() => {
  BoardGameGeek.CreateAndLoad = originalCreateAndLoad;
  loadedDetails.length = 0;
});

function stubCreateAndLoad() {
  BoardGameGeek.CreateAndLoad = async () => ({
    components: [{ type: ComponentType.Container, components: [] }],
    attachments: [],
    async LoadComponentsV2(detailsType) {
      loadedDetails.push(detailsType);
    },
  });
}

function mockInteraction({ game = "126163", details = null } = {}) {
  const replies = [];
  const defers = [];
  const edits = [];
  const interaction = {
    deferred: false,
    replied: false,
    replies,
    defers,
    edits,
    options: {
      getString(name) {
        if (name === "game") return game;
        if (name === "details") return details;
        return null;
      },
    },
    isAutocomplete() {
      return false;
    },
    async reply(payload) {
      interaction.replied = true;
      replies.push(payload);
      return payload;
    },
    async deferReply(payload) {
      interaction.deferred = true;
      defers.push(payload ?? {});
    },
    async editReply(payload) {
      interaction.replied = true;
      edits.push(payload);
      return payload;
    },
  };
  return interaction;
}

function command(logger = { log() {} }) {
  return new BGG({
    config: {},
    logger,
  });
}

function assertPublicDefer(payload) {
  assert.ok(payload, "expected a defer payload");
  assert.equal(payload.ephemeral, undefined);
  assert.equal(payload.flags, undefined);
}

describe("/bgg details visibility and Components V2 reply", () => {
  it("defers publicly and edits with IsComponentsV2 when details is omitted", async () => {
    stubCreateAndLoad();
    const interaction = mockInteraction({ details: null });
    await command().execute(interaction);

    assert.equal(interaction.defers.length, 1);
    assertPublicDefer(interaction.defers[0]);

    const edit = interaction.edits[0];
    assert.equal(edit.flags, MessageFlags.IsComponentsV2);
    assert.equal(edit.content, undefined);
    assert.equal(edit.embeds, undefined);
    assert.equal(edit.components.length, 1);
    assert.deepEqual(edit.allowedMentions, { parse: [] });
    assert.deepEqual(loadedDetails, [BoardGameGeek.DetailsEnum.ALL]);
  });

  it("defers and edits ephemerally with IsComponentsV2 for allephemeral", async () => {
    stubCreateAndLoad();
    const interaction = mockInteraction({ details: "allephemeral" });
    await command().execute(interaction);

    assertEphemeral(interaction.defers[0]);

    const edit = interaction.edits[0];
    assert.equal(edit.ephemeral, undefined);
    assert.equal(edit.flags, MessageFlags.Ephemeral | MessageFlags.IsComponentsV2);
    assert.equal(edit.content, undefined);
    assert.equal(edit.embeds, undefined);
    assert.equal(edit.components.length, 1);
    assert.deepEqual(edit.allowedMentions, { parse: [] });
    assert.deepEqual(loadedDetails, ["allephemeral"]);
  });

  it("passes basic and awards detail options through publicly", async () => {
    stubCreateAndLoad();
    for (const details of [BoardGameGeek.DetailsEnum.BASIC, BoardGameGeek.DetailsEnum.AWARDS]) {
      const interaction = mockInteraction({ details });
      await command().execute(interaction);
      assertPublicDefer(interaction.defers[0]);
      assert.equal(interaction.edits[0].flags, MessageFlags.IsComponentsV2);
    }
    assert.deepEqual(loadedDetails, [
      BoardGameGeek.DetailsEnum.BASIC,
      BoardGameGeek.DetailsEnum.AWARDS,
    ]);
  });

  it("replies ephemerally when game option is not a positive integer ID", async () => {
    for (const invalidGame of ["not-a-number", "   ", "-5", "12.3", "Infinity"]) {
      const interaction = mockInteraction({ game: invalidGame });
      await command().execute(interaction);

      assert.equal(interaction.defers.length, 0);
      assert.equal(interaction.replies.length, 1);
      assertEphemeral(interaction.replies[0]);
      assert.equal(interaction.replies[0].content, "Please choose from the available options");
    }
  });

  it("trims whitespace around valid numeric game IDs", async () => {
    const requestedIds = [];
    BoardGameGeek.CreateAndLoad = async (gameId) => {
      requestedIds.push(gameId);
      return {
        components: [{ type: ComponentType.Container, components: [] }],
        attachments: [],
        async LoadComponentsV2(detailsType) {
          loadedDetails.push(detailsType);
        },
      };
    };
    const interaction = mockInteraction({ game: "  126163  " });
    await command().execute(interaction);

    assert.deepEqual(requestedIds, ["126163"]);
    assert.equal(interaction.edits.length, 1);
  });

  it("logs errors and edits deferred reply with a fallback message on failure", async () => {
    const logged = [];
    BoardGameGeek.CreateAndLoad = async () => {
      throw new Error("BGG API 503");
    };
    const interaction = mockInteraction();
    await command({ log: (e, level) => logged.push({ e, level }) }).execute(interaction);

    assert.equal(logged.length, 1);
    assert.equal(logged[0].level, "error");
    assert.equal(interaction.edits.length, 1);
    assert.match(interaction.edits[0].content, /Something went wrong/);
  });
});
