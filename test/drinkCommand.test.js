import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ComponentType, MessageFlags } from "discord.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  walkV2Components,
} from "../modules/DiscordV2.js";
import Drink, {
  buildNotFoundPayload,
  buildPickerPayload,
  buildRecipePayload,
  buildSelectedPayload,
  buildTimeoutPayload,
  dismissTimedOutReply,
  formatIngredients,
  isCollectorEnd,
  isUnknownMessage,
} from "../slashcommands/fun/drink.js";

function collectorError(reason) {
  const error = new Error(`Collector received no interactions before ending with reason: ${reason}`);
  error.code = "InteractionCollectorError";
  error.name = "InteractionCollectorError";
  return error;
}

function unknownMessageError() {
  const error = new Error("Unknown Message");
  error.code = 10008;
  error.name = "DiscordAPIError";
  return error;
}

function drink(name, extras = {}) {
  return {
    strDrink: name,
    strDrinkThumb: `https://example.test/${encodeURIComponent(name)}.png`,
    strInstructions: `Make ${name}`,
    strIngredient1: "Tequila",
    strMeasure1: "2 oz",
    ...extras,
  };
}

function assertValidV2Payload(payload, { ephemeral = false } = {}) {
  assert.ok(payload, "expected a payload");
  assert.equal(payload.ephemeral, undefined);
  assert.equal(payload.content, undefined);
  assert.equal(payload.embeds, undefined);
  assert.equal(hasComponentsV2Flag(payload), true, "expected MessageFlags.IsComponentsV2");

  const isEphemeral =
    typeof payload.flags === "number" && (payload.flags & MessageFlags.Ephemeral) !== 0;
  assert.equal(isEphemeral, ephemeral, `expected ephemeral=${ephemeral}`);

  assert.ok(
    Array.isArray(payload.components) && payload.components.length > 0,
    "expected non-empty components"
  );
  // Ensure every builder serializes cleanly to Discord API JSON.
  for (const component of payload.components) {
    assert.doesNotThrow(() => component.toJSON());
  }

  const componentCount = countV2Components(payload.components);
  const textChars = countV2TextDisplayChars(payload.components);
  assert.ok(
    componentCount <= MAX_V2_COMPONENTS,
    `expected <= ${MAX_V2_COMPONENTS} components, got ${componentCount}`
  );
  assert.ok(
    textChars <= MAX_V2_TEXT_CHARS,
    `expected <= ${MAX_V2_TEXT_CHARS} text chars, got ${textChars}`
  );
}

function collectComponentTypes(components) {
  const types = [];
  walkV2Components(components, (comp) => types.push(comp.type));
  return types;
}

function mockClient() {
  const logs = [];
  return {
    logs,
    logger: {
      log(content, type = "log") {
        logs.push({ content, type });
      },
    },
  };
}

function mockInteraction({ search = "margarita", awaitComponent, editReplyImpl } = {}) {
  const replies = [];
  const followUps = [];
  const edits = [];
  const replyResponses = [];
  return {
    replies,
    followUps,
    edits,
    replyResponses,
    options: {
      getString(name) {
        return name === "search" ? search : null;
      },
    },
    async reply(payload) {
      replies.push(payload);
      const response = {
        async awaitMessageComponent() {
          if (typeof awaitComponent === "function") return awaitComponent();
          throw new Error("awaitMessageComponent not stubbed");
        },
      };
      replyResponses.push(response);
      return response;
    },
    async editReply(payload) {
      if (editReplyImpl) return editReplyImpl(payload);
      edits.push(payload);
      return payload;
    },
    async followUp(payload) {
      followUps.push(payload);
      return payload;
    },
  };
}

