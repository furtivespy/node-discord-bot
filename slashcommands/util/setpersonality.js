import SlashCommand from "../../base/SlashCommand.js";

import { SlashCommandBuilder } from "@discordjs/builders";
import { MessageFlags, PermissionsBitField } from "discord.js";

import { PERSONALITY_NAMES } from "../../modules/guildConfigOverview.js";
import { canManagePersonality } from "./personality.js";

const personalityChoices = Object.entries(PERSONALITY_NAMES).map(([value, label]) => ({
  name: value === "bender" ? `${label} (Default)` : label,
  value,
}));

const ALIAS_TIP = "\n_Tip: `/setpersonality` is now an alias for `/personality` — use `/personality` for tone knobs and unprompted chat channels._";

class SetPersonality extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "setpersonality",
      description: "Alias for /personality (manage the bot's AI personality).",
      category: "chat",
      guildOnly: true,
      permLevel: "Administrator",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setDMPermission(false)
      .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageGuild)
      .addSubcommand((option) =>
        option
          .setName("set")
          .setDescription("Set the AI's personality for this server.")
          .addStringOption((input) =>
            input
              .setName("personality")
              .setDescription("Choose the desired personality.")
              .setRequired(true)
              .addChoices(...personalityChoices) // Spread operator for choices
          )
      )
      .addSubcommand((option) =>
        option
          .setName("view")
          .setDescription("View the current AI personality setting.")
      )
      .addSubcommand((option) =>
        option
          .setName("reset")
          .setDescription("Reset the AI personality to the default (Bender).")
      );
  }

  async execute(interaction) {
    if (!interaction.guild) {
        await interaction.reply({ content: "This command can only be used in a server.", flags: MessageFlags.Ephemeral });
        return;
    }

    if (!canManagePersonality(this.client, interaction)) {
        await interaction.reply({
          content: "AI personality settings are only for server administrators (Manage Server or Administrator).",
          flags: MessageFlags.Ephemeral,
        });
        return;
    }

    try {
      const subcommand = interaction.options.getSubcommand();
      switch (subcommand) {
        case "set":
          await this.set(interaction);
          break;
        case "view":
          await this.view(interaction);
          break;
        case "reset":
          await this.reset(interaction);
          break;
        default:
          await interaction.reply({ content: "Unknown subcommand.", flags: MessageFlags.Ephemeral });
      }
    } catch (e) {
      this.client.logger.error(`Error in /setpersonality: ${e.stack || e}`);
      await interaction.reply({ content: "An error occurred while processing your command.", flags: MessageFlags.Ephemeral }).catch(err => this.client.logger.error(`Failed to send error reply: ${err}`));
    }
  }

  async set(interaction) {
    const chosenPersonalityKey = interaction.options.getString("personality");

    if (!this.client.settings.has(interaction.guild.id)) {
      this.client.settings.set(interaction.guild.id, {});
    }
    this.client.settings.set(interaction.guild.id, chosenPersonalityKey, "ai_selected_personality");

    const chosenPersonality = personalityChoices.find(p => p.value === chosenPersonalityKey);
    await interaction.reply({
      content: `AI personality set to: **${chosenPersonality ? chosenPersonality.name : chosenPersonalityKey}**.${ALIAS_TIP}`,
    });
  }

  async view(interaction) {
    const settings = this.client.getSettings(interaction.guild); // Ensure settings are for the guild
    const currentKey = settings.ai_selected_personality || "bender"; // Default to bender if not set

    const currentPersonality = personalityChoices.find(p => p.value === currentKey);
    const personalityName = currentPersonality ? currentPersonality.name : "Unknown (defaulting to Bender)";

    await interaction.reply({
      content: `The current AI personality is: **${personalityName}**.${ALIAS_TIP}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async reset(interaction) {
    const settings = this.client.getSettings(interaction.guild);

    if (settings.ai_selected_personality) {
      this.client.settings.delete(interaction.guild.id, "ai_selected_personality");
      await interaction.reply({
        content: `AI personality has been reset to default (Bender).${ALIAS_TIP}`,
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        content: `AI personality is already using the default (Bender). No changes made.${ALIAS_TIP}`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}

export default SetPersonality;
