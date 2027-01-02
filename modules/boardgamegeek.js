import { createCanvas, loadImage } from "canvas";
import {
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import { decode } from "he";
import find from "lodash/find.js";
import take from "lodash/take.js";
import TurndownService from "turndown";
import { parseBggDetailsXml, parseBggSearchXml } from "./bggXmlParser.js";
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  allocateTextBudgets,
  countV2Components,
  truncateText,
} from "./DiscordV2.js";

const BGG_ACCENT_COLOR = 0xff5100;

function escapeMarkdownLinkLabel(text) {
  return String(text ?? "").replace(/([\\[\]])/g, "\\$1");
}

function formatMarkdownLink(label, url, maxLabelLength) {
  const truncated = truncateText(label, maxLabelLength);
  let escaped = escapeMarkdownLinkLabel(truncated);
  if (escaped.length > maxLabelLength) {
    escaped = truncateText(escaped, maxLabelLength).replace(/\\+(?=\.\.\.$|$)/, "");
  }
  return `[${escaped}](${url})`;
}

function positiveOrFallback(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? value : fallback;
}

function formatNumericStat(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return "N/A";
  return num.toFixed(2);
}

function formatRange(min, max, suffix = "") {
  const hasMin = min !== undefined && min !== null && String(min) !== "" && Number(min) > 0;
  const hasMax = max !== undefined && max !== null && String(max) !== "" && Number(max) > 0;
  if (!hasMin && !hasMax) return "N/A";
  if (hasMin && hasMax && String(min) === String(max)) return `${min}${suffix}`;
  return `${hasMin ? min : "?"}–${hasMax ? max : "?"}${suffix}`;
}

class BoardGameGeek {
  constructor(gameId, discordClient, interaction) {
    this.gameId = gameId;
    this.discordClient = discordClient;
    this.interaction = interaction;
    this.components = [];
    this.attachments = [];
  }

  static async CreateAndLoad(gameId, discordClient, interaction) {
    const bgg = new BoardGameGeek(gameId, discordClient, interaction);
    await bgg.LoadBggData();
    return bgg;
  }

  static async Search(query, bggToken, fetchImpl = fetch) {
    const headers = {};
    if (bggToken) {
      headers.Authorization = `Bearer ${bggToken}`;
    }
    const resp = await fetchImpl(
      `https://api.geekdo.com/xmlapi2/search.cgi?type=boardgame&query=${encodeURIComponent(query)}`,
      { headers }
    );
    const text = await resp.text();
    if (!resp.ok || text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) {
      return [];
    }
    const parsed = parseBggSearchXml(text);
    let items = parsed.items?.item || [];
    if (!Array.isArray(items)) items = [items];

    items.sort((a, b) => (b.yearpublished?.value || 0) - (a.yearpublished?.value || 0));
    const top25 = items.slice(0, 25);
    top25.sort((a, b) => {
      const nameA = Array.isArray(a.name)
        ? (a.name.find((n) => n.type === "primary") || a.name[0])?.value
        : a.name?.value;
      const nameB = Array.isArray(b.name)
        ? (b.name.find((n) => n.type === "primary") || b.name[0])?.value
        : b.name?.value;
      return String(nameA || "").localeCompare(String(nameB || ""));
    });

    return top25.map((item) => {
      const names = Array.isArray(item.name) ? item.name : [item.name];
      const primary = names.find((n) => n.type === "primary") || names[0];
      return {
        name: `${decode(String(primary?.value || "Unknown"))} (${item.yearpublished?.value || "?"})`.slice(0, 100),
        value: String(item.id),
      };
    });
  }

  static DetailsEnum = {
    ALL: "all",
    BASIC: "basic",
    AWARDS: "awards",
    ALLEPHEMERAL: "allephemeral",
  };

  static isEphemeral(detailsType) {
    return detailsType === BoardGameGeek.DetailsEnum.ALLEPHEMERAL;
  }

  async LoadBggData(fetchImpl = fetch) {
    const headers = {};
    if (this.discordClient?.config?.BGGToken) {
      headers.Authorization = `Bearer ${this.discordClient.config.BGGToken}`;
    }
    const gameInfoResp = await fetchImpl(
      `https://api.geekdo.com/xmlapi/boardgame/${this.gameId}?stats=1`,
      { headers }
    );
    if (!gameInfoResp.ok) {
      throw new Error(`BGG API request failed with status ${gameInfoResp.status}`);
    }
    const text = await gameInfoResp.text();
    const boardgame = parseBggDetailsXml(text)?.boardgames?.boardgame;
    if (!boardgame || boardgame.error) {
      const errorMsg =
        typeof boardgame?.error === "string"
          ? boardgame.error
          : boardgame?.error?.message || "Game not found";
      throw new Error(`BGG lookup failed for game ${this.gameId}: ${errorMsg}`);
    }
    this.gameInfo = boardgame;

    const rawName = Array.isArray(this.gameInfo.name)
      ? (find(this.gameInfo.name, { primary: "true" }) || this.gameInfo.name[0])?.text
      : this.gameInfo.name?.text;

    this.gameName = decode(String(rawName ?? `BoardGameGeek #${this.gameId}`));
  }

