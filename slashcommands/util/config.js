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
  UNPROMPTED_STYLE_CHOICES,
  TONE_PRESETS,
  TONE_PRESET_CHOICES,
  resolveUnpromptedStyle,
  resolveTonePreset,
  isAiChatEnabled,
  resetChatPersonalitySettings,
} from "../../modules/chatPersonalityConfig.js";

const configsThatMatter = [
  {
    name: "botPrefix",
    description: "The prefix for the bot (for older commands)",
  },
  {
    name: "randomResponsePercent",
    description:
      "The chance of a random response from the bot - not using AI, just Markov chains",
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
  {
    name: "unpromptedStyle",
    description: "What Bender posts on unprompted random replies (markov default, ai, or mix)",
  },
  {
    name: "tonePreset",
    description: "Optional tone preset added after the AI personality (unset by default)",
  },
  {
    name: "aiChat",
    description: "Turn AI chat replies on or off (when off, @mentions get a Markov reply)",
  },
  {
    name: "resetChat",
    description: "Reset opt-in chat knobs (unpromptedStyle, tonePreset, aiChat) to defaults",
  },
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
          .setName("unpromptedstyle")
          .setDescription("Get or set what Bender posts on unprompted random replies")
          .addStringOption((input) =>
            input
              .setName("style")
              .setDescription("Reply style for unprompted random replies (default: markov)")
              .setRequired(false)
              .addChoices(...UNPROMPTED_STYLE_CHOICES)
          )
      )
      .addSubcommand((option) =>
        option
          .setName("tonepreset")
          .setDescription("Get or set an optional AI tone preset")
          .addStringOption((input) =>
            input
              .setName("preset")
              .setDescription("Tone preset to apply after the personality (default: none)")
              .setRequired(false)
              .addChoices(...TONE_PRESET_CHOICES)
          )
      )
      .addSubcommand((option) =>
        option
          .setName("aichat")
          .setDescription("Get or set whether AI chat replies are enabled")
          .addBooleanOption((input) =>
            input
              .setName("enabled")
              .setDescription("True to enable AI chat (default), false to use Markov replies instead")
              .setRequired(false)
          )
      )
      .addSubcommand((option) =>
        option
          .setName("resetchat")
          .setDescription("Reset opt-in chat knobs (unprompted style, tone preset, AI chat) to defaults")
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
        case "unpromptedstyle":
          await this.unpromptedStyle(interaction);
          break;
        case "tonepreset":
          await this.tonePreset(interaction);
          break;
        case "aichat":
          await this.aiChat(interaction);
          break;
        case "resetchat":
          await this.resetChat(interaction);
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
    const overrides = this.client.settings?.get?.(interaction.guild?.id) || {};
    const hasOverride = (key) =>
      Object.prototype.hasOwnProperty.call(overrides, key) &&
      overrides[key] !== undefined &&
      overrides[key] !== null &&
      overrides[key] !== "";
    let listMessage = configsThatMatter
      .map((config) => {
        let value = '';
        if (config.name === 'botPrefix') {
          value = ` '[Current: ${settings.prefix}]'`;
        } else if (config.name === 'randomResponsePercent') {
          value = ` '[Current: ${settings.randRspPct}%]'`;
        } else if (config.name === 'markovLevel') {
          value = ` '[Current: ${settings.markovLevel}]'`;
        } else if (config.name === 'unpromptedStyle') {
          const style = resolveUnpromptedStyle(settings);
          value = ` '[Current: ${style}${hasOverride("ai_unprompted_style") ? "" : " (default)"}]'`;
        } else if (config.name === 'tonePreset') {
          const preset = resolveTonePreset(settings) || "unset";
          value = ` '[Current: ${preset}${hasOverride("ai_tone_preset") ? "" : " (default)"}]'`;
        } else if (config.name === 'aiChat') {
          const state = isAiChatEnabled(settings) ? "on" : "off";
          value = ` '[Current: ${state}${hasOverride("ai_chat_enabled") ? "" : " (default)"}]'`;
        }
        return `${config.name}${" ".repeat(Math.max(1, 22 - config.name.length))}:: ${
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
      await interaction.reply({
        content: `Random response percent set to: \`${percent}\``,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: `The current random response percent is: \`${settings.randRspPct}\``,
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

  hasGuildOverride(guildId, key) {
    const overrides = this.client.settings?.get?.(guildId) || {};
    return (
      Object.prototype.hasOwnProperty.call(overrides, key) &&
      overrides[key] !== undefined &&
      overrides[key] !== null &&
      overrides[key] !== ""
    );
  }

  async unpromptedStyle(interaction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "This command can only be used in a server.", flags: MessageFlags.Ephemeral });
      return;
    }
    const settings = this.client.getSettings(interaction.guild);
    const style = interaction.options.getString("style");
    if (style) {
      if (!["markov", "ai", "mix"].includes(style)) {
        await interaction.reply({
          content: "Unprompted reply style must be `markov`, `ai`, or `mix`.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (!this.client.settings.has(interaction.guild.id)) this.client.settings.set(interaction.guild.id, {});
      this.client.settings.set(interaction.guild.id, style, "ai_unprompted_style");
      await interaction.reply({
        content: `Unprompted reply style set to: \`${style}\``,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const current = resolveUnpromptedStyle(settings);
    const suffix = this.hasGuildOverride(interaction.guild.id, "ai_unprompted_style") ? "" : " (default)";
    await interaction.reply({
      content: `The current unprompted reply style is: \`${current}\`${suffix}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async tonePreset(interaction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "This command can only be used in a server.", flags: MessageFlags.Ephemeral });
      return;
    }
    const settings = this.client.getSettings(interaction.guild);
    const preset = interaction.options.getString("preset");
    if (preset) {
      if (preset === "unset") {
        if (this.client.settings.has(interaction.guild.id)) {
          this.client.settings.delete(interaction.guild.id, "ai_tone_preset");
        }
        await interaction.reply({
          content: "Tone preset cleared (using default).",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(TONE_PRESETS, preset)) {
        await interaction.reply({
          content: `Unknown tone preset. Choose one of: ${Object.keys(TONE_PRESETS).join(", ")}, or unset.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (!this.client.settings.has(interaction.guild.id)) this.client.settings.set(interaction.guild.id, {});
      this.client.settings.set(interaction.guild.id, preset, "ai_tone_preset");
      const label = TONE_PRESETS[preset].label;
      await interaction.reply({
        content: `Tone preset set to: \`${preset}\` (${label})`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const current = resolveTonePreset(settings);
    await interaction.reply({
      content: current
        ? `The current tone preset is: \`${current}\` (${TONE_PRESETS[current].label})`
        : "No tone preset is set (default).",
      flags: MessageFlags.Ephemeral,
    });
  }

  async aiChat(interaction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "This command can only be used in a server.", flags: MessageFlags.Ephemeral });
      return;
    }
    const settings = this.client.getSettings(interaction.guild);
    const enabled = interaction.options.getBoolean("enabled");
    if (enabled !== null && enabled !== undefined) {
      if (!this.client.settings.has(interaction.guild.id)) this.client.settings.set(interaction.guild.id, {});
      this.client.settings.set(interaction.guild.id, enabled, "ai_chat_enabled");
      await interaction.reply({
        content: enabled
          ? "AI chat enabled (`on`)."
          : "AI chat disabled (`off`). @mentions will receive Markov replies instead.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const state = isAiChatEnabled(settings) ? "on" : "off";
    const suffix = this.hasGuildOverride(interaction.guild.id, "ai_chat_enabled") ? "" : " (default)";
    await interaction.reply({
      content: `AI chat is currently: \`${state}\`${suffix}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async resetChat(interaction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "This command can only be used in a server.", flags: MessageFlags.Ephemeral });
      return;
    }
    const cleared = resetChatPersonalitySettings(this.client.settings, interaction.guild.id);
    if (cleared.length === 0) {
      await interaction.reply({
        content: "Opt-in chat knobs are already at their defaults. No changes made.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content:
        "Reset opt-in chat knobs to defaults (`unpromptedstyle: markov`, `tonepreset: unset`, `aichat: on`). Existing settings like `randRspPct`, `markovLevel`, and `/setpersonality` were left unchanged.",
      flags: MessageFlags.Ephemeral,
    });
  }
}

export default Config;
