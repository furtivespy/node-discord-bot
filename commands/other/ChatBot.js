import Command from '../../base/Command.js';
import { createChatExchangeTracker } from '../../modules/chatExchangeTracker.js';
import { splitForDiscord } from '../../modules/splitForDiscord.js';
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
        this.fallbackExchangeTracker = createChatExchangeTracker()
    }

    getExchangeTracker() {
        return this.client.chatExchanges || this.fallbackExchangeTracker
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
                const tracker = this.getExchangeTracker()
                const decision = tracker.classifyMessage(message, this.client.user.id)
                var responseChance = parseInt(message.settings.randRspPct)
                var respond = Math.floor(Math.random() * 100)
                if (decision.shouldReply) {
                    const exchange = tracker.beginReply(message, decision)
                    try {
                        const words = db.makeSentence(message.settings.markovLevel)
                        console.log("responding...")
                        const { contents, snapshot } = await this.client.geminiAI.buildContext(message, words)
                        const {response, imageResponse} = await this.client.geminiAI.generateContent(contents, snapshot)
                        const parts = response.split('||SEPARATE||').map(chunk => chunk.trim()).filter(Boolean)
                        const outbound = []
                        for (let i = 0; i < parts.length; i++) {
                            const processed = i === 0
                                ? keepFirstMentions(parts[i], snapshot.displayNamesById)
                                : replaceMentionsWithNicks(parts[i], snapshot.displayNamesById)
                            const thoughts = splitForDiscord(processed)
                            for (const thought of thoughts) {
                                outbound.push({
                                    content: thought,
                                    allowedMentions: mentionOptions(thought, i === 0)
                                })
                            }
                        }
                        const targetChannel = await tracker.resolveDeliveryChannel(
                            exchange,
                            message,
                            snapshot,
                            this.client
                        )
                        const sentIds = await deliverReply({
                            targetChannel,
                            fallbackChannel: message.channel,
                            outbound,
                            imageResponse,
                            exchange,
                            tracker,
                            logger: this.client.logger,
                        })
                        tracker.recordBotMessages(exchange, sentIds)
                    } finally {
                        tracker.finishReply(exchange)
                    }
                } else if (respond < responseChance) {
                    const words = db.makeSentence(message.settings.markovLevel)
                    await message.channel.send(words)
                }
            }
        } catch (e) {
            this.client.logger.log(e,'error')
        }
    }
}

async function deliverReply({
    targetChannel,
    fallbackChannel,
    outbound,
    imageResponse,
    exchange,
    tracker,
    logger,
}) {
    const sentIds = []
    let activeChannel = targetChannel
    let imageSent = false

    const handleThreadSendError = (err) => {
        logger?.log?.(
            `Failed to send chat reply in thread ${activeChannel?.id}: ${err?.message || err}; falling back to channel reply`,
            'warn'
        )
        if (err?.code === 10003 || err?.code === 50083) {
            tracker.endByThreadId(activeChannel?.id)
        } else {
            tracker.markThreadFailed(exchange)
        }
        activeChannel = fallbackChannel
    }

    for (const payload of outbound) {
        try {
            const sent = await activeChannel.send(payload)
            if (sent?.id) sentIds.push(sent.id)
        } catch (err) {
            if (activeChannel !== fallbackChannel) {
                handleThreadSendError(err)
                const sent = await activeChannel.send(payload)
                if (sent?.id) sentIds.push(sent.id)
            } else {
                throw err
            }
        }
    }

    if (imageResponse && !imageSent) {
        try {
            const sent = await activeChannel.send({ files: [imageResponse] })
            imageSent = true
            if (sent?.id) sentIds.push(sent.id)
        } catch (err) {
            if (activeChannel !== fallbackChannel) {
                handleThreadSendError(err)
                const sent = await activeChannel.send({ files: [imageResponse] })
                if (sent?.id) sentIds.push(sent.id)
            } else {
                throw err
            }
        }
    }

    return sentIds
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
