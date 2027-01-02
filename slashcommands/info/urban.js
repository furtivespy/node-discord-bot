import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  MAX_V2_TEXT_CHARS,
  allocateTextBudgets,
  isHttpUrl,
  truncateText,
} from "../../modules/DiscordV2.js";
import urban from "../../modules/UrbanDictionary.js";

const URBAN_ACCENT_COLOR = 13749966;
const ERROR_ACCENT_COLOR = 0xed4245;
const DEFAULT_PAGINATION_TIMEOUT_MS = 60_000;

function sanitizeLinkLabel(text, maxLength = 200) {
  const cleaned = String(text ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
  return truncateText(cleaned, maxLength);
}

function buildUrbanComponents(results, currentPage, { disabled = false } = {}) {
  const safeIndex = Math.max(0, Math.min(currentPage, results.length - 1));
  const result = results[safeIndex] ?? {};
  const word = String(result.word ?? "Urban Dictionary").trim() || "Urban Dictionary";
  const permalink = result.permalink;

  const container = new ContainerBuilder().setAccentColor(URBAN_ACCENT_COLOR);

  const headerTitle = isHttpUrl(permalink)
    ? `## [${sanitizeLinkLabel(word, 200)}](${permalink})`
    : `## ${truncateText(word, 200)}`;

  if (isHttpUrl(permalink)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerTitle))
      .setButtonAccessory(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel("Urban Dictionary")
          .setURL(permalink)
      );
    container.addSectionComponents(headerSection);
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerTitle));
  }

  const thumbsUp = Number.isFinite(Number(result.thumbs_up)) ? Number(result.thumbs_up) : 0;
  const thumbsDown = Number.isFinite(Number(result.thumbs_down)) ? Number(result.thumbs_down) : 0;
  const footerParts = [
    `👍 ${thumbsUp}  👎 ${thumbsDown}`,
    `Definition ${safeIndex + 1} of ${results.length}`,
  ];
  if (result.author) {
    footerParts.push(`by ${truncateText(String(result.author).trim(), 60)}`);
  }
  if (disabled && results.length > 1) {
    footerParts.push("Pagination expired");
  }
  const footerLine = `-# ${footerParts.join(" • ")}`;

  const bodyBudget = Math.max(0, MAX_V2_TEXT_CHARS - headerTitle.length - footerLine.length);
  const definitionText = String(result.definition ?? "").trim() || "(No definition provided)";
  const exampleText = String(result.example ?? "").trim();

  const bodySections = [{ id: "definition", text: definitionText }];
  if (exampleText.length > 0) {
    bodySections.push({ id: "example", text: `**Example**\n${exampleText}` });
  }

  const allocated = allocateTextBudgets(bodySections, bodyBudget);
  if (allocated.length > 0) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    for (const section of allocated) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(section.text));
    }
  }

  container
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(footerLine));

  const controlsDisabled = Boolean(disabled) || results.length <= 1;
  const actions = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("prev")
      .setLabel("Previous")
      .setEmoji("⬅️")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(controlsDisabled),
    new ButtonBuilder()
      .setCustomId("next")
      .setLabel("Next")
      .setEmoji("➡️")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(controlsDisabled)
  );
  container.addActionRowComponents(actions);

  return [container];
}

function buildUrbanNotFoundComponents(search) {
  const safeSearch = truncateText(String(search ?? "").trim(), 200);
  const message = safeSearch
    ? `Unable to find a definition for '${safeSearch}'.`
    : "Unable to find any Urban Dictionary definitions right now.";
  const container = new ContainerBuilder()
    .setAccentColor(URBAN_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Definition not found"),
      new TextDisplayBuilder().setContent(message)
    );
  return [container];
}

function buildUrbanErrorComponents() {
  const container = new ContainerBuilder()
    .setAccentColor(ERROR_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Urban Dictionary lookup failed"),
      new TextDisplayBuilder().setContent(
        "Unable to reach Urban Dictionary right now. Please try again later."
      )
    );
  return [container];
}

function isCollectorTimeoutError(error) {
  const code = error?.code ?? "";
  const message = String(error?.message ?? "");
  return code === "InteractionCollectorError" || /time/i.test(message);
}

class Urban extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "urban",
      description: "Look up an Urban Dictionary definition",
      usage: "Use this command to find a urban dictionary definition",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .addStringOption((option) =>
        option
          .setName("search")
          .setDescription("The term to search for - leave blank for a random definition")
      );
    this.paginationTimeoutMs = DEFAULT_PAGINATION_TIMEOUT_MS;
  }

  async execute(interaction) {
    try {
      await interaction.deferReply();
      const search = interaction.options.getString("search")?.trim() ?? "";
      const rawResults =
        search.length >= 1 ? await urban.search(search) : await urban.randomSearch();
      const results = Array.isArray(rawResults)
        ? rawResults
        : rawResults
          ? [rawResults]
          : [];

      if (results.length === 0) {
        await interaction.editReply({
          components: buildUrbanNotFoundComponents(search),
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      let currentPage = 0;
      const filter = (x) =>
        x.user.id === interaction.user.id && (x.customId === "prev" || x.customId === "next");

      let reply = await interaction.editReply({
        components: buildUrbanComponents(results, currentPage),
        flags: MessageFlags.IsComponentsV2,
      });

      if (results.length <= 1 || typeof reply?.awaitMessageComponent !== "function") {
        return;
      }

      const waitForNextClick = async (targetReply) => {
        try {
          return await targetReply.awaitMessageComponent({
            filter,
            time: this.paginationTimeoutMs,
          });
        } catch (err) {
          if (!isCollectorTimeoutError(err)) {
            this.client.logger.log(err, "warn");
          }
          return null;
        }
      };

      let buttonInteraction = await waitForNextClick(reply);
      while (buttonInteraction) {
        await buttonInteraction.deferUpdate();
        if (buttonInteraction.customId === "next") {
          currentPage = (currentPage + 1) % results.length;
        } else {
          currentPage = (currentPage - 1 + results.length) % results.length;
        }
        reply = await interaction.editReply({
          components: buildUrbanComponents(results, currentPage),
          flags: MessageFlags.IsComponentsV2,
        });
        buttonInteraction = await waitForNextClick(reply);
      }

      await interaction
        .editReply({
          components: buildUrbanComponents(results, currentPage, { disabled: true }),
          flags: MessageFlags.IsComponentsV2,
        })
        .catch(() => {});
    } catch (e) {
      this.client.logger.log(e, "error");
      const components = buildUrbanErrorComponents();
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

export default Urban;
export {
  URBAN_ACCENT_COLOR,
  DEFAULT_PAGINATION_TIMEOUT_MS,
  buildUrbanComponents,
  buildUrbanNotFoundComponents,
  buildUrbanErrorComponents,
};