  async LoadGameImageAttachment(loadImageImpl = loadImage) {
    if (!this.gameInfo?.image) {
      return null;
    }

    try {
      const gameImage = await loadImageImpl(this.gameInfo.image);
      if (!gameImage?.width || !gameImage?.height) {
        return null;
      }
      const scaledWidth = 600;
      const scaledHeight = Math.max(1, Math.round((scaledWidth / gameImage.width) * gameImage.height));
      const canvas = createCanvas(scaledWidth, scaledHeight);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(gameImage, 0, 0, scaledWidth, scaledHeight);
      const imageAttach = new AttachmentBuilder(canvas.toBuffer(), { name: "gameImage.png" });

      // Explicitly free resources
      canvas.width = 1;
      canvas.height = 1;
      ctx.clearRect(0, 0, 1, 1);

      return imageAttach;
    } catch (err) {
      this.discordClient?.logger?.log?.(
        `Failed to load BGG box art for game ${this.gameId}: ${err?.message || err}`,
        "warn"
      );
      return null;
    }
  }

  _decodeList(items) {
    if (!items) return [];
    const list = Array.isArray(items) ? items : [items];
    return list.map((item) => decode(String(item?.text ?? "")).trim()).filter(Boolean);
  }

  _getRanksList() {
    const rawRanks = this.gameInfo?.statistics?.ratings?.ranks?.rank;
    if (!rawRanks) return [];
    const list = Array.isArray(rawRanks) ? rawRanks : [rawRanks];
    return list
      .filter((r) => r?.friendlyname)
      .map((r) => ({
        name: r.name,
        friendlyName: decode(String(r.friendlyname)),
        value: String(r.value ?? "N/A"),
      }));
  }

  _getSuggestedPlayersLines() {
    const rawPoll = this.gameInfo?.poll;
    const polls = Array.isArray(rawPoll) ? rawPoll : rawPoll ? [rawPoll] : [];
    const suggestedPlayerPoll = find(polls, { name: "suggested_numplayers" });
    if (!suggestedPlayerPoll?.results) return [];
    const results = Array.isArray(suggestedPlayerPoll.results)
      ? suggestedPlayerPoll.results
      : [suggestedPlayerPoll.results];
    const lines = [];
    for (const r of results) {
      const votes = Array.isArray(r?.result) ? [...r.result] : r?.result ? [r.result] : [];
      if (votes.length === 0) continue;
      votes.sort((a, b) => Number(b.numvotes || 0) - Number(a.numvotes || 0));
      lines.push(`**${r.numplayers}:** ${votes[0].value}`);
    }
    return lines;
  }

  _buildHeaderMetadataText() {
    const parts = [];
    if (this.gameInfo?.yearpublished) {
      parts.push(`Published **${this.gameInfo.yearpublished}**`);
    }
    if (this.gameInfo?.age && Number(this.gameInfo.age) > 0) {
      parts.push(`Age **${this.gameInfo.age}+**`);
    }
    const designers = this._decodeList(this.gameInfo?.boardgamedesigner);
    const lines = [];
    if (parts.length > 0) {
      lines.push(parts.join("  ·  "));
    }
    if (designers.length > 0) {
      const shown = designers.slice(0, 3).join(", ");
      const extra = designers.length > 3 ? ` +${designers.length - 3} more` : "";
      lines.push(truncateText(`By ${shown}${extra}`, 180));
    }
    return lines.join("\n");
  }

  _buildStatsBarText() {
    const players = formatRange(this.gameInfo?.minplayers, this.gameInfo?.maxplayers);
    const playtime = formatRange(
      positiveOrFallback(this.gameInfo?.minplaytime, this.gameInfo?.playingtime),
      positiveOrFallback(this.gameInfo?.maxplaytime, this.gameInfo?.playingtime),
      " min"
    );
    const rating = formatNumericStat(this.gameInfo?.statistics?.ratings?.average);
    const weight = formatNumericStat(this.gameInfo?.statistics?.ratings?.averageweight);

    const ranks = this._getRanksList();
    const overallRank = ranks.find((r) => r.name === "boardgame") || ranks[0];
    const rankDisplay =
      overallRank?.value && overallRank.value !== "Not Ranked" ? `#${overallRank.value}` : "Unranked";

    const line1 = `👥 **Players:** ${players}  ·  ⏱️ **Time:** ${playtime}`;
    const line2 = `⭐ **Rating:** ${rating}  ·  🏆 **Rank:** ${rankDisplay}  ·  ⚖️ **Weight:** ${weight === "N/A" ? "N/A" : `${weight}/5`}`;
    return `${line1}\n${line2}`;
  }

