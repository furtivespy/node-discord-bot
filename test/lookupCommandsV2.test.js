import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ComponentType, MessageFlags } from "discord.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  toPlainComponent,
  walkV2Components,
} from "../modules/DiscordV2.js";
import {
  BookSearch,
  GetCombinedBookInfo,
  buildBookComponents,
} from "../modules/openLibrary.js";
import UrbanDictionary from "../modules/UrbanDictionary.js";
import Astro, { buildApodPageUrl, buildAstroComponents } from "../slashcommands/info/astro.js";
import Books from "../slashcommands/info/books.js";
import MCU, { buildMcuComponents } from "../slashcommands/info/mcu.js";
import Urban, { buildUrbanComponents } from "../slashcommands/info/urban.js";
import Wiki, { buildWikiArticleComponents } from "../slashcommands/info/wiki.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function assertValidV2Payload(payload, { ephemeral = false } = {}) {
  assert.ok(payload, "expected a reply payload");
  assert.equal(payload.content, undefined, "V2 payload must not include legacy content");
  assert.equal(payload.embeds, undefined, "V2 payload must not include legacy embeds");
  assert.equal(hasComponentsV2Flag(payload), true, "expected MessageFlags.IsComponentsV2");
  const flags = BigInt(payload.flags ?? 0);
  const hasEphemeral = (flags & BigInt(MessageFlags.Ephemeral)) !== 0n;
  assert.equal(
    hasEphemeral,
    ephemeral,
    ephemeral ? "expected ephemeral V2 payload" : "expected public V2 payload"
  );
  assert.ok(Array.isArray(payload.components) && payload.components.length >= 1);
  const root = toPlainComponent(payload.components[0]);
  assert.equal(root.type, ComponentType.Container, "root component must be a V2 Container");

  const compCount = countV2Components(payload.components);
  const textChars = countV2TextDisplayChars(payload.components);
  assert.ok(compCount <= MAX_V2_COMPONENTS, `component count ${compCount} exceeds ${MAX_V2_COMPONENTS}`);
  assert.ok(textChars <= MAX_V2_TEXT_CHARS, `text chars ${textChars} exceeds ${MAX_V2_TEXT_CHARS}`);
}

function findComponentsByType(components, type) {
  const found = [];
  walkV2Components(components, (comp) => {
    if (comp.type === type) found.push(comp);
  });
  return found;
}

function createMockInteraction({
  strings = {},
  isAutocomplete = false,
  userId = "user-1",
  awaitClicks = [],
} = {}) {
  const defers = [];
  const replies = [];
  const edits = [];
  const autocompleteResponses = [];
  const clickQueue = [...awaitClicks];

  const makeReplyHandle = () => ({
    async awaitMessageComponent({ filter }) {
      while (clickQueue.length > 0) {
        const next = clickQueue.shift();
        if (next instanceof Error) throw next;
        if (!filter || filter(next)) return next;
      }
      const timeoutErr = new Error("Collector received no interactions before ending with reason: time");
      timeoutErr.code = "InteractionCollectorError";
      throw timeoutErr;
    },
  });

  const interaction = {
    user: { id: userId },
    deferred: false,
    replied: false,
    responded: false,
    defers,
    replies,
    edits,
    autocompleteResponses,
    options: {
      getString: (name) => (name in strings ? strings[name] : null),
    },
    isAutocomplete: () => isAutocomplete,
    async respond(choices) {
      this.responded = true;
      autocompleteResponses.push(choices);
    },
    async deferReply(payload) {
      this.deferred = true;
      defers.push(payload ?? {});
    },
    async reply(payload) {
      this.replied = true;
      replies.push(payload);
      return makeReplyHandle();
    },
    async editReply(payload) {
      edits.push(payload);
      return makeReplyHandle();
    },
  };
  return interaction;
}

function createMockClient(config = {}) {
  const logs = [];
  return {
    config,
    logs,
    logger: {
      log(msg, level) {
        logs.push({ msg, level });
      },
    },
  };
}

