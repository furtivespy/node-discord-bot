import SlashCommand from "../../base/SlashCommand.js";
import { SlashCommandBuilder } from "@discordjs/builders";
import { ChannelType, InteractionContextType, MessageFlags, PermissionsBitField } from "discord.js";
import { isBotAdmin, splitDiscordMessages } from "../../modules/guildConfigOverview.js";
import { qaUnlockAdminCommandsEnabled } from "../../modules/qaUnlock.js";
import { generateGuildWrapped } from "../../modules/wrapped.js";
import {
  MAX_CURATED_PHRASES,
  addCuratedPhrase,
  listCuratedPhrases,
  removeCuratedPhrase,
} from "../../modules/wrappedStats.js";

const MIN_YEAR = 2020;
const MAX_YEAR = 2100;

const POSTABLE_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
];

function canRunWrapped(client, interaction) {
  if (qaUnlockAdminCommandsEnabled(client)) return true;
  if (isBotAdmin(client, interaction?.user?.id)) return true;
  try {
    return Boolean(interaction?.memberPermissions?.has(PermissionsBitField.Flags.Administrator));
  } catch {
    return false;
  }
}

function botCanPostInChannel(client, channel) {
  if (!channel || typeof channel.send !== "function") return false;
  if (typeof channel.permissionsFor !== "function") return true;
  const botMember = channel.guild?.members?.me || client?.user;
  if (!botMember) return true;
  const perms = channel.permissionsFor(botMember);
  if (!perms || typeof perms.has !== "function") return true;
  const canSend = channel.isThread?.()
    ? perms.has(PermissionsBitField.Flags.SendMessagesInThreads)
    : perms.has(PermissionsBitField.Flags.SendMessages);
  return canSend && perms.has(PermissionsBitField.Flags.EmbedLinks);
}

