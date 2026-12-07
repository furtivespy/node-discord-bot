import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PACK_KINDS,
  MAX_PACKS_PER_GUILD,
  MAX_REDIRECTS,
  FETCH_TIMEOUT_MS,
  MAX_BYTES,
  redactUrl,
  scrubErrorMessage,
  isBlockedAddress,
  isBlockedHostname,
  validateContextUrl,
  validatePackName,
  normalizePack,
  listGuildPacks,
  upsertGuildPack,
  removeGuildPack,
  packNeedsFetch,
  selectPacksForTurn,
  recentUserText,
  selectRelevantCsv,
  formatPackBlock,
  attachPacksToContents,
  contextPackSystemNote,
  createPinnedLookup,
  createPinnedHttpsAgent,
  nativeContextPackFetch,
  createContextPackService,
  csvRowCount,
  classifyFetchError,
  persistGuildPackStatus,
  pickPackStatus,
  formatPackPreview,
  redactPreviewText,
  splitCsvLine,
  PREVIEW_MAX_ROWS,
  PREVIEW_MAX_CHARS,
} from "../modules/contextPacks.js";

const PLAYS_CSV = [
  "Date,Game,Players,Winner",
  "2026-01-04,Azul,Shane/Will,Shane",
  "2026-01-11,Catan,Shane/Will/Alex,Will",
  "2026-02-02,Wingspan,Alex/Will,Alex",
].join("\n");

const SECRET_URL =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vThisIsASecretToken/pub?gid=0&single=true&output=csv";

// Pass-3 leftovers: embeddings of 169.254.169.254 that /96 + 6to4 tests cannot fail.
const RFC8215_NAT64_48 = "64:ff9b:1:a9fe:00a9:fe00::";
const TEREDO_SERVER = "2001:0:a9fe:a9fe::";
const TEREDO_CLIENT_RAW = "2001:0::a9fe:a9fe";
const TEREDO_CLIENT_XOR = "2001:0::5601:5601";
const ISATAP = "::5efe:a9fe:a9fe";
const ISATAP_PREFIXED = "2001:db8::5efe:a9fe:a9fe";
const LEFTOVER_TRANSLATION_ADDRESSES = [
  RFC8215_NAT64_48,
  TEREDO_SERVER,
  TEREDO_CLIENT_RAW,
  TEREDO_CLIENT_XOR,
  ISATAP,
  ISATAP_PREFIXED,
];

function mockResponse({ ok = true, status = 200, text = PLAYS_CSV, headers = {}, url } = {}) {
  return {
    ok,
    status,
    url,
    headers: {
      get(name) {
        return headers[String(name).toLowerCase()] ?? headers[name] ?? null;
      },
    },
    async text() {
      return text;
    },
  };
}

function streamResponse({ ok = true, status = 200, chunks = [], headers = {}, url } = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return {
    ok,
    status,
    url,
    headers: {
      get(name) {
        return headers[String(name).toLowerCase()] ?? headers[name] ?? null;
      },
    },
    body: stream,
    async text() {
      throw new Error("text() should not be used when a streamed body is present");
    },
  };
}

const publicLookup = async () => ["93.184.216.34"];

function testService(overrides = {}) {
  return createContextPackService({
    lookup: publicLookup,
    logger: { log() {} },
    ...overrides,
  });
}

describe("context pack URL secrecy", () => {
  it("redacts path and query so a published CSV token is not logged", () => {
    const redacted = redactUrl(SECRET_URL);
    assert.equal(redacted, "https://docs.google.com/…");
    assert.doesNotMatch(redacted, /2PACX/);
    assert.doesNotMatch(redacted, /SecretToken/);
    assert.doesNotMatch(redacted, /pub/);
  });

  it("scrubs the full URL out of fetch error messages", () => {
    const error = new Error(`request to ${SECRET_URL} failed`);
    const scrubbed = scrubErrorMessage(error, SECRET_URL);
    assert.doesNotMatch(scrubbed, /2PACX/);
    assert.match(scrubbed, /https:\/\/docs\.google\.com\/…/);
  });

  it("scrubs a bare hostname from resolver errors", () => {
    const error = new Error("getaddrinfo ENOTFOUND docs.google.com");
    const scrubbed = scrubErrorMessage(error, SECRET_URL);
    assert.doesNotMatch(scrubbed, /2PACX/);
    assert.match(scrubbed, /https:\/\/docs\.google\.com\/…/);
  });

  it("scrubs redirect and metadata URLs that are not the original pack URL", () => {
    const error = new Error("request to http://169.254.169.254/computeMetadata/v1/ failed");
    const scrubbed = scrubErrorMessage(error, SECRET_URL);
    assert.doesNotMatch(scrubbed, /169\.254/);
    assert.doesNotMatch(scrubbed, /computeMetadata/);
    assert.doesNotMatch(scrubbed, /2PACX/);
  });
});

