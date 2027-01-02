import {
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
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  allocateTextBudgets,
  countV2Components,
  formatMarkdownLink,
  isButtonUrl,
  isHttpUrl,
  truncateLines,
  truncateText,
} from "./DiscordV2.js";

const BOOK_ACCENT_COLOR = 0xf58300;
const ERROR_ACCENT_COLOR = 0xed4245;
const LONG_DESCRIPTION_THRESHOLD = 400;
const OPEN_LIBRARY_HEADERS = {
  accept: "application/json",
  "user-agent": "Bender Discord Bot (bender@furtivespy.com)",
};

async function BookSearch(terms) {
  const query = new URLSearchParams();
  query.set("q", terms);
  const res = await fetch(`https://openlibrary.org/search.json?${query.toString()}`, {
    headers: OPEN_LIBRARY_HEADERS,
  });
  if (!res.ok) {
    throw new Error(`Open Library search failed (${res.status})`);
  }
  const books = await res.json();
  return Array.isArray(books?.docs) ? books.docs : [];
}

async function BookDetails(key) {
  const normalizedKey = String(key ?? "").startsWith("/") ? key : `/${key}`;
  const res = await fetch(`https://openlibrary.org${normalizedKey}.json`, {
    headers: OPEN_LIBRARY_HEADERS,
  });
  if (!res.ok) {
    throw new Error(`Open Library details failed (${res.status})`);
  }
  return await res.json();
}

async function GetCombinedBookInfo(terms) {
  const searchResults = await BookSearch(terms);

  if (!searchResults || searchResults.length === 0) {
    return null;
  }

  const searchItem = searchResults[0];
  const bookData = searchItem?.key ? await BookDetails(searchItem.key) : {};

  return { searchItem, bookData };
}

function collectBookLinks(info) {
  const searchItem = info?.searchItem ?? {};
  const bookData = info?.bookData ?? {};
  const links = [];

  if (Array.isArray(searchItem.id_google)) {
    for (const id of searchItem.id_google.slice(0, 4)) {
      if (id) {
        links.push({
          name: "Google Books",
          url: `https://books.google.com/books?id=${encodeURIComponent(id)}`,
        });
      }
    }
  }
  if (Array.isArray(searchItem.id_goodreads)) {
    for (const id of searchItem.id_goodreads.slice(0, 3)) {
      if (id) {
        links.push({
          name: "Goodreads",
          url: `https://www.goodreads.com/book/show/${encodeURIComponent(id)}`,
        });
      }
    }
  }
  if (Array.isArray(searchItem.id_librarything) && searchItem.id_librarything[0]) {
    links.push({
      name: "LibraryThing",
      url: `https://www.librarything.com/work/${encodeURIComponent(searchItem.id_librarything[0])}`,
    });
  }
  if (Array.isArray(searchItem.id_amazon)) {
    for (const id of searchItem.id_amazon.slice(0, 2)) {
      if (id) {
        links.push({
          name: "Amazon",
          url: `https://www.amazon.com/dp/${encodeURIComponent(id)}`,
        });
      }
    }
  }
  if (Array.isArray(bookData.links)) {
    for (const link of bookData.links) {
      if (link?.title && isHttpUrl(link?.url)) {
        links.push({
          name: link.title,
          url: link.url,
        });
      }
    }
  }

  return links.filter((link) => isHttpUrl(link.url));
}

function extractBookDescription(bookData) {
  if (!bookData?.description) return "";
  if (typeof bookData.description === "string") {
    return bookData.description.trim();
  }
  if (typeof bookData.description?.value === "string") {
    return bookData.description.value.trim();
  }
  return "";
}

