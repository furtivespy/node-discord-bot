import {
  Client,
  Collection,
  Partials,
  GatewayIntentBits,
  PermissionsBitField,
  MessageFlags,
  REST,
  Routes,
} from "discord.js";
import Enmap from "./modules/enmap.js";
import klaw from "klaw";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import database from "./db/db.js";
import { createGeminiAI } from "./modules/geminiai.js";
import { createChatExchangeTracker } from "./modules/chatExchangeTracker.js";
import { archiveLiveMessage } from "./modules/chatArchive.js";
import {
  handleGatewayReaction,
  trackMessageDelete,
  trackMessageDeleteBulk,
  trackReactionRemoveAll,
  trackReactionRemoveEmoji,
} from "./modules/reactionTracker.js";
import { createChatBackfill } from "./modules/chatBackfill.js";
import config from "./config.js";
import permLevels from "./config.permissionLevels.js";
import createBugsnagLogger from "./modules/bugsnagLogger.js";
import { rememberSlashCommandIds } from "./modules/guildHelpFeatures.js";
import { createImageGenProbe, rememberSlashRegistration } from "./modules/guildHealth.js";
import { createUsagePulse, noteSlashUse } from "./modules/usagePulse.js";
import { applyBotActivity } from "./modules/botActivity.js";
import {
  commandRegistrationPayload,
  isQaUnlockAdminCommands,
} from "./modules/qaUnlock.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const enmapDataDir = process.env.IS_ON_FLY ? "/data" : "./data";

function canSendInChannel(channel, me) {
  const sendPerm = channel?.isThread?.()
    ? PermissionsBitField.Flags.SendMessagesInThreads
    : PermissionsBitField.Flags.SendMessages;
  return Boolean(channel?.permissionsFor?.(me)?.has(sendPerm));
}

class BenderBot extends Client {
  constructor(options) {
    super(options);
    this.config = config;
    this.permLevels = permLevels;
    this.settings = new Enmap({
      name: "settings",
      cloneLevel: "deep",
      fetchAll: false,
      autoFetch: true,
      dataDir: enmapDataDir,
    });
    this.exclusions = new Enmap({
      name: "exclusions",
      cloneLevel: "deep",
      fetchAll: false,
      autoFetch: true,
      dataDir: enmapDataDir,
    });
    this.gamedata = new Enmap({
      name: "gamedata",
      cloneLevel: "deep",
      fetchAll: false,
      autoFetch: true,
      dataDir: enmapDataDir,
    });
    this.skipChannels = new Enmap({
      name: "skipChannels",
      cloneLevel: "deep",
      fetchAll: false,
      autoFetch: true,
      dataDir: enmapDataDir,
    });
    this.usageStore = new Enmap({
      name: "usagePulse",
      cloneLevel: "deep",
      fetchAll: false,
      autoFetch: true,
      dataDir: enmapDataDir,
    });

    this.commands = new Collection();
    this.slashcommands = new Collection();
    this.aliases = new Collection();
    this.messageEvents = new Collection();
    this.guildDBs = {};

    this.logger = createBugsnagLogger(this.config.bugsnagKey, this.config.releaseStage);
    this.qaUnlockAdminCommands = isQaUnlockAdminCommands();
    this.usagePulse = createUsagePulse({
      store: this.usageStore,
      logger: this.logger,
    });
    this.imageGenProbe = createImageGenProbe();

    // add geminiAI module
    this.geminiAI = createGeminiAI(this)
    this.chatExchanges = createChatExchangeTracker()
    this.chatBackfill = createChatBackfill(this)
    // Basically just an async shortcut to using a setTimeout. Nothing fancy!
    this.wait = promisify(setTimeout);
  }

  permlevel(message) {
    let permlvl = 0;

    const permOrder = this.permLevels
      .slice(0)
      .sort((p, c) => (p.level < c.level ? 1 : -1));

    while (permOrder.length) {
      const currentLevel = permOrder.shift();
      if (message.guild && currentLevel.guildOnly) continue;
      if (currentLevel.check(message)) {
        permlvl = currentLevel.level;
        break;
      }
    }
    return permlvl;
  }