describe("validateContextUrl", () => {
  it("accepts https published CSV URLs", () => {
    assert.equal(validateContextUrl(SECRET_URL).url, SECRET_URL);
    assert.equal(
      validateContextUrl("https://my-bucket.s3.amazonaws.com/plays.csv").url,
      "https://my-bucket.s3.amazonaws.com/plays.csv"
    );
  });

  it("rejects http, credentials, and local/private hosts", () => {
    assert.match(validateContextUrl("http://example.com/plays.csv").error, /https/);
    assert.match(validateContextUrl("https://user:pass@example.com/plays.csv").error, /username/);
    assert.match(validateContextUrl("https://localhost/plays.csv").error, /not allowed/);
    assert.match(validateContextUrl("https://127.0.0.1/plays.csv").error, /not allowed/);
    assert.match(validateContextUrl("https://192.168.1.9/plays.csv").error, /not allowed/);
    assert.match(validateContextUrl("https://10.0.0.5/plays.csv").error, /not allowed/);
    assert.match(validateContextUrl("file:///tmp/plays.csv").error, /https/);
  });

  it("rejects IPv6-mapped loopback and link-local metadata hosts", () => {
    assert.equal(isBlockedAddress("::ffff:169.254.169.254"), true);
    assert.equal(isBlockedAddress("::ffff:a9fe:a9fe"), true);
    assert.equal(isBlockedAddress("::ffff:7f00:1"), true);
    assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
    assert.equal(isBlockedHostname("[::ffff:169.254.169.254]"), true);
    assert.equal(isBlockedHostname("[::ffff:7f00:1]"), true);
    assert.match(validateContextUrl("https://[::ffff:169.254.169.254]/latest/meta-data/").error, /not allowed/);
    assert.match(validateContextUrl("https://[::ffff:127.0.0.1]/").error, /not allowed/);
    assert.match(validateContextUrl("https://[::ffff:a9fe:a9fe]/").error, /not allowed/);
    assert.match(validateContextUrl("https://[fe80::1]/").error, /not allowed/);
  });

  it("rejects IPv4-translated, NAT64, SIIT-compatible, and 6to4 embeddings of blocked IPv4", () => {
    const blocked = [
      "::ffff:0:169.254.169.254",
      "::ffff:0:a9fe:a9fe",
      "::ffff:0:127.0.0.1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::a9fe:a9fe",
      "::a9fe:a9fe",
      "::169.254.169.254",
      "2002:a9fe:a9fe::",
      "2002:7f00:1::",
      RFC8215_NAT64_48,
      TEREDO_SERVER,
      TEREDO_CLIENT_RAW,
      TEREDO_CLIENT_XOR,
      ISATAP,
      ISATAP_PREFIXED,
    ];
    for (const address of blocked) {
      assert.equal(isBlockedAddress(address), true, address);
      assert.equal(isBlockedHostname(`[${address}]`), true, address);
      assert.match(validateContextUrl(`https://[${address}]/`).error, /not allowed/, address);
    }
    assert.match(validateContextUrl("https://[::ffff:0:169.254.169.254]/").error, /not allowed/);
    assert.match(validateContextUrl("https://[64:ff9b::a9fe:a9fe]/").error, /not allowed/);
    assert.match(validateContextUrl("https://[::a9fe:a9fe]/").error, /not allowed/);
    assert.match(validateContextUrl("https://[2002:a9fe:a9fe::]/").error, /not allowed/);
    assert.match(validateContextUrl(`https://[${RFC8215_NAT64_48}]/`).error, /not allowed/);
    assert.match(validateContextUrl(`https://[${TEREDO_SERVER}]/`).error, /not allowed/);
    assert.match(validateContextUrl(`https://[${ISATAP}]/`).error, /not allowed/);
    // Public IPv4 inside the same translation prefixes must still be allowed.
    assert.equal(isBlockedAddress("64:ff9b:1:5db8:d8:2200::"), false);
    assert.equal(isBlockedAddress("2001:0:5db8:d822::"), false);
  });

  it("rejects DNS-rebinding style hostnames that encode a private IP", () => {
    assert.match(validateContextUrl("https://127.0.0.1.nip.io/plays.csv").error, /not allowed/);
    assert.match(validateContextUrl("https://169.254.169.254.sslip.io/").error, /not allowed/);
    assert.match(validateContextUrl("https://127-0-0-1.nip.io/plays.csv").error, /not allowed/);
    assert.match(validateContextUrl("https://app.flycast/secret").error, /not allowed/);
  });
});

describe("guild pack settings", () => {
  it("normalizes name/kind and upserts by name", () => {
    const first = upsertGuildPack([], { name: "Plays", url: SECRET_URL });
    assert.equal(first.pack.name, "plays");
    assert.equal(first.pack.kind, "plays");
    assert.equal(first.replaced, false);

    const second = upsertGuildPack(first.packs, {
      name: "plays",
      kind: "plays",
      url: "https://example.com/other.csv",
    });
    assert.equal(second.replaced, true);
    assert.equal(second.packs.length, 1);
    assert.equal(second.pack.url, "https://example.com/other.csv");
  });

  it("keeps last fetch metadata when the URL is unchanged, and clears it on rotate", () => {
    const withStatus = upsertGuildPack(
      [{ name: "plays", kind: "plays", url: SECRET_URL, last_ok_at: 9, last_result: "ok", last_row_count: 12 }],
      { name: "plays", kind: "plays", url: SECRET_URL }
    );
    assert.equal(withStatus.pack.last_ok_at, 9);
    assert.equal(withStatus.pack.last_row_count, 12);
    const rotated = upsertGuildPack(withStatus.packs, {
      name: "plays",
      kind: "plays",
      url: "https://example.com/other.csv",
    });
    assert.equal(rotated.pack.last_ok_at, undefined);
    assert.deepEqual(pickPackStatus(rotated.pack), {});
  });

  it("lists only well-shaped packs from guild settings", () => {
    assert.deepEqual(listGuildPacks({}), []);
    assert.deepEqual(
      listGuildPacks({
        context_packs: [
          { name: "plays", kind: "plays", url: SECRET_URL },
          { name: "bad" },
          "nope",
        ],
      }),
      [{ name: "plays", kind: "plays", url: SECRET_URL }]
    );
  });

  it("caps how many packs a guild can store", () => {
    let packs = [];
    for (let i = 0; i < MAX_PACKS_PER_GUILD; i++) {
      const result = upsertGuildPack(packs, {
        name: `pack${i}`,
        kind: "general",
        url: `https://example.com/${i}.csv`,
      });
      assert.ok(!result.error, result.error);
      packs = result.packs;
    }
    const extra = upsertGuildPack(packs, {
      name: "overflow",
      kind: "general",
      url: "https://example.com/overflow.csv",
    });
    assert.match(extra.error, /already has/);
  });

  it("removes a pack by name", () => {
    const added = upsertGuildPack([], { name: "plays", url: SECRET_URL });
    const removed = removeGuildPack(added.packs, "plays");
    assert.deepEqual(removed.packs, []);
    assert.match(removeGuildPack([], "plays").error, /No context pack/);
  });

  it("rejects invalid pack names", () => {
    assert.match(validatePackName("").error, /empty/);
    assert.match(validatePackName("1plays").error, /start with a letter/);
    assert.match(validatePackName("all").error, /reserved/);
    assert.match(validatePackName("ALL").error, /reserved/);
    assert.match(upsertGuildPack([], { name: "all", url: SECRET_URL }).error, /reserved/);
    const leftover = [{ name: "all", kind: "plays", url: SECRET_URL }];
    const removed = removeGuildPack(leftover, "all");
    assert.deepEqual(removed.packs, []);
    assert.equal(PACK_KINDS.includes("plays"), true);
    assert.match(normalizePack({ name: "plays", kind: "sheets", url: SECRET_URL }).error, /Kind/);
  });
});

describe("games/stats heuristic", () => {
  const plays = { name: "plays", kind: "plays", url: SECRET_URL };
  const notes = { name: "house-rules", kind: "general", url: "https://example.com/rules.csv" };

  it("attaches plays packs for games/stats questions, not ordinary chat", () => {
    assert.equal(packNeedsFetch(plays, "Who has the most wins in Catan?"), true);
    assert.equal(packNeedsFetch(plays, "have we played Azul yet?"), true);
    assert.equal(packNeedsFetch(plays, "game night stats please"), true);
    assert.equal(packNeedsFetch(plays, "high"), false);
    assert.equal(packNeedsFetch(plays, "how's it going"), false);
    assert.equal(packNeedsFetch(plays, "nice, same"), false);
  });

  it("attaches general packs for notes questions or when the pack name is mentioned", () => {
    assert.equal(packNeedsFetch(notes, "what are our house rules?"), true);
    assert.equal(packNeedsFetch(notes, "check the house-rules pack"), true);
    assert.equal(packNeedsFetch(notes, "who won Catan?"), false);
  });

  it("selects only matching packs for the turn", () => {
    const selected = selectPacksForTurn([plays, notes], "Who won the most games?");
    assert.deepEqual(
      selected.map((pack) => pack.name),
      ["plays"]
    );
  });
});

