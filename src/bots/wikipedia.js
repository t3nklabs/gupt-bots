import { sendTextReply } from "../relay.js";

const WIKI_SUMMARY_BASE = (process.env.WIKIPEDIA_SUMMARY_BASE || "https://en.wikipedia.org/api/rest_v1/page/summary").replace(/\/+$/, "");
const WIKI_API_BASE = (process.env.WIKIPEDIA_API_BASE || "https://en.wikipedia.org/w/api.php").replace(/[?]+$/, "");
const FETCH_TIMEOUT_MS = clampInt(process.env.WIKIPEDIA_TIMEOUT_MS, 8000, 2000, 20000);
const CACHE_TTL_MS = clampInt(process.env.WIKIPEDIA_CACHE_TTL_MS, 10 * 60 * 1000, 0, 24 * 60 * 60 * 1000);
const CACHE_MAX_ENTRIES = 200;

export const wikipediaProfile = {
  name: "Wikipedia Bot",
  about: "Send a topic and get a short Wikipedia summary. Examples: 'alan turing', 'random', 'bitcoin'.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const wikipediaBeacon = {
  name: "wikipedia-bot",
  description: "Instant Wikipedia summaries over encrypted DM. Send any topic (or 'random') to get a plain-language summary and link.",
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

function normalizeQuery(text) {
  return String(text || "")
    .trim()
    .replace(/^(wiki|wikipedia|explain|define|what is|who is|tell me about)\s*[:-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

const HELP_TEXT =
  "📚 *Wikipedia Bot*\n\n" +
  "Send any topic and I'll reply with a short Wikipedia summary.\n\n" +
  "Examples:\n" +
  "- `alan turing`\n" +
  "- `what is quantum computing`\n" +
  "- `lagos nigeria`\n" +
  "- `random` (surprise me)\n\n" +
  "I use the public Wikipedia API (no key, no tracking).";

class RequestError extends Error {
  constructor(userMessage, { cause, reason } = {}) {
    super(userMessage);
    this.name = "RequestError";
    this.userMessage = userMessage;
    this.reason = reason;
    if (cause) this.cause = cause;
  }
}

async function requestJson(url) {
  let res;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        accept: "application/json; charset=utf-8",
        "user-agent": "gupt-wikipedia-bot/1.0 (https://github.com/t3nklabs/gupt-bots)",
      },
    });
  } catch (err) {
    const reason = err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : "network";
    throw new RequestError("Wikipedia is unreachable right now. Try again in a moment.", { cause: err, reason });
  }

  if (res.status === 404) return null;
  if (res.status === 429) {
    throw new RequestError("Wikipedia rate-limited this request. Try again in a moment.", { reason: "rate-limited" });
  }
  if (!res.ok) {
    const reason = res.status >= 500 ? "server" : "bad-request";
    throw new RequestError(`Wikipedia request failed (${res.status}). Try again in a moment.`, { reason });
  }

  try {
    return await res.json();
  } catch (err) {
    throw new RequestError("Wikipedia returned an unreadable response. Try again in a moment.", { cause: err, reason: "bad-json" });
  }
}

const cache = new Map();
const inflight = new Map();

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

function cacheKey(query) {
  return normalizeQuery(query).toLowerCase();
}

export async function fetchSummaryByTitle(title) {
  const clean = String(title || "").trim();
  if (!clean) return null;
  const url = `${WIKI_SUMMARY_BASE}/${encodeURIComponent(clean.replace(/ /g, "_"))}?redirect=true`;
  return await requestJson(url);
}

export async function fetchRandomSummary() {
  return await requestJson(`${WIKI_SUMMARY_BASE}/random/summary`);
}

export async function searchWikipedia(query) {
  const clean = String(query || "").trim();
  if (!clean) return [];
  const url = new URL(WIKI_API_BASE);
  url.searchParams.set("action", "query");
  url.searchParams.set("list", "search");
  url.searchParams.set("srsearch", clean);
  url.searchParams.set("srlimit", "5");
  url.searchParams.set("format", "json");
  url.searchParams.set("utf8", "1");
  url.searchParams.set("origin", "*");
  const data = await requestJson(url);
  const results = Array.isArray(data?.query?.search) ? data.query.search : [];
  return results
    .map((r) => String(r?.title || "").trim())
    .filter(Boolean);
}

