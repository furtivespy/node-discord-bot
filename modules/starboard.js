import {
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  ContainerBuilder,
  EmbedBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  PermissionsBitField,
  RESTJSONErrorCodes,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StickerFormatType,
  TextDisplayBuilder,
} from "discord.js";
import {
  MAX_V2_TEXT_CHARS,
  extractV2Text,
  hasComponentsV2Flag,
  isHttpUrl,
  truncateText,
  walkV2Components,
} from "./DiscordV2.js";

const DEFAULT_STARBOARD_DATA = Object.freeze({
  starboardChannel: undefined,
  starboardChannelId: undefined,
  starEmoji: "⭐",
  useAllEmoji: true,
  minimumStarCount: 3,
});

const IGNORED_REACTIONS = Object.freeze(["🅰️", "🅱️"]);
const STARBOARD_ACCENT_COLOR = 15133822;
const MAX_STARBOARD_IMAGES = 10;
const MAX_OTHER_ATTACHMENT_LINKS = 5;
const MAX_MEDIA_DESCRIPTION_CHARS = 1024;
const MAX_LEGACY_EMBED_DESCRIPTION = 4096;
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|gif|webp|avif)$/i;
const starboardQueues = new Map();

function enqueueStarboardWork(key, task) {
  const previous = starboardQueues.get(key) || Promise.resolve();
  const next = previous.then(task, task);
  const cleanup = () => {
    if (starboardQueues.get(key) === next) {
      starboardQueues.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  starboardQueues.set(key, next);
  return next;
}

function isNsfwChannel(channel) {
  return Boolean(channel?.nsfw || channel?.parent?.nsfw);
}

function isValidReactionCount(count) {
  return typeof count === "number" && Number.isFinite(count);
}

function getStarboardConfig(client, guild) {
  return {
    ...DEFAULT_STARBOARD_DATA,
    ...(client.getGameData(guild, "STARBOARD") || {}),
  };
}

function getReactionEmoji(reaction) {
  return reaction?.emoji ?? reaction?._emoji ?? null;
}

function formatReactionEmoji(emoji) {
  if (!emoji) return "";
  if (emoji.id) {
    return `<${emoji.animated ? "a" : ""}:${emoji.name || "emoji"}:${emoji.id}>`;
  }
  return String(emoji.name || emoji);
}

function isStarEmojiMatch(emoji, starboardData) {
  if (!emoji?.name || IGNORED_REACTIONS.includes(emoji.name)) {
    return false;
  }
  if (starboardData.useAllEmoji) {
    return true;
  }
  const configured = starboardData.starEmoji;
  if (!configured) {
    return false;
  }
  return (
    emoji.name === configured ||
    formatReactionEmoji(emoji) === configured ||
    String(emoji) === configured
  );
}

async function resolveStarboardChannel(guild, starboardData, botUser) {
  if (!starboardData.starboardChannel && !starboardData.starboardChannelId) {
    return null;
  }
  const channelId = starboardData.starboardChannelId;
  if (!channelId || !guild?.channels) {
    return null;
  }

  let starChan =
    guild.channels.cache?.get?.(channelId) ??
    guild.channels.cache?.find?.((c) => c.id === channelId) ??
    null;

  if (!starChan && typeof guild.channels.fetch === "function") {
    starChan = await guild.channels.fetch(channelId).catch(() => null);
  }

  if (!starChan) {
    return null;
  }

  const perms = starChan.permissionsFor?.(botUser);
  if (!perms?.has(PermissionsBitField.Flags.SendMessages)) {
    return null;
  }

  return starChan;
}

function toIterable(collectionOrArray) {
  if (!collectionOrArray) return [];
  if (Array.isArray(collectionOrArray)) return collectionOrArray;
  if (typeof collectionOrArray.values === "function") {
    return Array.from(collectionOrArray.values());
  }
  return [];
}

function hasImageExtension(nameOrUrl) {
  if (typeof nameOrUrl !== "string" || nameOrUrl.length === 0) return false;
  try {
    const pathname = isHttpUrl(nameOrUrl)
      ? new URL(nameOrUrl).pathname
      : nameOrUrl.split("?")[0];
    return IMAGE_EXTENSION_RE.test(pathname);
  } catch {
    return IMAGE_EXTENSION_RE.test(nameOrUrl.split("?")[0]);
  }
}

function isImageAttachment(attachment) {
  if (!attachment || typeof attachment !== "object") return false;
  if (
    typeof attachment.contentType === "string" &&
    attachment.contentType.toLowerCase().startsWith("image/")
  ) {
    return true;
  }
  return hasImageExtension(attachment.name || attachment.url || "");
}

function resolveMediaUrl(rawUrl, attachmentByName) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("attachment://")) {
    const fileName = trimmed.slice("attachment://".length);
    const attachment = attachmentByName.get(fileName);
    if (attachment && isHttpUrl(attachment.url)) {
      return attachment.url;
    }
    return null;
  }
  return isHttpUrl(trimmed) ? trimmed : null;
}

