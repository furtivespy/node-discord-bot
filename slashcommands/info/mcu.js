import {
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  buildV2Payload,
  countV2Components,
  formatMarkdownLink,
  isHttpUrl,
  sendV2ErrorReply,
  truncateText,
} from "../../modules/DiscordV2.js";

const MCU_ACCENT_COLOR = 6682360;
const ERROR_ACCENT_COLOR = 0xed4245;
const MCU_SOURCE_URL = "https://www.whenisthenextmcufilm.com/";

function buildMcuComponents(data) {
  const title = String(data?.title ?? "").trim() || "Next MCU Release";
  const overview = String(data?.overview ?? "").trim();
  const daysUntil = Number(data?.days_until);

  const container = new ContainerBuilder().setAccentColor(MCU_ACCENT_COLOR);

  const headerTitle = `## ${formatMarkdownLink(title, MCU_SOURCE_URL, 200, "Next MCU Release")}`;
  const headerMeta = Number.isFinite(daysUntil)
    ? `**${daysUntil}** ${daysUntil === 1 ? "day" : "days"} until next MCU fix`
    : "";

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

  const footerLine = `-# Source: ${formatMarkdownLink("When is the next MCU film?", MCU_SOURCE_URL, 60, "When is the next MCU film?")}`;

  const remainingForOverview = Math.max(0, MAX_V2_TEXT_CHARS - usedChars - footerLine.length);
  if (
    overview.length > 0 &&
    remainingForOverview > 0 &&
    countV2Components([container]) + 3 <= MAX_V2_COMPONENTS
  ) {
    const fittedOverview = truncateText(overview, remainingForOverview);
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedOverview));
    usedChars += fittedOverview.length;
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

      await interaction.editReply(buildV2Payload(buildMcuComponents(data)));
    } catch (e) {
      this.client.logger.log(e, "error");
      await sendV2ErrorReply(interaction, buildMcuErrorComponents());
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
