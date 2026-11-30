import SlashCommand from "../../base/SlashCommand.js";
import { SlashCommandBuilder } from "@discordjs/builders";
import { MessageFlags, PermissionsBitField } from "discord.js";
import {
  collectBenderStatus,
  formatBenderStatusEmbed,
  isBenderOwner,
} from "../../modules/benderStatus.js";

class Bender extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "bender",
      description: "Bot owner: Bender runtime status, SDK versions, and Gemini health",
      usage: "/bender status [ping:True]",
      category: "admin",
      enabled: true,
      hidden: true,
      permLevel: "Bot Owner",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .addSubcommand((subcommand) =>
        subcommand
          .setName("status")
          .setDescription(
            "Bot owner: show configured Gemini models, SDK versions, uptime, and health"
          )
          .addBooleanOption((option) =>
            option
              .setName("ping")
              .setDescription("Run a quick live Gemini ping with timeout (default: true)")
              .setRequired(false)
          )
      );
  }

  async execute(interaction) {
    try {
      if (!isBenderOwner(this.client, interaction.user?.id)) {
        await interaction.reply({
          content: "Not allowed. This command is only for the bot owner.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const subcommand = interaction.options.getSubcommand(false) ?? "status";
      if (subcommand !== "status") {
        await interaction.reply({
          content: "Unknown subcommand.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const pingOption = interaction.options.getBoolean("ping");
      const ping = pingOption === null ? true : Boolean(pingOption);
      const snapshot = await collectBenderStatus(this.client, { ping });
      const embed = formatBenderStatusEmbed(snapshot);

      await interaction.editReply({ embeds: [embed] });
    } catch (e) {
      this.client.logger.log(e, "error");
      const payload = {
        content: "Something went wrong reading Bender status.",
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.deferred) {
        await interaction.editReply({ content: payload.content }).catch(() => {});
      } else if (interaction.replied) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  }
}

export default Bender;