export function formatSummary(summary) {
  if (!summary || typeof summary !== "object") return null;
  const type = String(summary.type || "").toLowerCase();
  const title = String(summary.title || summary.displaytitle || "Wikipedia").trim();
  const description = String(summary.description || "").trim();
  const extract = String(summary.extract || "").trim();
  const url = summary?.content_urls?.desktop?.page || summary?.content_urls?.mobile?.page || "";

  if (type === "disambiguation") {
    return {
      type,
      title,
      text:
        `📚 *${truncate(title, 120)}*\n\n` +
        `That term has multiple meanings on Wikipedia.\n` +
        (extract ? `\n${truncate(extract, 500)}\n` : "") +
        (url ? `\n🔗 ${url}\n` : "") +
        "\nTry a more specific query (e.g. \"mercury planet\" instead of \"mercury\").",
    };
  }

  if (!extract) return null;

  const lines = [`📚 *${truncate(title, 120)}*`];
  if (description) lines.push(`_${truncate(description, 120)}_`);
  lines.push("");
  lines.push(truncate(extract, 1500));
  if (url) {
    lines.push("");
    lines.push(`🔗 ${url}`);
  }
  return { type: type || "standard", title, text: lines.join("\n") };
}

export async function lookupWikipedia(query) {
  const clean = normalizeQuery(query);
  if (!clean) return { kind: "empty" };

  const key = clean.toLowerCase();
  const cached = cacheGet(key);
  if (cached) return cached;

  if (inflight.has(key)) return inflight.get(key);

  const promise = (async () => {
    let summary = null;

    if (key === "random") {
      summary = await fetchRandomSummary();
    } else {
      // Try direct summary first (fast for exact/near-exact titles).
      summary = await fetchSummaryByTitle(clean);

      // If missing or not useful, fall back to search then summary.
      if (!summary || !String(summary.extract || "").trim()) {
        const matches = await searchWikipedia(clean);
        if (!matches.length) {
          const miss = { kind: "not_found", query: clean };
          cacheSet(key, miss);
          return miss;
        }
        // Try top matches until we get a usable summary.
        for (const title of matches.slice(0, 3)) {
          const candidate = await fetchSummaryByTitle(title);
          if (candidate && String(candidate.extract || "").trim()) {
            summary = candidate;
            break;
          }
        }
        if (!summary) {
          const miss = { kind: "not_found", query: clean, suggestions: matches };
          cacheSet(key, miss);
          return miss;
        }
      }
    }

    const formatted = formatSummary(summary);
    if (!formatted) {
      const miss = { kind: "not_found", query: clean };
      cacheSet(key, miss);
      return miss;
    }

    const result = { kind: "ok", query: clean, ...formatted };
    cacheSet(key, result);
    // Also cache by the resolved title for follow-ups.
    if (formatted.title) cacheSet(formatted.title.toLowerCase(), result);
    return result;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, promise);
  return promise;
}

export async function handleWikipediaMessage({ text, sender, relays, botKey, ttlSeconds }) {
  const query = normalizeQuery(text);

  if (!query || query.toLowerCase() === "help" || query === "?") {
    await sendTextReply(relays, botKey, sender, HELP_TEXT, { source: "wikipedia-bot", ttlSeconds });
    return;
  }

  let result;
  try {
    result = await lookupWikipedia(query);
  } catch (err) {
    const detail = err instanceof RequestError ? err.userMessage : "Wikipedia lookup failed. Try again in a moment.";
    await sendTextReply(
      relays,
      botKey,
      sender,
      `❌ ${detail}`,
      { source: "wikipedia-bot", ttlSeconds },
    );
    return;
  }

  if (result.kind === "not_found") {
    const suggestions = Array.isArray(result.suggestions) && result.suggestions.length
      ? `\n\nDid you mean:\n${result.suggestions.slice(0, 5).map((s) => `- ${s}`).join("\n")}`
      : "";
    await sendTextReply(
      relays,
      botKey,
      sender,
      `🔎 No Wikipedia summary found for *${truncate(result.query, 80)}*.${suggestions}\n\nTry a more specific title, or send \`random\`.`,
      { source: "wikipedia-bot", ttlSeconds },
    );
    return;
  }

  await sendTextReply(relays, botKey, sender, result.text, { source: "wikipedia-bot", ttlSeconds });
}