describe("/book Components V2 lookup", () => {
  it("renders a book with cover thumbnail, links, and collapsible long description", async () => {
    const longDesc = "A sweeping sci-fi epic about desert politics and spice. ".repeat(15);
    globalThis.fetch = async (url) => {
      if (url.includes("/search.json")) {
        return {
          ok: true,
          json: async () => ({
            docs: [
              {
                key: "/works/OL893415W",
                title: "Dune",
                author_name: ["Frank Herbert"],
                author_key: ["OL79034A"],
                cover_i: 123456,
                first_publish_year: 1965,
                ratings_average: 4.35,
                first_sentence: ["In the week before their departure to Arrakis..."],
                id_google: ["g123"],
                id_goodreads: ["gr456"],
                id_librarything: ["lt789"],
                id_amazon: ["amz1"],
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          description: { value: longDesc },
          excerpts: [{ excerpt: "Fear is the mind-killer." }],
          links: [{ title: "Official Site", url: "https://dunenovels.com/" }],
        }),
      };
    };

    const client = createMockClient();
    const interaction = createMockInteraction({ strings: { book: "Dune" } });
    await new Books(client).execute(interaction);

    assert.equal(interaction.defers.length, 1);
    assert.equal(interaction.edits.length, 1);
    const payload = interaction.edits[0];
    assertValidV2Payload(payload);

    const text = extractV2Text(payload.components).join("\n");
    assert.ok(text.includes("[Dune](https://openlibrary.org/works/OL893415W)"));
    assert.ok(text.includes("[Frank Herbert](https://openlibrary.org/authors/OL79034A)"));
    assert.ok(text.includes("First published 1965"));
    assert.ok(text.includes("Google Books"));
    assert.ok(text.includes("Official Site"));

    const thumbnails = findComponentsByType(payload.components, ComponentType.Thumbnail);
    assert.equal(thumbnails.length, 1);
    assert.equal(thumbnails[0].media.url, "https://covers.openlibrary.org/b/id/123456-L.jpg");

    const collapsibles = findComponentsByType(payload.components, ComponentType.Collapsible);
    assert.equal(collapsibles.length, 1);
    const labels = collapsibles[0].items.map((item) => item.label);
    assert.deepEqual(labels, ["Description", "First Sentence", "Excerpts"]);
  });

  it("handles not-found and fetch errors cleanly with V2 responses", async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ docs: [] }),
    });

    const client = createMockClient();
    const notFoundInteraction = createMockInteraction({ strings: { book: "NoSuchBookXYZ" } });
    await new Books(client).execute(notFoundInteraction);

    assertValidV2Payload(notFoundInteraction.edits[0]);
    assert.ok(
      extractV2Text(notFoundInteraction.edits[0].components)
        .join("\n")
        .includes("NoSuchBookXYZ")
    );

    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    const errInteraction = createMockInteraction({ strings: { book: "Dune" } });
    await new Books(client).execute(errInteraction);

    assertValidV2Payload(errInteraction.edits[0]);
    assert.equal(client.logs.length, 1);
  });

  it("enforces V2 text and component limits on huge book descriptions", () => {
    const components = buildBookComponents({
      searchItem: {
        key: "/works/OL1W",
        title: "Huge Book",
        author_name: ["Author"],
        first_sentence: Array.from({ length: 20 }, (_, i) => `Sentence ${i}: ${"x".repeat(200)}`),
      },
      bookData: {
        description: "Very long text. ".repeat(1000),
        excerpts: Array.from({ length: 20 }, (_, i) => ({
          excerpt: `Excerpt ${i}: ${"y".repeat(200)}`,
        })),
      },
    });

    assert.ok(countV2TextDisplayChars(components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(components) <= MAX_V2_COMPONENTS);
  });

  it("BookSearch and GetCombinedBookInfo work without undeclared variable errors", async () => {
    globalThis.fetch = async (url) => {
      if (url.includes("/search.json")) {
        return { ok: true, json: async () => ({ docs: [{ key: "/works/OL9W", title: "Test" }] }) };
      }
      return { ok: true, json: async () => ({ description: "Short" }) };
    };
    const docs = await BookSearch("Test");
    assert.equal(docs.length, 1);
    const info = await GetCombinedBookInfo("Test");
    assert.equal(info.searchItem.title, "Test");
  });
});