  _buildDetailsAndCreditsText() {
    const blocks = [];
    const ranks = this._getRanksList();
    if (ranks.length > 0) {
      blocks.push(`**Ranks**\n${ranks.map((r) => `• ${r.friendlyName}: **${r.value}**`).join("\n")}`);
    }

    const suggested = this._getSuggestedPlayersLines();
    if (suggested.length > 0) {
      blocks.push(`**Suggested Player Count**\n${suggested.join("  ·  ")}`);
    }

    const designers = this._decodeList(this.gameInfo?.boardgamedesigner);
    if (designers.length > 0) {
      blocks.push(`**Designer(s):** ${designers.join(", ")}`);
    }

    const publishers = this._decodeList(this.gameInfo?.boardgamepublisher);
    if (publishers.length > 0) {
      blocks.push(
        `**Publisher(s):** ${publishers.slice(0, 8).join(", ")}${publishers.length > 8 ? ` (+${publishers.length - 8} more)` : ""}`
      );
    }

    const mechanics = this._decodeList(this.gameInfo?.boardgamemechanic);
    if (mechanics.length > 0) {
      blocks.push(`**Mechanics:** ${mechanics.join(", ")}`);
    }

    return blocks.join("\n\n");
  }

  _buildExpansionsInfo() {
    if (!this.gameInfo?.boardgameexpansion) return { total: 0, shown: 0, text: "" };
    const allExpansions = Array.isArray(this.gameInfo.boardgameexpansion)
      ? this.gameInfo.boardgameexpansion
      : [this.gameInfo.boardgameexpansion];
    const valid = allExpansions.filter((d) => d && String(d.text ?? "").trim().length > 0);
    if (valid.length === 0) return { total: 0, shown: 0, text: "" };

    const shown = take(valid, 10);
    const lines = shown.map((d) => {
      const label = decode(String(d.text)).trim();
      const objectId = d.objectid !== undefined && d.objectid !== null ? String(d.objectid).trim() : "";
      if (!/^\d+$/.test(objectId)) {
        return `• ${truncateText(label, 120)}`;
      }
      const url = `https://boardgamegeek.com/boardgame/${objectId}`;
      return `• ${formatMarkdownLink(label, url, 120)}`;
    });
    return {
      total: valid.length,
      shown: shown.length,
      text: lines.join("\n"),
    };
  }

  _buildDescriptionMarkdown() {
    if (!this.gameInfo?.description) return "";
    const turndownService = new TurndownService();
    return turndownService.turndown(decode(String(this.gameInfo.description))).trim();
  }

  _buildAwardsInfo() {
    if (!this.gameInfo?.boardgamehonor) return { count: 0, text: "" };
    const honorsList = Array.isArray(this.gameInfo.boardgamehonor)
      ? this.gameInfo.boardgamehonor
      : [this.gameInfo.boardgamehonor];
    const lines = honorsList.map((honor) => decode(String(honor?.text ?? "")).trim()).filter(Boolean);
    return {
      count: lines.length,
      text: lines.map((line) => `• ${line}`).join("\n"),
    };
  }

