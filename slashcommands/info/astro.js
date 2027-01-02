import {
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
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
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  buildV2Payload,
  countV2Components,
  formatMarkdownLink,
  isHttpUrl,
  sendV2ErrorReply,
  truncateText,
} from "../../modules/DiscordV2.js";

const ASTRO_ACCENT_COLOR = 0x0b3d91;
const ERROR_ACCENT_COLOR = 0xed4245;
const LONG_DESCRIPTION_THRESHOLD = 400;
const APOD_HOME_URL = "https://apod.nasa.gov/apod/astropix.html";

function buildApodPageUrl(dateStr) {
  const match = /^\d{4}-\d{2}-\d{2}$/.exec(String(dateStr ?? "").trim());
  if (!match) return APOD_HOME_URL;
  const compact = match[0].slice(2).replace(/-/g, "");
  return `https://apod.nasa.gov/apod/ap${compact}.html`;
}

function scrubSecret(input, secret) {
  let text = input instanceof Error ? input.message : String(input ?? "");
  if (!secret) return text;
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    text = text.split(encoded).join("[REDACTED]");
  }
  return text.split(secret).join("[REDACTED]");
}

function buildAstroComponents(data) {
  const title = String(data?.title ?? "").trim() || "Astronomy Picture of the Day";
  const apodPageUrl = buildApodPageUrl(data?.date);
  const explanation = String(data?.explanation ?? "").trim();

  const container = new ContainerBuilder().setAccentColor(ASTRO_ACCENT_COLOR);

  const headerTitle = `## ${formatMarkdownLink(title, apodPageUrl, 200, "Astronomy Picture of the Day")}`;
  const metaParts = ["NASA Astronomy Picture of the Day"];
  if (data?.date) metaParts.push(String(data.date).trim());
  if (data?.copyright) {
    metaParts.push(`© ${String(data.copyright).replace(/[\r\n]+/g, " ").trim()}`);
  }
  const headerMeta = `-# ${truncateText(metaParts.join(" • "), 250)}`;

  const headerSection = new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(headerTitle),
      new TextDisplayBuilder().setContent(headerMeta)
    )
    .setButtonAccessory(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel("NASA APOD")
        .setURL(apodPageUrl)
    );
  container.addSectionComponents(headerSection);

  let usedChars = headerTitle.length + headerMeta.length;

  const isVideo = data?.media_type === "video";
  const galleryUrl = isVideo ? data?.thumbnail_url : data?.url;
  if (isHttpUrl(galleryUrl)) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(galleryUrl)
          .setDescription(truncateText(title, 1024))
      )
    );
  }

  const footerParts = [`Source: ${formatMarkdownLink("NASA APOD", apodPageUrl, 40, "NASA APOD")}`];
  if (isVideo && isHttpUrl(data?.url)) {
    footerParts.push(formatMarkdownLink("Watch Video", data.url, 40, "Watch Video"));
  } else if (isHttpUrl(data?.hdurl) && data.hdurl !== data?.url) {
    footerParts.push(formatMarkdownLink("HD Image", data.hdurl, 40, "HD Image"));
  }
  const footerLine = `-# ${footerParts.join(" • ")}`;

  if (explanation.length > 0) {
    if (explanation.length > LONG_DESCRIPTION_THRESHOLD) {
      const label = truncateText("Explanation", MAX_COLLAPSIBLE_LABEL);
      const itemDesc = truncateText(
        "Read NASA's full astronomy explanation",
        MAX_COLLAPSIBLE_DESCRIPTION
      );
      const remainingForExplanation = Math.max(
        0,
        MAX_V2_TEXT_CHARS - usedChars - footerLine.length - label.length - itemDesc.length
      );
      if (
        remainingForExplanation > 0 &&
        countV2Components([container]) + 4 <= MAX_V2_COMPONENTS
      ) {
        const fittedExplanation = truncateText(explanation, remainingForExplanation);
        const collapsible = new CollapsibleBuilder().addItems(
          new CollapsibleItemBuilder()
            .setLabel(label)
            .setDescription(itemDesc)
            .setExpanded(false)
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedExplanation))
        );
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addCollapsibleComponents(collapsible);
        usedChars += fittedExplanation.length + label.length + itemDesc.length;
      }
    } else {
      const remainingForExplanation = Math.max(
        0,
        MAX_V2_TEXT_CHARS - usedChars - footerLine.length
      );
      if (
        remainingForExplanation > 0 &&
        countV2Components([container]) + 3 <= MAX_V2_COMPONENTS
      ) {
        const fittedExplanation = truncateText(explanation, remainingForExplanation);
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(fittedExplanation));
        usedChars += fittedExplanation.length;
      }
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

function buildAstroErrorComponents(reason) {
  const message =
    truncateText(String(reason ?? "").trim(), 500) ||
    "Unable to fetch NASA's Astronomy Picture of the Day right now. Please try again later.";
  const container = new ContainerBuilder()
    .setAccentColor(ERROR_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Astronomy Picture unavailable"),
      new TextDisplayBuilder().setContent(message)
    );
  return [container];
}

class Astro extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "astro",
      description: "NASA Astronomy Picture of the Day",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .addStringOption((option) =>
        option
          .setName("date")
          .setDescription("The date of the picture")
          .setRequired(false)
      );
  }

  async execute(interaction) {
    const apiKey = this.client.config?.NASA_API_KEY;
    try {
      const date = interaction.options.getString("date");
      let url = `https://api.nasa.gov/planetary/apod?api_key=${encodeURIComponent(apiKey ?? "")}&thumbs=true`;
      if (date) {
        const parsed = Date.parse(date);
        if (!Number.isNaN(parsed)) {
          const jsDate = new Date(parsed);
          url += `&date=${jsDate.toISOString().split("T")[0]}`;
        }
      }
      await interaction.deferReply();

      const res = await fetch(url);
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok || !data || data.error || !data.title) {
        const apiMessage = scrubSecret(data?.msg || data?.error?.message || "", apiKey);
        await interaction.editReply(
          buildV2Payload(
            buildAstroErrorComponents(
              apiMessage || "No Astronomy Picture of the Day was found for that date."
            )
          )
        );
        return;
      }

      await interaction.editReply(buildV2Payload(buildAstroComponents(data)));
    } catch (e) {
      this.client.logger.log(scrubSecret(e, apiKey), "error");
      await sendV2ErrorReply(interaction, buildAstroErrorComponents());
    }
  }
}

export default Astro;
export {
  ASTRO_ACCENT_COLOR,
  LONG_DESCRIPTION_THRESHOLD,
  buildApodPageUrl,
  buildAstroComponents,
  buildAstroErrorComponents,
};
