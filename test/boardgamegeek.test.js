import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createCanvas } from "canvas";
import { ButtonStyle, ComponentType } from "discord.js";
import { decode } from "he";
import { parseBggDetailsXml, parseBggSearchXml } from "../modules/bggXmlParser.js";
import BoardGameGeek from "../modules/boardgamegeek.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
} from "../modules/DiscordV2.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(__dirname, "fixtures", "bgg", name), "utf8");

function xmlFetch(xml) {
  return async () => ({
    ok: true,
    text: async () => xml,
  });
}

function fakeImageLoader() {
  return async () => createCanvas(200, 300);
}

function getContainerJson(bgg) {
  assert.equal(bgg.components.length, 1);
  const json = bgg.components[0].toJSON();
  assert.equal(json.type, ComponentType.Container);
  return json;
}

function getCollapsibleItems(containerJson) {
  const collapsible = containerJson.components.find((c) => c.type === ComponentType.Collapsible);
  return collapsible ? collapsible.items : [];
}

function getItemText(item) {
  return (item?.components || [])
    .filter((c) => c.type === ComponentType.TextDisplay)
    .map((c) => c.content)
    .join("\n");
}

describe("BoardGameGeek.isEphemeral", () => {
  it("treats omitted details as public and only ALLEPHEMERAL as ephemeral", () => {
    assert.equal(BoardGameGeek.isEphemeral(null), false);
    assert.equal(BoardGameGeek.isEphemeral(undefined), false);
    assert.equal(BoardGameGeek.isEphemeral(BoardGameGeek.DetailsEnum.ALL), false);
    assert.equal(BoardGameGeek.isEphemeral(BoardGameGeek.DetailsEnum.BASIC), false);
    assert.equal(BoardGameGeek.isEphemeral(BoardGameGeek.DetailsEnum.AWARDS), false);
    assert.equal(BoardGameGeek.isEphemeral(BoardGameGeek.DetailsEnum.ALLEPHEMERAL), true);
  });
});

describe("he 2.x named exports", () => {
  it("exports decode as a named export and has no default export", async () => {
    const he = await import("he");
    assert.equal(he.default, undefined);
    assert.equal(typeof he.decode, "function");
    assert.equal(typeof decode, "function");
    assert.equal(decode("a &amp; b &#039;c&#039; &quot;d&quot;"), `a & b 'c' "d"`);
  });
});