describe("drink collector error helpers", () => {
  it("treats InteractionCollectorError as a collector end", () => {
    const error = collectorError("time");
    assert.equal(isCollectorEnd(error), true);
    assert.equal(isUnknownMessage(error), false);
  });

  it("treats InteractionCollectorError with reason messageDelete as a collector end", () => {
    const error = collectorError("messageDelete");
    assert.equal(isCollectorEnd(error), true);
  });

  it("recognizes DiscordAPIError 10008 Unknown Message", () => {
    const error = unknownMessageError();
    assert.equal(isUnknownMessage(error), true);
    assert.equal(isCollectorEnd(error), false);
  });

  it("dismisses a timed-out reply with a valid V2 timeout container", async () => {
    const interaction = mockInteraction();
    await dismissTimedOutReply(interaction);
    assert.equal(interaction.edits.length, 1);
    assertValidV2Payload(interaction.edits[0], { ephemeral: false });
    const text = extractV2Text(interaction.edits[0].components).join("\n");
    assert.match(text, /Timed out/);
    assert.equal(
      collectComponentTypes(interaction.edits[0].components).includes(ComponentType.StringSelect),
      false
    );
  });

  it("swallows DiscordAPIError 10008 when the reply was already deleted", async () => {
    const interaction = mockInteraction({
      editReplyImpl: async () => {
        throw unknownMessageError();
      },
    });
    await assert.doesNotReject(() => dismissTimedOutReply(interaction));
  });

  it("rethrows unexpected dismiss errors", async () => {
    const boom = new Error("rate limited");
    boom.code = 429;
    const interaction = mockInteraction({
      editReplyImpl: async () => {
        throw boom;
      },
    });
    await assert.rejects(() => dismissTimedOutReply(interaction), boom);
  });
});