  async importDefault(commandPath, commandName) {
    const fileUrl = pathToFileURL(path.join(commandPath, commandName)).href;
    const mod = await import(fileUrl);
    return mod.default;
  }

  async loadCommand(commandPath, commandName) {
    try {
      const CommandClass = await this.importDefault(commandPath, commandName);
      const props = new CommandClass(
        this
      );
      this.logger.log(`Loading Command: ${props.help.name}. 👌`, "log");
      props.conf.location = commandPath;
      if (props.init) {
        props.init(this);
      }
      this.commands.set(props.help.name, props);
      props.conf.aliases.forEach((alias) => {
        this.aliases.set(alias, props.help.name);
      });
      return false;
    } catch (e) {
      return `Unable to load command ${commandName}: ${e}`;
    }
  }

  async loadSlashCommand(commandPath, commandName) {
    try {
      const CommandClass = await this.importDefault(commandPath, commandName);
      const props = new CommandClass(
        this
      );
      this.logger.log(`Loading Slash Command: ${props.help.name}. 👌`, "log");
      props.conf.location = commandPath;
      if (!props.help.category) {
        props.help.category = path.basename(commandPath);
      }
      this.slashcommands.set(props.help.name, props);
      return false;
    } catch (e) {
      return `Unable to load command ${commandName}: ${e}`;
    }
  }

  async loadEvent(commandPath, commandName) {
    try {
      const EventClass = await this.importDefault(commandPath, commandName);
      const props = new EventClass(
        this
      );
      this.logger.log(`Loading Event: ${props.help.name}. 👌`, "log");
      props.conf.location = commandPath;
      if (props.init) {
        props.init(this);
      }
      this.messageEvents.set(props.help.name, props);
      return false;
    } catch (e) {
      return `Unable to load event ${commandName}: ${e}`;
    }
  }

  async unloadCommand(commandPath, commandName) {
    let command;
    if (this.commands.has(commandName)) {
      command = this.commands.get(commandName);
    } else if (this.aliases.has(commandName)) {
      command = this.commands.get(this.aliases.get(commandName));
    }
    if (!command)
      return `The command \`${commandName}\` doesn"t seem to exist, nor is it an alias. Try again!`;

    if (command.shutdown) {
      await command.shutdown(this);
    }
    // ESM has no require.cache. Drop the in-memory command; a later load of
    // the same file URL still returns the cached module graph.
    this.commands.delete(command.help.name);
    command.conf.aliases.forEach((alias) => {
      this.aliases.delete(alias);
    });
    return false;
  }

  getDatabase(guildId) {
    if (this.guildDBs[guildId]) {
      return this.guildDBs[guildId];
    }
    this.guildDBs[guildId] = new database(guildId);
    return this.guildDBs[guildId];
  }
  /* SETTINGS FUNCTIONS
  These functions are used by any and all location in the bot that wants to either
  read the current *complete* guild settings (default + overrides, merged) or that
  wants to change settings for a specific guild.
  */

  // getSettings merges the client defaults with the guild settings. guild settings in
  // enmap should only have *unique* overrides that are different from defaults.
  getSettings(guild) {
    this.settings.ensure("default", this.config.defaultSettings);
    if (!guild) return this.settings.get("default");
    const guildConf = this.settings.get(guild.id) || {};
    return {
      ...this.settings.get("default"),
      ...guildConf,
    };
  }

