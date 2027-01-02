import {
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import SampleSize from "lodash/sampleSize.js";
import wtfMarkdown from "wtf-plugin-markdown";
import wtf from "wtf_wikipedia";
import SlashCommand from "../../base/SlashCommand.js";
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  isHttpUrl,
  truncateLines,
  truncateText,
} from "../../modules/DiscordV2.js";

const WIKI_ACCENT_COLOR = 13749966;
const ERROR_ACCENT_COLOR = 0xed4245;
const LONG_DESCRIPTION_THRESHOLD = 400;

wtf.extend(wtfMarkdown);

function sanitizeLinkLabel(text, maxLength = 200) {
  const cleaned = String(text ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
  return truncateText(cleaned, maxLength);
}

function formatMarkdownLink(label, url, maxLabelLength = 200) {
  const safeLabel = sanitizeLinkLabel(label, maxLabelLength);
  if (!safeLabel) return "";
  return isHttpUrl(url) ? `[${safeLabel}](${url})` : safeLabel;
}

function buildWikiArticleComponents(doc) {
  const title = String(doc?.title?.() ?? "Wikipedia Article").trim() || "Wikipedia Article";
  const articleUrl = doc?.url?.();
  const imageUrl = doc?.images?.()?.[0]?.url?.();
  const rawDescription = String(doc?.section?.(0)?.markdown?.() ?? "")
    .replace(/\(\.\//gm, "(https://en.wikipedia.org/wiki/")
    .trim();

  const container = new ContainerBuilder().setAccentColor(WIKI_ACCENT_COLOR);
  const headerTitle = `## ${formatMarkdownLink(title, articleUrl, 200)}`;
  const sourceLine = isHttpUrl(articleUrl)
    ? `-# Source: [Wikipedia](${articleUrl})`
    : "-# Source: Wikipedia";

  let usedChars = headerTitle.length;

  if (isHttpUrl(imageUrl)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(headerTitle),
        new TextDisplayBuilder().setContent(sourceLine)
      )
      .setThumbnailAccessory(
        new ThumbnailBuilder().setURL(imageUrl).setDescription(truncateText(title, 1024))
      );
    usedChars += sourceLine.length;
    container.addSectionComponents(headerSection);
  } else if (isHttpUrl(articleUrl)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(headerTitle),
        new TextDisplayBuilder().setContent(sourceLine)
      )
      .setButtonAccessory(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel("Read on Wikipedia")
          .setURL(articleUrl)
      );
    usedChars += sourceLine.length;
    container.addSectionComponents(headerSection);
  } else {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(headerTitle),
      new TextDisplayBuilder().setContent(sourceLine)
    );
    usedChars += sourceLine.length;
  }

  const remainingChars = Math.max(0, MAX_V2_TEXT_CHARS - usedChars);
  if (rawDescription.length > 0 && remainingChars > 0) {
    const fittedDescription = truncateText(rawDescription, remainingChars);
    if (rawDescription.length > LONG_DESCRIPTION_THRESHOLD) {
      const collapsible = new CollapsibleBuilder().addItems(
        new CollapsibleItemBuilder()
          .setLabel(truncateText("Article Summary", MAX_COLLAPSIBLE_LABEL))
          .setDescription(
            truncateText("Expand full Wikipedia introduction", MAX_COLLAPSIBLE_DESCRIPTION)
          )
          .setExpanded(false)
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedDescription))
      );
      if (countV2Components([container]) + 3 <= MAX_V2_COMPONENTS) {
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addCollapsibleComponents(collapsible);
      }
    } else if (countV2Components([container]) + 2 <= MAX_V2_COMPONENTS) {
      container
        .addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
        )
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedDescription));
    }
  }

  return [container];
}