class Wrapped extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "wrapped",
      description: "Admin: preview, post, or configure Bender Wrapped year-end recaps",
      usage: "/wrapped preview | /wrapped post [channel] | /wrapped phrase add <phrase>",
      category: "admin",
      enabled: true,
      permLevel: "Administrator",
    });

    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setContexts(InteractionContextType.Guild)
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .addSubcommand((subcommand) =>
        subcommand
          .setName("preview")
          .setDescription("Ephemeral year-to-date Bender Wrapped preview for this server")
          .addIntegerOption((option) =>
            option
              .setName("year")
              .setDescription("Calendar year to recap (defaults to current year)")
              .setMinValue(MIN_YEAR)
              .setMaxValue(MAX_YEAR)
              .setRequired(false)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("post")
          .setDescription("Post Bender Wrapped publicly to a channel in this server")
          .addChannelOption((option) =>
            option
              .setName("channel")
              .setDescription("Target channel (defaults to this channel)")
              .addChannelTypes(...POSTABLE_CHANNEL_TYPES)
              .setRequired(false)
          )
          .addIntegerOption((option) =>
            option
              .setName("year")
              .setDescription("Calendar year to recap (defaults to current year)")
              .setMinValue(MIN_YEAR)
              .setMaxValue(MAX_YEAR)
              .setRequired(false)
          )
      )
      .addSubcommandGroup((group) =>
        group
          .setName("phrase")
          .setDescription("Manage admin-curated catchphrases to track in Wrapped")
          .addSubcommand((subcommand) =>
            subcommand
              .setName("add")
              .setDescription("Add a running joke or catchphrase to count in Wrapped")
              .addStringOption((option) =>
                option
                  .setName("phrase")
                  .setDescription('Phrase to track (e.g. "why is no one talking")')
                  .setRequired(true)
              )
          )
          .addSubcommand((subcommand) =>
            subcommand
              .setName("remove")
              .setDescription("Remove a curated catchphrase from this server")
              .addStringOption((option) =>
                option
                  .setName("phrase")
                  .setDescription("Curated phrase to remove")
                  .setRequired(true)
              )
          )
          .addSubcommand((subcommand) =>
            subcommand
              .setName("list")
              .setDescription("List all curated catchphrases for this server")
          )
      );
  }

  phrases(interaction) {
    return listCuratedPhrases(this.client.getSettings(interaction.guild));
  }

  savePhrases(interaction, phrases) {
    const guildId = interaction.guild.id;
    if (!this.client.settings.has(guildId)) {
      this.client.settings.set(guildId, {});
    }
    this.client.settings.set(guildId, phrases, "wrapped_phrases");
  }

  async execute(interaction) {
    try {
      if (!interaction.guild) {
        await interaction.reply({
          content: "Use this command in a server.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (!canRunWrapped(this.client, interaction)) {
        await interaction.reply({
          content: "Bender Wrapped is only for server administrators.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const group = interaction.options.getSubcommandGroup(false);
      const subcommand = interaction.options.getSubcommand();

      if (group === "phrase") {
        await this.handlePhrase(interaction, subcommand);
        return;
      }

      switch (subcommand) {
        case "preview":
          await this.preview(interaction);
          break;
        case "post":
          await this.post(interaction);
          break;
        default:
          await interaction.reply({
            content: "Unknown subcommand.",
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (error) {
      this.client.logger.log(error, "error");
      const payload = {
        content: "Something went wrong while running Bender Wrapped.",
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  }

  async preview(interaction) {
    const year = interaction.options.getInteger("year") ?? new Date().getUTCFullYear();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const result = await generateGuildWrapped({
      client: this.client,
      guild: interaction.guild,
      year,
      isPreview: true,
    });

    await interaction.editReply({ embeds: result.embeds });
  }

  async post(interaction) {
    const year = interaction.options.getInteger("year") ?? new Date().getUTCFullYear();
    const targetChannel = interaction.options.getChannel("channel") || interaction.channel;

    if (!targetChannel || (targetChannel.guildId && targetChannel.guildId !== interaction.guild.id)) {
      await interaction.reply({
        content: "Pick a channel in this server to post Bender Wrapped.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!botCanPostInChannel(this.client, targetChannel)) {
      await interaction.reply({
        content: `I need **Send Messages** and **Embed Links** permissions in <#${targetChannel.id}> to post Bender Wrapped.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const result = await generateGuildWrapped({
      client: this.client,
      guild: interaction.guild,
      year,
      isPreview: false,
    });

    if (result.empty) {
      await interaction.editReply({ embeds: result.embeds });
      return;
    }

    const posted = await targetChannel.send({ embeds: result.embeds });
    const link = posted?.url ? ` ([Jump to post](${posted.url}))` : "";
    await interaction.editReply({
      content: `Posted **${interaction.guild.name} Wrapped ${result.year}** to <#${targetChannel.id}>.${link}`,
    });
  }

  async handlePhrase(interaction, subcommand) {
    switch (subcommand) {
      case "add": {
        const raw = interaction.options.getString("phrase", true);
        const result = addCuratedPhrase(this.phrases(interaction), raw);
        if (result.error) {
          await interaction.reply({ content: result.error, flags: MessageFlags.Ephemeral });
          return;
        }
        this.savePhrases(interaction, result.phrases);
        await interaction.reply({
          content: `Added curated Wrapped phrase: "${result.phrase}" (${result.phrases.length}/${MAX_CURATED_PHRASES}).`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      case "remove": {
        const raw = interaction.options.getString("phrase", true);
        const result = removeCuratedPhrase(this.phrases(interaction), raw);
        if (result.error) {
          await interaction.reply({ content: result.error, flags: MessageFlags.Ephemeral });
          return;
        }
        this.savePhrases(interaction, result.phrases);
        await interaction.reply({
          content: `Removed curated Wrapped phrase: "${result.phrase}".`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      case "list": {
        const list = this.phrases(interaction);
        if (list.length === 0) {
          await interaction.reply({
            content:
              'No curated Wrapped phrases configured for this server yet. Add one with `/wrapped phrase add phrase:"why is no one talking"`.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const lines = list.map((p, i) => `${i + 1}. "${p}"`);
        const fullText = `Curated Wrapped phrases (${list.length}/${MAX_CURATED_PHRASES}):\n${lines.join("\n")}`;
        const chunks = splitDiscordMessages(fullText);
        await interaction.reply({
          content: chunks[0],
          flags: MessageFlags.Ephemeral,
        });
        for (const chunk of chunks.slice(1)) {
          await interaction.followUp({
            content: chunk,
            flags: MessageFlags.Ephemeral,
          });
        }
        return;
      }
      default:
        await interaction.reply({
          content: "Unknown phrase subcommand.",
          flags: MessageFlags.Ephemeral,
        });
    }
  }
}

export default Wrapped;
export { botCanPostInChannel, canRunWrapped };