  getExclusions(guild) {
    if (!guild) return [];
    const guildData = this.exclusions.get(guild.id) || [];
    return guildData;
  }
  setExclusions(guild, exclusionList) {
    this.exclusions.set(guild.id, exclusionList);
  }
  getSkipChannels(guild) {
    if (!guild) return [];
    const guildData = this.skipChannels.get(guild.id) || [];
    return guildData;
  }
  setSkipChannels(guild, skipChannelList) {
    this.skipChannels.set(guild.id, skipChannelList);
  }
  getGameData(guild, gameName) {
    const guildData = this.gamedata.get(guild.id) || {};
    return guildData[gameName] || {};
  }
  setGameData(guild, gameName, updatedData) {
    const guildData = this.gamedata.get(guild.id) || {};
    this.gamedata.set(
      guild.id,
      Object.assign(guildData, {
        [gameName]: updatedData,
      })
    );
  }
  /*
  SINGLE-LINE AWAITMESSAGE
  A simple way to grab a single reply, from the user that initiated
  the command. Useful to get "precisions" on certain things...
  USAGE
  const response = await client.awaitReply(msg, "Favourite Color?");
  msg.reply(`Oh, I really love ${response} too!`);
  */
  async awaitReply(msg, question, limit = 60000) {
    const filter = (m) => (m.author.id = msg.author.id);
    await msg.channel.send(question);
    try {
      const collected = await msg.channel.awaitMessages(filter, {
        max: 1,
        time: limit,
        errors: ["time"],
      });
      return collected.first().content;
    } catch (e) {
      return false;
    }
  }
}

const client = new BenderBot({
  
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [
    Partials.Message,
    Partials.Channel,
    Partials.Reaction,
    Partials.Guild,
    Partials.User,
  ]
});

function collectJsFiles(dir) {
  return new Promise((resolve, reject) => {
    const files = [];
    klaw(dir)
      .on("data", (item) => {
        const cmdFile = path.parse(item.path);
        if (!cmdFile.ext || cmdFile.ext !== ".js") return;
        files.push(cmdFile);
      })
      .on("error", reject)
      .on("end", () => resolve(files));
  });
}

