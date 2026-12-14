import SlashCommand from "../../base/SlashCommand.js";
import { SlashCommandBuilder } from "@discordjs/builders";
import { ChannelType, MessageFlags, PermissionsBitField } from "discord.js";
import { PERSONALITY_NAMES, isBotAdmin } from "../../modules/guildConfigOverview.js";
import { qaUnlockAdminCommandsEnabled } from "../../modules/qaUnlock.js";
import {
  DEFAULT_PERSONALITY,
  LEGACY_PERSONALITY_KEY,
  MAX_UNPROMPTED_CHANNELS,
  SETTINGS_KEY,
  TUNE_KNOB_CHOICES,
  autocompleteKnobValues,
  buildPersonalityEmbed,
  normalizeKnobInput,
  readGuildPersonalityConfig,
  updateGuildPersonalityConfig,
} from "../../modules/personalityConfig.js";

function hasConfiguredAdminRole(client, interaction) {
  try {
    const settings = client?.getSettings ? client.getSettings(interaction?.guild) : {};
    const adminRoleName = String(settings?.adminRole || "").trim().toLowerCase();
    if (!adminRoleName) return false;
    const roles = interaction?.member?.roles?.cache;
    if (!roles || typeof roles.some !== "function") return false;
    return roles.some((role) => String(role?.name || "").toLowerCase() === adminRoleName);
  } catch {
    return false;
  }
}

function canManagePersonality(client, interaction) {
  if (qaUnlockAdminCommandsEnabled(client)) return true;
  if (isBotAdmin(client, interaction?.user?.id)) return true;
  if (hasConfiguredAdminRole(client, interaction)) return true;
  try {
    return Boolean(
      interaction?.memberPermissions?.has(PermissionsBitField.Flags.Administrator) ||
        interaction?.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild)
    );
  } catch {
    return false;
  }
}

const personalityChoices = Object.entries(PERSONALITY_NAMES).map(([value, label]) => ({
  name: value === DEFAULT_PERSONALITY ? `${label} (Default)` : label,
  value,
}));

const ALLOWED_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
];