describe("BoardGameGeek HTML entity decoding", () => {
  it("decodes &amp;, &#039;, and &quot; in Search result names", async () => {
    const xml = fixture("search-entities.xml");
    const encodedName = parseBggSearchXml(xml).items.item.name.value;
    assert.match(encodedName, /&amp;/);
    assert.match(encodedName, /&#039;/);
    assert.match(encodedName, /&quot;/);

    const results = await BoardGameGeek.Search("tom", undefined, xmlFetch(xml));
    assert.equal(results.length, 1);
    assert.equal(results[0].name, `Tom & Jerry: That's All Folks "Quote" (2020)`);
    assert.equal(results[0].value, "9999");
    assert.doesNotMatch(results[0].name, /&amp;|&#039;|&quot;/);
  });

  it("decodes &amp;, &#039;, and &quot; in LoadBggData game names", async () => {
    const xml = fixture("boardgame-multi-name.xml").replace(
      '<name primary="true">Catan</name>',
      '<name primary="true">Tom &amp;amp; Jerry&amp;#039;s &amp;quot;Catan&amp;quot;</name>'
    );
    const encodedName = parseBggDetailsXml(xml).boardgames.boardgame.name.find(
      (n) => n.primary === "true"
    ).text;
    assert.match(encodedName, /&amp;/);
    assert.match(encodedName, /&#039;/);
    assert.match(encodedName, /&quot;/);

    const bgg = new BoardGameGeek("13", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(xml));
    assert.equal(bgg.gameName, `Tom & Jerry's "Catan"`);
  });

  it("decodes &amp;, &#039;, and &quot; in description, honors, and ranks inside V2 sections", async () => {
    const bgg = new BoardGameGeek("1", { config: {} }, {});
    const gameInfo = parseBggDetailsXml(fixture("boardgame-multi-name.xml")).boardgames.boardgame;
    delete gameInfo.image;
    gameInfo.description = "Tom &amp; Jerry&#039;s &quot;House&quot;";
    gameInfo.boardgamehonor[0].text = "Best &amp; Brightest: Kids&#039; Choice &quot;Gold&quot;";
    gameInfo.statistics.ratings.ranks.rank[0].friendlyname = "Kids&#039; Rank";
    bgg.gameInfo = gameInfo;
    bgg.gameName = "Catan";

    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL);
    const items = getCollapsibleItems(getContainerJson(bgg));
    const detailsText = getItemText(items.find((i) => i.label === "Details & Credits"));
    const descriptionText = getItemText(items.find((i) => i.label === "Description"));
    const awardsText = getItemText(items.find((i) => i.label === "Awards & Honors"));

    assert.match(descriptionText, /Tom & Jerry's "House"/);
    assert.doesNotMatch(descriptionText, /&amp;|&#039;|&quot;/);

    assert.equal(
      awardsText,
      `• Best & Brightest: Kids' Choice "Gold"\n• 1995 Origins Award`
    );

    assert.match(detailsText, /Kids' Rank/);
    assert.doesNotMatch(detailsText, /&amp;|&#039;|&quot;/);
  });

  it("decodes &amp;, &#039;, and &quot; in designer, publisher, and expansion fields", async () => {
    const bgg = new BoardGameGeek("126163", { config: {} }, {});
    const gameInfo = parseBggDetailsXml(fixture("boardgame-multi-name.xml")).boardgames.boardgame;
    delete gameInfo.image;
    gameInfo.boardgamedesigner = [
      { text: "Simone Luciani" },
      { text: "Tom &amp; Jerry&#039;s &quot;Designer&quot;" },
    ];
    gameInfo.boardgamepublisher = [
      { text: "Czech Games Edition" },
      { text: "Tom &amp; Jerry&#039;s &quot;Press&quot;" },
    ];
    gameInfo.boardgameexpansion = [
      { text: "Tzolk&#039;in: The Mayan Calendar – Mini Expansion 1", objectid: "134380" },
      { text: "Tom &amp; Jerry&#039;s &quot;Expansion&quot;", objectid: "123" },
    ];
    bgg.gameInfo = gameInfo;
    bgg.gameName = "Tzolk'in: The Mayan Calendar";

    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL);
    const items = getCollapsibleItems(getContainerJson(bgg));
    const detailsText = getItemText(items.find((i) => i.label === "Details & Credits"));
    const expansionsText = getItemText(items.find((i) => i.label === "Expansions"));

    assert.match(detailsText, /Simone Luciani, Tom & Jerry's "Designer"/);
    assert.match(detailsText, /Czech Games Edition, Tom & Jerry's "Press"/);
    assert.match(
      expansionsText,
      /\[Tzolk'in: The Mayan Calendar – Mini Expansion 1\]\(https:\/\/boardgamegeek\.com\/boardgame\/134380\)/
    );
    assert.match(
      expansionsText,
      /\[Tom & Jerry's "Expansion"\]\(https:\/\/boardgamegeek\.com\/boardgame\/123\)/
    );
    assert.doesNotMatch(`${detailsText}${expansionsText}`, /&amp;|&#039;|&quot;/);
  });

  it("decodes HTML entities in single designer, publisher, and expansion values", async () => {
    const bgg = new BoardGameGeek("1", { config: {} }, {});
    const gameInfo = parseBggDetailsXml(fixture("boardgame-multi-name.xml")).boardgames.boardgame;
    delete gameInfo.image;
    gameInfo.boardgamedesigner = { text: "Tom &amp; Jerry&#039;s &quot;Designer&quot;" };
    gameInfo.boardgamepublisher = { text: "Kids&#039; Choice &quot;Press&quot;" };
    gameInfo.boardgameexpansion = {
      text: "Tzolk&#039;in: The Mayan Calendar – Mini Expansion 1",
      objectid: "134380",
    };
    bgg.gameInfo = gameInfo;
    bgg.gameName = "Catan";

    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL);
    const items = getCollapsibleItems(getContainerJson(bgg));
    const detailsText = getItemText(items.find((i) => i.label === "Details & Credits"));
    const expansionsText = getItemText(items.find((i) => i.label === "Expansions"));

    assert.match(detailsText, /\*\*Designer\(s\):\*\* Tom & Jerry's "Designer"/);
    assert.match(detailsText, /\*\*Publisher\(s\):\*\* Kids' Choice "Press"/);
    assert.equal(
      expansionsText,
      "• [Tzolk'in: The Mayan Calendar – Mini Expansion 1](https://boardgamegeek.com/boardgame/134380)"
    );
    assert.doesNotMatch(`${detailsText}${expansionsText}`, /&amp;|&#039;|&quot;/);
  });
});

describe("BoardGameGeek Components V2 layout", () => {
  it("renders a single Container with header Section, thumbnail, stats bar, and collapsed sections", async () => {
    const bgg = new BoardGameGeek("13", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(fixture("boardgame-multi-name.xml")));
    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL, {
      loadImageImpl: fakeImageLoader(),
    });

    const container = getContainerJson(bgg);
    assert.equal(bgg.attachments.length, 1);
    assert.equal(bgg.attachments[0].name, "gameImage.png");

    // Header Section with Thumbnail accessory
    const header = container.components[0];
    assert.equal(header.type, ComponentType.Section);
    assert.equal(header.components[0].content, "## [Catan](https://boardgamegeek.com/boardgame/13)");
    assert.match(header.components[1].content, /Published \*\*1995\*\*/);
    assert.match(header.components[1].content, /Age \*\*10\+\*\*/);
    assert.match(header.components[1].content, /By Klaus Teuber/);
    assert.equal(header.accessory.type, ComponentType.Thumbnail);
    assert.equal(header.accessory.media.url, "attachment://gameImage.png");

    // Compact stats bar
    const statsDisplay = container.components.find((c) => c.type === ComponentType.TextDisplay);
    assert.ok(statsDisplay, "expected compact stats bar TextDisplay");
    assert.match(statsDisplay.content, /\*\*Players:\*\* 3–4/);
    assert.match(statsDisplay.content, /\*\*Time:\*\* 60–120 min/);
    assert.match(statsDisplay.content, /\*\*Rating:\*\* 7\.21/);
    assert.match(statsDisplay.content, /\*\*Rank:\*\* #400/);
    assert.match(statsDisplay.content, /\*\*Weight:\*\* 2\.33\/5/);

    // Collapsible sections (all collapsed in default ALL mode)
    const items = getCollapsibleItems(container);
    assert.deepEqual(
      items.map((i) => ({ label: i.label, expanded: i.expanded })),
      [
        { label: "Details & Credits", expanded: false },
        { label: "Description", expanded: false },
        { label: "Expansions", expanded: false },
        { label: "Awards & Honors", expanded: false },
      ]
    );

    assert.ok(countV2TextDisplayChars(bgg.components) <= MAX_V2_TEXT_CHARS);
    assert.ok(countV2Components(bgg.components) <= MAX_V2_COMPONENTS);
  });

  it("uses a BGG link button accessory when there is no image or image loading fails", async () => {
    const bggNoImg = new BoardGameGeek("999", { config: {} }, {});
    await bggNoImg.LoadBggData(xmlFetch(fixture("boardgame-single-name.xml")));
    delete bggNoImg.gameInfo.image;
    await bggNoImg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL);

    const headerNoImg = getContainerJson(bggNoImg).components[0];
    assert.equal(bggNoImg.attachments.length, 0);
    assert.equal(headerNoImg.accessory.type, ComponentType.Button);
    assert.equal(headerNoImg.accessory.style, ButtonStyle.Link);
    assert.equal(headerNoImg.accessory.label, "View on BGG");
    assert.equal(headerNoImg.accessory.url, "https://boardgamegeek.com/boardgame/999");

    // Failed image load falls back to link button and logs warning
    const warnings = [];
    const bggBadImg = new BoardGameGeek(
      "999",
      { config: {}, logger: { log: (msg, level) => warnings.push({ msg, level }) } },
      {}
    );
    await bggBadImg.LoadBggData(xmlFetch(fixture("boardgame-single-name.xml")));
    await bggBadImg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL, {
      loadImageImpl: async () => {
        throw new Error("network timeout");
      },
    });

    const headerBadImg = getContainerJson(bggBadImg).components[0];
    assert.equal(bggBadImg.attachments.length, 0);
    assert.equal(headerBadImg.accessory.type, ComponentType.Button);
    assert.equal(headerBadImg.accessory.style, ButtonStyle.Link);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].level, "warn");
  });

  it("escapes brackets in game titles so markdown header links do not break", async () => {
    const bgg = new BoardGameGeek("42", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(fixture("boardgame-single-name.xml")));
    delete bgg.gameInfo.image;
    bgg.gameName = "Dune [2nd Edition]";
    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.BASIC);

    const header = getContainerJson(bgg).components[0];
    assert.equal(
      header.components[0].content,
      "## [Dune \\[2nd Edition\\]](https://boardgamegeek.com/boardgame/42)"
    );
  });

  it("expands requested single-section modes and renders empty-state notes when missing", async () => {
    const bgg = new BoardGameGeek("13", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(fixture("boardgame-multi-name.xml")));
    delete bgg.gameInfo.image;

    // BASIC mode: expanded Description, no stats bar
    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.BASIC);
    const basicContainer = getContainerJson(bgg);
    assert.equal(
      basicContainer.components.filter((c) => c.type === ComponentType.TextDisplay).length,
      0
    );
    const basicItems = getCollapsibleItems(basicContainer);
    assert.deepEqual(
      basicItems.map((i) => ({ label: i.label, expanded: i.expanded })),
      [{ label: "Description", expanded: true }]
    );

    // AWARDS mode: expanded Awards & Honors
    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.AWARDS);
    const awardsItems = getCollapsibleItems(getContainerJson(bgg));
    assert.deepEqual(
      awardsItems.map((i) => ({ label: i.label, expanded: i.expanded })),
      [{ label: "Awards & Honors", expanded: true }]
    );

    // AWARDS mode with no honors shows empty note
    delete bgg.gameInfo.boardgamehonor;
    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.AWARDS);
    const emptyAwardsContainer = getContainerJson(bgg);
    assert.equal(getCollapsibleItems(emptyAwardsContainer).length, 0);
    const note = emptyAwardsContainer.components.find((c) => c.type === ComponentType.TextDisplay);
    assert.equal(note.content, "-# No awards or honors listed on BoardGameGeek.");

    // BASIC mode with no description shows empty note
    bgg.gameInfo.description = "";
    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.BASIC);
    const emptyDescContainer = getContainerJson(bgg);
    const descNote = emptyDescContainer.components.find((c) => c.type === ComponentType.TextDisplay);
    assert.equal(descNote.content, "-# No description available on BoardGameGeek.");
  });

  it("handles single honor object as well as honor arrays", async () => {
    const bgg = new BoardGameGeek("999", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(fixture("boardgame-single-name.xml")));
    delete bgg.gameInfo.image;
    bgg.gameInfo.boardgamehonor = { text: "2021 Golden Geek Winner" };

    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.AWARDS);
    const items = getCollapsibleItems(getContainerJson(bgg));
    assert.equal(items.length, 1);
    assert.equal(items[0].description, "1 award/honor");
    assert.equal(getItemText(items[0]), "• 2021 Golden Geek Winner");
  });

  it("truncates long descriptions and lists safely within 4,000 chars and 40 components", async () => {
    const bgg = new BoardGameGeek("13", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(fixture("boardgame-multi-name.xml")));
    delete bgg.gameInfo.image;

    bgg.gameInfo.description = "Long board game story. ".repeat(400);
    bgg.gameInfo.boardgameexpansion = Array.from({ length: 15 }, (_, idx) => ({
      objectid: String(1000 + idx),
      text: `Expansion Number ${idx + 1} with a Fairly Long Subtitle`,
    }));
    bgg.gameInfo.boardgamehonor = Array.from({ length: 80 }, (_, idx) => ({
      text: `2025 International Board Game Award Category #${idx + 1}`,
    }));

    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL);

    const totalChars = countV2TextDisplayChars(bgg.components);
    const totalComponents = countV2Components(bgg.components);
    assert.ok(totalChars <= MAX_V2_TEXT_CHARS, `expected <= ${MAX_V2_TEXT_CHARS}, got ${totalChars}`);
    assert.ok(
      totalComponents <= MAX_V2_COMPONENTS,
      `expected <= ${MAX_V2_COMPONENTS}, got ${totalComponents}`
    );

    const items = getCollapsibleItems(getContainerJson(bgg));
    assert.equal(items.length, 4);

    // Short Details & Credits section is preserved intact via water-filling
    const detailsText = getItemText(items.find((i) => i.label === "Details & Credits"));
    assert.match(detailsText, /Klaus Teuber/);
    assert.match(detailsText, /Dice Rolling/);

    // Expansions description notes total vs shown top 10, and links are intact
    const expItem = items.find((i) => i.label === "Expansions");
    assert.equal(expItem.description, "15 expansions (showing top 10)");
    const expText = getItemText(expItem);
    for (const line of expText.split("\n")) {
      if (line.startsWith("• ")) {
        assert.match(line, /^• \[.+\]\(https:\/\/boardgamegeek\.com\/boardgame\/\d+\)$/);
      }
    }

    // Awards list truncates on whole-line boundaries with "… and N more"
    const awardsText = getItemText(items.find((i) => i.label === "Awards & Honors"));
    assert.match(awardsText, /… and \d+ more$/);
  });

  it("renders expansions without valid objectid as plain text instead of broken links", async () => {
    const bgg = new BoardGameGeek("13", { config: {} }, {});
    await bgg.LoadBggData(xmlFetch(fixture("boardgame-multi-name.xml")));
    delete bgg.gameInfo.image;
    bgg.gameInfo.boardgameexpansion = [
      { text: "Promo Pack Without ID" },
      { text: "Valid Expansion", objectid: "926" },
    ];

    await bgg.LoadComponentsV2(BoardGameGeek.DetailsEnum.ALL);
    const items = getCollapsibleItems(getContainerJson(bgg));
    const expText = getItemText(items.find((i) => i.label === "Expansions"));
    assert.equal(
      expText,
      "• Promo Pack Without ID\n• [Valid Expansion](https://boardgamegeek.com/boardgame/926)"
    );
  });

  it("rejects non-OK HTTP responses and XML error payloads in LoadBggData", async () => {
    const bggHttpErr = new BoardGameGeek("999999", { config: {} }, {});
    await assert.rejects(
      () => bggHttpErr.LoadBggData(async () => ({ ok: false, status: 503, text: async () => "" })),
      /status 503/
    );

    const bggXmlErr = new BoardGameGeek("999999", { config: {} }, {});
    await assert.rejects(
      () =>
        bggXmlErr.LoadBggData(
          xmlFetch(
            `<?xml version="1.0" encoding="utf-8"?><boardgames><boardgame><error message="Item not found"/></boardgame></boardgames>`
          )
        ),
      /Item not found/
    );
  });
});
