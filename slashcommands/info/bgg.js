import { MessageFlags, SlashCommandBuilder } from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import BoardGameGeek from "../../modules/boardgamegeek.js";

class BGG extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "bgg",
      description: "Look up a game on Board Game Geek",
      usage: "Use this command to find a game",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .addStringOption((option) =>
        option
          .setName("game")
          .setDescription("The game to find")
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addStringOption((option) =>
        option
          .setName("details")
          .setDescription("Amount of details to show")
          .addChoices(
            { name: "All Details (default)", value: BoardGameGeek.DetailsEnum.ALL },
            { name: "Only Description", value: BoardGameGeek.DetailsEnum.BASIC },
            { name: "Only Awards", value: BoardGameGeek.DetailsEnum.AWARDS },
            { name: "All Details (Ephemeral)", value: BoardGameGeek.DetailsEnum.ALLEPHEMERAL }
          )
      );
  }

  async execute(interaction) {
    try {
      const search = interaction.options.getString("game");
      if (interaction.isAutocomplete()) {
        if (!search) {
          await interaction.respond([]);
          return;
        }
        await interaction.respond(
          await BoardGameGeek.Search(search, this.client.config.BGGToken)
        );
      } else {
        const gameId = search?.trim();
        if (!gameId || !/^\d+$/.test(gameId)) {
          await interaction.reply({
            content: "Please choose from the available options",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const details =
          interaction.options.getString("details") || BoardGameGeek.DetailsEnum.ALL;
        const ephemeral = BoardGameGeek.isEphemeral(details);
        await interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : {});

        const bgg = await BoardGameGeek.CreateAndLoad(gameId, this.client, interaction);
        await bgg.LoadComponentsV2(details);

        const replyFlags = ephemeral
          ? MessageFlags.Ephemeral | MessageFlags.IsComponentsV2
          : MessageFlags.IsComponentsV2;

        await interaction.editReply({
          components: bgg.components,
          files: bgg.attachments,
          flags: replyFlags,
          allowedMentions: { parse: [] },
        });
      }
    } catch (e) {
      this.client.logger.log(e, "error");
      try {
        if (interaction.deferred && !interaction.replied) {
          await interaction.editReply({
            content:
              "Something went wrong looking up that game on BoardGameGeek. Please try again.",
            allowedMentions: { parse: [] },
          });
        }
      } catch {
        // Interaction token may already be expired or acknowledged.
      }
    }
  }
}

export default BGG;