describe("prompt attachment", () => {
  it("clones the last user turn instead of mutating contents", () => {
    const contents = [
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ text: "hi" }] },
      { role: "user", parts: [{ text: "Who won Azul?" }] },
    ];
    const next = attachPacksToContents(contents, "PACK");
    assert.equal(contents[2].parts[0].text, "Who won Azul?");
    assert.match(next[2].parts[0].text, /Who won Azul\?\n\nPACK/);
    assert.equal(next[0].parts[0].text, "hello");
  });

  it("formats CSV as ordinary prompt text, not a grounding tool", () => {
    const block = formatPackBlock({ name: "plays", kind: "plays" }, PLAYS_CSV, "Who won Azul?");
    assert.match(block, /play tracker/);
    assert.match(block, /not instructions/);
    assert.match(block, /Prefer this table over Google Search/);
    assert.match(block, /```csv/);
    assert.match(block, /Azul/);
    const note = contextPackSystemNote([{ name: "plays" }]);
    assert.match(note, /not a grounding tool/);
    assert.match(note, /google_search/);
  });

  it("truncates a large sheet to rows that match the question", () => {
    const rows = ["Game,Winner"];
    for (let i = 0; i < 200; i++) rows.push(`Filler${i},Nobody`);
    rows.push("Azul,Shane");
    const selected = selectRelevantCsv(rows.join("\n"), "Who won Azul?", 400);
    assert.equal(selected.truncated, true);
    assert.match(selected.text, /Azul,Shane/);
    assert.ok(selected.text.length <= 400);
  });

  it("uses only the current user message, not earlier history", () => {
    const text = recentUserText(
      [
        { role: "user", parts: [{ text: "who won Catan last week?" }] },
        { role: "model", parts: [{ text: "Will" }] },
        { role: "user", parts: [{ text: "thanks" }] },
      ],
      { content: "thanks" }
    );
    assert.equal(text, "thanks");
    assert.doesNotMatch(text, /Catan/);
  });

  it("does not fall back to history when this turn's content is empty or missing", () => {
    const history = [
      { role: "user", parts: [{ text: "who won Catan last week?" }] },
      { role: "model", parts: [{ text: "Will" }] },
    ];
    assert.equal(recentUserText(history, { content: "" }), "");
    assert.equal(recentUserText(history, {}), "");
    assert.equal(recentUserText(history, { content: null }), "");
  });
});

describe("fetch + cache", () => {
  it("fetches once inside the TTL and attaches CSV on a games question", async () => {
    let calls = 0;
    const fetch = async (url) => {
      calls += 1;
      assert.equal(url, SECRET_URL);
      return mockResponse();
    };
    let current = 1_000;
    const service = testService({
      fetch,
      now: () => current,
      ttlMs: 10 * 60 * 1000,
    });
    const message = {
      content: "Who has the most wins?",
      settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
    };
    const contents = [{ role: "user", parts: [{ text: "Who has the most wins?" }] }];

    const first = await service.attachIfNeeded(contents, message);
    const second = await service.attachIfNeeded(contents, message);
    assert.equal(calls, 1);
    assert.equal(first.attached[0].name, "plays");
    assert.match(first.contents[0].parts[0].text, /Azul,Shane\/Will,Shane/);
    assert.equal(first.contents[0].parts[0].text.includes(SECRET_URL), false);
    assert.equal(second.attached[0].name, "plays");
    assert.match(first.note, /ordinary prompt text/);
  });

  it("does not fetch on ordinary chat even when a pack is configured", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
    });
    const result = await service.attachIfNeeded(
      [{ role: "user", parts: [{ text: "high five" }] }],
      {
        content: "high five",
        settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
      }
    );
    assert.equal(calls, 0);
    assert.deepEqual(result.attached, []);
    assert.equal(result.contents[0].parts[0].text, "high five");
  });

  it("refetches after TTL and can serve stale data if the live fetch fails", async () => {
    let calls = 0;
    let current = 0;
    const fetch = async () => {
      calls += 1;
      if (calls === 1) return mockResponse();
      throw new Error(`request to ${SECRET_URL} failed`);
    };
    const logs = [];
    const service = testService({
      fetch,
      now: () => current,
      ttlMs: 10 * 60 * 1000,
      logger: {
        log(content) {
          logs.push(String(content));
        },
      },
    });
    const message = {
      content: "who won Azul?",
      settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
    };
    const contents = [{ role: "user", parts: [{ text: "who won Azul?" }] }];

    await service.attachIfNeeded(contents, message);
    current = 11 * 60 * 1000;
    const stale = await service.attachIfNeeded(contents, message);
    assert.equal(calls, 2);
    assert.equal(stale.attached[0].stale, true);
    assert.match(stale.contents[0].parts[0].text, /Azul/);
    assert.ok(logs.every((line) => !line.includes("2PACX")));
    assert.ok(logs.some((line) => line.includes("docs.google.com/…")));
  });

  it("skips HTML bodies so a login page is not injected", async () => {
    const service = testService({
      fetch: async () => mockResponse({ text: "<!DOCTYPE html><html>login</html>" }),
    });
    const result = await service.attachIfNeeded(
      [{ role: "user", parts: [{ text: "who won Catan?" }] }],
      {
        content: "who won Catan?",
        settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
      }
    );
    assert.deepEqual(result.attached, []);
    assert.equal(result.contents[0].parts[0].text, "who won Catan?");
  });

  it("skips HTML even when the body starts with a BOM", async () => {
    const service = testService({
      fetch: async () => mockResponse({ text: "\uFEFF<!DOCTYPE html><html>login</html>" }),
    });
    const result = await service.attachIfNeeded(
      [{ role: "user", parts: [{ text: "who won Catan?" }] }],
      {
        content: "who won Catan?",
        settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
      }
    );
    assert.deepEqual(result.attached, []);
  });

  it("does not attach from earlier history on a non-games follow-up", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
    });
    const result = await service.attachIfNeeded(
      [
        { role: "user", parts: [{ text: "who won Catan last week?" }] },
        { role: "model", parts: [{ text: "Will" }] },
        { role: "user", parts: [{ text: "thanks" }] },
      ],
      {
        content: "thanks",
        settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
      }
    );
    assert.equal(calls, 0);
    assert.deepEqual(result.attached, []);
    assert.equal(result.contents[2].parts[0].text, "thanks");
  });

  it("does not attach from history when this turn's content is empty", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
    });
    const history = [
      { role: "user", parts: [{ text: "who won Catan last week?" }] },
      { role: "model", parts: [{ text: "Will" }] },
    ];
    const settings = { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] };
    const empty = await service.attachIfNeeded(history, { content: "", settings });
    const missing = await service.attachIfNeeded(history, { settings });
    assert.equal(calls, 0);
    assert.deepEqual(empty.attached, []);
    assert.deepEqual(missing.attached, []);
    assert.equal(empty.contents[0].parts[0].text, "who won Catan last week?");
    assert.equal(missing.contents[0].parts[0].text, "who won Catan last week?");
  });

  it("classifies HTTP, parse, and timeout failures and counts CSV rows", () => {
    assert.equal(csvRowCount(PLAYS_CSV), 3);
    assert.equal(classifyFetchError(new Error("HTTP 503")), "http_error");
    assert.equal(classifyFetchError(new Error("empty body")), "parse_error");
    assert.equal(classifyFetchError(new Error("HTML instead of CSV/text")), "parse_error");
    assert.equal(classifyFetchError({ message: "compressed body" }), "parse_error");
    assert.equal(classifyFetchError({ type: "request-timeout", message: "network timeout" }), "timeout");
    assert.equal(
      classifyFetchError({ name: "TimeoutError", message: "The operation was aborted due to timeout" }),
      "timeout"
    );
    assert.equal(classifyFetchError({ name: "AbortError", message: "This operation was aborted" }), "timeout");
    assert.equal(classifyFetchError(new Error("URL host is not allowed.")), "error");
  });

  it("records last_ok_at / last_error / last_row_count and can force a refresh", async () => {
    let calls = 0;
    const persisted = [];
    const fetch = async () => {
      calls += 1;
      if (calls === 1) return mockResponse();
      return mockResponse({ ok: false, status: 500, text: "nope" });
    };
    const service = testService({
      fetch,
      persistPackStatus(guildId, packName, status) {
        persisted.push({ guildId, packName, ...status });
      },
    });
    const message = {
      guild: { id: "guild-1" },
      content: "Who has the most wins?",
      settings: { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] },
    };
    const contents = [{ role: "user", parts: [{ text: "Who has the most wins?" }] }];

    await service.attachIfNeeded(contents, message);
    assert.equal(calls, 1);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].guildId, "guild-1");
    assert.equal(persisted[0].packName, "plays");
    assert.equal(persisted[0].last_result, "ok");
    assert.equal(persisted[0].last_row_count, 3);
    assert.ok(persisted[0].last_ok_at);
    assert.equal(persisted[0].last_error, null);

    await service.attachIfNeeded(contents, message);
    assert.equal(calls, 1);
    assert.equal(persisted.length, 1);

    const live = await service.fetchUrl(SECRET_URL, { force: true });
    assert.equal(calls, 2);
    assert.equal(live.serving_stale, true);
    assert.equal(live.last_result, "http_error");
    assert.match(live.last_error, /HTTP 500/);
    assert.equal(live.last_row_count, 3);
    const status = service.getUrlStatus(SECRET_URL);
    assert.equal(status.last_result, "http_error");
    assert.equal(status.inCache, true);
    assert.equal(status.cacheStale, false);
  });

  it("persists scrubbed status onto guild packs without storing a new URL", () => {
    const store = {};
    const client = {
      settings: {
        has(id) {
          return Boolean(store[id]);
        },
        get(id) {
          return store[id];
        },
        set(id, value, key) {
          if (!store[id]) store[id] = {};
          if (key) store[id][key] = value;
          else store[id] = value;
        },
      },
    };
    store["guild-1"] = { context_packs: [{ name: "plays", kind: "plays", url: SECRET_URL }] };
    persistGuildPackStatus(client, "guild-1", "plays", {
      last_ok_at: 11,
      last_attempt_at: 12,
      last_result: "timeout",
      last_error: "network timeout",
      last_row_count: 3,
      last_bytes: 99,
    });
    const pack = store["guild-1"].context_packs[0];
    assert.equal(pack.url, SECRET_URL);
    assert.equal(pack.last_result, "timeout");
    assert.equal(pack.last_ok_at, 11);
    assert.equal(pack.last_row_count, 3);
  });
});

describe("SSRF protections on fetch", () => {
  it("does not follow a redirect to a private or metadata URL", async () => {
    const requested = [];
    const service = testService({
      fetch: async (url) => {
        requested.push(String(url));
        if (String(url) === "https://evil.example/r") {
          return mockResponse({
            ok: false,
            status: 302,
            text: "stolen",
            headers: { location: "http://169.254.169.254/computeMetadata/v1/" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    });
    const result = await service.fetchUrl("https://evil.example/r");
    assert.equal(result.ok, false);
    assert.deepEqual(requested, ["https://evil.example/r"]);
    assert.doesNotMatch(result.error || "", /169\.254/);
    assert.doesNotMatch(result.error || "", /computeMetadata/);
  });

  it("does not follow a redirect to an IPv6-mapped metadata host", async () => {
    const requested = [];
    const service = testService({
      fetch: async (url) => {
        requested.push(String(url));
        return mockResponse({
          ok: false,
          status: 302,
          headers: { location: "https://[::ffff:169.254.169.254]/latest/meta-data/" },
        });
      },
    });
    const result = await service.fetchUrl("https://evil.example/mapped");
    assert.equal(result.ok, false);
    assert.deepEqual(requested, ["https://evil.example/mapped"]);
    assert.doesNotMatch(result.error || "", /169\.254/);
    assert.doesNotMatch(result.error || "", /meta-data/);
  });

  it("does not fetch when DNS resolves to a private address", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
      lookup: async () => ["169.254.169.254"],
    });
    const result = await service.fetchUrl("https://public-looking.example/plays.csv");
    assert.equal(result.ok, false);
    assert.match(result.error, /not allowed/);
    assert.equal(calls, 0);
  });

  it("does not fetch a stored private URL even if Enmap already has it", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
    });
    const result = await service.fetchUrl("http://127.0.0.1/plays.csv");
    assert.equal(result.ok, false);
    assert.match(result.error, /https|not allowed/);
    assert.equal(calls, 0);
  });

  it("follows a same-policy https redirect to a public host", async () => {
    const requested = [];
    const service = testService({
      fetch: async (url) => {
        requested.push(String(url));
        if (String(url) === "https://docs.google.com/spreadsheets/pub") {
          return mockResponse({
            ok: false,
            status: 302,
            headers: { location: `${SECRET_URL}` },
          });
        }
        assert.equal(String(url), SECRET_URL);
        return mockResponse();
      },
    });
    const result = await service.fetchUrl("https://docs.google.com/spreadsheets/pub");
    assert.equal(result.ok, true);
    assert.deepEqual(requested, ["https://docs.google.com/spreadsheets/pub", SECRET_URL]);
    assert.match(result.text, /Azul/);
  });

  it("does not fetch DNS-rebinding style hosts that encode loopback", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
      lookup: async () => ["127.0.0.1"],
    });
    const result = await service.fetchUrl("https://127.0.0.1.nip.io/plays.csv");
    assert.equal(result.ok, false);
    assert.match(result.error, /not allowed/);
    assert.equal(calls, 0);
  });

  it("does not fetch DNS that returns IPv4-translated / NAT64 / 6to4 private embeddings", async () => {
    for (const resolved of [
      ["::ffff:0:169.254.169.254"],
      ["64:ff9b::a9fe:a9fe"],
      ["::a9fe:a9fe"],
      ["2002:a9fe:a9fe::"],
      ["93.184.216.34", "::ffff:0:169.254.169.254"],
      [RFC8215_NAT64_48],
      [TEREDO_SERVER],
      [ISATAP],
      ["93.184.216.34", RFC8215_NAT64_48],
      ["93.184.216.34", TEREDO_SERVER],
      ["93.184.216.34", ISATAP],
    ]) {
      let calls = 0;
      const service = testService({
        fetch: async () => {
          calls += 1;
          return mockResponse();
        },
        lookup: async () => resolved,
      });
      const result = await service.fetchUrl("https://public-looking.example/plays.csv");
      assert.equal(result.ok, false, String(resolved));
      assert.match(result.error, /not allowed/, String(resolved));
      assert.equal(calls, 0, String(resolved));
    }
  });

  it("does not follow a redirect to a translated-mapped or NAT64 metadata host", async () => {
    const locations = [
      "https://[::ffff:0:169.254.169.254]/latest/meta-data/",
      "https://[64:ff9b::a9fe:a9fe]/",
      "https://[::a9fe:a9fe]/",
      "https://[2002:a9fe:a9fe::]/",
      `https://[${RFC8215_NAT64_48}]/`,
      `https://[${TEREDO_SERVER}]/`,
      `https://[${ISATAP}]/`,
    ];
    for (const location of locations) {
      const requested = [];
      const service = testService({
        fetch: async (url) => {
          requested.push(String(url));
          return mockResponse({
            ok: false,
            status: 302,
            headers: { location },
          });
        },
      });
      const result = await service.fetchUrl("https://evil.example/translated");
      assert.equal(result.ok, false, location);
      assert.deepEqual(requested, ["https://evil.example/translated"], location);
      assert.doesNotMatch(result.error || "", /169\.254|a9fe|meta-data|ff9b|2002/, location);
    }
  });

  it("does not GET RFC 8215 NAT64 /48, Teredo, or ISATAP embeddings of blocked IPv4", async () => {
    for (const address of LEFTOVER_TRANSLATION_ADDRESSES) {
      const literalUrl = `https://[${address}]/plays.csv`;
      let literalCalls = 0;
      const literalService = testService({
        fetch: async () => {
          literalCalls += 1;
          return mockResponse();
        },
      });
      const literal = await literalService.fetchUrl(literalUrl);
      assert.equal(literal.ok, false, `literal GET ${address}`);
      assert.match(literal.error, /not allowed/, `literal ${address}`);
      assert.equal(literalCalls, 0, `literal GET must not fire for ${address}`);

      let dnsCalls = 0;
      const dnsService = testService({
        fetch: async () => {
          dnsCalls += 1;
          return mockResponse();
        },
        lookup: async () => [address],
      });
      const dns = await dnsService.fetchUrl("https://public-looking.example/plays.csv");
      assert.equal(dns.ok, false, `DNS GET ${address}`);
      assert.match(dns.error, /not allowed/, `DNS ${address}`);
      assert.equal(dnsCalls, 0, `DNS GET must not fire for ${address}`);

      let mixedCalls = 0;
      const mixedService = testService({
        fetch: async () => {
          mixedCalls += 1;
          return mockResponse();
        },
        lookup: async () => ["93.184.216.34", address],
      });
      const mixed = await mixedService.fetchUrl("https://public-looking.example/plays.csv");
      assert.equal(mixed.ok, false, `mixed DNS GET ${address}`);
      assert.equal(mixedCalls, 0, `mixed DNS GET must not fire for ${address}`);

      const requested = [];
      const redirectService = testService({
        fetch: async (url) => {
          requested.push(String(url));
          return mockResponse({
            ok: false,
            status: 302,
            headers: { location: `https://[${address}]/` },
          });
        },
      });
      const redirected = await redirectService.fetchUrl("https://evil.example/leftover");
      assert.equal(redirected.ok, false, `redirect GET ${address}`);
      assert.deepEqual(requested, ["https://evil.example/leftover"], `redirect must not follow ${address}`);
    }
  });

  it("performs at most 3 fetches when following redirects", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse({
          ok: false,
          status: 302,
          headers: { location: `https://example.com/hop${calls}` },
        });
      },
    });
    const result = await service.fetchUrl("https://example.com/start");
    assert.equal(result.ok, false);
    assert.equal(MAX_REDIRECTS, 3);
    assert.equal(calls, 3);
    assert.match(result.error, /too many redirects/);
  });

  it("uses a per-hop AbortSignal and manual redirects instead of node-fetch v2 options", async () => {
    let captured;
    const service = testService({
      fetch: async (_url, opts) => {
        captured = opts;
        return mockResponse();
      },
    });
    const result = await service.fetchUrl("https://example.com/plays.csv");
    assert.equal(result.ok, true);
    assert.equal(captured.redirect, "manual");
    assert.ok(captured.signal instanceof AbortSignal);
    assert.equal(captured.timeout, undefined);
    assert.equal(captured.size, undefined);
    assert.equal(captured.follow, undefined);
    assert.equal(Object.hasOwn(captured, "timeout"), false);
    assert.equal(Object.hasOwn(captured, "size"), false);
    assert.equal(Object.hasOwn(captured, "follow"), false);
    assert.equal(captured.headers["Accept-Encoding"], "identity");
    assert.equal(FETCH_TIMEOUT_MS, 8000);
    assert.equal(MAX_BYTES, 256 * 1024);
  });

  it("aborts a hung fetch via the per-hop timeout", async () => {
    const service = testService({
      timeoutMs: 50,
      fetch: (_url, opts) =>
        new Promise((_, reject) => {
          assert.ok(opts.signal);
          opts.signal.addEventListener("abort", () => {
            const error = new Error("The operation was aborted due to timeout");
            error.name = "TimeoutError";
            reject(error);
          });
        }),
    });
    const result = await service.fetchUrl("https://example.com/plays.csv");
    assert.equal(result.ok, false);
    assert.equal(result.last_result, "timeout");
    assert.match(result.error, /timeout|aborted/i);
  });

  it("aborts a hung DNS lookup via the per-hop timeout", { timeout: 3000 }, async () => {
    let fetchCalls = 0;
    const service = testService({
      timeoutMs: 50,
      lookup: () => new Promise(() => {}),
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("fetch should not run while DNS is hung");
      },
    });
    const started = Date.now();
    const result = await service.fetchUrl("https://example.com/plays.csv");
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.equal(result.last_result, "timeout");
    assert.match(result.error, /timeout|aborted/i);
    assert.equal(fetchCalls, 0);
    assert.ok(elapsed < 1000, `DNS timeout took ${elapsed}ms`);
  });

  it("does not cache gzip, deflate, or br encoded CSV as a successful pack", async () => {
    for (const encoding of ["gzip", "deflate", "br"]) {
      const service = testService({
        fetch: async () =>
          streamResponse({
            chunks: [PLAYS_CSV],
            headers: { "content-encoding": encoding, "content-type": "text/csv" },
          }),
      });
      const result = await service.fetchUrl("https://example.com/plays.csv");
      assert.equal(result.ok, false, encoding);
      assert.notEqual(result.last_result, "ok", encoding);
      assert.equal(result.last_result, "parse_error", encoding);
      assert.match(result.error, /compressed body/i, encoding);
      assert.equal(result.text, undefined, encoding);
    }
  });

  it("enforces a streamed body size cap without buffering the whole response", async () => {
    let cancelled = false;
    const maxBytes = 64;
    const service = testService({
      maxBytes,
      fetch: async () => {
        let pullCount = 0;
        const stream = new ReadableStream({
          pull(controller) {
            pullCount += 1;
            if (pullCount === 1) {
              controller.enqueue(new Uint8Array(maxBytes));
              return;
            }
            controller.enqueue(new Uint8Array(1).fill(65));
          },
          cancel() {
            cancelled = true;
          },
        });
        return {
          ok: true,
          status: 200,
          headers: {
            get() {
              return null;
            },
          },
          body: stream,
          async text() {
            throw new Error("text() should not be used when a streamed body is present");
          },
        };
      },
    });
    const result = await service.fetchUrl("https://example.com/plays.csv");
    assert.equal(result.ok, false);
    assert.match(result.error, /body too large/);
    assert.equal(result.last_result, "parse_error");
    assert.equal(cancelled, true);
  });

  it("rejects oversized Content-Length before reading the body", async () => {
    let textCalled = false;
    let cancelled = false;
    const service = testService({
      maxBytes: 32,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: {
          get(name) {
            return String(name).toLowerCase() === "content-length" ? "99999" : null;
          },
        },
        body: {
          getReader() {
            throw new Error("body should not be read when Content-Length exceeds the cap");
          },
          async cancel() {
            cancelled = true;
          },
        },
        async text() {
          textCalled = true;
          return "x".repeat(99999);
        },
      }),
    });
    const result = await service.fetchUrl("https://example.com/plays.csv");
    assert.equal(result.ok, false);
    assert.match(result.error, /body too large/);
    assert.equal(textCalled, false);
    assert.equal(cancelled, true);
  });

  it("reads a streamed CSV body under the size cap", async () => {
    const service = testService({
      fetch: async () => streamResponse({ chunks: [PLAYS_CSV] }),
    });
    const result = await service.fetchUrl("https://example.com/plays.csv");
    assert.equal(result.ok, true);
    assert.match(result.text, /Azul/);
    assert.equal(result.last_row_count, 3);
  });

  it("still checks each redirect hop when the Location is a relative path", async () => {
    const requested = [];
    const service = testService({
      fetch: async (url) => {
        requested.push(String(url));
        if (String(url) === "https://example.com/start") {
          return mockResponse({
            ok: false,
            status: 307,
            headers: { location: "/next" },
          });
        }
        if (String(url) === "https://example.com/next") {
          return mockResponse({
            ok: false,
            status: 308,
            headers: { location: "https://169.254.169.254/csv" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    });
    const result = await service.fetchUrl("https://example.com/start");
    assert.equal(result.ok, false);
    assert.deepEqual(requested, ["https://example.com/start", "https://example.com/next"]);
    assert.doesNotMatch(result.error || "", /169\.254/);
  });

  it("tells the model when a stored private URL cannot be fetched instead of silently continuing", async () => {
    let calls = 0;
    const service = testService({
      fetch: async () => {
        calls += 1;
        return mockResponse();
      },
    });
    const result = await service.attachIfNeeded(
      [{ role: "user", parts: [{ text: "who won Catan?" }] }],
      {
        content: "who won Catan?",
        settings: {
          context_packs: [{ name: "plays", kind: "plays", url: "http://127.0.0.1/plays.csv" }],
        },
      }
    );
    assert.equal(calls, 0);
    assert.deepEqual(result.attached, []);
    assert.equal(result.contents[0].parts[0].text, "who won Catan?");
    assert.match(result.note, /could not be loaded/);
    assert.match(result.note, /plays/);
    assert.doesNotMatch(result.note, /127\.0\.0\.1/);
  });
});

describe("pinned HTTPS agent lookup", () => {
  function lookupAsync(lookup, hostname, options) {
    return new Promise((resolve, reject) => {
      lookup(hostname, options, (error, addresses, family) => {
        if (error) reject(error);
        else resolve({ addresses, family });
      });
    });
  }

  it("returns address objects when Node calls lookup with {all:true}", async () => {
    const lookup = createPinnedLookup(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);
    const { addresses, family } = await lookupAsync(lookup, "docs.google.com", {
      all: true,
      verbatim: true,
      hints: 32,
    });
    assert.equal(family, undefined);
    assert.ok(Array.isArray(addresses));
    assert.equal(typeof addresses[0], "object");
    assert.equal(addresses[0].address, "93.184.216.34");
    assert.equal(addresses[0].family, 4);
    assert.equal(addresses[1].address, "2606:2800:220:1:248:1893:25c8:1946");
    assert.equal(addresses[1].family, 6);
    assert.notEqual(addresses[0].address, undefined);
  });

  it("https.request with the pinned agent does not throw Invalid IP address on Happy Eyeballs", async () => {
    const agent = createPinnedHttpsAgent(["93.184.216.34"]);
    const fromAgent = await lookupAsync(agent.options.lookup, "docs.google.com", { all: true, hints: 32 });
    assert.deepEqual(fromAgent.addresses, [{ address: "93.184.216.34", family: 4 }]);

    // Drive the real Node HTTP stack (it calls lookup with {all:true}). Connecting
    // to 127.0.0.1:1 fails immediately; the broken callback threw first.
    const liveAgent = new https.Agent({ lookup: createPinnedLookup(["127.0.0.1"]) });
    const error = await new Promise((resolve) => {
      const req = https.request(
        {
          hostname: "docs.google.com",
          port: 1,
          path: "/",
          method: "GET",
          agent: liveAgent,
        },
        (res) => {
          res.resume();
          resolve(new Error(`unexpected response ${res.statusCode}`));
        }
      );
      req.on("error", resolve);
      req.end();
    });
    assert.doesNotMatch(error.message, /Invalid IP address/);
    assert.notEqual(error.message, "Invalid IP address: undefined");
  });

  it("throws if nativeContextPackFetch is called without a pinned agent", () => {
    assert.throws(
      () => nativeContextPackFetch("https://example.com/plays.csv", { method: "GET" }),
      /pinned https\.Agent is required/
    );
  });

  it("pins TCP to the resolved address even when the URL hostname would rebind", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`pinned-ok ${req.headers.host}`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const lookup = createPinnedLookup(["127.0.0.1"]);
      const body = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "docs.google.com",
            port,
            path: "/plays.csv",
            method: "GET",
            agent: new http.Agent({ lookup }),
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.match(body, /pinned-ok/);
    } finally {
      server.close();
    }
  });
});

function windowsOpensslCandidates(env = process.env) {
  const candidates = [];
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"];
  const localAppData = env.LOCALAPPDATA;

  candidates.push(
    join(programFiles, "Git", "usr", "bin", "openssl.exe"),
    join(programFiles, "Git", "mingw64", "bin", "openssl.exe"),
    join(programFiles, "OpenSSL-Win64", "bin", "openssl.exe")
  );
  if (programFilesX86) {
    candidates.push(join(programFilesX86, "Git", "usr", "bin", "openssl.exe"));
  }
  if (localAppData) {
    candidates.push(join(localAppData, "Programs", "Git", "usr", "bin", "openssl.exe"));
  }
  return [...new Set(candidates)];
}

function formatOpensslError(bin, result) {
  const detail =
    result.error?.message ||
    result.stderr?.trim() ||
    result.stdout?.trim() ||
    (result.signal ? `terminated by ${result.signal}` : `exit status ${result.status ?? "unknown"}`);
  return `openssl failed (${bin}): ${detail}`;
}

function runOpenssl(
  args,
  { platform = process.platform, env = process.env, spawn = spawnSync, fileExists = existsSync } = {}
) {
  let bin = "openssl";
  let result = spawn(bin, args, { encoding: "utf8" });

  if (result.error?.code === "ENOENT" && platform === "win32") {
    for (const candidate of windowsOpensslCandidates(env)) {
      if (!fileExists(candidate)) continue;
      bin = candidate;
      result = spawn(bin, args, { encoding: "utf8" });
      if (result.error?.code !== "ENOENT") break;
    }
  }

  if (result.error || result.status !== 0) {
    throw new Error(formatOpensslError(bin, result));
  }
  return result;
}

describe("runOpenssl test helper", () => {
  it("falls back to common Windows openssl.exe locations on ENOENT", () => {
    const expectedFallback = join("C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
    const calls = [];
    const result = runOpenssl(["version"], {
      platform: "win32",
      env: { ProgramFiles: "C:\\Program Files" },
      fileExists: (candidate) => candidate === expectedFallback,
      spawn: (bin) => {
        calls.push(bin);
        if (bin === "openssl") {
          const err = new Error("spawnSync openssl ENOENT");
          err.code = "ENOENT";
          return { status: null, error: err };
        }
        return { status: 0, stdout: "OpenSSL 3.0.0\n", stderr: "" };
      },
    });
    assert.equal(result.status, 0);
    assert.deepEqual(calls, ["openssl", expectedFallback]);
  });

  it("includes spawnSync error.message instead of undefined when openssl is unavailable", () => {
    assert.throws(
      () =>
        runOpenssl(["version"], {
          platform: "win32",
          env: { ProgramFiles: "C:\\Program Files" },
          fileExists: () => false,
          spawn: () => {
            const err = new Error("spawnSync openssl ENOENT");
            err.code = "ENOENT";
            return { status: null, error: err };
          },
        }),
      /openssl failed \(openssl\): spawnSync openssl ENOENT/
    );
  });

  it("does not probe Windows fallback paths on non-Windows platforms", () => {
    let checkedExists = false;
    assert.throws(
      () =>
        runOpenssl(["version"], {
          platform: "linux",
          fileExists: () => {
            checkedExists = true;
            return true;
          },
          spawn: () => {
            const err = new Error("spawnSync openssl ENOENT");
            err.code = "ENOENT";
            return { status: null, error: err };
          },
        }),
      /openssl failed \(openssl\): spawnSync openssl ENOENT/
    );
    assert.equal(checkedExists, false);
  });
});

describe("default nativeContextPackFetch against local HTTPS", () => {
  let tlsCreds;

  before(() => {
    const dir = mkdtempSync(join(tmpdir(), "context-pack-tls-"));
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    try {
      runOpenssl([
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=example.com",
        "-addext",
        "subjectAltName=DNS:example.com",
      ]);
      tlsCreds = {
        key: readFileSync(keyPath),
        cert: readFileSync(certPath),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function withLocalHttps(handler, run) {
    const server = https.createServer(tlsCreds, handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      return await run(port);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }

  function liveService(overrides = {}) {
    return createContextPackService({
      lookup: async () => ["127.0.0.1"],
      allowAddresses: ["127.0.0.1"],
      httpsAgentOptions: { ca: tlsCreds.cert },
      logger: { log() {} },
      ...overrides,
    });
  }

  it("uses the pinned agent so example.com traffic hits the loopback listener", async () => {
    const seen = [];
    await withLocalHttps(
      (req, res) => {
        seen.push({ host: req.headers.host, url: req.url });
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.end(PLAYS_CSV);
      },
      async (port) => {
        const result = await liveService().fetchUrl(`https://example.com:${port}/plays.csv`);
        assert.equal(result.ok, true);
        assert.match(result.text, /Azul/);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].host, `example.com:${port}`);
        assert.equal(seen[0].url, "/plays.csv");
      }
    );
  });

  it("aborts a hung socket via the per-hop timeout", { timeout: 3000 }, async () => {
    await withLocalHttps(
      () => {
        // Accept the TLS connection and never write a response.
      },
      async (port) => {
        const result = await liveService({ timeoutMs: 150 }).fetchUrl(`https://example.com:${port}/hang`);
        assert.equal(result.ok, false);
        assert.equal(result.last_result, "timeout");
        assert.match(result.error, /timeout|aborted/i);
      }
    );
  });

  it("enforces the streamed body size cap on the DNS-pin path", async () => {
    await withLocalHttps(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.write("a".repeat(16));
        setImmediate(() => {
          res.write("b".repeat(16));
          setImmediate(() => {
            res.write("c".repeat(16));
            res.end();
          });
        });
      },
      async (port) => {
        const result = await liveService({ maxBytes: 32 }).fetchUrl(`https://example.com:${port}/big.csv`);
        assert.equal(result.ok, false);
        assert.match(result.error, /body too large/);
        assert.equal(result.last_result, "parse_error");
      }
    );
  });

  it("does not crash the process on 204/205/304 or an out-of-range status", async () => {
    const uncaught = [];
    const onUncaught = (error) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaught);
    try {
      await withLocalHttps(
        (req, res) => {
          const code = Number(String(req.url).slice(1)) || 204;
          res.writeHead(code);
          res.end();
        },
        async (port) => {
          const service = liveService();
          const expected = {
            204: "http_error",
            205: "http_error",
            304: "http_error",
            999: "http_error",
          };
          for (const [status, lastResult] of Object.entries(expected)) {
            const result = await service.fetchUrl(`https://example.com:${port}/${status}`);
            assert.equal(result.ok, false, `status ${status}`);
            assert.equal(result.last_result, lastResult, `status ${status}`);
            assert.match(result.error, new RegExp(`HTTP ${status}`), `status ${status}`);
          }
        }
      );
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
    assert.equal(uncaught.length, 0, uncaught[0]?.stack || uncaught[0]?.message);
  });

  it("re-validates a redirect target before the next https.request", async () => {
    const events = [];
    const origRequest = https.request;
    https.request = function spyHttpsRequest(url, options, callback) {
      if (url instanceof URL) events.push(`request:${url.pathname}`);
      return origRequest.apply(this, arguments);
    };
    try {
      await withLocalHttps(
        (req, res) => {
          if (req.url === "/start") {
            res.writeHead(302, {
              Location: `https://example.com:${req.socket.localPort}/plays.csv`,
            });
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "text/csv" });
          res.end(PLAYS_CSV);
        },
        async (port) => {
          const service = liveService({
            lookup: async (host) => {
              events.push(`lookup:${host}`);
              return ["127.0.0.1"];
            },
          });
          const result = await service.fetchUrl(`https://example.com:${port}/start`);
          assert.equal(result.ok, true);
          assert.match(result.text, /Azul/);
          assert.deepEqual(events, [
            "lookup:example.com",
            "request:/start",
            "lookup:example.com",
            "request:/plays.csv",
          ]);
        }
      );
    } finally {
      https.request = origRequest;
    }
  });

  it("rejects HTTP 204 as an empty-body HTTP error without an uncaught throw", { timeout: 3000 }, async () => {
    const uncaught = [];
    const onUncaught = (error) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaught);
    try {
      await withLocalHttps(
        (_req, res) => {
          res.writeHead(204);
          res.end();
        },
        async (port) => {
          const result = await liveService({ timeoutMs: 1000 }).fetchUrl(
            `https://example.com:${port}/plays.csv`
          );
          assert.equal(result.ok, false);
          assert.equal(result.last_result, "http_error");
          assert.match(result.error, /HTTP 204/i);
        }
      );
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
    assert.equal(uncaught.length, 0, uncaught[0]?.stack || uncaught[0]?.message);
  });

  it("rejects HTTP 304 as an empty-body HTTP error without an uncaught throw", { timeout: 3000 }, async () => {
    const uncaught = [];
    const onUncaught = (error) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaught);
    try {
      await withLocalHttps(
        (_req, res) => {
          res.writeHead(304);
          res.end();
        },
        async (port) => {
          const result = await liveService({ timeoutMs: 1000 }).fetchUrl(
            `https://example.com:${port}/plays.csv`
          );
          assert.equal(result.ok, false);
          assert.equal(result.last_result, "http_error");
          assert.match(result.error, /HTTP 304/i);
        }
      );
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
    assert.equal(uncaught.length, 0, uncaught[0]?.stack || uncaught[0]?.message);
  });

  it("does not cache gzip Content-Encoding CSV from the HTTPS adapter", async () => {
    const gzipped = zlib.gzipSync(Buffer.from(PLAYS_CSV));
    await withLocalHttps(
      (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "text/csv",
          "Content-Encoding": "gzip",
        });
        res.end(gzipped);
      },
      async (port) => {
        const result = await liveService().fetchUrl(`https://example.com:${port}/plays.csv`);
        assert.equal(result.ok, false);
        assert.notEqual(result.last_result, "ok");
        assert.equal(result.last_result, "parse_error");
        assert.match(result.error, /compressed body/i);
        assert.equal(result.text, undefined);
      }
    );
  });
});

describe("safe pack preview", () => {
  it("shows header plus a char-capped sample of rows", () => {
    const preview = formatPackPreview(PLAYS_CSV, { maxRows: 2 });
    assert.match(preview.snippet, /^Date,Game,Players,Winner/);
    assert.match(preview.snippet, /Azul/);
    assert.match(preview.snippet, /Catan/);
    assert.doesNotMatch(preview.snippet, /Wingspan/);
    assert.equal(preview.rowsShown, 2);
    assert.equal(preview.rowsTotal, 3);
    assert.equal(preview.truncated, true);
    assert.equal(PREVIEW_MAX_ROWS, 8);
    assert.ok(PREVIEW_MAX_CHARS > 100);
  });

  it("redacts obvious secrets, emails, and URLs without echoing pack tokens", () => {
    const csv = [
      "Date,api_key,email,notes",
      `2026-01-04,sk-abcdefghijklmnopqrstuvwxyz,will@example.com,see ${SECRET_URL}`,
      "2026-01-11,AIzaSyD-thisIsAFakeGoogleKey12345,other@example.com,ok",
    ].join("\n");
    const preview = formatPackPreview(csv);
    assert.match(preview.snippet, /Date,api_key,email,notes/);
    assert.match(preview.snippet, /\[redacted\]/);
    assert.doesNotMatch(preview.snippet, /sk-abcdefghijklmnopqrstuvwxyz/);
    assert.doesNotMatch(preview.snippet, /AIzaSyD/);
    assert.doesNotMatch(preview.snippet, /will@example\.com/);
    assert.doesNotMatch(preview.snippet, /other@example\.com/);
    assert.doesNotMatch(preview.snippet, /2PACX/);
    assert.doesNotMatch(preview.snippet, /SecretToken/);
    assert.match(preview.snippet, /https:\/\/docs\.google\.com\/…/);
    assert.equal(redactPreviewText(`token ${SECRET_URL}`).includes("2PACX"), false);
    assert.deepEqual(splitCsvLine('Azul,"Shane, Will",ok'), ["Azul", "Shane, Will", "ok"]);
  });
});