function resolveUnfurledMediaUrl(media, attachmentByName) {
  if (!media || typeof media !== "object") return null;
  return (
    resolveMediaUrl(media.url, attachmentByName) ||
    resolveMediaUrl(media.proxyURL, attachmentByName) ||
    resolveMediaUrl(media.proxy_url, attachmentByName) ||
    null
  );
}

function extractEmbedText(embed) {
  if (!embed || typeof embed !== "object") return "";
  const parts = [];
  if (typeof embed.title === "string" && embed.title.trim().length > 0) {
    const title = embed.title.trim();
    parts.push(isHttpUrl(embed.url) ? `**[${title}](${embed.url})**` : `**${title}**`);
  }
  if (typeof embed.description === "string" && embed.description.trim().length > 0) {
    parts.push(embed.description.trim());
  }
  if (Array.isArray(embed.fields) && embed.fields.length > 0) {
    const fieldLines = embed.fields
      .filter((f) => f && (f.name || f.value))
      .map((f) => {
        const name = String(f.name ?? "").trim();
        const value = String(f.value ?? "").trim();
        if (name && value) return `**${name}:** ${value}`;
        return name || value;
      })
      .filter(Boolean);
    if (fieldLines.length > 0) {
      parts.push(fieldLines.join("\n"));
    }
  }
  return parts.join("\n");
}

