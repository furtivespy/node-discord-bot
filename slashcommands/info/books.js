import { MessageFlags, SlashCommandBuilder } from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  GetBookComponents,
  buildBookErrorComponents,
} from "../../modules/openLibrary.js";

class Books extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "book",
      description: "Look up a book on Open Library",
      usage: "Use this command to find a book",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .addStringOption((option) =>
        option
          .setName("book")
          .setDescription("Book info to search for")
          .setRequired(true)
      );
  }

  async execute(interaction) {
    const search = interaction.options.getString("book");
    try {
      await interaction.deferReply();

      const { components } = await GetBookComponents(search);

      await interaction.editReply({
        components,
        flags: MessageFlags.IsComponentsV2,
      });
    } catch (e) {
      this.client.logger.log(e, "error");
      const components = buildBookErrorComponents();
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

export default Books;