function buildBookHeader(container, { title, openLibraryUrl, coverUrl, headerMeta }) {
  const headerTitle = `## ${formatMarkdownLink(title, openLibraryUrl, 200, "Untitled Book")}`;
  const usedChars = headerTitle.length + headerMeta.length;

  if (isHttpUrl(coverUrl)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerTitle))
      .setThumbnailAccessory(
        new ThumbnailBuilder().setURL(coverUrl).setDescription(truncateText(title, 1024))
      );
    if (headerMeta.length > 0) {
      headerSection.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerMeta));
    }
    container.addSectionComponents(headerSection);
    return usedChars;
  }

  if (isButtonUrl(openLibraryUrl)) {
    const headerSection = new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerTitle))
      .setButtonAccessory(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel("Open Library")
          .setURL(openLibraryUrl)
      );
    if (headerMeta.length > 0) {
      headerSection.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerMeta));
    }
    container.addSectionComponents(headerSection);
    return usedChars;
  }

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerTitle));
  if (headerMeta.length > 0) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerMeta));
  }
  return usedChars;
}

function buildBookMetaLine(searchItem) {
  const metaParts = [];
  const authorName = Array.isArray(searchItem.author_name)
    ? String(searchItem.author_name[0] ?? "").trim()
    : "";
  const authorKey = Array.isArray(searchItem.author_key) ? searchItem.author_key[0] : null;
  if (authorName) {
    const authorUrl = authorKey
      ? `https://openlibrary.org/authors/${encodeURIComponent(authorKey)}`
      : null;
    metaParts.push(`By ${formatMarkdownLink(authorName, authorUrl, 100, authorName)}`);
  }
  if (searchItem.first_publish_year) {
    metaParts.push(`First published ${searchItem.first_publish_year}`);
  }
  const ratingNum = Number(searchItem.ratings_average);
  if (Number.isFinite(ratingNum) && ratingNum > 0) {
    metaParts.push(`Rating: ${Math.floor(ratingNum * 10) / 10}/5`);
  }
  return truncateText(metaParts.join(" • "), 250);
}

