import SlashCommand from "../../base/SlashCommand.js";

import { SlashCommandBuilder } from "@discordjs/builders";

import { PermissionsBitField, MessageFlags } from "discord.js";

import Pull from 'lodash/pull.js';

import {
  isBotAdmin,
  collectAllGuildOverviews,
  formatOverviewText,
  formatOverviewJson,
  splitDiscordMessages,
} from "../../modules/guildConfigOverview.js";
import {
  resolvePersonalityConfig,
  updateGuildPersonalityConfig,
} from "../../modules/personalityConfig.js";

const configsThatMatter = [
  {
    name: "botPrefix",
    description: "The prefix for the bot (for older commands)",
  },
  {
    name: "randomResponsePercent",
    description:
      "Default unprompted reply chance (%) for channels listed in /personality channels (overridden by /personality tune unprompted_chance)",
  },
  {
    name: "markovLevel",
    description:
      "The level of markov chains to use - Starts at 3, max of 5. Higher numbers is better change of something good being said, but need more data (gained for just being around and reading messages)",
  },
  { name: "enableCommand", description: "Enable an older command" },
  { name: "disableCommand", description: "Disable an older command" },
  { name: "skipChannel", description: "Skip the current channel from being stored in the markov chain db" },
  { name: "unskipChannel", description: "remove the current channel from being skipped from the markov chain db" },
];

const listOfCommands = [
  {
    name: "Bringo - a bingo like game with words in everyday conversations",
    command: "bringo"
  },
  { name: "Ferengi - Responds with a rule of acquisition to money talk",
    command: "ferengi"
  },
  { name: "Frozen - reacts to 'frozen' messages with a snowman",
    command: "frozen"
  },
];

