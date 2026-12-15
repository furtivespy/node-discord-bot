import { ChannelType, PermissionsBitField } from "discord.js";

export const DEFAULT_EXCHANGE_WINDOW_MS = 10 * 60 * 1000;
export const THREAD_REPLY_THRESHOLD = 3;
export const DISCORD_THREAD_NAME_MAX = 100;
const MAX_TRACKED_EXCHANGES = 500;

const THREAD_CHANNEL_TYPES = new Set([
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);

export function formatThreadName(displayName) {
  const raw = String(displayName ?? "");
  const cleaned = raw
    .replace(/<@!?\d+>/g, "")
    .replace(/<@&\d+>/g, "")
    .replace(/<#\d+>/g, "")
    .replace(/[*_~`|>]/g, "")
    .replace(/@(?:everyone|here)\b/gi, "")
    .replace(/(^|\s)#+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const label = cleaned || "user";
  return `Bender chat with ${label}`.slice(0, DISCORD_THREAD_NAME_MAX).trim();
}

export function resolveDisplayName(message, snapshot) {
  return (
    message?.member?.displayName ||
    snapshot?.displayNamesById?.get?.(String(message?.author?.id)) ||
    message?.author?.globalName ||
    message?.author?.username ||
    "user"
  );
}

export function isThreadChannel(channel) {
  if (!channel) return false;
  if (typeof channel.isThread === "function") {
    return Boolean(channel.isThread());
  }
  if (typeof channel.isThread === "boolean") {
    return channel.isThread;
  }
  return channel.type != null && THREAD_CHANNEL_TYPES.has(channel.type);
}

export function isThreadUsable(thread) {
  if (!thread) return false;
  if (thread.archived === true || thread.locked === true || thread.deleted === true) {
    return false;
  }
  return true;
}

export function canCreatePublicThread(message) {
  const channel = message?.channel;
  if (!channel) {
    return { ok: false, reason: "missing channel" };
  }
  if (isThreadChannel(channel)) {
    return { ok: false, reason: "already in a thread" };
  }
  if (
    (typeof channel.isDMBased === "function" && channel.isDMBased()) ||
    channel.type === ChannelType.DM ||
    channel.type === ChannelType.GroupDM
  ) {
    return { ok: false, reason: "DM channel" };
  }
  if (channel.type != null && channel.type !== ChannelType.GuildText) {
    return { ok: false, reason: `unsupported channel type (${channel.type})` };
  }

  const me = message.guild?.members?.me;
  if (me && typeof channel.permissionsFor === "function") {
    const perms = channel.permissionsFor(me);
    if (
      !perms ||
      !perms.has(PermissionsBitField.Flags.CreatePublicThreads) ||
      !perms.has(PermissionsBitField.Flags.SendMessagesInThreads)
    ) {
      return {
        ok: false,
        reason: "missing CreatePublicThreads or SendMessagesInThreads permission",
      };
    }
  }

  if (
    typeof message.startThread !== "function" &&
    typeof channel.threads?.create !== "function"
  ) {
    return { ok: false, reason: "channel does not support thread creation" };
  }

  return { ok: true };
}

function makeKey(guildId, channelId, userId) {
  return `${guildId}:${channelId}:${userId}`;
}

export function createChatExchangeTracker({
  windowMs = DEFAULT_EXCHANGE_WINDOW_MS,
  threshold = THREAD_REPLY_THRESHOLD,
  now = () => Date.now(),
} = {}) {
  const exchanges = new Map();
  const threadsById = new Map();

  function removeExchange(exchange) {
    if (!exchange) return;
    if (exchanges.get(exchange.key) === exchange) {
      exchanges.delete(exchange.key);
    }
    if (exchange.threadId && threadsById.get(exchange.threadId) === exchange) {
      threadsById.delete(exchange.threadId);
    }
  }

  function isExpired(exchange, currentTime) {
    if (!exchange) return true;
    if (exchange.inFlight > 0) return false;
    const referenceTime = exchange.lastBotReplyAt ?? exchange.startedAt;
    return currentTime - referenceTime > windowMs;
  }

  function pruneExpired(currentTime) {
    for (const exchange of exchanges.values()) {
      if (
        isExpired(exchange, currentTime) ||
        (exchange.thread && !isThreadUsable(exchange.thread))
      ) {
        removeExchange(exchange);
      }
    }
    if (exchanges.size > MAX_TRACKED_EXCHANGES) {
      const oldest = [...exchanges.values()]
        .filter((ex) => ex.inFlight === 0)
        .sort(
          (a, b) =>
            (a.lastBotReplyAt ?? a.startedAt) - (b.lastBotReplyAt ?? b.startedAt)
        );
      for (const exchange of oldest) {
        if (exchanges.size <= MAX_TRACKED_EXCHANGES) break;
        removeExchange(exchange);
      }
    }
  }

  function classifyMessage(message, botId) {
    const currentTime = now();
    const guildId = message?.guild?.id ? String(message.guild.id) : null;
    const channelId = message?.channel?.id ? String(message.channel.id) : null;
    const userId = message?.author?.id ? String(message.author.id) : null;
    const botIdStr = botId != null ? String(botId) : null;

    if (!guildId || !channelId || !userId || !botIdStr) {
      return { shouldReply: false, exchange: null, inThread: false, isContinuation: false };
    }

    const inThread = isThreadChannel(message.channel);
    const mentionsBot = Boolean(message.mentions?.users?.has?.(botIdStr));
    const refId = message.reference?.messageId ? String(message.reference.messageId) : null;
    const repliedUserId = message.mentions?.repliedUser?.id
      ? String(message.mentions.repliedUser.id)
      : null;

    if (inThread) {
      const threadExchange = threadsById.get(channelId);
      if (threadExchange) {
        if (
          isExpired(threadExchange, currentTime) ||
          !isThreadUsable(message.channel) ||
          !isThreadUsable(threadExchange.thread)
        ) {
          removeExchange(threadExchange);
        } else if (threadExchange.userId === userId) {
          return {
            shouldReply: true,
            exchange: threadExchange,
            inThread: true,
            isContinuation: true,
          };
        }
      }
      return {
        shouldReply: mentionsBot,
        exchange: null,
        inThread: true,
        isContinuation: false,
      };
    }

    const key = makeKey(guildId, channelId, userId);
    let existing = exchanges.get(key) || null;
    if (
      existing &&
      (isExpired(existing, currentTime) ||
        (existing.thread && !isThreadUsable(existing.thread)))
    ) {
      removeExchange(existing);
      existing = null;
    }

    const repliesToExchangeBot = Boolean(
      existing &&
        ((refId && existing.botMessageIds.has(refId)) ||
          (existing.replyCount > 0 &&
            existing.botMessageIds.size === 0 &&
            repliedUserId === botIdStr))
    );

    if (existing && (mentionsBot || repliesToExchangeBot)) {
      return {
        shouldReply: true,
        exchange: existing,
        inThread: false,
        isContinuation: true,
      };
    }

    if (mentionsBot) {
      return {
        shouldReply: true,
        exchange: null,
        inThread: false,
        isContinuation: false,
      };
    }

    return { shouldReply: false, exchange: null, inThread: false, isContinuation: false };
  }

  function beginReply(message, decision) {
    if (!decision?.shouldReply) return null;
    if (decision.inThread) {
      if (decision.exchange) {
        decision.exchange.inFlight += 1;
        return decision.exchange;
      }
      return null;
    }

    const currentTime = now();
    pruneExpired(currentTime);

    const guildId = String(message.guild.id);
    const channelId = String(message.channel.id);
    const userId = String(message.author.id);
    const key = makeKey(guildId, channelId, userId);

    let exchange = decision.exchange;
    if (!exchange) {
      exchange = exchanges.get(key) || null;
      if (
        exchange &&
        (isExpired(exchange, currentTime) ||
          (exchange.thread && !isThreadUsable(exchange.thread)))
      ) {
        removeExchange(exchange);
        exchange = null;
      }
    }

    if (!exchange) {
      exchange = {
        key,
        guildId,
        channelId,
        parentChannel: message.channel,
        userId,
        replyCount: 0,
        inFlight: 0,
        startedAt: currentTime,
        lastBotReplyAt: null,
        botMessageIds: new Set(),
        thread: null,
        threadId: null,
        pendingThread: null,
        threadFailed: false,
      };
      exchanges.set(key, exchange);
    }

    exchange.inFlight += 1;
    return exchange;
  }

  function finishReply(exchange) {
    if (!exchange) return;
    exchange.inFlight = Math.max(0, exchange.inFlight - 1);
    if (exchange.inFlight === 0 && exchange.replyCount === 0) {
      removeExchange(exchange);
    }
  }

  async function resolveDeliveryChannel(exchange, message, snapshot, client) {
    if (!exchange) {
      return message.channel;
    }

    if (isThreadChannel(message.channel)) {
      exchange.replyCount += 1;
      return message.channel;
    }

    exchange.replyCount += 1;

    if (exchange.replyCount < threshold) {
      return message.channel;
    }

    if (exchange.thread) {
      if (isThreadUsable(exchange.thread)) {
        return exchange.thread;
      }
      removeExchange(exchange);
      return message.channel;
    }

    if (exchange.pendingThread) {
      const thread = await exchange.pendingThread;
      return thread && isThreadUsable(thread) ? thread : message.channel;
    }

    if (exchange.threadFailed) {
      return message.channel;
    }

    exchange.pendingThread = (async () => {
      const check = canCreatePublicThread(message);
      if (!check.ok) {
        client?.logger?.log?.(
          `Cannot create chat thread in channel ${message.channel?.id}: ${check.reason}; falling back to channel reply`,
          "warn"
        );
        exchange.threadFailed = true;
        return null;
      }

      const threadName = formatThreadName(resolveDisplayName(message, snapshot));
      let thread = null;
      let startError = null;

      if (typeof message.startThread === "function") {
        try {
          thread = await message.startThread({ name: threadName });
        } catch (err) {
          startError = err;
        }
      }

      if (!thread && typeof message.channel?.threads?.create === "function") {
        try {
          thread = await message.channel.threads.create({
            name: threadName,
            type: ChannelType.PublicThread,
          });
        } catch (err) {
          startError = err;
        }
      }

      if (!thread) {
        client?.logger?.log?.(
          `Failed to create chat thread in channel ${message.channel?.id}: ${
            startError?.message || startError || "unknown error"
          }; falling back to channel reply`,
          "warn"
        );
        exchange.threadFailed = true;
        return null;
      }

      exchange.thread = thread;
      exchange.threadId = String(thread.id);
      threadsById.set(exchange.threadId, exchange);

      if (typeof message.channel?.send === "function") {
        try {
          const pointerMsg = await message.channel.send({
            content: `Continuing in <#${thread.id}>`,
            allowedMentions: { parse: [] },
          });
          if (pointerMsg?.id) {
            exchange.botMessageIds.add(String(pointerMsg.id));
          }
        } catch (pointerErr) {
          client?.logger?.log?.(
            `Failed to post thread pointer in channel ${message.channel?.id}: ${
              pointerErr?.message || pointerErr
            }`,
            "warn"
          );
        }
      }

      return thread;
    })();

    try {
      const thread = await exchange.pendingThread;
      return thread && isThreadUsable(thread) ? thread : message.channel;
    } finally {
      exchange.pendingThread = null;
    }
  }

  function recordBotMessages(exchange, messageIds) {
    if (!exchange) return;
    exchange.lastBotReplyAt = now();
    for (const id of messageIds || []) {
      if (id != null) {
        exchange.botMessageIds.add(String(id));
      }
    }
  }

  function markThreadFailed(exchange) {
    if (!exchange) return;
    if (exchange.threadId && threadsById.get(exchange.threadId) === exchange) {
      threadsById.delete(exchange.threadId);
    }
    exchange.thread = null;
    exchange.threadId = null;
    exchange.threadFailed = true;
  }

  function endByThreadId(threadId) {
    if (threadId == null) return;
    const exchange = threadsById.get(String(threadId));
    if (exchange) {
      removeExchange(exchange);
    }
  }

  function getExchange(guildId, channelId, userId) {
    return exchanges.get(makeKey(String(guildId), String(channelId), String(userId))) || null;
  }

  return {
    classifyMessage,
    beginReply,
    finishReply,
    resolveDeliveryChannel,
    recordBotMessages,
    markThreadFailed,
    endByThreadId,
    getExchange,
  };
}