describe("/wiki Components V2 lookup", () => {
  it("renders a public V2 article with thumbnail and collapsible long summary", async () => {
    const longSummary = "Discord is an instant messaging and VoIP social platform. ".repeat(15);
    const client = createMockClient();
    const cmd = new Wiki(client);
    cmd.fetchWiki = async () => ({
      title: () => "Discord",
      url: () => "https://en.wikipedia.org/wiki/Discord",
      isDisambiguation: () => false,
      images: () => [{ url: () => "https://upload.wikimedia.org/discord.png" }],
      section: () => ({ markdown: () => `${longSummary} See [API](./API).` }),
    });

    const interaction = createMockInteraction({ strings: { page: "Discord" } });
    await cmd.execute(interaction);

    assert.equal(interaction.replies.length, 1);
    const payload = interaction.replies[0];
    assertValidV2Payload(payload, { ephemeral: false });

    const text = extractV2Text(payload.components).join("\n");
    assert.ok(text.includes("[Discord](https://en.wikipedia.org/wiki/Discord)"));
    assert.ok(text.includes("(https://en.wikipedia.org/wiki/API)"));

    const thumbnails = findComponentsByType(payload.components, ComponentType.Thumbnail);
    assert.equal(thumbnails.length, 1);
    const collapsibles = findComponentsByType(payload.components, ComponentType.Collapsible);
    assert.equal(collapsibles.length, 1);
    assert.equal(collapsibles[0].items[0].label, "Article Summary");
  });

  it("keeps not-found and disambiguation replies ephemeral V2 containers", async () => {
    const client = createMockClient();
    const cmd = new Wiki(client);

    cmd.fetchWiki = async () => null;
    const notFoundInteraction = createMockInteraction({ strings: { page: "MissingPage" } });
    await cmd.execute(notFoundInteraction);
    assertValidV2Payload(notFoundInteraction.replies[0], { ephemeral: true });
    assert.ok(
      extractV2Text(notFoundInteraction.replies[0].components)
        .join("\n")
        .includes("MissingPage")
    );

    cmd.fetchWiki = async () => ({
      title: () => "Mercury",
      url: () => "https://en.wikipedia.org/wiki/Mercury",
      isDisambiguation: () => true,
      links: () => [{ page: () => "Mercury (planet)" }, { page: () => "Mercury (element)" }],
    });
    const disambigInteraction = createMockInteraction({ strings: { page: "Mercury" } });
    await cmd.execute(disambigInteraction);
    assertValidV2Payload(disambigInteraction.replies[0], { ephemeral: true });
    const text = extractV2Text(disambigInteraction.replies[0].components).join("\n");
    assert.ok(text.includes("Disambiguation"));
    assert.ok(text.includes("Mercury (planet)"));
  });

  it("handles autocomplete and fetch errors cleanly", async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ["Dis", ["Discord", "Discworld"]],
    });

    const client = createMockClient();
    const cmd = new Wiki(client);
    const acInteraction = createMockInteraction({
      strings: { page: "Dis" },
      isAutocomplete: true,
    });
    await cmd.execute(acInteraction);
    assert.deepEqual(acInteraction.autocompleteResponses[0], [
      { name: "Discord", value: "Discord" },
      { name: "Discworld", value: "Discworld" },
    ]);

    cmd.fetchWiki = async () => {
      throw new Error("wiki down");
    };
    const errInteraction = createMockInteraction({ strings: { page: "Discord" } });
    await cmd.execute(errInteraction);
    assertValidV2Payload(errInteraction.replies[0], { ephemeral: true });
    assert.equal(client.logs.length, 1);
  });

  it("caps massive Wikipedia summaries within 4,000 text characters", () => {
    const components = buildWikiArticleComponents({
      title: () => "Long Article",
      url: () => "https://en.wikipedia.org/wiki/Long_Article",
      images: () => [],
      section: () => ({ markdown: () => "Z".repeat(6000) }),
    });
    assert.ok(countV2TextDisplayChars(components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(components) <= MAX_V2_COMPONENTS);
  });
});