class Config extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "config",
      description: "Adjust bot settings for this server",
      category: "admin",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .addSubcommand((option) =>
        option.setName("list").setDescription("List all config options")
      )
      .addSubcommand((option) =>
        option
          .setName("botprefix")
          .setDescription("Get or set the bot prefix")
          .addStringOption((option) =>
            option
              .setName("prefix")
              .setDescription("The new prefix")
              .setRequired(false)
          )
      )
      .addSubcommand((option) =>
        option
          .setName("randomresponsepercent")
          .setDescription("Get or set the random response percent")
          .addIntegerOption((option) =>
            option
              .setName("percent")
              .setDescription("The new random response percent")
              .setRequired(false)
          )
      )

      .addSubcommand((option) =>
        option
          .setName("markovlevel")
          .setDescription("Get or set the markov level")
          .addStringOption((option) =>
            option
              .setName("level")
              .setDescription("The new markov level")
              .setRequired(false)
              .addChoices(
                { name: "3 Tokens", value: "3" },
                { name: "4 Tokens", value: "4" },
                { name: "5 Tokens", value: "5" }
              )
          )
      )
      .addSubcommand((option) =>
        option
          .setName("enablecommand")
          .setDescription("Enable an older command")
          .addStringOption((option) =>
            option
              .setName("command")
              .setDescription("The command to enable")
              .setRequired(true)
              .addChoices(
                listOfCommands.map((command) => ({
                  name: command.name,
                  value: command.command
                }))
              )
          )
      )
      .addSubcommand((option) =>
        option
          .setName("disablecommand")
          .setDescription("Disable an older command")
          .addStringOption((option) =>
            option
              .setName("command")
              .setDescription("The command to disable")
              .setRequired(true)
              .addChoices(
                listOfCommands.map((command) => ({
                  name: command.name,
                  value: command.command
                }))
              )
          )
      )
      .addSubcommand((option) =>
        option
          .setName("skipchannel")
          .setDescription("Skip the current channel from being stored in the markov chain db")
      )
      .addSubcommand((option) =>
        option
          .setName("unskipchannel")
          .setDescription("remove the current channel from being skipped from the markov chain db")
      )
      .addSubcommand((option) =>
        option
          .setName("overview")
          .setDescription("Bot owner/admin only: key config for every joined server")
          .addStringOption((option) =>
            option
              .setName("format")
              .setDescription("Reply format (always redacted)")
              .setRequired(false)
              .addChoices(
                { name: "text", value: "text" },
                { name: "json", value: "json" }
              )
          )
          .addBooleanOption((option) =>
            option
              .setName("log")
              .setDescription("Also write the redacted report to bot logs")
              .setRequired(false)
          )
      )
  }

  async execute(interaction) {
    try {
      switch (interaction.options.getSubcommand()) {
        case "list":
          await this.list(interaction);
          break;
        case "botprefix":
          await this.botPrefix(interaction);
          break;
        case "randomresponsepercent":
          await this.randomResponsePercent(interaction);
          break;
        case "markovlevel":
          await this.markovLevel(interaction);
          break;
        case "enablecommand":
          await this.enableCommand(interaction);
          break;
        case "disablecommand":
          await this.disableCommand(interaction);
          break;
        case "skipchannel":
          await this.skipChannel(interaction);
          break;
        case "unskipchannel":
          await this.unskipChannel(interaction);
          break;
        case "overview":
          await this.overview(interaction);
          break;
      }
    } catch (e) {
      this.client.logger.log(e, "error");
      const payload = {
        content: "Something went wrong with that config command.",
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.deferred) {
        await interaction.editReply(payload).catch(() => {});
      } else if (interaction.replied) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  }

  async overview(interaction) {
    if (!isBotAdmin(this.client, interaction.user.id)) {
      await interaction.reply({
        content: "This overview is only for the bot owner or configured admin IDs.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let guildListIncomplete = false;
    try {
      await this.client.guilds.fetch();
    } catch (e) {
      guildListIncomplete = true;
      this.client.logger.log(
        `config overview: guilds.fetch failed, using cache (${this.client.guilds.cache.size} guilds): ${e}`,
        "warn"
      );
    }

    const snapshots = collectAllGuildOverviews(
      this.client,
      this.client.guilds.cache.values()
    );
    const format = interaction.options.getString("format") || "text";
    const fetchWarning =
      "Warning: could not refresh the guild list from Discord; showing cached guilds only.";
    let report =
      format === "json"
        ? formatOverviewJson(snapshots)
        : formatOverviewText(snapshots);
    if (guildListIncomplete) {
      report =
        format === "json"
          ? JSON.stringify({ warning: fetchWarning, ...JSON.parse(report) }, null, 2)
          : `${fetchWarning}\n\n${report}`;
    }
    const chunks =
      format === "json"
        ? splitDiscordMessages(report).map((chunk) => `\`\`\`json\n${chunk}\n\`\`\``)
        : splitDiscordMessages(report);

    if (interaction.options.getBoolean("log")) {
      this.client.logger.log(
        `config overview requested by ${interaction.user.id}\n${report}`,
        "log"
      );
    }

    await interaction.editReply({ content: chunks[0] });
    for (const chunk of chunks.slice(1)) {
      await interaction.followUp({ content: chunk, flags: MessageFlags.Ephemeral });
    }
  }

  async list(interaction) {
    const settings = this.client.getSettings(interaction.guild);
    const personalityConfig = resolvePersonalityConfig(settings);
    let listMessage = configsThatMatter
      .map((config) => {
        let value = '';
        if (config.name === 'botPrefix') {
          value = ` '[Current: ${settings.prefix}]'`;
        } else if (config.name === 'randomResponsePercent') {
          value = ` '[Current: ${personalityConfig.unprompted_chance}%]'`;
        } else if (config.name === 'markovLevel') {
          value = ` '[Current: ${settings.markovLevel}]'`;
        }
        return `${config.name}${" ".repeat(22 - config.name.length)}:: ${
          config.description
        }${value}`;
      })
      .join("\n");
    listMessage = `\`\`\`asciidoc\n= Config Commands =\n${listMessage}\`\`\``;
    await interaction.reply({ content: listMessage, flags: MessageFlags.Ephemeral });
  }

  async botPrefix(interaction) {
    const settings = this.client.getSettings(interaction.guild);
    const prefix = interaction.options.getString("prefix");
    if (prefix) {
      if (!this.client.settings.has(interaction.guild.id)) this.client.settings.set(interaction.guild.id, {});
      this.client.settings.set(interaction.guild.id, prefix, "prefix");
      await interaction.reply({
        content: `Prefix set to: \`${prefix}\``,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: `The current prefix is: \`${settings.prefix}\``,
      flags: MessageFlags.Ephemeral,
    });
  }

  async randomResponsePercent(interaction) {
    const settings = this.client.getSettings(interaction.guild);
    const percent = interaction.options.getInteger("percent");
    if (percent != null) {
      if (percent < 0 || percent > 100) {
        await interaction.reply({
          content: "Random response percent must be between 0 and 100",
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      if (!this.client.settings.has(interaction.guild.id)) this.client.settings.set(interaction.guild.id, {});
      this.client.settings.set(interaction.guild.id, percent, "randRspPct");
      updateGuildPersonalityConfig(this.client, interaction.guild.id, (current) => ({
        ...current,
        unprompted_chance: percent,
      }));
      await interaction.reply({
        content: `Unprompted reply chance set to: \`${percent}%\` (applies inside channels listed in \`/personality channels\`).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const effective = resolvePersonalityConfig(settings).unprompted_chance;
    await interaction.reply({
      content: `The current unprompted reply chance is: \`${effective}%\` (applies inside channels listed in \`/personality channels\`).`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async markovLevel(interaction) {
    const settings = this.client.getSettings(interaction.guild);
    const level = interaction.options.getString("level");
    if (level) {
      if (!this.client.settings.has(interaction.guild.id)) this.client.settings.set(interaction.guild.id, {});
      this.client.settings.set(interaction.guild.id, level, "markovLevel");
      await interaction.reply({
        content: `Markov level set to: \`${level}\``,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: `The current markov level is: \`${settings.markovLevel}\``,
      flags: MessageFlags.Ephemeral,
    });
  }

  async enableCommand(interaction) {
    const command = interaction.options.getString("command");
    const exclusions = this.client.getExclusions(interaction.guild)
    if (!exclusions.includes(command)) {
      await interaction.reply({ content: "This command is already enabled", flags: MessageFlags.Ephemeral });
      return;
    }
    Pull(exclusions, command)
    this.client.setExclusions(interaction.guild, exclusions);
    await interaction.reply({
      content: `Command enabled: \`${command}\``,
      flags: MessageFlags.Ephemeral,
    });

  }

  async disableCommand(interaction) {
    const command = interaction.options.getString("command");
    const exclusions = this.client.getExclusions(interaction.guild)
    if (exclusions.includes(command)) {
      await interaction.reply({ content: "This command is already disabled", flags: MessageFlags.Ephemeral });
      return;
    }
    exclusions.push(command)
    this.client.setExclusions(interaction.guild, exclusions);
    await interaction.reply({
      content: `Command disabled: \`${command}\``,
      flags: MessageFlags.Ephemeral,
    });
  }

  async skipChannel(interaction) {
    const skipChannels = this.client.getSkipChannels(interaction.guild)
    if (skipChannels.includes(interaction.channel.id)) {
      await interaction.reply({ content: "This channel is already skipped", flags: MessageFlags.Ephemeral });
      return;
    }
    skipChannels.push(interaction.channel.id)
    this.client.setSkipChannels(interaction.guild, skipChannels)
    await interaction.reply({ content: "Channel skipped", flags: MessageFlags.Ephemeral });
  } 

  async unskipChannel(interaction) {
    const skipChannels = this.client.getSkipChannels(interaction.guild)
    if (!skipChannels.includes(interaction.channel.id)) {
      await interaction.reply({ content: "This channel is not skipped", flags: MessageFlags.Ephemeral });
      return;
    }
    Pull(skipChannels, interaction.channel.id)
    this.client.setSkipChannels(interaction.guild, skipChannels)
    await interaction.reply({ content: "Channel unskipped", flags: MessageFlags.Ephemeral });
  }
}

export default Config;