describe("drink Components V2 builders", () => {
  it("formats ingredients cleanly without null measures", () => {
    const lines = formatIngredients({
      strMeasure1: "2 oz ",
      strIngredient1: "Tequila",
      strMeasure2: null,
      strIngredient2: "Salt",
      strMeasure3: "  ",
      strIngredient3: "  ",
      strMeasure4: "1 oz",
      strIngredient4: "Lime juice",
    });
    assert.deepEqual(lines, ["- 2 oz Tequila", "- Salt", "- 1 oz Lime juice"]);
  });

  it("builds a private V2 picker container with the select menu inside and caps at 25 options", () => {
    const manyDrinks = Array.from({ length: 30 }, (_, i) =>
      drink(`Cocktail ${i + 1} ${"x".repeat(120)}`)
    );
    const payload = buildPickerPayload("cocktail", manyDrinks);
    assertValidV2Payload(payload, { ephemeral: true });
    assert.deepEqual(payload.allowedMentions, { parse: [] });

    const container = payload.components[0].toJSON();
    assert.equal(container.type, ComponentType.Container);
    const types = collectComponentTypes(payload.components);
    assert.ok(types.includes(ComponentType.ActionRow));
    assert.ok(types.includes(ComponentType.StringSelect));

    const selectRow = container.components.find((c) => c.type === ComponentType.ActionRow);
    const select = selectRow.components[0];
    assert.equal(select.custom_id, "select");
    assert.equal(select.options.length, 25);
    for (const option of select.options) {
      assert.ok(option.label.length <= 100);
    }

    const text = extractV2Text(payload.components).join("\n");
    assert.match(text, /Multiple results for cocktail/);
    assert.match(text, /first 25 of 30/);
  });

  it("builds a public V2 recipe container with image, ingredients, and instructions", () => {
    const payload = buildRecipePayload(
      drink("Margarita", {
        strIngredient2: "Lime juice",
        strMeasure2: "1 oz",
        strIngredient3: "Salt",
        strMeasure3: null,
      })
    );
    assertValidV2Payload(payload, { ephemeral: false });
    assert.deepEqual(payload.allowedMentions, { parse: [] });

    const types = collectComponentTypes(payload.components);
    assert.ok(types.includes(ComponentType.Container));
    assert.ok(types.includes(ComponentType.MediaGallery));
    assert.ok(types.includes(ComponentType.Separator));

    const text = extractV2Text(payload.components).join("\n");
    assert.match(text, /## Margarita/);
    assert.match(text, /### Ingredients/);
    assert.match(text, /- 2 oz Tequila/);
    assert.match(text, /- 1 oz Lime juice/);
    assert.match(text, /- Salt/);
    assert.doesNotMatch(text, /null/);
    assert.match(text, /### Instructions/);
    assert.match(text, /Make Margarita/);
  });

  it("omits media gallery when thumbnail URL is missing or non-HTTP", () => {
    const missingThumb = buildRecipePayload(drink("Mojito", { strDrinkThumb: null }));
    assertValidV2Payload(missingThumb, { ephemeral: false });
    assert.equal(
      collectComponentTypes(missingThumb.components).includes(ComponentType.MediaGallery),
      false
    );

    const unsafeThumb = buildRecipePayload(
      drink("Mojito", { strDrinkThumb: "javascript:alert(1)" })
    );
    assertValidV2Payload(unsafeThumb, { ephemeral: false });
    assert.equal(
      collectComponentTypes(unsafeThumb.components).includes(ComponentType.MediaGallery),
      false
    );
  });

  it("enforces the 4,000-character and 40-component V2 limits on oversized recipes", () => {
    const hugeDrink = drink("Long Island", {
      strInstructions: "Stir gently. ".repeat(500),
    });
    for (let i = 1; i <= 15; i++) {
      hugeDrink[`strMeasure${i}`] = "1 oz";
      hugeDrink[`strIngredient${i}`] = `Ingredient ${i} ${"z".repeat(120)}`;
    }
    const payload = buildRecipePayload(hugeDrink);
    assertValidV2Payload(payload, { ephemeral: false });
    assert.ok(countV2TextDisplayChars(payload.components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(payload.components) <= MAX_V2_COMPONENTS);
  });

  it("builds valid V2 selected, timeout, and not-found payloads", () => {
    const selected = buildSelectedPayload("Negroni");
    assertValidV2Payload(selected, { ephemeral: false });
    assert.match(extractV2Text(selected.components).join("\n"), /Negroni/);

    const timeout = buildTimeoutPayload();
    assertValidV2Payload(timeout, { ephemeral: false });
    assert.match(extractV2Text(timeout.components).join("\n"), /Timed out/);

    const notFound = buildNotFoundPayload("xyzzy");
    assertValidV2Payload(notFound, { ephemeral: true });
    assert.match(extractV2Text(notFound.components).join("\n"), /xyzzy/);
  });
});

describe("Drink execute collector paths", () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function stubDrinks(drinks) {
    globalThis.fetch = async () => ({
      json: async () => ({ drinks }),
    });
  }

  it("collects on the reply object, not the command interaction", async () => {
    stubDrinks([drink("Margarita"), drink("Blue Margarita")]);
    const client = mockClient();
    const collectedOn = [];
    const interaction = {
      options: {
        getString() {
          return "margarita";
        },
      },
      replies: [],
      followUps: [],
      edits: [],
      async reply(payload) {
        interaction.replies.push(payload);
        const response = {
          async awaitMessageComponent() {
            collectedOn.push(response);
            throw collectorError("time");
          },
        };
        interaction.replyResponse = response;
        return response;
      },
      async editReply(payload) {
        interaction.edits.push(payload);
        return payload;
      },
      async followUp(payload) {
        interaction.followUps.push(payload);
        return payload;
      },
    };
    assert.equal("awaitMessageComponent" in interaction, false);

    await new Drink(client).execute(interaction);

    assert.equal(client.logs.length, 0);
    assert.equal(collectedOn.length, 1);
    assert.equal(collectedOn[0], interaction.replyResponse);
    assert.notEqual(interaction.replyResponse, interaction);
    assert.equal(interaction.edits.length, 1);
    assertValidV2Payload(interaction.edits[0], { ephemeral: false });
    assert.match(extractV2Text(interaction.edits[0].components).join("\n"), /Timed out/);
  });

  it("does not log collector timeout as an error and replaces picker with V2 timeout", async () => {
    stubDrinks([drink("Margarita"), drink("Blue Margarita")]);
    const client = mockClient();
    const interaction = mockInteraction({
      awaitComponent: async () => {
        throw collectorError("time");
      },
    });
    assert.equal("awaitMessageComponent" in interaction, false);
    const cmd = new Drink(client);
    await cmd.execute(interaction);

    assert.equal(client.logs.length, 0);
    assert.equal(interaction.followUps.length, 0);
    assert.equal(interaction.replies.length, 1);
    assertValidV2Payload(interaction.replies[0], { ephemeral: true });
    assert.match(
      extractV2Text(interaction.replies[0].components).join("\n"),
      /Multiple results/
    );
    assert.equal(interaction.edits.length, 1);
    assertValidV2Payload(interaction.edits[0], { ephemeral: false });
    assert.match(extractV2Text(interaction.edits[0].components).join("\n"), /Timed out/);
    assert.equal(interaction.replyResponses.length, 1);
  });

  it("handles a deleted ephemeral reply (10008) without an unhandled error", async () => {
    stubDrinks([drink("Margarita"), drink("Blue Margarita")]);
    const client = mockClient();
    const interaction = mockInteraction({
      awaitComponent: async () => {
        throw collectorError("messageDelete");
      },
      editReplyImpl: async () => {
        throw unknownMessageError();
      },
    });
    const cmd = new Drink(client);
    await assert.doesNotReject(() => cmd.execute(interaction));
    assert.equal(client.logs.length, 0);
    assert.equal(interaction.followUps.length, 0);
  });

  it("sends the selected drink as a public V2 recipe after a menu choice", async () => {
    stubDrinks([drink("Margarita"), drink("Blue Margarita")]);
    const client = mockClient();
    const updates = [];
    const interaction = mockInteraction({
      awaitComponent: async () => ({
        values: ["1"],
        async update(payload) {
          updates.push(payload);
        },
      }),
    });
    const cmd = new Drink(client);
    await cmd.execute(interaction);

    assert.equal(client.logs.length, 0);
    assert.equal(interaction.replies.length, 1);
    assertValidV2Payload(interaction.replies[0], { ephemeral: true });

    assert.equal(updates.length, 1);
    assertValidV2Payload(updates[0], { ephemeral: false });
    assert.match(extractV2Text(updates[0].components).join("\n"), /Blue Margarita/);

    assert.equal(interaction.followUps.length, 1);
    assertValidV2Payload(interaction.followUps[0], { ephemeral: false });
    const recipeText = extractV2Text(interaction.followUps[0].components).join("\n");
    assert.match(recipeText, /## Blue Margarita/);
    assert.match(recipeText, /2 oz Tequila/);
    assert.match(recipeText, /Make Blue Margarita/);
  });

  it("replies with a public V2 recipe when search has a single result", async () => {
    stubDrinks([drink("Old Fashioned")]);
    const client = mockClient();
    const interaction = mockInteraction({ search: "old fashioned" });
    const cmd = new Drink(client);
    await cmd.execute(interaction);

    assert.equal(client.logs.length, 0);
    assert.equal(interaction.replies.length, 1);
    assertValidV2Payload(interaction.replies[0], { ephemeral: false });
    assert.match(
      extractV2Text(interaction.replies[0].components).join("\n"),
      /## Old Fashioned/
    );
    assert.equal(interaction.followUps.length, 0);
    assert.equal(interaction.replyResponses.length, 1);
  });

  it("replies ephemerally with V2 when search returns no drinks", async () => {
    for (const emptyDrinks of [null, []]) {
      stubDrinks(emptyDrinks);
      const client = mockClient();
      const interaction = mockInteraction({ search: "nonexistent" });
      await new Drink(client).execute(interaction);

      assert.equal(client.logs.length, 0);
      assert.equal(interaction.replies.length, 1);
      assertValidV2Payload(interaction.replies[0], { ephemeral: true });
      assert.match(
        extractV2Text(interaction.replies[0].components).join("\n"),
        /couldn't find anything for nonexistent/i
      );
      assert.equal(interaction.followUps.length, 0);
    }
  });
});
