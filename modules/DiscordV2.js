import { ComponentType, MessageFlags } from "discord.js";

const MAX_V2_TEXT_CHARS = 4000;
const MAX_V2_COMPONENTS = 40;
const MAX_MESSAGE_FILES = 10;
const MAX_COLLAPSIBLE_LABEL = 100;
const MAX_COLLAPSIBLE_DESCRIPTION = 100;
const MAX_BUTTON_URL_LENGTH = 512;
const MAX_MARKDOWN_LINK_URL_LENGTH = 1000;

function truncateText(text, maxLength) {
  const str = String(text ?? "");
  if (maxLength <= 0) return "";
  if (str.length <= maxLength) return str;
  if (maxLength <= 3) return str.slice(0, maxLength);
  return `${str.slice(0, maxLength - 3)}...`;
}

/**
 * Truncates a newline-delimited list on whole-line boundaries so Discord
 * timestamps (`<t:...:R>`) and markdown links (`[text](url)`) are never sliced
 * mid-tag. Appends `… and N more` when lines are omitted.
 */
function truncateLines(input, maxLength) {
  if (maxLength <= 0) return "";
  const lines = Array.isArray(input)
    ? input.map((line) => String(line ?? ""))
    : String(input ?? "").split("\n");

  if (lines.length === 0) return "";

  const full = lines.join("\n");
  if (full.length <= maxLength) return full;

  const kept = [];
  let usedChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const remaining = lines.length - (i + 1);
    const suffix = remaining > 0 ? `\n… and ${remaining} more` : "";
    const nextUsed = kept.length > 0 ? usedChars + 1 + line.length : line.length;
    if (nextUsed + suffix.length <= maxLength) {
      kept.push(line);
      usedChars = nextUsed;
    } else {
      break;
    }
  }

  const omitted = lines.length - kept.length;
  if (omitted === 0) {
    return kept.join("\n");
  }
  if (kept.length > 0) {
    return `${kept.join("\n")}\n… and ${omitted} more`;
  }

  const fallback = `… and ${omitted} more`;
  if (fallback.length <= maxLength) {
    return fallback;
  }
  return truncateText(fallback, maxLength);
}

function allocateTextBudgets(sections, totalBudget) {
  const normalized = sections
    .map((section) => ({
      ...section,
      text: String(section.text ?? "").trim(),
    }))
    .filter((section) => section.text.length > 0);

  if (normalized.length === 0 || totalBudget <= 0) return [];

  const totalLength = normalized.reduce((sum, s) => sum + s.text.length, 0);
  if (totalLength <= totalBudget) {
    return normalized;
  }

  // Water-filling: shorter sections keep their full content while longer
  // sections split the remaining character budget evenly.
  const indexed = normalized.map((section, index) => ({ section, index }));
  indexed.sort((a, b) => a.section.text.length - b.section.text.length);

  let remainingBudget = totalBudget;
  const allocated = new Array(normalized.length);

  for (let i = 0; i < indexed.length; i++) {
    const remainingCount = indexed.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    const { section, index } = indexed[i];
    if (section.text.length <= share) {
      allocated[index] = section;
      remainingBudget -= section.text.length;
    } else if (share >= 1) {
      const text = section.lineBoundary
        ? truncateLines(section.text, share)
        : truncateText(section.text, share);
      if (text.length > 0) {
        allocated[index] = { ...section, text };
        remainingBudget -= text.length;
      } else {
        allocated[index] = null;
      }
    } else {
      allocated[index] = null;
    }
  }

  return allocated.filter(Boolean);
}

function toPlainComponent(component) {
  if (!component || typeof component !== "object") return null;
  if (typeof component.toJSON === "function") {
    try {
      return component.toJSON();
    } catch {
      // Fall back to builder internals if an incomplete builder throws in toJSON().
    }
  }
  if (component.data && typeof component.data === "object") {
    return {
      ...component.data,
      components: component.components ?? component.data.components,
      items: component.items ?? component.data.items,
      accessory: component.accessory ?? component.data.accessory,
    };
  }
  return component;
}

function walkV2Components(components, visitor) {
  const walk = (raw) => {
    const comp = toPlainComponent(raw);
    if (!comp) return;
    visitor(comp);
    if (comp.accessory) {
      walk(comp.accessory);
    }
    if (Array.isArray(comp.components)) {
      for (const child of comp.components) walk(child);
    }
    if (Array.isArray(comp.items)) {
      for (const item of comp.items) {
        if (Array.isArray(item?.components)) {
          for (const child of item.components) walk(child);
        }
      }
    }
  };
  for (const component of components || []) walk(component);
}