function buildWikiDisambiguationComponents(search, doc) {
  const safeSearch = truncateText(String(search ?? "").trim(), 200) || "Wikipedia";
  const articleUrl = doc?.url?.();
  const rawLinks = Array.isArray(doc?.links?.()) ? doc.links() : [];
  const sampled = SampleSize(rawLinks, 10)
    .map((item) => String(item?.page?.() ?? "").trim())
    .filter(Boolean)
    .map((page) => `• ${page}`);

  const container = new ContainerBuilder().setAccentColor(WIKI_ACCENT_COLOR);
  const headerTitle = `## ${formatMarkdownLink(safeSearch, articleUrl, 200)} (Disambiguation)`;
  const intro =
    'This is a disambiguation page. Try being more specific, such as adding `"(film)"` or `"(album)"`.';

  let usedChars = headerTitle.length + intro.length;

  if (isHttpUrl(articleUrl)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(headerTitle),
        new TextDisplayBuilder().setContent(intro)
      )
      .setButtonAccessory(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel("Wikipedia")
          .setURL(articleUrl)
      );
    container.addSectionComponents(headerSection);
  } else {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(headerTitle),
      new TextDisplayBuilder().setContent(intro)
    );
  }

  if (sampled.length > 0) {
    const prefix = "**Articles associated with your search:**\n";
    const budget = Math.max(0, MAX_V2_TEXT_CHARS - usedChars - prefix.length);
    const listText = truncateLines(sampled, budget);
    if (listText.length > 0) {
      container
        .addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
        )
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${prefix}${listText}`));
      usedChars += prefix.length + listText.length;
    }
  }

  return [container];
}

function buildWikiNotFoundComponents(search) {
  const safeSearch = truncateText(String(search ?? "").trim(), 200);
  const container = new ContainerBuilder()
    .setAccentColor(WIKI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Wikipedia page not found"),
      new TextDisplayBuilder().setContent(
        `Unable to find a Wikipedia page with the title of '${safeSearch || "your query"}'.`
      )
    );
  return [container];
}

function buildWikiErrorComponents() {
  const container = new ContainerBuilder()
    .setAccentColor(ERROR_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Wikipedia lookup failed"),
      new TextDisplayBuilder().setContent(
        "Unable to reach Wikipedia right now. Please try again in a moment."
      )
    );
  return [container];
}

class Wiki extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "wiki",
      description: "Look up a wikipedia article",
      usage: "/wiki page:Discord",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .addStringOption((option) =>
        option
          .setName("page")
          .setDescription("The wiki page to find")
          .setAutocomplete(true)
          .setRequired(true)
      );
    this.fetchWiki = (search) => wtf.fetch(search);
  }

  async execute(interaction) {
    try {
      const search = interaction.options.getString("page");
      if (interaction.isAutocomplete()) {
        if (!search) {
          await interaction.respond([]);
          return;
        }
        const query = new URLSearchParams();
        query.set("action", "opensearch");
        query.set("format", "json");
        query.set("limit", "10");
        query.set("search", search);
        try {
          const res = await fetch(`https://en.wikipedia.org/w/api.php?${query.toString()}`);
          if (!res.ok) {
            throw new Error(`Wikipedia OpenSearch failed (${res.status})`);
          }
          const searchResults = await res.json();
          const matches = Array.isArray(searchResults?.[1]) ? searchResults[1] : [];
          await interaction.respond(
            matches.slice(0, 25).map((result) => ({
              name: truncateText(result, 100),
              value: truncateText(result, 100),
            }))
          );
        } catch (e) {
          this.client.logger.log(e, "error");
          if (!interaction.responded) {
            await interaction.respond([]).catch(() => {});
          }
        }
        return;
      }

      const doc = await this.fetchWiki(search);
      if (!doc) {
        await interaction.reply({
          components: buildWikiNotFoundComponents(search),
          flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        });
      } else if (doc.isDisambiguation()) {
        await interaction.reply({
          components: buildWikiDisambiguationComponents(search, doc),
          flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        });
      } else {
        await interaction.reply({
          components: buildWikiArticleComponents(doc),
          flags: MessageFlags.IsComponentsV2,
        });
      }
    } catch (e) {
      this.client.logger.log(e, "error");
      if (!interaction.isAutocomplete?.()) {
        const components = buildWikiErrorComponents();
        if (interaction.deferred || interaction.replied) {
          await interaction
            .editReply({
              components,
              flags: MessageFlags.IsComponentsV2,
            })
            .catch(() => {});
        } else {
          await interaction
            .reply({
              components,
              flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
            })
            .catch(() => {});
        }
      }
    }
  }
}

export default Wiki;
export {
  WIKI_ACCENT_COLOR,
  LONG_DESCRIPTION_THRESHOLD,
  buildWikiArticleComponents,
  buildWikiDisambiguationComponents,
  buildWikiNotFoundComponents,
  buildWikiErrorComponents,
};
