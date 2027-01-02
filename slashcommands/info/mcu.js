import {
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  isHttpUrl,
  truncateText,
} from "../../modules/DiscordV2.js";

const MCU_ACCENT_COLOR = 6682360;
const ERROR_ACCENT_COLOR = 0xed4245;
const LONG_OVERVIEW_THRESHOLD = 400;
const MCU_SOURCE_URL = "https://www.whenisthenextmcufilm.com/";

function sanitizeLinkLabel(text, maxLength = 200) {
  const cleaned = String(text ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
  return truncateText(cleaned, maxLength);
}

function buildMcuComponents(data) {
  const title = String(data?.title ?? "Next MCU Release").trim();
  const overview = String(data?.overview ?? "").trim();
  const daysUntil = Number(data?.days_until);

  const container = new ContainerBuilder().setAccentColor(MCU_ACCENT_COLOR);

  const headerTitle = `## [${sanitizeLinkLabel(title, 200)}](${MCU_SOURCE_URL})`;
  const metaParts = [];
  if (Number.isFinite(daysUntil)) {
    metaParts.push(
      `**${daysUntil}** ${daysUntil === 1 ? "day" : "days"} until next MCU fix`
    );
  }
  if (data?.release_date) {
    metaParts.push(`Release: ${String(data.release_date).trim()}`);
  }
  if (data?.type) {
    metaParts.push(String(data.type).trim());
  }
  const headerMeta = truncateText(metaParts.join(" • "), 250);

  const headerSection = new SectionBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerTitle))
    .setButtonAccessory(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel("MCU Countdown")
        .setURL(MCU_SOURCE_URL)
    );
  if (headerMeta.length > 0) {
    headerSection.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerMeta));
  }
  container.addSectionComponents(headerSection);

  let usedChars = headerTitle.length + headerMeta.length;

  if (isHttpUrl(data?.poster_url)) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(data.poster_url)
          .setDescription(truncateText(title, 1024))
      )
    );
  }

  const footerParts = [`Source: [When is the next MCU film?](${MCU_SOURCE_URL})`];
  if (data?.following_production?.title) {
    const nextTitle = String(data.following_production.title).trim();
    const nextDays = Number(data.following_production.days_until);
    const nextLabel = Number.isFinite(nextDays)
      ? `Up next: ${nextTitle} (${nextDays} days)`
      : `Up next: ${nextTitle}`;
    footerParts.push(nextLabel);
  }
  const footerLine = `-# ${truncateText(footerParts.join(" • "), 300)}`;

  const remainingForOverview = Math.max(0, MAX_V2_TEXT_CHARS - usedChars - footerLine.length);
  if (overview.length > 0 && remainingForOverview > 0) {
    const fittedOverview = truncateText(overview, remainingForOverview);
    if (overview.length > LONG_OVERVIEW_THRESHOLD) {
      const collapsible = new CollapsibleBuilder().addItems(
        new CollapsibleItemBuilder()
          .setLabel(truncateText("Overview", MAX_COLLAPSIBLE_LABEL))
          .setDescription(truncateText("Read full synopsis", MAX_COLLAPSIBLE_DESCRIPTION))
          .setExpanded(false)
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedOverview))
      );
      if (countV2Components([container]) + 4 <= MAX_V2_COMPONENTS) {
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addCollapsibleComponents(collapsible);
        usedChars += fittedOverview.length;
      }
    } else if (countV2Components([container]) + 3 <= MAX_V2_COMPONENTS) {
      container
        .addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
        )
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedOverview));
      usedChars += fittedOverview.length;
    }
  }

  if (
    usedChars + footerLine.length <= MAX_V2_TEXT_CHARS &&
    countV2Components([container]) + 1 <= MAX_V2_COMPONENTS
  ) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerLine));
  }

  return [container];
}

function buildMcuErrorComponents() {
  const container = new ContainerBuilder()
    .setAccentColor(ERROR_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## MCU lookup failed"),
      new TextDisplayBuilder().setContent(
        "Unable to fetch the next MCU release right now. Please try again later."
      )
    );
  return [container];
}

class MCU extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "mcu",
      description: "When can I get my next MCU fix?",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description);
  }

  async execute(interaction) {
    try {
      await interaction.deferReply();

      const res = await fetch("https://www.whenisthenextmcufilm.com/api");
      if (!res.ok) {
        throw new Error(`MCU API request failed (${res.status})`);
      }
      const data = await res.json();
      if (!data?.title) {
        throw new Error("MCU API returned no release title");
      }

      await interaction.editReply({
        components: buildMcuComponents(data),
        flags: MessageFlags.IsComponentsV2,
      });
    } catch (e) {
      this.client.logger.log(e, "error");
      const components = buildMcuErrorComponents();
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

export default MCU;
export {
  MCU_ACCENT_COLOR,
  MCU_SOURCE_URL,
  buildMcuComponents,
  buildMcuErrorComponents,
};