function buildBookComponents(info) {
  const searchItem = info?.searchItem ?? {};
  const bookData = info?.bookData ?? {};
  const title =
    String(searchItem.title ?? "").trim() ||
    String(bookData.title ?? "").trim() ||
    "Untitled Book";
  const workKey =
    typeof searchItem.key === "string" && searchItem.key.startsWith("/") ? searchItem.key : null;
  const openLibraryUrl = workKey ? `https://openlibrary.org${workKey}` : null;
  const coverUrl = searchItem.cover_i
    ? `https://covers.openlibrary.org/b/id/${searchItem.cover_i}-L.jpg`
    : null;

  const container = new ContainerBuilder().setAccentColor(BOOK_ACCENT_COLOR);
  const headerMeta = buildBookMetaLine(searchItem);
  let usedChars = buildBookHeader(container, { title, openLibraryUrl, coverUrl, headerMeta });

  const description = extractBookDescription(bookData);
  const firstSentences = Array.isArray(searchItem.first_sentence)
    ? searchItem.first_sentence
        .map((sentence) => String(sentence ?? "").trim())
        .filter(Boolean)
        .map((sentence) => `• ${sentence}`)
    : [];
  const excerpts = Array.isArray(bookData.excerpts)
    ? bookData.excerpts
        .map((entry) => String(entry?.excerpt ?? "").trim())
        .filter(Boolean)
        .map((excerpt) => `• ${excerpt}`)
    : [];

  const externalLinks = collectBookLinks(info);
  const sourceFooter = `-# Source: ${formatMarkdownLink("Open Library", openLibraryUrl, 40, "Open Library")}`;
  const reservedForFooter = sourceFooter.length + (externalLinks.length > 0 ? 450 : 0);

  const shortDescription =
    description.length > 0 && description.length <= LONG_DESCRIPTION_THRESHOLD ? description : "";
  if (
    shortDescription.length > 0 &&
    usedChars + shortDescription.length + sourceFooter.length <= MAX_V2_TEXT_CHARS
  ) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(shortDescription));
    usedChars += shortDescription.length;
  }

  const rawCollapsibleSections = [];
  if (description.length > LONG_DESCRIPTION_THRESHOLD) {
    rawCollapsibleSections.push({
      label: "Description",
      description: "Full Open Library description",
      expanded: false,
      text: description,
    });
  }
  if (firstSentences.length > 0) {
    rawCollapsibleSections.push({
      label: "First Sentence",
      description: `${firstSentences.length} opening ${firstSentences.length === 1 ? "line" : "lines"}`,
      expanded: false,
      lineBoundary: true,
      text: firstSentences.join("\n"),
    });
  }
  if (excerpts.length > 0) {
    rawCollapsibleSections.push({
      label: "Excerpts",
      description: `${excerpts.length} book ${excerpts.length === 1 ? "excerpt" : "excerpts"}`,
      expanded: false,
      lineBoundary: true,
      text: excerpts.join("\n"),
    });
  }

  const collapsibleOverhead = rawCollapsibleSections.reduce(
    (sum, s) =>
      sum +
      truncateText(s.label, MAX_COLLAPSIBLE_LABEL).length +
      truncateText(s.description ?? "", MAX_COLLAPSIBLE_DESCRIPTION).length,
    0
  );
  const collapsibleBudget = Math.max(
    0,
    MAX_V2_TEXT_CHARS - usedChars - reservedForFooter - collapsibleOverhead
  );
  const allocatedSections = allocateTextBudgets(rawCollapsibleSections, collapsibleBudget);

  if (allocatedSections.length > 0) {
    const collapsible = new CollapsibleBuilder();
    for (const section of allocatedSections) {
      const projected = countV2Components([container]) + 1 + 1 + collapsible.items.length + 1;
      if (projected + 3 > MAX_V2_COMPONENTS) break;

      const label = truncateText(section.label, MAX_COLLAPSIBLE_LABEL);
      const itemDesc = section.description
        ? truncateText(section.description, MAX_COLLAPSIBLE_DESCRIPTION)
        : "";
      const item = new CollapsibleItemBuilder()
        .setLabel(label)
        .setExpanded(Boolean(section.expanded))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(section.text));
      if (itemDesc) {
        item.setDescription(itemDesc);
      }
      collapsible.addItems(item);
      usedChars += section.text.length + label.length + itemDesc.length;
    }

    if (collapsible.items.length > 0) {
      container
        .addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
        )
        .addCollapsibleComponents(collapsible);
    }
  }

  if (externalLinks.length > 0) {
    const linksBudget = Math.max(0, MAX_V2_TEXT_CHARS - usedChars - sourceFooter.length);
    const linkLines = externalLinks.map(
      (link) => `• ${formatMarkdownLink(link.name, link.url, 60, "Link")}`
    );
    const headerPrefix = "**Links**\n";
    if (
      linksBudget > headerPrefix.length + 20 &&
      countV2Components([container]) + 3 <= MAX_V2_COMPONENTS
    ) {
      const fittedLinks = truncateLines(linkLines, linksBudget - headerPrefix.length);
      if (fittedLinks.length > 0) {
        const linksBlock = `${headerPrefix}${fittedLinks}`;
        container
          .addSeparatorComponents(
            new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
          )
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(linksBlock));
        usedChars += linksBlock.length;
      }
    }
  }

  if (
    usedChars + sourceFooter.length <= MAX_V2_TEXT_CHARS &&
    countV2Components([container]) + 1 <= MAX_V2_COMPONENTS
  ) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(sourceFooter));
  }

  return [container];
}

function buildBookNotFoundComponents(term) {
  const safeTerm = truncateText(String(term ?? "").trim(), 200);
  const container = new ContainerBuilder()
    .setAccentColor(BOOK_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Book not found"),
      new TextDisplayBuilder().setContent(
        `Unable to find a book matching "${safeTerm || "your query"}" on Open Library.`
      )
    );
  return [container];
}

function buildBookErrorComponents() {
  const container = new ContainerBuilder()
    .setAccentColor(ERROR_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Book lookup failed"),
      new TextDisplayBuilder().setContent(
        "Unable to reach Open Library right now. Please try again in a moment."
      )
    );
  return [container];
}

async function GetBookComponents(term) {
  const info = await GetCombinedBookInfo(term);
  if (!info) {
    return { found: false, components: buildBookNotFoundComponents(term) };
  }
  return { found: true, components: buildBookComponents(info) };
}

export {
  BOOK_ACCENT_COLOR,
  LONG_DESCRIPTION_THRESHOLD,
  BookSearch,
  BookDetails,
  GetCombinedBookInfo,
  GetBookComponents,
  buildBookComponents,
  buildBookNotFoundComponents,
  buildBookErrorComponents,
};
