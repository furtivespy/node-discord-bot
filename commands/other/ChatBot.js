import Command from '../../base/Command.js';
import { splitForDiscord } from '../../modules/splitForDiscord.js';
import {
    evaluateUnpromptedReply,
    resolvePersonalityConfig,
} from '../../modules/personalityConfig.js';
class Chatbot extends Command {
    constructor(client){
        super(client, {
            name: "chatbot",
            description: "Bot Chats With you",
            category: "Other",
            usage: "Under Construction",
            enabled: true,
            guildOnly: true,
            allMessages: true,
            showHelp: true,
            aliases: ["chat"],
            permLevel: "User"
          })
        this.unpromptedCooldowns = new Map()
    }

    async sendAiReply(message, words) {
        const { contents, snapshot } = await this.client.geminiAI.buildContext(message, words)
        const {response, imageResponse} = await this.client.geminiAI.generateContent(contents, snapshot)
        const parts = response.split('||SEPARATE||').map(chunk => chunk.trim()).filter(Boolean)
        for (let i = 0; i < parts.length; i++) {
            const processed = i === 0
                ? keepFirstMentions(parts[i], snapshot.displayNamesById)
                : replaceMentionsWithNicks(parts[i], snapshot.displayNamesById)
            const thoughts = splitForDiscord(processed)
            for (const thought of thoughts) {
                await message.channel.send({
                    content: thought,
                    allowedMentions: mentionOptions(thought, i === 0)
                })
            }
        }
        if (imageResponse) {
            await message.channel.send({files: [imageResponse]})
        }
    }

    async run (message, args, level) {
        try {
            if(message.command && (message.command == "chatbot" || message.command == "chat")) {

            } else {
                if (message.system) {
                    return
                }
                var fullText = message.content.trim().toLowerCase()
                var db = this.client.getDatabase(message.guild.id)
                const skipChannels = this.client.getSkipChannels(message.guild)
                if (fullText.length > 0 && !message.channel.nsfw) {
                    if (!skipChannels.includes(message.channel.id)) {
                    db.markovInput(fullText)
                    this.client.logger.log(`recording text starting with ${fullText.substring(0,20)}`,'log')
                    }
                }
                const mentioned = Boolean(message.mentions?.users?.has?.(this.client.user.id))
                if (mentioned) {
                    console.log("responding...")
                    const words = db.makeSentence(message.settings.markovLevel)
                    await this.sendAiReply(message, words)
                    return
                }

                const personalityConfig = resolvePersonalityConfig(message.settings)
                const cooldownKey = `${message.guild.id}:${message.channel.id}`
                const now = Date.now()
                const lastReplyAt = this.unpromptedCooldowns.get(cooldownKey) || 0
                const decision = evaluateUnpromptedReply({
                    config: personalityConfig,
                    channelId: message.channel.id,
                    now,
                    lastReplyAt,
                })
                if (decision.allow) {
                    this.unpromptedCooldowns.set(cooldownKey, now)
                    console.log("responding unprompted...")
                    const words = db.makeSentence(message.settings.markovLevel)
                    await this.sendAiReply(message, words)
                }
            }
        } catch (e) {
            this.client.logger.log(e,'error')
        }
    }
}

const USER_MENTION = /<@!?(\d+)>/g

function nickFor(nicks, userId) {
    return nicks?.get?.(String(userId)) || userId
}

function keepFirstMentions(text, nicks) {
    const seen = new Set()
    return text.replace(USER_MENTION, (match, id) => {
        if (seen.has(id)) return nickFor(nicks, id)
        seen.add(id)
        return match
    })
}

function replaceMentionsWithNicks(text, nicks) {
    return text.replace(USER_MENTION, (_, id) => nickFor(nicks, id))
}

function mentionOptions(text, allowUserPings) {
    if (!allowUserPings) {
        return { parse: [], users: [] }
    }
    const users = [...new Set([...text.matchAll(USER_MENTION)].map((match) => match[1]))]
    return { parse: [], users }
}

export default Chatbot