class Personality extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "personality",
      description: "Admin: configure AI personality, tone knobs, and unprompted chat channels.",
      usage: "/personality view | set | tune | channels add|remove|list | reset",
      category: "chat",
      guildOnly: true,
      permLevel: "Administrator",
    });

    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setDMPermission(false)
      .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageGuild)
      .addSubcommand((sub) =>
        sub
          .setName("set")
          .setDescription("Set the base AI personality for this server.")
          .addStringOption((opt) =>
            opt
              .setName("personality")
              .setDescription("Choose the base personality.")
              .setRequired(true)
              .addChoices(...personalityChoices)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("view")
          .setDescription("View the full AI personality, tone, and unprompted chat config.")
      )
      .addSubcommand((sub) =>
        sub
          .setName("reset")
          .setDescription("Reset personality, tone knobs, and unprompted chat settings to defaults.")
      )
      .addSubcommand((sub) =>
        sub
          .setName("tune")
          .setDescription("Adjust a tone or chattiness knob.")
          .addStringOption((opt) =>
            opt
              .setName("knob")
              .setDescription("Which setting to adjust.")
              .setRequired(true)
              .addChoices(...TUNE_KNOB_CHOICES)
          )
          .addStringOption((opt) =>
            opt
              .setName("value")
              .setDescription("New value for the selected knob.")
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
      .addSubcommandGroup((group) =>
        group
          .setName("channels")
          .setDescription("Manage channels where Bender can chat without being mentioned.")
          .addSubcommand((sub) =>
            sub
              .setName("add")
              .setDescription("Allow Bender to reply unprompted in a channel.")
              .addChannelOption((opt) =>
                opt
                  .setName("channel")
                  .setDescription("Channel to allow unprompted chat in.")
                  .addChannelTypes(...ALLOWED_CHANNEL_TYPES)
                  .setRequired(true)
              )
          )
          .addSubcommand((sub) =>
            sub
              .setName("remove")
              .setDescription("Stop Bender from replying unprompted in a channel.")
              .addChannelOption((opt) =>
                opt
                  .setName("channel")
                  .setDescription("Channel to remove from unprompted chat.")
                  .addChannelTypes(...ALLOWED_CHANNEL_TYPES)
                  .setRequired(true)
              )
          )
          .addSubcommand((sub) =>
            sub
              .setName("list")
              .setDescription("List channels where Bender can reply unprompted.")
          )
      );
  }

  async autocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    if (focused?.name !== "value") {
      await interaction.respond([]);
      return;
    }
    const knob = interaction.options.getString("knob") || "";
    const choices = autocompleteKnobValues(knob, focused.value);
    await interaction.respond(choices);
  }

  async execute(interaction) {
    if (!interaction.guild) {
      await interaction.reply({
        content: "This command can only be used in a server.",
        flags: MessageFlags.Ephemeral,
      });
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
      const group = interaction.options.getSubcommandGroup(false);
      const subcommand = interaction.options.getSubcommand();

      if (group === "channels") {
        switch (subcommand) {
          case "add":
            await this.channelsAdd(interaction);
            break;
          case "remove":
            await this.channelsRemove(interaction);
            break;
          case "list":
            await this.channelsList(interaction);
            break;
          default:
            await interaction.reply({
              content: "Unknown channels subcommand.",
              flags: MessageFlags.Ephemeral,
            });
        }
        return;
      }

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
        case "tune":
          await this.tune(interaction);
          break;
        default:
          await interaction.reply({
            content: "Unknown subcommand.",
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (e) {
      this.client.logger.error(`Error in /personality: ${e.stack || e}`);
      const payload = {
        content: "An error occurred while processing your command.",
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  }

  async set(interaction) {
    const chosenKey = interaction.options.getString("personality");
    if (!Object.prototype.hasOwnProperty.call(PERSONALITY_NAMES, chosenKey)) {
      await interaction.reply({
        content: `Unknown personality \`${chosenKey}\`.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!this.client.settings.has(interaction.guild.id)) {
      this.client.settings.set(interaction.guild.id, {});
    }
    this.client.settings.set(interaction.guild.id, chosenKey, LEGACY_PERSONALITY_KEY);

    const chosen = personalityChoices.find((p) => p.value === chosenKey);
    await interaction.reply({
      content: `AI personality set to **${chosen ? chosen.name : chosenKey}**.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async view(interaction) {
    const config = readGuildPersonalityConfig(this.client, interaction.guild);
    const embed = buildPersonalityEmbed(config, { guildName: interaction.guild.name });
    await interaction.reply({
      embeds: [embed],
      flags: MessageFlags.Ephemeral,
    });
  }

  async reset(interaction) {
    const guildId = interaction.guild.id;
    const rawGuild = this.client.settings.get(guildId) || {};
    const hadChanges =
      Object.prototype.hasOwnProperty.call(rawGuild, LEGACY_PERSONALITY_KEY) ||
      Object.prototype.hasOwnProperty.call(rawGuild, SETTINGS_KEY) ||
      Object.prototype.hasOwnProperty.call(rawGuild, "randRspPct");

    if (hadChanges) {
      if (Object.prototype.hasOwnProperty.call(rawGuild, LEGACY_PERSONALITY_KEY)) {
        this.client.settings.delete(guildId, LEGACY_PERSONALITY_KEY);
      }
      if (Object.prototype.hasOwnProperty.call(rawGuild, SETTINGS_KEY)) {
        this.client.settings.delete(guildId, SETTINGS_KEY);
      }
      if (Object.prototype.hasOwnProperty.call(rawGuild, "randRspPct")) {
        this.client.settings.delete(guildId, "randRspPct");
      }
      await interaction.reply({
        content:
          "AI personality, tone knobs, and unprompted chat channels have been reset to defaults (Bender, mention-only everywhere).",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      content: "AI personality config is already using defaults. No changes made.",
      flags: MessageFlags.Ephemeral,
    });
  }

  async tune(interaction) {
    const knob = interaction.options.getString("knob");
    const rawValue = interaction.options.getString("value");
    const parsed = normalizeKnobInput(knob, rawValue);
    if (!parsed.ok) {
      await interaction.reply({
        content: parsed.error,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    updateGuildPersonalityConfig(this.client, interaction.guild.id, (current) => {
      if (parsed.storageKey === "off_limits" && !parsed.value) {
        delete current.off_limits;
      } else {
        current[parsed.storageKey] = parsed.value;
      }
      return current;
    });
    if (parsed.storageKey === "unprompted_chance") {
      this.client.settings.set(interaction.guild.id, parsed.value, "randRspPct");
    }

    await interaction.reply({
      content: `Updated **${parsed.label}** to **${parsed.display}**.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async channelsAdd(interaction) {
    const channel = interaction.options.getChannel("channel");
    if (!channel?.id) {
      await interaction.reply({
        content: "Please choose a valid channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const config = readGuildPersonalityConfig(this.client, interaction.guild);
    if (config.unprompted_channels.includes(channel.id)) {
      await interaction.reply({
        content: `<#${channel.id}> is already enabled for unprompted chat.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (config.unprompted_channels.length >= MAX_UNPROMPTED_CHANNELS) {
      await interaction.reply({
        content: `You can configure at most ${MAX_UNPROMPTED_CHANNELS} unprompted chat channels.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const nextChannels = [...config.unprompted_channels, channel.id];
    updateGuildPersonalityConfig(this.client, interaction.guild.id, (current) => ({
      ...current,
      unprompted_channels: nextChannels,
    }));

    await interaction.reply({
      content: `Added <#${channel.id}> to unprompted chat channels (${config.unprompted_chance}% chance, ${config.unprompted_cooldown_sec}s cooldown).`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async channelsRemove(interaction) {
    const channel = interaction.options.getChannel("channel");
    if (!channel?.id) {
      await interaction.reply({
        content: "Please choose a valid channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const config = readGuildPersonalityConfig(this.client, interaction.guild);
    if (!config.unprompted_channels.includes(channel.id)) {
      await interaction.reply({
        content: `<#${channel.id}> is not in the unprompted chat channel list.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const nextChannels = config.unprompted_channels.filter((id) => id !== channel.id);
    updateGuildPersonalityConfig(this.client, interaction.guild.id, (current) => ({
      ...current,
      unprompted_channels: nextChannels,
    }));

    await interaction.reply({
      content: `Removed <#${channel.id}> from unprompted chat channels. Bender will only reply there when mentioned.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  async channelsList(interaction) {
    const config = readGuildPersonalityConfig(this.client, interaction.guild);
    if (!config.unprompted_channels.length) {
      await interaction.reply({
        content:
          "No unprompted chat channels configured — Bender replies only when mentioned. Use `/personality channels add` to allow unprompted chat in a channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const list = config.unprompted_channels.map((id) => `• <#${id}>`).join("\n");
    await interaction.reply({
      content: `**Unprompted chat channels** (${config.unprompted_chance}% chance · ${config.unprompted_cooldown_sec}s cooldown):\n${list}`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

export { canManagePersonality };
export default Personality;
