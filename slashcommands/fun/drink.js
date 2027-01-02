import { SlashCommandBuilder } from "@discordjs/builders";
import {
  ActionRowBuilder,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  MAX_V2_TEXT_CHARS,
  allocateTextBudgets,
  isHttpUrl,
  truncateText,
} from "../../modules/DiscordV2.js";

const COLLECTOR_MS = 60_000;
const UNKNOWN_MESSAGE = 10008;
const DRINK_ACCENT_COLOR = 13928716;
const MAX_SELECT_OPTIONS = 25;
const MAX_SELECT_OPTION_LABEL = 100;
const MAX_TITLE_CHARS = 256;
const MAX_SEARCH_DISPLAY_CHARS = 200;

export function isCollectorEnd(error) {
  return error?.code === "InteractionCollectorError";
}

export function isUnknownMessage(error) {
  return error?.code === UNKNOWN_MESSAGE;
}

export function formatIngredients(drink) {
  const lines = [];
  for (let i = 1; i <= 15; i++) {
    const measure = String(drink?.[`strMeasure${i}`] ?? "").trim();
    const ingredient = String(drink?.[`strIngredient${i}`] ?? "").trim();
    if (!measure && !ingredient) continue;
    lines.push(`- ${[measure, ingredient].filter(Boolean).join(" ")}`);
  }
  return lines;
}

export function buildPickerPayload(searchTerm, drinks) {
  const shown = drinks.slice(0, MAX_SELECT_OPTIONS);
  const options = shown.map((drink, index) => ({
    label: truncateText(
      String(drink?.strDrink ?? "").trim() || `Cocktail #${index + 1}`,
      MAX_SELECT_OPTION_LABEL
    ),
    value: String(index),
  }));

  const searchLabel = truncateText(String(searchTerm ?? "").trim(), MAX_SEARCH_DISPLAY_CHARS);
  const headerLines = [
    `### Multiple results for ${searchLabel}`,
    "Select a cocktail from the menu below.",
  ];
  if (drinks.length > MAX_SELECT_OPTIONS) {
    headerLines.push(`*Showing the first ${MAX_SELECT_OPTIONS} of ${drinks.length} results.*`);
  }

  const selectRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId("select")
      .setPlaceholder("Select a cocktail")
      .addOptions(options)
  );

  const container = new ContainerBuilder()
    .setAccentColor(DRINK_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join("\n")))
    .addActionRowComponents(selectRow);

  return {
    components: [container],
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

export function buildSelectedPayload(drinkName) {
  const safeName = truncateText(
    String(drinkName ?? "").trim() || "Cocktail",
    MAX_TITLE_CHARS
  );
  const container = new ContainerBuilder()
    .setAccentColor(DRINK_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`Selected **${safeName}**.`));

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

export function buildTimeoutPayload() {
  const container = new ContainerBuilder()
    .setAccentColor(DRINK_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "Timed out waiting for a cocktail selection. Run `/drink` again to search."
      )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

export function buildNotFoundPayload(searchTerm) {
  const searchLabel = truncateText(String(searchTerm ?? "").trim(), MAX_SEARCH_DISPLAY_CHARS);
  const container = new ContainerBuilder()
    .setAccentColor(DRINK_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`I couldn't find anything for ${searchLabel}.`)
    );

  return {
    components: [container],
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

export function buildRecipePayload(drink) {
  const title = truncateText(
    String(drink?.strDrink ?? "").trim() || "Cocktail",
    MAX_TITLE_CHARS
  );
  const headerText = `## ${title}`;

  const ingredientLines = formatIngredients(drink);
  const ingredientsBody =
    ingredientLines.length > 0 ? ingredientLines.join("\n") : "No ingredients listed.";
  const instructionsBody =
    String(drink?.strInstructions ?? "").trim() || "No instructions provided.";

  const ingredientsHeading = "### Ingredients\n";
  const instructionsHeading = "### Instructions\n";
  const fixedChars =
    headerText.length + ingredientsHeading.length + instructionsHeading.length;
  const remainingBudget = Math.max(0, MAX_V2_TEXT_CHARS - fixedChars);

  const allocated = allocateTextBudgets(
    [
      { id: "ingredients", text: ingredientsBody, lineBoundary: true },
      { id: "instructions", text: instructionsBody, lineBoundary: false },
    ],
    remainingBudget
  );
  const byId = new Map(allocated.map((section) => [section.id, section.text]));

  const container = new ContainerBuilder()
    .setAccentColor(DRINK_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  if (isHttpUrl(drink?.strDrinkThumb)) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(drink.strDrinkThumb).setDescription(title)
      )
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const ingredientsText = byId.get("ingredients");
  if (ingredientsText) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`${ingredientsHeading}${ingredientsText}`)
    );
  }

  const instructionsText = byId.get("instructions");
  if (instructionsText) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`${instructionsHeading}${instructionsText}`)
    );
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

export async function dismissTimedOutReply(interaction) {
  try {
    await interaction.editReply(buildTimeoutPayload());
  } catch (error) {
    if (!isUnknownMessage(error)) throw error;
  }
}

class Drink extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "drink",
      description: "Search for a cocktail recipe",
      usage: "Find a cocktail",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .addStringOption((option) =>
        option
          .setName("search")
          .setDescription("The drink search term")
          .setRequired(true)
      );
  }

  async execute(interaction) {
    try {
      const search = interaction.options.getString("search") ?? "";
      const query = new URLSearchParams();
      query.set("s", search);
      const res = await fetch(
        `https://www.thecocktaildb.com/api/json/v1/1/search.php?${query.toString()}`
      );
      if (res.ok === false) {
        throw new Error(`TheCocktailDB returned HTTP ${res.status}`);
      }
      const json = await res.json();
      const drinks = Array.isArray(json?.drinks) ? json.drinks : [];

      if (drinks.length > 0) {
        let theDrink = drinks[0];
        let rply = null;

        if (drinks.length > 1) {
          rply = await interaction.reply(buildPickerPayload(search, drinks));
          const filter = (int) => int.customId === "select";
          let newInteraction;
          try {
            newInteraction = await rply.awaitMessageComponent({
              filter,
              time: COLLECTOR_MS,
            });
          } catch (err) {
            if (isCollectorEnd(err)) {
              await dismissTimedOutReply(interaction);
              return;
            }
            throw err;
          }

          const val = Number.parseInt(newInteraction.values?.[0], 10);
          if (!Number.isInteger(val) || val < 0 || val >= drinks.length) {
            return;
          }
          theDrink = drinks[val];
          await newInteraction.update(buildSelectedPayload(theDrink.strDrink));
        }

        const recipePayload = buildRecipePayload(theDrink);
        if (rply) {
          await interaction.followUp(recipePayload);
        } else {
          await interaction.reply(recipePayload);
        }
      } else {
        await interaction.reply(buildNotFoundPayload(search));
      }
    } catch (e) {
      this.client.logger.log(e, "error");
    }
  }
}

export default Drink;