const init = async () => {
  for (const cmdFile of await collectJsFiles("./commands")) {
    const response = await client.loadCommand(
      cmdFile.dir,
      `${cmdFile.name}${cmdFile.ext}`
    );
    if (response) client.logger.error(response);
  }

  for (const cmdFile of await collectJsFiles("./events")) {
    const response = await client.loadEvent(
      cmdFile.dir,
      `${cmdFile.name}${cmdFile.ext}`
    );
    if (response) client.logger.error(response);
  }

  for (const cmdFile of await collectJsFiles("./slashcommands")) {
    const response = await client.loadSlashCommand(
      cmdFile.dir,
      `${cmdFile.name}${cmdFile.ext}`
    );
    if (response) client.logger.error(response);
  }

  // Then we load events, which will include our message and ready event.
  // const evtFiles = await readdir("./events/");
  // client.logger.log(`Loading a total of ${evtFiles.length} events.`, "log");
  // evtFiles.forEach(file => {
  //   const eventName = file.split(".")[0];
  //   client.logger.log(`Loading Event: ${eventName}`);
  //   const event = new (await import(`./events/${file}`)).default(client);
  //   // This line is awesome by the way. Just sayin'.
  //   client.on(eventName, (...args) => event.run(...args));
  // });

  client.levelCache = {};
  for (let i = 0; i < client.permLevels.length; i++) {
    const thisLevel = client.permLevels[i];
    client.levelCache[thisLevel.name] = thisLevel.level;
  }

  client.on("clientReady", async () => {
    try {
      //nice to wait a sec before really being ready
      await client.wait(1000);

      if (!client.isReady() || !client.ws.shards.size) {
        client.logger.log(
          "ready fired but the Discord gateway is not connected; skipping startup work",
          "warn"
        );
        return;
      }

      try {
        applyBotActivity(
          client.user,
          client.config.activity,
          client.config.activityType,
          { url: client.config.activityUrl }
        );
      } catch (e) {
        client.logger.log(e, "warn");
      }
      client.appInfo = await client.application.fetch();
      setInterval(async () => {
        try {
          if (!client.isReady()) return;
          client.appInfo = await client.application.fetch();
        } catch (e) {
          client.logger.log(e, "warn");
        }
      }, 60000);
      if (!client.settings.has("default")) {
        if (!client.config.defaultSettings)
          throw new Error(
            "defaultSettings not preset in config.js or settings database. Bot cannot load."
          );
        client.settings.set("default", client.config.defaultSettings);
      }

      await client.guilds.fetch();
      client.logger.log(
        `Bot has started, in ${client.guilds.cache.size} guilds.`,
        "ready"
      );

      client.guilds.cache.forEach(async (gld) => {
        await gld.members.fetch();
      });
      client.logger.log(`guild members cached`);

      try {
        client.usagePulse.start();
      } catch (e) {
        client.logger.log(e, "warn");
      }

      //Register Slash Commands
      if (client.qaUnlockAdminCommands) {
        client.logger.log(
          "QA_UNLOCK_ADMIN_COMMANDS is set — admin slash commands register without Administrator defaultMemberPermissions and skip the runtime Administrator check (QA/dev only, not for production)",
          "warn"
        );
      }
      const cmds = client.slashcommands.map((sc) =>
        commandRegistrationPayload(sc, client.qaUnlockAdminCommands)
      );
      const rest = new REST({
        version: "10",
      }).setToken(client.config.token);

      const registerScope =
        client.config.clientId == "548570412959662080" ? "guild" : "global";
      const onSlashRegistered = (response) => {
        rememberSlashCommandIds(client, response);
        const registered = Array.isArray(response)
          ? response.length
          : response?.size ?? cmds.length;
        rememberSlashRegistration(client, {
          ok: true,
          loaded: cmds.length,
          registered,
          scope: registerScope,
        });
        client.logger.log("Successfully registered application commands.");
      };
      const onSlashRegisterFailed = (error) => {
        rememberSlashRegistration(client, {
          ok: false,
          loaded: cmds.length,
          scope: registerScope,
          error,
        });
        client.logger.error(error);
      };

      if (client.config.clientId == "548570412959662080") {
        //Test Server
        rest
          .put(
            Routes.applicationGuildCommands(
              client.config.clientId,
              "545109131330191371"
            ),
            {
              body: cmds,
            }
          )
          .then(onSlashRegistered)
          .catch(onSlashRegisterFailed);
      } else {
        //Prod Server
        rest
          .put(Routes.applicationCommands(client.config.clientId), {
            body: cmds,
          })
          .then(onSlashRegistered)
          .catch(onSlashRegisterFailed);
      }

      client.chatBackfill.onReady();
    } catch (e) {
      client.logger.log(e, "error");
    }
  });

  client.on("messageCreate", async (message) => {
    
    if (message.author.bot) return;

    // If message in in a server, see if bot can send to that channel, otherwise bot will ignore the messages
    if (message.guild) {
      if (!canSendInChannel(message.channel, message.guild.members.me)) return;
    }

    const settings = client.getSettings(message.guild);
    message.settings = settings;

    // Bare @Bender mention: point people at slash help, not the old prefix.
    const prefixMention = new RegExp(`^<@!?${client.user.id}>( |)$`);
    if (message.content.match(prefixMention)) {
      return message.reply("Use `/help` to see what I can do. Mention me in a message to chat.");
    }
    // Also good practice to ignore any message that does not start with our prefix,
    // which is set in the configuration file.
    if (message.content.indexOf(settings.prefix) !== 0) return;
    var args = [];
    if (!message.guild) {
      args = message.content.trim().split(/ +/g);
    } else {
      args = message.content.slice(settings.prefix.length).trim().split(/ +/g);
    }
    const command = args.shift().toLowerCase();
    // If the member on a guild is invisible or not cached, fetch them.
    if (message.guild && !message.member)
      await message.guild.members.fetch(message.author);
    // Get the user or member's permission level from the elevation
    const level = client.permlevel(message);

    // Check whether the command, or alias, exist in the collections defined
    // in app.js.
    const cmd =
      client.commands.get(command) ||
      client.commands.get(client.aliases.get(command));
    // using this const varName = thing OR otherthign; is a pretty efficient
    // and clean way to grab one of 2 values!
    if (!cmd) return;
    // Some commands may not be useable in DMs. This check prevents those commands from running
    // and return a friendly error message.
    if (cmd && !message.guild && cmd.conf.guildOnly)
      return message.channel.send(
        "This command is unavailable via private message. Please run this command in a server."
      );
    //don't run a disabled command
    if (!cmd.conf.enabled) return;
    //dont run an exluced command
    const exclusions = client.getExclusions(message.guild);
    if (exclusions.includes(cmd.help.name)) return;
    //check permission level
    if (level < client.levelCache[cmd.conf.permLevel]) {
      if (settings.systemNotice === "true") {
        return message.channel
          .send(`You do not have permission to use this command.
        Your permission level is ${level} (${
          client.permLevels.find((l) => l.level === level).name
        })
        This command requires level ${client.levelCache[cmd.conf.permLevel]} (${
          cmd.conf.permLevel
        })`);
      } else {
        return;
      }
    }
    // To simplify message arguments, the author's level is now put on level (not member, so it is supported in DMs)
    // The "level" command module argument will be deprecated in the future.
    message.author.permLevel = level;
    message.command = command;

    message.flags = [];
    while (args[0] && args[0][0] === "-") {
      message.flags.push(args.shift().slice(1));
    }

    // If the command exists, **AND** the user has permission, run it.
    client.logger.log(
      `${client.permLevels.find((l) => l.level === level).name} ${
        message.author.username
      } (${message.author.id}) ran command ${cmd.help.name}`,
      "cmd"
    );
    //client.logger.log(`${message.author.username} (${message.author.id}) ran command ${cmd.help.name}`, "cmd");
    cmd.run(message, args, level);
  });

  console.log("Logging in...");
  client.login(client.config.token);
};

