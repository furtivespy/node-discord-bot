import { SlashCommandBuilder } from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import { buildV2Payload, sendV2ErrorReply } from "../../modules/DiscordV2.js";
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

      await interaction.editReply(buildV2Payload(components));
    } catch (e) {
      this.client.logger.log(e, "error");
      await sendV2ErrorReply(interaction, buildBookErrorComponents());
    }
  }
}

export default Books;