function extractFromMessageLike(source, { isSnapshot = false, state } = {}) {
  const shared = state || {
    images: [],
    seenImageUrls: new Set(),
    otherAttachments: [],
    seenOtherUrls: new Set(),
  };

  const addImage = (url, { description, spoiler } = {}) => {
    if (!url || !isHttpUrl(url)) return;
    if (shared.seenImageUrls.has(url) || shared.images.length >= MAX_STARBOARD_IMAGES) {
      return;
    }
    shared.seenImageUrls.add(url);
    shared.images.push({
      url,
      description:
        typeof description === "string" && description.trim().length > 0
          ? description.trim()
          : undefined,
      spoiler: Boolean(spoiler),
    });
  };

  const addOtherAttachment = (name, url) => {
    if (!url || !isHttpUrl(url) || shared.seenOtherUrls.has(url)) return;
    shared.seenOtherUrls.add(url);
    shared.otherAttachments.push({
      name: typeof name === "string" && name.trim().length > 0 ? name.trim() : "attachment",
      url,
    });
  };

  const attachments = toIterable(source?.attachments);
  const attachmentByName = new Map();
  for (const att of attachments) {
    if (att?.name) {
      attachmentByName.set(att.name, att);
    }
  }

  const textParts = [];
  const directContent =
    typeof source?.content === "string" ? source.content.trim() : "";
  if (directContent.length > 0) {
    textParts.push(directContent);
  }

  // 1. Components V2 text & media (MediaGallery, Thumbnail, File)
  if (Array.isArray(source?.components) && source.components.length > 0) {
    const v2Text = extractV2Text(source.components)
      .map((t) => String(t).trim())
      .filter(Boolean)
      .join("\n");
    if (v2Text.length > 0) {
      textParts.push(v2Text);
    }

    walkV2Components(source.components, (comp) => {
      if (comp.type === ComponentType.MediaGallery && Array.isArray(comp.items)) {
        for (const item of comp.items) {
          const url = resolveUnfurledMediaUrl(item?.media, attachmentByName);
          if (url) {
            addImage(url, {
              description: item?.description,
              spoiler: item?.spoiler,
            });
          }
        }
      } else if (comp.type === ComponentType.Thumbnail) {
        const url = resolveUnfurledMediaUrl(comp?.media, attachmentByName);
        if (url) {
          addImage(url, {
            description: comp?.description,
            spoiler: comp?.spoiler,
          });
        }
      } else if (comp.type === ComponentType.File) {
        const rawFileUrl = comp?.file?.url;
        const resolvedUrl = resolveUnfurledMediaUrl(comp?.file, attachmentByName);
        if (resolvedUrl) {
          const fileName =
            typeof rawFileUrl === "string" && rawFileUrl.startsWith("attachment://")
              ? rawFileUrl.slice("attachment://".length)
              : comp?.name || "file";
          const matchedAtt = attachmentByName.get(fileName);
          if (
            (matchedAtt && isImageAttachment(matchedAtt)) ||
            hasImageExtension(fileName) ||
            hasImageExtension(resolvedUrl)
          ) {
            addImage(resolvedUrl, { spoiler: comp?.spoiler });
          } else {
            addOtherAttachment(fileName, resolvedUrl);
          }
        }
      }
    });
  }

  // 2. Direct attachments (all images + links for non-image files)
  for (const att of attachments) {
    if (!att || !isHttpUrl(att.url)) continue;
    if (isImageAttachment(att)) {
      addImage(att.url, {
        description: att.description,
        spoiler: att.spoiler,
      });
    } else {
      addOtherAttachment(att.name || "attachment", att.url);
    }
  }

  // 3. Legacy embeds (all embeds)
  if (Array.isArray(source?.embeds) && source.embeds.length > 0) {
    for (const embed of source.embeds) {
      if (!embed || typeof embed !== "object") continue;

      const embedType = embed.data?.type ?? embed.type;

      if (embed.image?.url) {
        addImage(embed.image.url);
      }
      if (embed.thumbnail?.url) {
        addImage(embed.thumbnail.url);
      }
      if (embedType === "image" && embed.url) {
        addImage(embed.url);
      }

      const shouldExtractText =
        directContent.length === 0 || embedType === "rich";
      if (shouldExtractText) {
        const embedText = extractEmbedText(embed);
        if (embedText.length > 0 && embedText !== directContent) {
          textParts.push(embedText);
        }
      }
    }
  }

  // 4. Stickers (renderable image stickers or fallback label)
  const stickers = toIterable(source?.stickers);
  for (const sticker of stickers) {
    if (!sticker) continue;
    if (
      sticker.format !== StickerFormatType.Lottie &&
      typeof sticker.url === "string" &&
      isHttpUrl(sticker.url)
    ) {
      addImage(sticker.url, { description: sticker.name });
    } else if (textParts.length === 0 && shared.images.length === 0 && sticker.name) {
      textParts.push(`*Sticker: ${sticker.name}*`);
    }
  }

  // 5. Forwarded messages (Discord messageSnapshots)
  if (!isSnapshot) {
    const snapshots = toIterable(source?.messageSnapshots);
    for (const snapshot of snapshots) {
      const nested = extractFromMessageLike(snapshot, {
        isSnapshot: true,
        state: shared,
      });
      if (nested.text.length > 0) {
        textParts.push(`↪️ *Forwarded*\n${nested.text}`);
      }
    }
  }

  // 6. Non-image attachment links (videos, audio, PDFs)
  if (!isSnapshot && shared.otherAttachments.length > 0) {
    const shown = shared.otherAttachments.slice(0, MAX_OTHER_ATTACHMENT_LINKS);
    const links = shown.map((att) => `📎 [${att.name}](${att.url})`);
    const extraCount = shared.otherAttachments.length - shown.length;
    if (extraCount > 0) {
      links.push(`… and ${extraCount} more attachment${extraCount === 1 ? "" : "s"}`);
    }
    textParts.push(links.join("\n"));
  }

  return {
    text: textParts.join("\n\n").trim(),
    images: shared.images,
    otherAttachments: shared.otherAttachments,
    isNsfw: false,
  };
}

function extractStarredMessageContent(msg, { isNsfw = isNsfwChannel(msg?.channel) } = {}) {
  if (isNsfw) {
    return {
      text: isHttpUrl(msg?.url) ? `[NSFW Post](${msg.url})` : "[NSFW Post]",
      images: [],
      otherAttachments: [],
      isNsfw: true,
    };
  }
  return extractFromMessageLike(msg);
}

function getAuthorDisplayName(msg) {
  return (
    msg?.member?.displayName ||
    msg?.author?.displayName ||
    msg?.author?.username ||
    "Unknown"
  );
}

