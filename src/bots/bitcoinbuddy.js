import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  sendTextReply,
  prepareMediaUpload,
  sendPreparedMedia,
} from "../relay.js";
import { getCryptoData } from "./crypto.js";
import {
  CARD_BG, INK, SUB, MUT, FAINT, UP, DOWN,
  escapeXml, eyebrow, livePill, coinAvatar, changePill, rangeBar, heroPriceSize,
} from "../lib/card.js";

export const bitcoinBuddyProfile = {
  name: "Bitcoin Buddy",
  about: "Message me once to subscribe, then I beam you the bitcoin price every 4 hours (25% chance each round). Send 'stop' to mute, anything else to re-subscribe.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const bitcoinBuddyBeacon = {
  name: "bitcoin-buddy",
  description: "Subscribe with any message, get bitcoin price beams every 4 hours (25% chance each round).",
  owner: "Antigravity",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const BITCOIN_BUDDY_INTERVAL_MS = clampInt(
  process.env.BITCOIN_BUDDY_INTERVAL_MS,
  4 * 60 * 60 * 1000,
  60 * 1000,
  24 * 60 * 60 * 1000,
);
export const BITCOIN_BUDDY_CHANCE = clampFloat(process.env.BITCOIN_BUDDY_CHANCE, 0.25, 0, 1);
export const BITCOIN_BUDDY_SUBSCRIBER_LIMIT = clampInt(
  process.env.BITCOIN_BUDDY_SUBSCRIBER_LIMIT,
  500,
  10,
  1000,
);
export const BITCOIN_BUDDY_MESSAGE_DELAY_MS = clampInt(
  process.env.BITCOIN_BUDDY_MESSAGE_DELAY_MS,
  200,
  0,
  2000,
);
export const BITCOIN_BUDDY_BLOCKLIST_PATH =
  process.env.BITCOIN_BUDDY_BLOCKLIST_PATH || path.join(process.cwd(), "data", "bitcoin-buddy-blocklist.json");

function clampInt(value, fallback, min, max) {
  const num = parseInt(value ?? "", 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampFloat(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function formatPrice(num) {
  if (num === null || num === undefined || isNaN(Number(num))) return "N/A";
  return "$" + Number(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 25%-chance roll, injectable for tests. */
export function shouldBroadcast({ chance = BITCOIN_BUDDY_CHANCE, random = Math.random } = {}) {
  return random() < chance;
}

export function isStopCommand(text) {
  return /^(stop|unsubscribe|off|mute|leave|cancel)$/i.test(String(text || "").trim());
}

export function isStartCommand(text) {
  return /^(start|subscribe|on|resume|join|sub)$/i.test(String(text || "").trim());
}

// ---------------------------------------------------------------------------
// Opt-out blocklist (history is the subscriber list, this only tracks mutes)
// ---------------------------------------------------------------------------

const blocked = new Set();
let blocklistLoaded = false;

function normalizePubkey(value) {
  return String(value || "").replace(/^ed25519:/i, "").trim().toLowerCase();
}

async function loadBlocklist(file = BITCOIN_BUDDY_BLOCKLIST_PATH) {
  if (blocklistLoaded) return blocked;
  blocklistLoaded = true;
  try {
    const raw = await readFile(file, "utf8");
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      for (const entry of list) {
        const key = normalizePubkey(entry);
        if (/^[0-9a-f]{64}$/.test(key)) blocked.add(key);
      }
    }
  } catch {
    // Missing/corrupt file = empty blocklist.
  }
  return blocked;
}

async function saveBlocklist(file = BITCOIN_BUDDY_BLOCKLIST_PATH) {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify([...blocked].sort(), null, 2), "utf8");
  } catch (err) {
    console.warn(`[bitcoin-buddy] Could not persist blocklist: ${err?.message || err}`);
  }
}

export async function isBlocked(pubkeyHex) {
  await loadBlocklist();
  return blocked.has(normalizePubkey(pubkeyHex));
}

export async function setBlocked(pubkeyHex, mute) {
  await loadBlocklist();
  const key = normalizePubkey(pubkeyHex);
  if (mute) blocked.add(key);
  else blocked.delete(key);
  await saveBlocklist();
}

/** Test helper: reset in-memory state (does not touch disk). */
export function __resetBlocklistForTests(entries = []) {
  blocked.clear();
  for (const entry of entries) blocked.add(normalizePubkey(entry));
  blocklistLoaded = true;
}

// ---------------------------------------------------------------------------
// Subscriber discovery via the Rabta API
// ---------------------------------------------------------------------------

/**
 * Everyone who ever sent this bot a DM counts as a subscriber. The relay
 * already indexes DMs by recipient label, so the subscriber list is just the
 * distinct `owner` values on `gupt/chat/dm` events labelled to this bot.
 */
export async function discoverSubscribers(relays, botKey, { limit = BITCOIN_BUDDY_SUBSCRIBER_LIMIT, fetchImpl = fetch } = {}) {
  const self = normalizePubkey(botKey?.pubkeyHex);
  const found = new Set();

  await Promise.all(
    (relays || []).map(async (relay) => {
      try {
        // Upstream queryEvents clamps limit to <=100 per page (relay rejects
        // larger), so drain cursor pages until the subscriber cap is reached.
        const PAGE_MAX = 100;
        const seenCursors = new Set();
        let cursor = null;
        for (let page = 0; page < 50 && found.size < limit; page++) {
          const url = new URL(`${String(relay).replace(/\/+$/, "")}/api/v1/events`);
          url.searchParams.set("collection", "gupt/chat/dm");
          url.searchParams.set("labels", self);
          url.searchParams.set("limit", String(Math.min(PAGE_MAX, limit - found.size)));
          if (cursor) url.searchParams.set("cursor", cursor);
          const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
          if (!res.ok) throw new Error(`relay returned ${res.status}`);
          const data = await res.json();
          const batch = data?.events || [];
          for (const event of batch) {
            const sender = normalizePubkey(event?.owner);
            if (!/^[0-9a-f]{64}$/.test(sender)) continue;
            if (sender === self) continue;
            found.add(sender);
          }
          const next = data?.next_cursor;
          if (!batch.length || !next || seenCursors.has(next)) break;
          seenCursors.add(next);
          cursor = next;
        }
      } catch (err) {
        console.warn(`[bitcoin-buddy] Subscriber fetch failed on ${relay}: ${err?.message || err}`);
      }
    }),
  );

  await loadBlocklist();
  return [...found].filter((pubkey) => !blocked.has(pubkey));
}

// ---------------------------------------------------------------------------
// Price formatting / sending
// ---------------------------------------------------------------------------

export function formatBitcoinMessage(data, { broadcast = false } = {}) {
  const change = data?.change24h !== null && data?.change24h !== undefined && !isNaN(Number(data?.change24h))
    ? Number(data.change24h)
    : null;
  const sign = change !== null && change > 0 ? "+" : "";
  const emoji = change === null ? "" : change >= 0 ? " 📈" : " 📉";
  const changeLabel = change === null ? "N/A" : `${sign}${change.toFixed(2)}%${emoji}`;
  const head = broadcast ? "📡 **Bitcoin Buddy beam** 🟠\n\n" : "🟠 **Bitcoin Buddy**\n\n";
  return (
    head +
    `**BTC / USD:** ${formatPrice(data?.price)}\n` +
    `• 24h High: ${formatPrice(data?.high24h)}\n` +
    `• 24h Low: ${formatPrice(data?.low24h)}\n` +
    `• 24h Change: ${changeLabel}\n\n` +
    `*Source: ${data?.source || "Crypto"} • ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC*`
  );
}

export async function sendBitcoinPrice(relays, botKey, targetPubHex, { broadcast = false, ttlSeconds } = {}) {
  const data = await getCryptoData("bitcoin");
  if (!data) {
    await sendTextReply(
      relays,
      botKey,
      targetPubHex,
      `⚠️ Could not fetch the bitcoin price right now. I'll try again on the next beam.`,
      { source: "bitcoin-buddy", ttlSeconds },
    );
    return { ok: false, error: "price fetch failed" };
  }
  return await sendTextReply(relays, botKey, targetPubHex, formatBitcoinMessage(data, { broadcast }), {
    source: "bitcoin-buddy",
    ttlSeconds,
  });
}

/**
 * Square (800x800) Bitcoin Buddy price card on flat black. Hero price, a
 * direction pill, an insight line, then a 24h range bar (marker shows where
 * the price sits between low and high) and low/high stat tiles.
 */
export function buildBitcoinBuddySvg(data) {
  const price = Number(data?.price);
  const high = Number(data?.high24h);
  const low = Number(data?.low24h);
  const hasPrice = Number.isFinite(price);
  const hasRange = Number.isFinite(high) && Number.isFinite(low) && high > low;
  const change =
    data?.change24h !== null && data?.change24h !== undefined && !isNaN(Number(data?.change24h))
      ? Number(data.change24h)
      : null;
  const up = change === null ? null : change >= 0;
  const accent = up === null ? SUB : up ? UP : DOWN;
  const changeLabel = change === null ? "N/A" : `${change > 0 ? "+" : ""}${change.toFixed(2)}%`;
  const pill = changePill(60, 384, changeLabel, up, { fs: 20 });
  const bar = rangeBar({ x: 60, y: 506, w: 680, price, high, low, up: up !== false, barH: 14, markerR: 13 });

  const priceLabel = hasPrice ? formatPrice(price) : "N/A";
  const showRange = Number.isFinite(high) && Number.isFinite(low);
  const highLabel = showRange ? formatPrice(high) : "N/A";
  const lowLabel = showRange ? formatPrice(low) : "N/A";
  const pctLabel = bar.hasRange && bar.hasPrice ? `${Math.round(bar.pct * 100)}% up the range` : "flat range";

  let insight = "24h high/low unavailable right now.";
  if (bar.hasRange && bar.hasPrice) {
    const pct = Math.round(bar.pct * 100);
    insight =
      bar.pct >= 0.5
        ? `Sitting ${pct}% up the 24h range — closer to the high than the low.`
        : `Sitting ${pct}% up the 24h range — closer to the low than the high.`;
  } else if (showRange && hasPrice) {
    insight = "The 24h range is flat — high and low are the same.";
  }

  const vsPrice = (value) => {
    if (!hasPrice || price === 0 || !Number.isFinite(value)) return { label: "—", color: SUB };
    const pct = (value / price - 1) * 100;
    return { label: `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`, color: pct < 0 ? "#f87171" : "#4ade80" };
  };
  const lowVs = vsPrice(low);
  const highVs = vsPrice(high);

  const tile = (x, label, value, vs) =>
    `<rect x="${x}" y="580" width="332" height="96" rx="18" fill="rgba(255,255,255,0.045)" stroke="rgba(255,255,255,0.08)"/>` +
    `<text x="${x + 24}" y="612" font-size="12" font-weight="700" letter-spacing="2.5" fill="${MUT}">${label}</text>` +
    `<text x="${x + 24}" y="650" font-size="30" font-weight="800" fill="${INK}">${escapeXml(value)}</text>` +
    `<text x="${x + 308}" y="650" text-anchor="end" font-size="14" font-weight="700" fill="${vs.color}">${escapeXml(vs.label)}</text>`;

  const source = String(data?.source || "Crypto");
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800" font-family="Inter, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">\n` +
    `<rect x="0" y="0" width="800" height="800" rx="36" fill="${CARD_BG}"/>\n` +
    `<rect x="1" y="1" width="798" height="798" rx="35" fill="none" stroke="rgba(255,255,255,0.09)"/>\n` +
    coinAvatar("BTC", 60, 52, 72) + "\n" +
    `<text x="152" y="92" font-size="34" font-weight="800" fill="${INK}">Bitcoin</text>\n` +
    `<text x="153" y="120" font-size="16" font-weight="600" letter-spacing="2.5" fill="${SUB}">BTC / USD</text>\n` +
    livePill(632, 56) + "\n" +
    eyebrow(60, 226, "CURRENT PRICE") + "\n" +
    `<text x="58" y="322" font-size="${heroPriceSize(priceLabel, 92)}" font-weight="800" letter-spacing="-1.5" fill="${INK}">${escapeXml(priceLabel)}</text>\n` +
    pill.svg + "\n" +
    `<text x="${60 + pill.width + 16}" y="412" font-size="17" fill="${MUT}">past 24 hours</text>\n` +
    `<text x="60" y="452" font-size="17" font-weight="500" fill="${SUB}">${escapeXml(insight)}</text>\n` +
    eyebrow(60, 494, "24H RANGE") + "\n" +
    bar.svg + "\n" +
    `<text x="738" y="494" text-anchor="end" font-size="16" font-weight="700" fill="${accent}">${escapeXml(pctLabel)}</text>\n` +
    `<text x="60" y="560" font-size="16" font-weight="600" fill="${MUT}">LOW</text>\n` +
    `<text x="738" y="560" text-anchor="end" font-size="16" font-weight="600" fill="${MUT}">HIGH</text>\n` +
    tile(60, "24H LOW", lowLabel, lowVs) + "\n" +
    tile(408, "24H HIGH", highLabel, highVs) + "\n" +
    `<line x1="60" y1="708" x2="740" y2="708" stroke="rgba(255,255,255,0.08)"/>\n` +
    `<circle cx="66" cy="738" r="4" fill="#f7931a"/>\n` +
    `<text x="80" y="743" font-size="13" font-weight="700" letter-spacing="2.5" fill="${SUB}">BITCOIN BUDDY</text>\n` +
    `<text x="738" y="743" text-anchor="end" font-size="13" fill="${FAINT}">${escapeXml(source)} · ${escapeXml(stamp)}</text>\n` +
    `</svg>\n`
  );
}

/** SVG card bytes for bitcoin data (square Buddy card with 24h range bar). */
export function buildBitcoinSvgBytes(data) {
  return new TextEncoder().encode(buildBitcoinBuddySvg(data));
}

/**
 * Send the BTC price as a price-card image with the text as caption fallback.
 * Falls back to text-only when the media upload/publish fails.
 */
export async function sendBitcoinCard(
  relays,
  botKey,
  targetPubHex,
  data,
  {
    broadcast = false,
    caption = null,
    ttlSeconds,
    prepare = prepareMediaUpload,
    sendCard = sendPreparedMedia,
  } = {},
) {
  const text = caption ?? formatBitcoinMessage(data, { broadcast });
  try {
    const prepared = await prepare(
      relays,
      buildBitcoinSvgBytes(data),
      "bitcoin.svg",
      { mime: "image/svg+xml" },
    );
    const result = await sendCard(relays, botKey, targetPubHex, prepared, text, {
      source: "bitcoin-buddy",
      ttlSeconds,
    });
    if (!result?.ok) throw new Error(result?.error || "Media publish failed");
    return { ...result, media: true };
  } catch (err) {
    console.warn(`[bitcoin-buddy] Card failed, falling back to text: ${err?.message || err}`);
    const result = await sendTextReply(relays, botKey, targetPubHex, text, {
      source: "bitcoin-buddy",
      ttlSeconds,
    });
    return { ...result, media: false };
  }
}

/**
 * Any inbound DM (re-)subscribes the sender. `stop` mutes future beams,
 * `start` (or any other message) re-subscribes and sends the price now.
 */
export async function handleBitcoinBuddyMessage({ text, sender, relays, botKey, ttlSeconds }) {
  const trimmed = String(text || "").trim();
  const senderKey = normalizePubkey(sender);

  if (isStopCommand(trimmed)) {
    await setBlocked(senderKey, true);
    await sendTextReply(
      relays,
      botKey,
      sender,
      `🔕 You're muted — no more bitcoin beams.\n\nSend anything else (e.g. \`start\`) to re-subscribe.`,
      { source: "bitcoin-buddy", ttlSeconds },
    );
    console.log(`[bitcoin-buddy] ${senderKey.slice(0, 12)} muted beams`);
    return;
  }

  // Anything else = (re-)subscribe.
  await setBlocked(senderKey, false);

  if (!trimmed || /^(help|\/help|\/start|info|\?)$/i.test(trimmed) || isStartCommand(trimmed)) {
    const data = await getCryptoData("bitcoin");
    const intro =
      `🟠 **Bitcoin Buddy**\n\nYou're subscribed! I'll beam you the bitcoin price every 4 hours (25% chance each round).\n\n` +
      `• Send anything to stay subscribed + get the price now\n` +
      `• Send \`stop\` to mute beams`;
    if (!data) {
      await sendTextReply(relays, botKey, sender, intro, { source: "bitcoin-buddy", ttlSeconds });
      return;
    }
    // Intro baked into the card caption so first-timers get context.
    await sendBitcoinCard(relays, botKey, sender, data, {
      ttlSeconds,
      caption: `${intro}\n\n${formatBitcoinMessage(data)}`,
    });
    return;
  }

  const data = await getCryptoData("bitcoin");
  if (!data) {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `⚠️ Could not fetch the bitcoin price right now. I'll try again on the next beam.`,
      { source: "bitcoin-buddy", ttlSeconds },
    );
    return;
  }
  const result = await sendBitcoinCard(relays, botKey, sender, data, { ttlSeconds });
  if (!result.ok) return;
  // Confirm the subscription on the first beam reply without a second DM:
  // the price message itself is the acknowledgement (see README).
  console.log(`[bitcoin-buddy] Beamed subscribed price to ${senderKey.slice(0, 12)}`);
}

/**
 * One broadcast round: 25% chance to fetch BTC once and DM every subscriber.
 * Pure history query — no local subscriber DB to keep in sync. The price-card
 * blob is uploaded ONCE and the same descriptor fans out to all recipients.
 */
export async function tickBitcoinBuddyBroadcast(
  relays,
  botKey,
  {
    chance = BITCOIN_BUDDY_CHANCE,
    random = Math.random,
    delayMs = BITCOIN_BUDDY_MESSAGE_DELAY_MS,
    getPrice = getCryptoData,
    discover = discoverSubscribers,
    prepare = prepareMediaUpload,
    sendCard = sendPreparedMedia,
    sendText = sendTextReply,
  } = {},
) {
  if (!shouldBroadcast({ chance, random })) {
    console.log(`[bitcoin-buddy] Roll missed (chance ${chance * 100}%) — no beam this round.`);
    return { broadcast: false, reason: "roll-missed" };
  }

  const data = await getPrice("bitcoin");
  if (!data) {
    console.warn("[bitcoin-buddy] Skipping beam: price fetch failed.");
    return { broadcast: false, reason: "price-fetch-failed" };
  }

  const subscribers = await discover(relays, botKey);
  if (!subscribers.length) {
    console.log("[bitcoin-buddy] Beam rolled yes, but no subscribers found.");
    return { broadcast: true, sent: 0, total: 0 };
  }

  const message = formatBitcoinMessage(data, { broadcast: true });

  // Upload the card once; every recipient shares the same blob hash + key.
  let prepared = null;
  try {
    prepared = await prepare(relays, buildBitcoinSvgBytes(data), "bitcoin.svg", {
      mime: "image/svg+xml",
    });
  } catch (err) {
    console.warn(`[bitcoin-buddy] Card upload failed, falling back to text: ${err?.message || err}`);
  }

  let sent = 0;
  for (const [index, subscriber] of subscribers.entries()) {
    if (index > 0 && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    try {
      const result = prepared
        ? await sendCard(relays, botKey, subscriber, prepared, message, { source: "bitcoin-buddy" })
        : await sendText(relays, botKey, subscriber, message, { source: "bitcoin-buddy" });
      if (result?.ok) sent++;
      else console.warn(`[bitcoin-buddy] Beam to ${subscriber.slice(0, 12)} failed: ${result?.error}`);
    } catch (err) {
      console.warn(`[bitcoin-buddy] Beam to ${subscriber.slice(0, 12)} threw: ${err?.message || err}`);
    }
  }

  console.log(`[bitcoin-buddy] Beam complete: ${sent}/${subscribers.length} delivered (${prepared ? "card" : "text"}).`);
  return { broadcast: true, sent, total: subscribers.length, media: Boolean(prepared) };
}

/** Every 4h timer; the roll happens inside each tick. */
export function startBitcoinBuddyLoop(relays, botKey, { intervalMs = BITCOIN_BUDDY_INTERVAL_MS } = {}) {
  console.log(
    `[bitcoin-buddy] Broadcast loop every ${Math.round(intervalMs / 60000)} min, ${BITCOIN_BUDDY_CHANCE * 100}% chance per round.`,
  );
  const timer = setInterval(() => {
    tickBitcoinBuddyBroadcast(relays, botKey).catch((err) =>
      console.error("[bitcoin-buddy] Broadcast tick failed:", err?.message || err),
    );
  }, intervalMs);
  timer.unref?.();
  return timer;
}
