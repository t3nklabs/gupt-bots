import { sendTextReply } from "../relay.js";

// Open Library: keyless search, no signup. Be polite: identify via User-Agent.
const SEARCH_BASE = (process.env.BOOKS_API_BASE || "https://openlibrary.org/search.json").replace(/[?]+$/, "");
const FETCH_TIMEOUT_MS = clampInt(process.env.BOOKS_TIMEOUT_MS, 8000, 2000, 20000);
const CACHE_TTL_MS = clampInt(process.env.BOOKS_CACHE_TTL_MS, 10 * 60 * 1000, 0, 24 * 60 * 60 * 1000);
const CACHE_MAX_ENTRIES = 200;
const MAX_RESULTS = 5;

export const booksProfile = {
  name: "Books Bot",
  about: "Find books by title or author. Send a title like 'dune' or 'the lord of the rings' and get author, year, editions and a link.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const booksBeacon = {
  name: "books-bot",
  description: "Book finder over encrypted DM. Send a title or author (e.g. 'dune') to get author, first published year, editions and an Open Library link.",
  owner: "Antigravity",
  website: "https://github.com/t3nklabs/gupt-bots",
};

function clampInt(value, fallback, min, max) {
  const num = parseInt(value ?? "", 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function truncate(value, max) {
  const str = String(value ?? "");
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

export function normalizeQuery(text) {
  return String(text || "")
    .trim()
    .replace(/^(books?|book|find|search)\s*[:-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

const HELP_TEXT =
  "📖 *Books Bot*\n\n" +
  "Send a book title or author and I'll look it up on Open Library.\n\n" +
  "Examples:\n" +
  "- `dune`\n" +
  "- `the lord of the rings`\n" +
  "- `frank herbert`\n" +
  "- `pride and prejudice`\n\n" +
  "I use the public Open Library API (no key, no tracking).";

export class RequestError extends Error {
  constructor(userMessage, { cause, reason } = {}) {
    super(userMessage);
    this.name = "RequestError";
    this.userMessage = userMessage;
    this.reason = reason;
    if (cause) this.cause = cause;
  }
}

async function requestJson(url, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        accept: "application/json; charset=utf-8",
        "user-agent": "gupt-books-bot/1.0 (https://github.com/t3nklabs/gupt-bots)",
      },
    });
  } catch (err) {
    const reason = err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : "network";
    throw new RequestError("Open Library is unreachable right now. Try again in a moment.", { cause: err, reason });
  }

  if (res.status === 429) {
    throw new RequestError("Open Library rate-limited this request. Try again in a moment.", { reason: "rate-limited" });
  }
  if (!res.ok) {
    const reason = res.status >= 500 ? "server" : "bad-request";
    throw new RequestError(`Open Library request failed (${res.status}). Try again in a moment.`, { reason });
  }

  try {
    return await res.json();
  } catch (err) {
    throw new RequestError("Open Library returned an unreadable response. Try again in a moment.", { cause: err, reason: "bad-json" });
  }
}

const cache = new Map();
const inflight = new Map();

export function clearBooksCache() {
  cache.clear();
  inflight.clear();
}

export function booksCacheSize() {
  return cache.size;
}

function cacheGet(key) {
  if (CACHE_TTL_MS <= 0) return undefined;
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (CACHE_TTL_MS <= 0) return;
  cache.delete(key);
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

function pickIsbn(isbns) {
  if (!Array.isArray(isbns) || !isbns.length) return "";
  const first = String(isbns[0] || "").trim();
  return first;
}

export function formatBook(doc) {
  if (!doc || typeof doc !== "object") return null;
  const title = String(doc.title || "").trim();
  if (!title) return null;

  const authors = Array.isArray(doc.author_name)
    ? doc.author_name.map((a) => String(a || "").trim()).filter(Boolean)
    : [];
  const year = doc.first_publish_year != null && String(doc.first_publish_year).trim() !== ""
    ? String(doc.first_publish_year)
    : "";
  const editions = doc.edition_count != null && Number.isFinite(Number(doc.edition_count))
    ? Number(doc.edition_count)
    : null;
  const rating = doc.ratings_average != null && Number.isFinite(Number(doc.ratings_average))
    ? Number(doc.ratings_average)
    : null;
  const isbn = pickIsbn(doc.isbn);
  const key = String(doc.key || "").trim();
  const seenSubjects = new Set();
  const subjects = Array.isArray(doc.subject)
    ? doc.subject
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .filter((s) => {
          const k = s.toLowerCase();
          if (seenSubjects.has(k)) return false;
          seenSubjects.add(k);
          return true;
        })
        .slice(0, 3)
    : [];

  const lines = [`📖 *${truncate(title, 120)}*`];
  if (authors.length) lines.push(`👤 ${truncate(authors.join(", "), 150)}`);
  const meta = [];
  if (year) meta.push(`First published ${year}`);
  if (editions != null) meta.push(`${editions} edition${editions === 1 ? "" : "s"}`);
  if (rating != null) meta.push(`★ ${rating.toFixed(1)}`);
  if (isbn) meta.push(`ISBN ${isbn}`);
  if (meta.length) lines.push(meta.join(" · "));
  if (subjects.length) lines.push(`🏷 ${truncate(subjects.join(", "), 150)}`);
  if (key) lines.push(`🔗 https://openlibrary.org${key.startsWith("/") ? key : `/${key}`}`);

  return { title, text: lines.join("\n") };
}

export function formatBooksResponse(result) {
  if (!result || result.kind !== "ok") return null;
  const books = Array.isArray(result.books) ? result.books.slice(0, MAX_RESULTS) : [];
  if (!books.length) return null;

  const header = books.length === 1
    ? "📖 Found 1 book:"
    : `📖 Found ${books.length} match${books.length === 1 ? "" : "es"} for *${truncate(result.query, 80)}*:`;
  return [header, "", ...books.map((b) => b.text)].join("\n");
}

export async function searchBooks(query, fetchImpl = fetch) {
  const clean = normalizeQuery(query);
  if (!clean) return { kind: "empty" };

  const url = new URL(SEARCH_BASE);
  url.searchParams.set("q", clean);
  url.searchParams.set("limit", String(MAX_RESULTS));
  url.searchParams.set("fields", "key,title,author_name,first_publish_year,edition_count,cover_i,isbn,subject,ratings_average");

  const data = await requestJson(url, fetchImpl);
  const docs = Array.isArray(data?.docs) ? data.docs : [];
  const books = docs.map(formatBook).filter(Boolean);

  if (!books.length) return { kind: "not_found", query: clean };
  return { kind: "ok", query: clean, numFound: data?.numFound ?? docs.length, books };
}

export async function lookupBooks(query, fetchImpl = fetch) {
  const clean = normalizeQuery(query);
  if (!clean) return { kind: "empty" };

  const key = clean.toLowerCase();
  const cached = cacheGet(key);
  if (cached) return cached;

  if (inflight.has(key)) return inflight.get(key);

  const promise = (async () => {
    const result = await searchBooks(clean, fetchImpl);
    cacheSet(key, result);
    return result;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, promise);
  return promise;
}

export async function handleBooksMessage({ text, sender, relays, botKey, ttlSeconds }) {
  const query = normalizeQuery(text);

  if (!query || query.toLowerCase() === "help" || query === "?") {
    await sendTextReply(relays, botKey, sender, HELP_TEXT, { source: "books-bot", ttlSeconds });
    return;
  }

  let result;
  try {
    result = await lookupBooks(query);
  } catch (err) {
    const detail = err instanceof RequestError ? err.userMessage : "Book lookup failed. Try again in a moment.";
    await sendTextReply(relays, botKey, sender, `❌ ${detail}`, { source: "books-bot", ttlSeconds });
    return;
  }

  if (result.kind === "not_found") {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `🔎 No books found for *${truncate(result.query, 80)}* on Open Library.\n\nTry the exact title or author name (e.g. \`dune\`, \`frank herbert\`).`,
      { source: "books-bot", ttlSeconds },
    );
    return;
  }

  const formatted = formatBooksResponse(result);
  await sendTextReply(relays, botKey, sender, formatted || HELP_TEXT, { source: "books-bot", ttlSeconds });
}