function getMessageUnixTimestamp(msg) {
  if (msg?.createdTimestamp && Number.isFinite(msg.createdTimestamp)) {
    return Math.floor(msg.createdTimestamp / 1000);
  }
  if (msg?.createdAt instanceof Date && Number.isFinite(msg.createdAt.getTime())) {
    return Math.floor(msg.createdAt.getTime() / 1000);
  }
  return null;
}

function buildStarboardV2Payload({
  message,
  emoji,
  count,
  isNsfw = isNsfwChannel(message?.channel),
}) {
  const extracted = extractStarredMessageContent(message, { isNsfw });
  const emojiDisplay = formatReactionEmoji(emoji);
  const authorName = getAuthorDisplayName(message);
  const channelName = message?.channel?.name ? `#${message.channel.name}` : "#unknown";
  const unixTs = getMessageUnixTimestamp(message);
  const metaLine = unixTs ? `-# in ${channelName} • <t:${unixTs}:f>` : `-# in ${channelName}`;
  const headerText = truncateText(
    `### ${emojiDisplay} × ${count} • ${authorName}\n${metaLine}`,
    MAX_V2_TEXT_CHARS
  );

  const container = new ContainerBuilder().setAccentColor(STARBOARD_ACCENT_COLOR);

  if (isHttpUrl(message?.url)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText))
      .setButtonAccessory(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel("Jump to message")
          .setURL(message.url)
      );
    container.addSectionComponents(headerSection);
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));
  }

  const rawBody =
    extracted.text.length > 0
      ? extracted.text
      : extracted.images.length === 0
        ? "--"
        : "";

  const bodyBudget = Math.max(0, MAX_V2_TEXT_CHARS - headerText.length);
  const bodyText = rawBody.length > 0 ? truncateText(rawBody, bodyBudget) : "";

  if (bodyText.length > 0 || extracted.images.length > 0) {
    container.addSeparatorComponents(
      new SeparatorBuilder()
        .setDivider(true)
        .setSpacing(SeparatorSpacingSize.Small)
    );
  }

  if (bodyText.length > 0) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyText));
  }

  if (extracted.images.length > 0) {
    const gallery = new MediaGalleryBuilder();
    for (const img of extracted.images.slice(0, MAX_STARBOARD_IMAGES)) {
      const item = new MediaGalleryItemBuilder().setURL(img.url);
      if (img.description) {
        item.setDescription(truncateText(img.description, MAX_MEDIA_DESCRIPTION_CHARS));
      }
      if (img.spoiler) {
        item.setSpoiler(true);
      }
      gallery.addItems(item);
    }
    container.addMediaGalleryComponents(gallery);
  }

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function buildStarboardLegacyPayload({
  message,
  emoji,
  count,
  isNsfw = isNsfwChannel(message?.channel),
}) {
  const extracted = extractStarredMessageContent(message, { isNsfw });
  const emojiDisplay = formatReactionEmoji(emoji);
  const authorName = getAuthorDisplayName(message);
  const avatarUrl =
    typeof message?.author?.displayAvatarURL === "function"
      ? message.author.displayAvatarURL()
      : undefined;
  const channelName = message?.channel?.name || "unknown";

  const embed = new EmbedBuilder()
    .setColor(STARBOARD_ACCENT_COLOR)
    .setAuthor({
      name: authorName,
      iconURL: isHttpUrl(avatarUrl) ? avatarUrl : undefined,
      url: isHttpUrl(message?.url) ? message.url : undefined,
    })
    .setFooter({ text: `in #${channelName}` })
    .addFields({
      name: "Source",
      value: isHttpUrl(message?.url) ? `[link](${message.url})` : "--",
    });

  if (message?.createdAt) {
    embed.setTimestamp(message.createdAt);
  }

  const firstImage = extracted.images[0];
  if (firstImage?.url) {
    embed.setImage(firstImage.url);
  }

  if (extracted.text.length > 0) {
    embed.setDescription(truncateText(extracted.text, MAX_LEGACY_EMBED_DESCRIPTION));
  } else if (!firstImage) {
    embed.setDescription("--");
  }

  return {
    content: `${emojiDisplay}x${count}`,
    embeds: [embed],
    allowedMentions: { parse: [] },
  };
}