  async LoadComponentsV2(detailsType = BoardGameGeek.DetailsEnum.ALL, { loadImageImpl = loadImage } = {}) {
    this.components = [];
    this.attachments = [];

    const resolvedDetails = detailsType || BoardGameGeek.DetailsEnum.ALL;
    const isAllMode =
      resolvedDetails === BoardGameGeek.DetailsEnum.ALL ||
      resolvedDetails === BoardGameGeek.DetailsEnum.ALLEPHEMERAL;
    const includeDescription = isAllMode || resolvedDetails === BoardGameGeek.DetailsEnum.BASIC;
    const includeAwards = isAllMode || resolvedDetails === BoardGameGeek.DetailsEnum.AWARDS;

    const bggUrl = `https://boardgamegeek.com/boardgame/${this.gameId}`;

    const imageAttach = await this.LoadGameImageAttachment(loadImageImpl);
    if (imageAttach) {
      this.attachments.push(imageAttach);
    }

    const container = new ContainerBuilder().setAccentColor(BGG_ACCENT_COLOR);

    // 1. Header Section (title + core metadata + thumbnail or BGG link button accessory)
    const safeGameName = String(this.gameName ?? "").trim() || `BoardGameGeek #${this.gameId}`;
    const maxTitleNameLength = Math.max(1, 300 - bggUrl.length - 7);
    const headerTitle = `## ${formatMarkdownLink(safeGameName, bggUrl, maxTitleNameLength)}`;
    const headerMeta = truncateText(this._buildHeaderMetadataText(), 220);

    const headerSection = new SectionBuilder().addTextDisplayComponents(
      new TextDisplayBuilder().setContent(headerTitle)
    );
    let usedTextChars = headerTitle.length;

    if (headerMeta.length > 0) {
      headerSection.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerMeta));
      usedTextChars += headerMeta.length;
    }

    if (imageAttach) {
      headerSection.setThumbnailAccessory(
        new ThumbnailBuilder()
          .setURL("attachment://gameImage.png")
          .setDescription(truncateText(safeGameName, 1024))
      );
    } else {
      headerSection.setButtonAccessory(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("View on BGG").setURL(bggUrl)
      );
    }

    container.addSectionComponents(headerSection);

    // 2. Compact Stats Bar (shown in full detail views)
    if (isAllMode) {
      const statsText = truncateText(this._buildStatsBarText(), 400);
      if (statsText.length > 0 && usedTextChars + statsText.length <= MAX_V2_TEXT_CHARS) {
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(statsText));
        usedTextChars += statsText.length;
      }
    }

    // 3. Gather secondary/collapsible sections
    const rawCollapsibleSections = [];

    if (isAllMode) {
      const detailsText = this._buildDetailsAndCreditsText();
      if (detailsText.length > 0) {
        rawCollapsibleSections.push({
          label: "Details & Credits",
          description: "Ranks, suggested players, credits & mechanics",
          expanded: false,
          text: detailsText,
        });
      }
    }

    if (includeDescription) {
      const descText = this._buildDescriptionMarkdown();
      if (descText.length > 0) {
        rawCollapsibleSections.push({
          label: "Description",
          description: "Full BoardGameGeek overview",
          expanded: resolvedDetails === BoardGameGeek.DetailsEnum.BASIC,
          text: descText,
        });
      }
    }

    if (isAllMode) {
      const expansions = this._buildExpansionsInfo();
      if (expansions.total > 0) {
        const expDesc =
          expansions.total > expansions.shown
            ? `${expansions.total} expansions (showing top ${expansions.shown})`
            : `${expansions.total} ${expansions.total === 1 ? "expansion" : "expansions"}`;
        rawCollapsibleSections.push({
          label: "Expansions",
          description: truncateText(expDesc, MAX_COLLAPSIBLE_DESCRIPTION),
          expanded: false,
          lineBoundary: true,
          text: expansions.text,
        });
      }
    }

    if (includeAwards) {
      const awards = this._buildAwardsInfo();
      if (awards.count > 0) {
        rawCollapsibleSections.push({
          label: "Awards & Honors",
          description: truncateText(
            `${awards.count} ${awards.count === 1 ? "award/honor" : "awards & honors"}`,
            MAX_COLLAPSIBLE_DESCRIPTION
          ),
          expanded: resolvedDetails === BoardGameGeek.DetailsEnum.AWARDS,
          lineBoundary: true,
          text: awards.text,
        });
      }
    }

    const remainingTextBudget = Math.max(0, MAX_V2_TEXT_CHARS - usedTextChars);
    const allocatedSections = allocateTextBudgets(rawCollapsibleSections, remainingTextBudget);

    if (allocatedSections.length > 0) {
      const collapsible = new CollapsibleBuilder();
      for (const section of allocatedSections) {
        // Reserve room within the 40-component cap (current + separator + collapsible + existing item texts + new TextDisplay)
        const currentCount = countV2Components([container]);
        const projectedWithNext = currentCount + 1 + 1 + collapsible.items.length + 1;
        if (projectedWithNext > MAX_V2_COMPONENTS) break;

        const item = new CollapsibleItemBuilder()
          .setLabel(truncateText(section.label, MAX_COLLAPSIBLE_LABEL))
          .setExpanded(Boolean(section.expanded))
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(section.text));
        if (section.description) {
          item.setDescription(truncateText(section.description, MAX_COLLAPSIBLE_DESCRIPTION));
        }
        collapsible.addItems(item);
        usedTextChars += section.text.length;
      }

      if (collapsible.items.length > 0) {
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addCollapsibleComponents(collapsible);
      }
    } else if (!isAllMode) {
      let emptyNote = "";
      if (resolvedDetails === BoardGameGeek.DetailsEnum.BASIC) {
        emptyNote = "-# No description available on BoardGameGeek.";
      } else if (resolvedDetails === BoardGameGeek.DetailsEnum.AWARDS) {
        emptyNote = "-# No awards or honors listed on BoardGameGeek.";
      }

      if (
        emptyNote &&
        usedTextChars + emptyNote.length <= MAX_V2_TEXT_CHARS &&
        countV2Components([container]) + 2 <= MAX_V2_COMPONENTS
      ) {
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(emptyNote));
      }
    }

    this.components = [container];
  }
}

export default BoardGameGeek;
