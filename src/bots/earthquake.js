import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { sendMediaReply, sendTextReply } from "../relay.js";
import { CARD_BG, INK, SUB, MUT, FAINT, escapeXml, eyebrow } from "../lib/card.js";

// USGS earthquake catalogue: keyless, no signup. The FDSN event query API
// filters by magnitude and time window; place matching is done client-side
// on the returned event place strings.
const USGS_BASE = (process.env.EARTHQUAKE_API_BASE || "https://earthquake.usgs.gov/fdsnws/event/1").replace(/\/+$/, "");
const DEFAULT_MIN_MAG = 4.5;
const FETCH_LIMIT = 50;
const FETCH_TIMEOUT_MS = 8000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const earthquakeProfile = {
  name: "Earthquake Watch",
  about: "Send 'earthquakes' for the latest M4.5+ quakes worldwide, a place like 'japan', or a minimum magnitude like 'M6+ this week'. Card reply with magnitude, depth, felt reports and time from the USGS catalogue.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const earthquakeBeacon = {
  name: "earthquake-watch",
  description: "Latest worldwide earthquakes from USGS. Send a place, a minimum magnitude like 'M5+', or just 'earthquakes'.",
  owner: "Antigravity",
  website: "https://github.com/t3nklabs/gupt-bots",
};

function clampMag(value, fallback = DEFAULT_MIN_MAG) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(9, Math.max(2.5, num));
}

/** Strict numeric read: null, undefined and "" are missing, not zero */
function num(value) {
  if (value === null || value === undefined || value === "") return NaN;
  return Number(value);
}