function buildStarboardEditPayload(starPost, context) {
  return hasComponentsV2Flag(starPost)
    ? buildStarboardV2Payload(context)
    : buildStarboardLegacyPayload(context);
}

function isUnknownMessageError(err) {
  const code = err?.code ?? err?.status ?? err?.httpStatus;
  return code === RESTJSONErrorCodes.UnknownMessage || code === 404;
}

async function handleStarboardAdd(client, reaction) {
  const emoji = getReactionEmoji(reaction);
  if (!emoji) return;

  const guild = reaction.message?.guild;
  if (!guild) return;

  const starboardData = getStarboardConfig(client, guild);
  if (!isStarEmojiMatch(emoji, starboardData)) return;
  if (!isValidReactionCount(reaction.count)) return;
  if (reaction.count < starboardData.minimumStarCount) return;

  const starChan = await resolveStarboardChannel(guild, starboardData, client.user);
  if (!starChan) return;

  const emojiKey = emoji.name;
  const queueKey = `${guild.id}:${reaction.message.id}:${emojiKey}`;

  await enqueueStarboardWork(queueKey, async () => {
    const db = client.getDatabase(guild.id);
    let starMsg = db.starboardFind(reaction.message.id, emojiKey);

    const msg = await reaction.message.fetch();
    const isNsfw =
      isNsfwChannel(reaction.message.channel) || isNsfwChannel(msg?.channel);
    const context = {
      message: msg,
      emoji,
      count: reaction.count,
      isNsfw,
    };

    if (starMsg) {
      let starPost = null;
      try {
        starPost = await starChan.messages.fetch(starMsg.starMessage);
      } catch (err) {
        if (isUnknownMessageError(err)) {
          db.starboardDelete(starMsg.starMessage);
          starMsg = null;
        } else {
          throw err;
        }
      }

      if (starPost) {
        await starPost.edit(buildStarboardEditPayload(starPost, context));
        return;
      }
    }

    const newStarMsg = await starChan.send(buildStarboardV2Payload(context));

    db.starboardAdd({
      message: msg.id,
      starMessage: newStarMsg.id,
      startype: emojiKey,
    });
  });
}

async function handleStarboardRemove(client, reaction) {
  const emoji = getReactionEmoji(reaction);
  if (!emoji || IGNORED_REACTIONS.includes(emoji.name)) return;

  const guild = reaction.message?.guild;
  if (!guild) return;

  if (!isValidReactionCount(reaction.count)) return;

  const starboardData = getStarboardConfig(client, guild);
  const starChan = await resolveStarboardChannel(guild, starboardData, client.user);
  if (!starChan) return;

  const emojiKey = emoji.name;
  const queueKey = `${guild.id}:${reaction.message.id}:${emojiKey}`;

  await enqueueStarboardWork(queueKey, async () => {
    const db = client.getDatabase(guild.id);
    const starMsg = db.starboardFind(reaction.message.id, emojiKey);
    if (!starMsg) return;

    let starPost = null;
    try {
      starPost = await starChan.messages.fetch(starMsg.starMessage);
    } catch (err) {
      if (isUnknownMessageError(err)) {
        db.starboardDelete(starMsg.starMessage);
        return;
      }
      throw err;
    }

    if (reaction.count < starboardData.minimumStarCount) {
      try {
        await starPost.delete();
      } catch (err) {
        if (!isUnknownMessageError(err)) {
          throw err;
        }
      }
      db.starboardDelete(starMsg.starMessage);
      return;
    }

    const msg = await reaction.message.fetch();
    const isNsfw =
      isNsfwChannel(reaction.message.channel) || isNsfwChannel(msg?.channel);

    await starPost.edit(
      buildStarboardEditPayload(starPost, {
        message: msg,
        emoji,
        count: reaction.count,
        isNsfw,
      })
    );
  });
}

export {
  DEFAULT_STARBOARD_DATA,
  IGNORED_REACTIONS,
  STARBOARD_ACCENT_COLOR,
  MAX_STARBOARD_IMAGES,
  getStarboardConfig,
  getReactionEmoji,
  formatReactionEmoji,
  isStarEmojiMatch,
  resolveStarboardChannel,
  extractStarredMessageContent,
  buildStarboardV2Payload,
  buildStarboardLegacyPayload,
  handleStarboardAdd,
  handleStarboardRemove,
};
