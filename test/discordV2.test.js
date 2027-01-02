import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ComponentType,
  ContainerBuilder,
  MessageFlags,
  MessageFlagsBitField,
  SectionBuilder,
  TextDisplayBuilder,
} from "discord.js";
import {
  MAX_BUTTON_URL_LENGTH,
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_MESSAGE_FILES,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  allocateTextBudgets,
  buildV2Payload,
  countV2Components,
  countV2TextDisplayChars,
  escapeMarkdownUrl,
  extractV2Text,
  formatMarkdownLink,
  hasComponentsV2Flag,
  isButtonUrl,
  isHttpUrl,
  sanitizeLinkLabel,
  toPlainComponent,
  truncateLines,
  truncateText,
  walkV2Components,
} from "../modules/DiscordV2.js";

describe("modules/DiscordV2", () => {
  it("exports Discord Components V2 platform limits", () => {
    assert.equal(MAX_V2_TEXT_CHARS, 4000);
    assert.equal(MAX_V2_COMPONENTS, 40);
    assert.equal(MAX_MESSAGE_FILES, 10);
    assert.equal(MAX_COLLAPSIBLE_LABEL, 100);
    assert.equal(MAX_COLLAPSIBLE_DESCRIPTION, 100);
  });

  it("truncates text safely with ellipsis", () => {
    assert.equal(truncateText("hello", 10), "hello");
    assert.equal(truncateText("hello", 5), "hello");
    assert.equal(truncateText("hello world", 8), "hello...");
    assert.equal(truncateText("hello", 3), "hel");
    assert.equal(truncateText("hello", 0), "");
    assert.equal(truncateText(null, 5), "");
  });

  it("truncates newline-delimited lists on whole-line boundaries", () => {
    const lines = [
      "- [Link 1](https://example.com/1) <t:1700000000:R>",
      "- [Link 2](https://example.com/2) <t:1700000001:R>",
      "- [Link 3](https://example.com/3) <t:1700000002:R>",
    ];

    assert.equal(truncateLines(lines, 500), lines.join("\n"));

    const truncated = truncateLines(lines, 80);
    assert.equal(truncated, `${lines[0]}\n… and 2 more`);
    assert.ok(truncated.length <= 80);

    const fromString = truncateLines("alpha-1\nbeta-2\ngamma-3", 20);
    assert.equal(fromString, "alpha-1\n… and 2 more");

    assert.equal(truncateLines(lines, 10), "… and 3...");
    assert.equal(truncateLines(lines, 0), "");
    assert.equal(truncateLines([], 50), "");
  });

  it("allocates text budgets using water-filling without starving short sections", () => {
    const sections = [
      { id: "short", text: "Short" },
      { id: "long", text: "A".repeat(100) },
    ];
    const allocated = allocateTextBudgets(sections, 30);
    assert.equal(allocated.length, 2);
    assert.equal(allocated[0].text, "Short");
    assert.equal(allocated[1].text.length, 25);
    assert.ok(allocated[1].text.endsWith("..."));

    const totalChars = allocated.reduce((sum, s) => sum + s.text.length, 0);
    assert.ok(totalChars <= 30);

    const lineSections = [
      { id: "list", text: "line 1\nline 2\nline 3", lineBoundary: true },
    ];
    const lineAllocated = allocateTextBudgets(lineSections, 19);
    assert.equal(lineAllocated[0].text, "line 1\n… and 2 more");

    assert.deepEqual(allocateTextBudgets(sections, 0), []);
    assert.deepEqual(allocateTextBudgets([{ id: "empty", text: "   " }], 100), []);
  });

  it("counts V2 components, text display characters, and extracts nested text including Collapsible", () => {
    const container = new ContainerBuilder().addTextDisplayComponents(
      new TextDisplayBuilder().setContent("Header")
    );
    const section = new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent("Body"))
      .setButtonAccessory((btn) => btn.setCustomId("ok").setLabel("OK").setStyle(1));
    const collapsible = {
      type: ComponentType.Collapsible,
      items: [
        {
          label: "More info",
          description: "Extra details",
          components: [
            {
              type: ComponentType.TextDisplay,
              content: "Nested detail",
            },
          ],
        },
      ],
    };

    const components = [container, section, collapsible];

    // container (1) + TextDisplay (1) + section (1) + TextDisplay (1) + Button accessory (1)
    // + collapsible (1) + nested TextDisplay (1) = 7
    assert.equal(countV2Components(components), 7);
    assert.equal(
      countV2TextDisplayChars(components),
      "Header".length + "Body".length + "Nested detail".length
    );

    const visitedTypes = [];
    walkV2Components(components, (comp) => visitedTypes.push(comp.type));
    assert.equal(visitedTypes.length, 7);

    assert.deepEqual(extractV2Text(components), [
      "Header",
      "Body",
      "More info",
      "Extra details",
      "Nested detail",
    ]);
  });

  it("falls back to builder internals if toJSON throws", () => {
    const brokenBuilder = {
      data: { type: ComponentType.TextDisplay, content: "Recovered text" },
      toJSON() {
        throw new Error("Incomplete builder");
      },
    };
    assert.deepEqual(toPlainComponent(brokenBuilder), {
      type: ComponentType.TextDisplay,
      content: "Recovered text",
      components: undefined,
      items: undefined,
      accessory: undefined,
    });
    assert.deepEqual(extractV2Text([brokenBuilder]), ["Recovered text"]);
  });

  it("detects MessageFlags.IsComponentsV2 across flag representations", () => {
    assert.equal(hasComponentsV2Flag({ flags: MessageFlags.IsComponentsV2 }), true);
    assert.equal(
      hasComponentsV2Flag({ flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral }),
      true
    );
    assert.equal(
      hasComponentsV2Flag({ flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2] }),
      true
    );
    assert.equal(
      hasComponentsV2Flag({ flags: BigInt(MessageFlags.IsComponentsV2) }),
      true
    );
    assert.equal(
      hasComponentsV2Flag({ flags: new MessageFlagsBitField([MessageFlags.IsComponentsV2]) }),
      true
    );

    assert.equal(hasComponentsV2Flag({ flags: MessageFlags.Ephemeral }), false);
    assert.equal(hasComponentsV2Flag({ flags: [MessageFlags.Ephemeral] }), false);
    assert.equal(hasComponentsV2Flag({}), false);
    assert.equal(hasComponentsV2Flag(null), false);
  });

  it("validates http and https URLs", () => {
    assert.equal(isHttpUrl("https://example.com/path?a=1"), true);
    assert.equal(isHttpUrl("http://localhost:3000"), true);
    assert.equal(isHttpUrl("javascript:alert(1)"), false);
    assert.equal(isHttpUrl("file:///etc/passwd"), false);
    assert.equal(isHttpUrl("not a url"), false);
    assert.equal(isHttpUrl(""), false);
    assert.equal(isHttpUrl(null), false);
  });

  it("enforces button URL length, escapes markdown URLs, and builds safe V2 payloads", () => {
    assert.equal(MAX_BUTTON_URL_LENGTH, 512);
    assert.equal(isButtonUrl("https://example.com/ok"), true);
    assert.equal(isButtonUrl(`https://example.com/${"a".repeat(500)}`), false);
    assert.equal(
      escapeMarkdownUrl("https://en.wikipedia.org/wiki/Mercury_(planet)"),
      "https://en.wikipedia.org/wiki/Mercury_%28planet%29"
    );
    assert.equal(sanitizeLinkLabel("[[[]]]", 50, "Fallback"), "Fallback");
    assert.equal(
      formatMarkdownLink("Mercury (planet)", "https://en.wikipedia.org/wiki/Mercury_(planet)"),
      "[Mercury (planet)](https://en.wikipedia.org/wiki/Mercury_%28planet%29)"
    );
    const payload = buildV2Payload([], { extraFlags: MessageFlags.Ephemeral });
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(hasComponentsV2Flag(payload), true);
  });
});