//run every message commands
client.on("messageCreate", async (message) => {
  try {
    archiveLiveMessage(client, message);
  } catch (e) {
    client.logger.log(e, "error");
  }

  if (message.author.bot) return;
  if (!message.guild) {
    return;
  }
  if (!canSendInChannel(message.channel, message.guild.members.me)) return;
  const settings = client.getSettings(message.guild);
  message.settings = settings;
  //Ignore actual commands or command attempts
  if (message.content.indexOf(settings.prefix) === 0) return;
  //args is each word now
  const args = message.content.trim().split(/ +/g);
  // If the member on a guild is invisible or not cached, fetch them.
  if (message.guild && !message.member)
    await message.guild.members.fetch(message.author);
  // Get the user or member's permission level from the elevation
  const level = client.permlevel(message);
  const exclusions = client.getExclusions(message.guild);
  const commandsToRun = client.commands.filter(
    (cmd) =>
      client.levelCache[cmd.conf.permLevel] <= level &&
      cmd.conf.enabled &&
      cmd.conf.allMessages &&
      !exclusions.includes(cmd.help.name)
  );
  commandsToRun.forEach((cmd) => {
    cmd.run(message, args, level);
  });
});

const events = {
  MESSAGE_REACTION_ADD: "messageReactionAdd",
  MESSAGE_REACTION_REMOVE: "messageReactionRemove",
};
/*
client.on('raw', async event => {
	if (!events.hasOwnProperty(event.t)) return;

	const { d: data } = event;
	const user = client.users.get(data.user_id);
	const channel = client.channels.get(data.channel_id) || await user.createDM();

	if (channel.messages.has(data.message_id)) return;

  const message = await channel.fetchMessage(data.message_id);
  
  const emoji = data.emoji.id ? `${data.emoji.name}:${data.emoji.id}` : data.emoji.name;
  // This gives us the reaction we need to emit the event properly, in top of the message object
  const reaction = message.reactions.get(emoji);
  // Adds the currently reacting user to the reaction's users collection.
  if (reaction) reaction.users.set(data.user_id, client.users.get(data.user_id));

	client.emit(events[event.t], reaction, user);
	//if (message.reactions.size === 1) message.reactions.delete(emojiKey);
});
*/
client.on("messageReactionAdd", async (reaction, user) => {
  const ready = await handleGatewayReaction(client, reaction, "add");
  if (!ready || !reaction.message.guild) {
    return;
  }
  const settings = client.getSettings(reaction.message.guild);
  reaction.settings = settings;
  //const level = client.permlevel(message);
  const exclusions = client.getExclusions(reaction.message.guild);
  const commandsToRun = client.messageEvents.filter(
    (cmd) =>
      cmd.help.eventType == "messageReactionAdd" &&
      !exclusions.includes(cmd.help.name) &&
      cmd.conf.enabled
  );
  commandsToRun.forEach((cmd) => {
    client.logger.log(`ran Event ${cmd.help.name}`, "cmd");
    cmd.run(reaction, user);
  });
});