function truncate(value, max) {
  const str = String(value ?? "");
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

// ─── Query parsing ─────────────────────────────────────────────────────────
// "earthquakes" → latest M4.5+ past 24h; "M6+ this week" → min magnitude 6
// over 7 days; "quake in Chile" → place filter Chile. Returns null for
// help/empty messages.
const HELP_RE = /^\/?(help|start|info|\?)$/i;
const FILLER_RE =
  /\b(earthquakes?|quakes?|latest|recent|today|week|month|this|past|last|in|near|for|of|the|at|mag|magnitude|show|list|any|anywhere|worldwide|world|global|what|happened|were|was|there)\b/gi;

export function parseEarthquakeQuery(text) {
  const raw = String(text || "").trim();
  if (!raw || HELP_RE.test(raw)) return null;

  const magHit =
    raw.match(/\b(?:mag(?:nitude)?|m)\s*(\d{1,2}(?:\.\d)?)\s*\+?/i) || raw.match(/(\d{1,2}(?:\.\d)?)\s*\+/);
  const minMag = magHit ? clampMag(parseFloat(magHit[1])) : DEFAULT_MIN_MAG;

  let cleaned = magHit ? raw.replace(magHit[0], " ") : raw;
  let days = null;
  if (/\bmonth\b|30\s*days?/i.test(cleaned)) days = 30;
  else if (/\bweek\b|7\s*days?/i.test(cleaned)) days = 7;
  else if (/\btoday\b|24\s*hours?/i.test(cleaned)) days = 1;

  cleaned = cleaned.replace(FILLER_RE, " ").replace(/[^\p{L}\p{N} .,'-]/gu, " ");
  const place = cleaned.replace(/\s+/g, " ").replace(/^[\s,.]+|[\s,.]+$/g, "").trim() || null;

  if (days === null) days = minMag > DEFAULT_MIN_MAG ? 7 : 1;
  return { minMag, days, place };
}

export function windowLabel(days) {
  if (days === 1) return "past 24 hours";
  if (days === 7) return "past 7 days";
  if (days === 30) return "past 30 days";
  return `past ${days} days`;
}

// ─── Upstream calls ────────────────────────────────────────────────────────
const FETCH_ATTEMPTS = 2;
const RETRY_DELAY_MS = 400;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeFetchError(err) {
  const code = String(err?.cause?.code || err?.code || "");
  if (err?.name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return "the lookup timed out";
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "DNS lookup failed";
  if (code === "ECONNRESET" || code === "EPIPE") return "the connection was reset";
  if (code === "ECONNREFUSED") return "the connection was refused";
  if (code.startsWith("CERT_") || code.startsWith("UNABLE_TO_") || code.startsWith("SELF_SIGNED")) {
    return "the TLS certificate was rejected";
  }
  return "network error";
}

function upstreamError(status) {
  const err = new Error(`USGS returned ${status}`);
  err.status = status;
  err.reason = status === 429 ? "rate limited by USGS" : `USGS returned HTTP ${status}`;
  return err;
}

async function requestJson(url, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return await res.json().catch(() => ({}));
      const err = upstreamError(res.status);
      if (res.status !== 429 && res.status < 500) throw Object.assign(err, { final: true });
      lastError = err;
    } catch (err) {
      if (err?.final) throw err;
      lastError = err;
    }
    if (attempt < FETCH_ATTEMPTS) await sleep(RETRY_DELAY_MS);
  }
  throw lastError;
}

function normalizeFeature(feature) {
  const props = feature?.properties;
  const coords = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates : [];
  const mag = num(props?.mag);
  const time = num(props?.time);
  if (!Number.isFinite(mag) || !Number.isFinite(time)) return null;
  const depth = num(coords[2]);
  const feltRaw = num(props?.felt);
  return {
    id: String(props?.code || feature?.id || ""),
    mag,
    place: truncate(String(props?.place || "Unknown location"), 80),
    time,
    depthKm: Number.isFinite(depth) ? depth : null,
    felt: Number.isFinite(feltRaw) && feltRaw > 0 ? Math.round(feltRaw) : 0,
    tsunami: Number(props?.tsunami) === 1,
    url: typeof props?.url === "string" ? props.url : "",
  };
}

/**
 * Recent earthquakes at or above `minMag` in the last `days` days, newest
 * first. A `place` filter matches the USGS place string case-insensitively.
 */
export async function fetchEarthquakes(
  { minMag = DEFAULT_MIN_MAG, days = 1, place = null } = {},
  { fetchImpl = fetch, now = Date.now(), limit = FETCH_LIMIT } = {},
) {
  const query = { minMag: clampMag(minMag), days: Math.max(1, Math.round(Number(days) || 1)), place: place || null };
  const url = new URL(`${USGS_BASE}/query`);
  url.searchParams.set("format", "geojson");
  url.searchParams.set("orderby", "time");
  url.searchParams.set("minmagnitude", String(query.minMag));
  url.searchParams.set("starttime", new Date(now - query.days * DAY_MS).toISOString());
  url.searchParams.set("endtime", new Date(now).toISOString());
  url.searchParams.set("limit", String(limit));

  const body = await requestJson(url, { fetchImpl });
  const features = Array.isArray(body?.features) ? body.features : [];
  let quakes = features.map(normalizeFeature).filter(Boolean);
  if (query.place) {
    const needle = query.place.toLowerCase();
    quakes = quakes.filter((quake) => quake.place.toLowerCase().includes(needle));
  }
  quakes.sort((a, b) => b.time - a.time);
  return { query, quakes, generatedAt: new Date(now) };
}

// ─── Formatting ────────────────────────────────────────────────────────────
export function timeAgo(timeMs, nowMs = Date.now()) {
  const diff = num(nowMs) - num(timeMs);
  if (!Number.isFinite(diff) || diff < 60_000) return "just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Magnitude badge colors: sky <4, green 4+, yellow 5+, orange 6+, red 7+ */
export function magnitudeColor(mag) {
  const m = num(mag);
  if (!Number.isFinite(m)) return { bg: "#334155", fg: "#e2e8f0" };
  if (m >= 7) return { bg: "#ef4444", fg: "#ffffff" };
  if (m >= 6) return { bg: "#f97316", fg: "#ffffff" };
  if (m >= 5) return { bg: "#eab308", fg: "#000000" };
  if (m >= 4) return { bg: "#22c55e", fg: "#ffffff" };
  return { bg: "#38bdf8", fg: "#000000" };
}

function describeQuake(quake, nowMs) {
  const parts = [timeAgo(quake.time, nowMs)];
  if (Number.isFinite(quake.depthKm)) parts.push(`${Math.round(quake.depthKm)} km deep`);
  if (quake.felt > 0) parts.push(`felt by ${quake.felt}`);
  if (quake.tsunami) parts.push("⚠ tsunami statement issued");
  return parts.join(" · ");
}

export function formatEarthquakeCaption(data, { now = new Date() } = {}) {
  const { query, quakes } = data || { query: {}, quakes: [] };
  const nowMs = now instanceof Date ? now.getTime() : num(now);
  const win = windowLabel(query.days ?? 1);
  const range = `M${Number(query.minMag ?? DEFAULT_MIN_MAG).toFixed(1)}+ · ${win}`;
  const head = query.place
    ? `🌋 **Earthquakes near ${query.place} — ${range}**`
    : `🌋 **Latest earthquakes — ${range}**`;
  const lines = [head, ""];
  for (const quake of (quakes || []).slice(0, 8)) {
    lines.push(`• **M${quake.mag.toFixed(1)}** ${quake.place} · ${describeQuake(quake, nowMs)}`);
  }
  const stamp = (data?.generatedAt instanceof Date ? data.generatedAt : now).toISOString().replace("T", " ").slice(0, 16);
  lines.push("", `*Source: USGS · ${stamp} UTC*`);
  return lines.join("\n");
}

// ─── Card (SVG, flat black) ────────────────────────────────────────────────
const CARD_WIDTH = 800;
const CARD_HEIGHT = 544;

function magBadge(x, y, size, mag) {
  const { bg, fg } = magnitudeColor(mag);
  const label = Number.isFinite(num(mag)) ? num(mag).toFixed(1) : "—";
  const fs = size >= 72 ? 36 : 20;
  return (
    `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="20" fill="${bg}"/>` +
    `<text x="${x + size / 2}" y="${y + size / 2 + fs * 0.36}" text-anchor="middle" font-size="${fs}" font-weight="800" fill="${fg}">${escapeXml(label)}</text>`
  );
}

function statTile(x, label, value, valueColor = INK, valueSize = 24) {
  return (
    `<rect x="${x}" y="138" width="232" height="76" rx="16" fill="rgba(255,255,255,0.045)" stroke="rgba(255,255,255,0.08)"/>` +
    `<text x="${x + 20}" y="166" font-size="11" font-weight="700" letter-spacing="2" fill="${MUT}">${escapeXml(label)}</text>` +
    `<text x="${x + 20}" y="196" font-size="${valueSize}" font-weight="800" fill="${valueColor}">${escapeXml(value)}</text>`
  );
}

/** Build a chat-friendly earthquake card SVG (800x544, flat black). */
export function buildEarthquakeSvg(data, { now = new Date() } = {}) {
  const { query, quakes } = data || { query: {}, quakes: [] };
  const nowMs = now instanceof Date ? now.getTime() : num(now);
  const list = Array.isArray(quakes) ? quakes : [];
  const hero = list[0] || null;
  const win = windowLabel(query?.days ?? 1);
  const rangeLabel = `M${Number(query?.minMag ?? DEFAULT_MIN_MAG).toFixed(1)}+ · ${win}`;

  const placeText = hero ? truncate(hero.place, 30) : "No earthquakes found";
  const placeSize = placeText.length > 24 ? 25 : 30;
  const subText = hero
    ? `M${hero.mag.toFixed(1)} · ${Number.isFinite(hero.depthKm) ? `${Math.round(hero.depthKm)} km deep` : "depth unknown"} · ${timeAgo(hero.time, nowMs)}`
    : query?.place
      ? `Nothing at M${Number(query.minMag ?? DEFAULT_MIN_MAG).toFixed(1)}+ near ${query.place} · ${win}`
      : `Nothing matched this window · ${win}`;

  const rows = list.slice(1, 4);
  let rowsSvg;
  if (!hero) {
    rowsSvg = `<text x="40" y="322" font-size="16" fill="${MUT}">No earthquakes matched — try a lower magnitude or a wider window (add “week”).</text>`;
  } else if (!rows.length) {
    rowsSvg = `<text x="40" y="316" font-size="16" fill="${MUT}">No other events in this window.</text>`;
  } else {
    rowsSvg = rows
      .map((quake, i) => {
        const y = 288 + i * 62;
        const { bg, fg } = magnitudeColor(quake.mag);
        const subLine = [Number.isFinite(quake.depthKm) ? `${Math.round(quake.depthKm)} km deep` : null, quake.felt > 0 ? `felt by ${quake.felt}` : null]
          .filter(Boolean)
          .join(" · ");
        return (
          `<rect x="40" y="${y}" width="62" height="30" rx="15" fill="${bg}"/>` +
          `<text x="71" y="${y + 20}" text-anchor="middle" font-size="15" font-weight="800" fill="${fg}">${escapeXml(quake.mag.toFixed(1))}</text>` +
          `<text x="118" y="${y + 20}" font-size="17" font-weight="600" fill="${INK}">${escapeXml(truncate(quake.place, 42))}</text>` +
          `<text x="760" y="${y + 20}" text-anchor="end" font-size="14" fill="${SUB}">${escapeXml(timeAgo(quake.time, nowMs))}</text>` +
          (subLine ? `<text x="118" y="${y + 42}" font-size="13" fill="${MUT}">${escapeXml(subLine)}</text>` : "") +
          (i < rows.length - 1 ? `<line x1="40" y1="${y + 54}" x2="760" y2="${y + 54}" stroke="rgba(255,255,255,0.06)"/>` : "")
        );
      })
      .join("");
  }

  const stampDate = data?.generatedAt instanceof Date ? data.generatedAt : now;
  const stamp = stampDate.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const pillW = Math.round(36 + rangeLabel.length * 9.5);

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" font-family="Inter, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">\n` +
    `<rect x="0" y="0" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="28" fill="${CARD_BG}"/>\n` +
    `<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="27" fill="none" stroke="rgba(255,255,255,0.09)"/>\n` +
    magBadge(40, 38, 80, hero?.mag) + "\n" +
    `<text x="140" y="74" font-size="${placeSize}" font-weight="800" fill="${INK}">${escapeXml(placeText)}</text>\n` +
    `<text x="141" y="100" font-size="16" font-weight="500" fill="${SUB}">${escapeXml(subText)}</text>\n` +
    `<rect x="${760 - pillW}" y="42" width="${pillW}" height="32" rx="16" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.09)"/>` +
    `<text x="742" y="63" text-anchor="end" font-size="14" font-weight="700" fill="${SUB}">${escapeXml(rangeLabel)}</text>\n` +
    statTile(40, "DEPTH", hero && Number.isFinite(hero.depthKm) ? `${Math.round(hero.depthKm)} km` : "—") +
    statTile(284, "FELT REPORTS", hero && hero.felt > 0 ? String(hero.felt) : "—") +
    statTile(528, "TSUNAMI", hero ? (hero.tsunami ? "Warning" : "None") : "—", hero?.tsunami ? "#f87171" : INK) +
    "\n" +
    `<line x1="40" y1="238" x2="760" y2="238" stroke="rgba(255,255,255,0.08)"/>\n` +
    eyebrow(40, 272, "RECENT EVENTS") + "\n" +
    `<text x="760" y="272" text-anchor="end" font-size="14" fill="${SUB}">${list.length} shown</text>\n` +
    rowsSvg + "\n" +
    `<line x1="40" y1="486" x2="760" y2="486" stroke="rgba(255,255,255,0.08)"/>\n` +
    `<text x="40" y="512" font-size="13" font-weight="600" fill="${FAINT}">EARTHQUAKE WATCH · USGS</text>\n` +
    `<text x="760" y="512" text-anchor="end" font-size="13" fill="${FAINT}">${escapeXml(stamp)}</text>\n` +
    `</svg>\n`
  );
}

// ─── Handler ───────────────────────────────────────────────────────────────
const HELP_TEXT =
  `🌋 **Earthquake Watch**\n\n` +
  `Latest seismic events from the USGS catalogue.\n\n` +
  `**Examples**\n` +
  `• \`earthquakes\` — latest M4.5+ worldwide (past 24h)\n` +
  `• \`japan\` or \`quake in Chile\`\n` +
  `• \`M6+ this week\`\n` +
  `• \`M5+\` (past 7 days)\n\n` +
  `The magnitude is the minimum shown. Add \`today\`, \`week\`, or \`month\` to size the window.`;

export async function handleEarthquakeMessage({ text, sender, relays, botKey, ttlSeconds }) {
  const query = parseEarthquakeQuery(text);
  if (!query) {
    await sendTextReply(relays, botKey, sender, HELP_TEXT, { source: "earthquake-watch", ttlSeconds });
    return;
  }

  let data;
  try {
    data = await fetchEarthquakes(query);
  } catch (err) {
    console.error(`[earthquake] Fetch failed:`, err?.message || err);
    await sendTextReply(
      relays,
      botKey,
      sender,
      `⚠️ ${err?.reason || `Could not fetch earthquakes (${describeFetchError(err)})`}. Please try again in a moment.`,
      { source: "earthquake-watch", ttlSeconds },
    );
    return;
  }

  const { minMag, days, place } = data.query;
  if (!data.quakes.length) {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `🌋 No M${minMag.toFixed(1)}+ earthquakes${place ? ` near **${place}**` : " worldwide"} in the ${windowLabel(days)}.\n\n` +
        `Try a lower magnitude (e.g. \`M3+\`) or add \`week\` for a wider window.`,
      { source: "earthquake-watch", ttlSeconds },
    );
    return;
  }

  const caption = formatEarthquakeCaption(data);
  const tmpDir = path.join(os.tmpdir(), `gupt_earthquake_${randomUUID()}`);
  try {
    await mkdir(tmpDir, { recursive: true });
    const svgPath = path.join(tmpDir, "earthquakes.svg");
    await writeFile(svgPath, buildEarthquakeSvg(data), "utf8");
    const result = await sendMediaReply(relays, botKey, sender, svgPath, caption, {
      source: "earthquake-watch",
      mime: "image/svg+xml",
      ttlSeconds,
    });
    if (!result.ok) throw new Error(result.error || "Media publish failed");
    console.log(`[earthquake] Sent card to ${sender.slice(0, 12)} (${data.quakes.length} events)`);
  } catch (err) {
    console.error(`[earthquake] Card failed, falling back to text:`, err?.message || err);
    await sendTextReply(relays, botKey, sender, caption, { source: "earthquake-watch", ttlSeconds });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