describe("/astro Components V2 lookup", () => {
  it("renders NASA APOD image in a MediaGallery with collapsible long explanation", async () => {
    const longExplanation = "Captured by the James Webb Space Telescope in infrared light. ".repeat(15);
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        title: "Pillars of Creation",
        date: "2026-05-01",
        media_type: "image",
        url: "https://apod.nasa.gov/apod/image/2605/pillars.jpg",
        hdurl: "https://apod.nasa.gov/apod/image/2605/pillars_hd.jpg",
        explanation: longExplanation,
        copyright: "NASA/ESA",
      }),
    });

    const client = createMockClient({ NASA_API_KEY: "secret-nasa-key" });
    const interaction = createMockInteraction({ strings: { date: "2026-05-01" } });
    await new Astro(client).execute(interaction);

    assertValidV2Payload(interaction.edits[0]);
    const text = extractV2Text(interaction.edits[0].components).join("\n");
    assert.ok(text.includes("[Pillars of Creation](https://apod.nasa.gov/apod/ap260501.html)"));
    assert.ok(text.includes("HD Image"));

    const galleries = findComponentsByType(
      interaction.edits[0].components,
      ComponentType.MediaGallery
    );
    assert.equal(galleries.length, 1);
    assert.equal(galleries[0].items[0].media.url, "https://apod.nasa.gov/apod/image/2605/pillars.jpg");

    const collapsibles = findComponentsByType(
      interaction.edits[0].components,
      ComponentType.Collapsible
    );
    assert.equal(collapsibles.length, 1);
    assert.equal(collapsibles[0].items[0].label, "Explanation");
  });

  it("scrubs NASA_API_KEY from error responses and logs", async () => {
    globalThis.fetch = async () => {
      throw new Error("request failed for api_key=super-secret-key-999");
    };

    const client = createMockClient({ NASA_API_KEY: "super-secret-key-999" });
    const interaction = createMockInteraction();
    await new Astro(client).execute(interaction);

    assertValidV2Payload(interaction.edits[0]);
    const replyText = extractV2Text(interaction.edits[0].components).join("\n");
    assert.equal(replyText.includes("super-secret-key-999"), false);
    assert.equal(String(client.logs[0].msg).includes("super-secret-key-999"), false);
    assert.equal(buildApodPageUrl("invalid"), "https://apod.nasa.gov/apod/astropix.html");
  });

  it("handles video APOD entries and long text within V2 limits", () => {
    const components = buildAstroComponents({
      title: "Solar Eclipse Video",
      date: "2026-04-08",
      media_type: "video",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      thumbnail_url: "https://img.youtube.com/vi/dQw4w9WgXcQ/0.jpg",
      explanation: "E".repeat(5000),
    });
    assert.ok(countV2TextDisplayChars(components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(components) <= MAX_V2_COMPONENTS);
    assert.ok(extractV2Text(components).join("\n").includes("Watch Video"));
  });
});

describe("/mcu Components V2 lookup", () => {
  it("renders next MCU release with poster MediaGallery, countdown, and source link", async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        title: "Avengers: Secret Wars",
        days_until: 42,
        release_date: "2027-05-07",
        type: "Movie",
        overview: "The multiverse collides in a final showdown.",
        poster_url: "https://image.tmdb.org/t/p/w500/poster.jpg",
        following_production: { title: "X-Men", days_until: 120 },
      }),
    });

    const client = createMockClient();
    const interaction = createMockInteraction();
    await new MCU(client).execute(interaction);

    assertValidV2Payload(interaction.edits[0]);
    const text = extractV2Text(interaction.edits[0].components).join("\n");
    assert.ok(text.includes("[Avengers: Secret Wars](https://www.whenisthenextmcufilm.com/)"));
    assert.ok(text.includes("**42** days until next MCU fix"));
    assert.ok(text.includes("Up next: X-Men (120 days)"));

    const galleries = findComponentsByType(
      interaction.edits[0].components,
      ComponentType.MediaGallery
    );
    assert.equal(galleries.length, 1);
    assert.equal(galleries[0].items[0].media.url, "https://image.tmdb.org/t/p/w500/poster.jpg");
  });

  it("handles MCU API errors with a V2 error container", async () => {
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    const client = createMockClient();
    const interaction = createMockInteraction();
    await new MCU(client).execute(interaction);

    assertValidV2Payload(interaction.edits[0]);
    assert.equal(client.logs.length, 1);
  });

  it("stays within V2 limits on huge overviews", () => {
    const components = buildMcuComponents({
      title: "Massive Film",
      days_until: 1,
      overview: "M".repeat(5000),
    });
    assert.ok(countV2TextDisplayChars(components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(components) <= MAX_V2_COMPONENTS);
  });
});