client.on("messageReactionRemove", async (reaction, user) => {
  const ready = await handleGatewayReaction(client, reaction, "remove");
  if (!ready || !reaction.message.guild) {
    return;
  }
  const settings = client.getSettings(reaction.message.guild);
  reaction.settings = settings;
  //const level = client.permlevel(message);
  const exclusions = client.getExclusions(reaction.message.guild);
  const commandsToRun = client.messageEvents.filter(
    (cmd) =>
      cmd.help.eventType == "messageReactionRemove" &&
      !exclusions.includes(cmd.help.name) &&
      cmd.conf.enabled
  );
  commandsToRun.forEach((cmd) => {
    client.logger.log(`ran Event ${cmd.help.name}`, "cmd");
    cmd.run(reaction, user);
  });
});

client.on("messageReactionRemoveEmoji", (reaction) => {
  try {
    trackReactionRemoveEmoji(client, reaction);
  } catch (e) {
    client.logger.log(e, "error");
  }
});

client.on("messageReactionRemoveAll", (message) => {
  try {
    trackReactionRemoveAll(client, message);
  } catch (e) {
    client.logger.log(e, "error");
  }
});

client.on("messageDelete", (message) => {
  try {
    trackMessageDelete(client, message);
  } catch (e) {
    client.logger.log(e, "error");
  }
});

client.on("messageDeleteBulk", (messages, channel) => {
  try {
    trackMessageDeleteBulk(client, messages, channel);
  } catch (e) {
    client.logger.log(e, "error");
  }
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isAutocomplete()) {
    const command = client.slashcommands.get(interaction.commandName);
    if (!command) return;
    try {
      if (typeof command.autocomplete === "function") {
        await command.autocomplete(interaction);
      } else {
        await command.execute(interaction);
      }
    } catch (error) {
      client.logger.log(error, "error");
      if (!interaction.responded) {
        await interaction.respond([]).catch(() => {});
      }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  client.logger.log(`Slash Command ${interaction.commandName}`);
  const command = client.slashcommands.get(interaction.commandName);

  if (!command) return;

  noteSlashUse(client.usagePulse, interaction);

  try {
    await command.execute(interaction);
  } catch (error) {
    console.error(error);
    return interaction.reply({
      content: "There was an error while executing this command!",
      flags: MessageFlags.Ephemeral,
    });
  }
});

init();

client.on("threadDelete", (thread) => {
  client.chatExchanges?.endByThreadId(thread?.id);
});

client.on("threadUpdate", (_oldThread, newThread) => {
  if (newThread?.archived || newThread?.locked) {
    client.chatExchanges?.endByThreadId(newThread.id);
  }
});

client
  .on("disconnect", () => client.logger.warn("Bot is disconnecting..."))
  .on("reconnecting", () => client.logger.log("Bot reconnecting...", "log"))
  .on("error", (e) => client.logger.error(e))
  .on("warn", (info) => client.logger.warn(info));

function flushUsagePulse() {
  try {
    client.usagePulse?.flush();
  } catch {}
}

process.on("beforeExit", flushUsagePulse);
process.on("SIGTERM", () => {
  flushUsagePulse();
  process.exit(0);
});
process.on("SIGINT", () => {
  flushUsagePulse();
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  const errorMsg = err.stack.replace(new RegExp(`${__dirname}/`, "g"), "./");
  console.error("Uncaught Exception: ", errorMsg);
  flushUsagePulse();
  // Always best practice to let the code crash on uncaught exceptions.
  // Because you should be catching them anyway.
  process.exit(1);
});

process.on("unhandledRejection", (err) => {
  console.error("Uncaught Promise Error: ", err);
});