function countV2Components(components) {
  let count = 0;
  walkV2Components(components, () => {
    count += 1;
  });
  return count;
}

function countV2TextDisplayChars(components) {
  let chars = 0;
  walkV2Components(components, (comp) => {
    if (comp.type === ComponentType.TextDisplay && typeof comp.content === "string") {
      chars += comp.content.length;
    }
  });
  return chars;
}

function extractV2Text(components) {
  const extract = (raw) => {
    const comp = toPlainComponent(raw);
    if (!comp) return [];

    if (comp.type === ComponentType.TextDisplay) {
      return typeof comp.content === "string" && comp.content.length > 0 ? [comp.content] : [];
    }

    if (comp.type === ComponentType.Container || comp.type === ComponentType.Section) {
      const children = Array.isArray(comp.components) ? comp.components : [];
      return children.flatMap(extract);
    }

    if (comp.type === ComponentType.Collapsible) {
      const items = Array.isArray(comp.items) ? comp.items : [];
      return items.flatMap((item) => {
        const parts = [];
        if (typeof item?.label === "string" && item.label.length > 0) {
          parts.push(item.label);
        }
        if (typeof item?.description === "string" && item.description.length > 0) {
          parts.push(item.description);
        }
        if (Array.isArray(item?.components)) {
          parts.push(...item.components.flatMap(extract));
        }
        return parts;
      });
    }

    return [];
  };

  return (Array.isArray(components) ? components : []).flatMap(extract);
}

function hasComponentsV2Flag(messageOrPayload) {
  if (!messageOrPayload || typeof messageOrPayload !== "object") {
    return false;
  }
  const flags = messageOrPayload.flags;
  if (typeof flags?.has === "function") {
    return Boolean(flags.has(MessageFlags.IsComponentsV2));
  }
  if (Array.isArray(flags)) {
    return flags.includes(MessageFlags.IsComponentsV2);
  }
  if (typeof flags === "number" || typeof flags === "bigint") {
    return (BigInt(flags) & BigInt(MessageFlags.IsComponentsV2)) !== 0n;
  }
  return false;
}

function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isButtonUrl(rawUrl) {
  return isHttpUrl(rawUrl) && rawUrl.length <= MAX_BUTTON_URL_LENGTH;
}

function escapeMarkdownUrl(rawUrl) {
  return String(rawUrl ?? "")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
}

function sanitizeLinkLabel(text, maxLength = 200, fallback = "") {
  const cleaned = String(text ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
  const resolved = cleaned || String(fallback ?? "").trim();
  return truncateText(resolved, maxLength);
}

function formatMarkdownLink(label, url, maxLabelLength = 200, fallbackLabel = "Link") {
  const safeLabel = sanitizeLinkLabel(label, maxLabelLength, fallbackLabel);
  if (!safeLabel) return "";
  if (isHttpUrl(url) && url.length <= MAX_MARKDOWN_LINK_URL_LENGTH) {
    return `[${safeLabel}](${escapeMarkdownUrl(url)})`;
  }
  return safeLabel;
}

function buildV2Payload(components, { extraFlags = 0 } = {}) {
  const flags = extraFlags
    ? MessageFlags.IsComponentsV2 | extraFlags
    : MessageFlags.IsComponentsV2;
  return {
    components,
    flags,
    allowedMentions: { parse: [] },
  };
}

async function sendV2ErrorReply(interaction, components) {
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(buildV2Payload(components)).catch(() => {});
  } else {
    await interaction
      .reply(buildV2Payload(components, { extraFlags: MessageFlags.Ephemeral }))
      .catch(() => {});
  }
}

export {
  MAX_V2_TEXT_CHARS,
  MAX_V2_COMPONENTS,
  MAX_MESSAGE_FILES,
  MAX_COLLAPSIBLE_LABEL,
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_BUTTON_URL_LENGTH,
  MAX_MARKDOWN_LINK_URL_LENGTH,
  truncateText,
  truncateLines,
  allocateTextBudgets,
  toPlainComponent,
  walkV2Components,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  isHttpUrl,
  isButtonUrl,
  escapeMarkdownUrl,
  sanitizeLinkLabel,
  formatMarkdownLink,
  buildV2Payload,
  sendV2ErrorReply,
};