describe("/urban Components V2 lookup and pagination", () => {
  it("places pagination buttons inside the V2 container, paginates, and disables controls on timeout", async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        list: [
          {
            word: "yeet",
            permalink: "https://www.urbandictionary.com/define.php?term=yeet&defid=1",
            definition: "To throw with great velocity.",
            example: "He yeeted the ball.",
            thumbs_up: 100,
            thumbs_down: 5,
            author: "slangmaster",
          },
          {
            word: "yeet",
            permalink: "https://www.urbandictionary.com/define.php?term=yeet&defid=2",
            definition: "An exclamation of excitement.",
            example: "Yeet!",
            thumbs_up: 50,
            thumbs_down: 10,
            author: "memer",
          },
        ],
      }),
    });

    let deferredClicks = 0;
    const nextClick = {
      user: { id: "user-1" },
      customId: "next",
      async deferUpdate() {
        deferredClicks += 1;
      },
    };
    const prevClick = {
      user: { id: "user-1" },
      customId: "prev",
      async deferUpdate() {
        deferredClicks += 1;
      },
    };

    const client = createMockClient();
    const cmd = new Urban(client);
    cmd.paginationTimeoutMs = 10;
    const interaction = createMockInteraction({
      strings: { search: "yeet" },
      awaitClicks: [nextClick, prevClick],
    });

    await cmd.execute(interaction);

    assert.equal(deferredClicks, 2);
    // Initial render + next + prev + final disabled render
    assert.equal(interaction.edits.length, 4);
    assert.equal(client.logs.length, 0, "normal timeout must not log an error");

    // Page 1 (initial)
    assertValidV2Payload(interaction.edits[0]);
    const container0 = toPlainComponent(interaction.edits[0].components[0]);
    const actionRows0 = container0.components.filter((c) => c.type === ComponentType.ActionRow);
    assert.equal(actionRows0.length, 1, "pagination buttons must live inside the container");
    assert.equal(actionRows0[0].components[0].disabled, false);
    assert.equal(actionRows0[0].components[1].disabled, false);
    assert.ok(extractV2Text(interaction.edits[0].components).join("\n").includes("Definition 1 of 2"));

    // Page 2 (after next)
    assertValidV2Payload(interaction.edits[1]);
    assert.ok(extractV2Text(interaction.edits[1].components).join("\n").includes("Definition 2 of 2"));
    assert.ok(extractV2Text(interaction.edits[1].components).join("\n").includes("exclamation of excitement"));

    // Page 1 again (after prev)
    assertValidV2Payload(interaction.edits[2]);
    assert.ok(extractV2Text(interaction.edits[2].components).join("\n").includes("Definition 1 of 2"));

    // Expired final state: readable V2 message with disabled controls inside the container
    const finalPayload = interaction.edits[3];
    assertValidV2Payload(finalPayload);
    const finalContainer = toPlainComponent(finalPayload.components[0]);
    const finalRows = finalContainer.components.filter((c) => c.type === ComponentType.ActionRow);
    assert.equal(finalRows.length, 1);
    assert.equal(finalRows[0].components[0].disabled, true);
    assert.equal(finalRows[0].components[1].disabled, true);
    assert.ok(extractV2Text(finalPayload.components).join("\n").includes("Pagination expired"));
  });

  it("supports blank search (random), not-found, and error handling", async () => {
    globalThis.fetch = async (url) => {
      assert.ok(url.endsWith("/random"));
      return {
        ok: true,
        json: async () => ({
          list: [
            {
              word: "serendipity",
              permalink: "https://www.urbandictionary.com/define.php?term=serendipity",
              definition: "A happy accident.",
              example: "Pure serendipity.",
              thumbs_up: 12,
              thumbs_down: 1,
            },
          ],
        }),
      };
    };

    const client = createMockClient();
    const randomInteraction = createMockInteraction({ strings: {} });
    await new Urban(client).execute(randomInteraction);

    assertValidV2Payload(randomInteraction.edits[0]);
    assert.ok(extractV2Text(randomInteraction.edits[0].components).join("\n").includes("serendipity"));

    // Not found
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ list: [] }) });
    const emptyInteraction = createMockInteraction({ strings: { search: "zzznope" } });
    await new Urban(client).execute(emptyInteraction);
    assertValidV2Payload(emptyInteraction.edits[0]);
    assert.ok(extractV2Text(emptyInteraction.edits[0].components).join("\n").includes("zzznope"));

    // Error
    globalThis.fetch = async () => ({ ok: false, status: 500 });
    const errInteraction = createMockInteraction({ strings: { search: "boom" } });
    await new Urban(client).execute(errInteraction);
    assertValidV2Payload(errInteraction.edits[0]);
    assert.equal(client.logs.length, 1);
  });

  it("enforces V2 text limits and UrbanDictionary helpers handle empty lists", async () => {
    const components = buildUrbanComponents(
      [
        {
          word: "huge",
          permalink: "https://www.urbandictionary.com/define.php?term=huge",
          definition: "D".repeat(5000),
          example: "E".repeat(5000),
          thumbs_up: 1,
          thumbs_down: 0,
        },
      ],
      0
    );
    assert.ok(countV2TextDisplayChars(components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(components) <= MAX_V2_COMPONENTS);

    globalThis.fetch = async () => ({ ok: true, json: async () => ({ list: [] }) });
    assert.equal(await UrbanDictionary.top("missing"), null);
    assert.equal(await UrbanDictionary.random("missing"), null);
  });
});
