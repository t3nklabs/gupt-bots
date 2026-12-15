import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { sendMediaReply, sendTextReply } from "../relay.js";
import {
  CARD_BG, INK, SUB, MUT, FAINT, UP, DOWN,
  escapeXml, eyebrow, livePill, coinAvatar, changePill, rangeBar, heroPriceSize, formatPrice,
} from "../lib/card.js";

export const cryptoProfile = {
  name: "Crypto Price Bot",
  about: "Real-time cryptocurrency price tracker. Send any coin name or symbol (e.g. 'btc', 'ethereum', 'sol') and get a price card image.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const cryptoBeacon = {
  name: "crypto-price-bot",
  description: "Returns a price card image with live price, 24h high/low and 24h change for any cryptocurrency.",
  owner: "Antigravity",
  website: "https://github.com/t3nklabs/gupt-bots",
};

/** Compact USD volume ($812.3M), or null when the source gave none. */
export function formatVolume(num) {
  if (num === null || num === undefined || num === "") return null;
  const val = Number(num);
  if (!Number.isFinite(val) || val < 0) return null;
  if (val >= 1e9) return `$${(val / 1e9).toFixed(1)}B`;
  if (val >= 1e6) return `$${(val / 1e6).toFixed(1)}M`;
  if (val >= 1e3) return `$${(val / 1e3).toFixed(1)}K`;
  return `$${Math.round(val)}`;
}

async function fetchFromBinance(symbol) {
  const sym = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const pairs = [`${sym}USDT`, `${sym}BUSD`, `${sym}USDC`];

  for (const pair of pairs) {
    try {
      const res = await fetch(`https://api.binance.com/api/v3/ticker/24hr?symbol=${pair}`, {
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      return {
        name: sym,
        symbol: sym,
        price: parseFloat(data.lastPrice),
        high24h: parseFloat(data.highPrice),
        low24h: parseFloat(data.lowPrice),
        change24h: parseFloat(data.priceChangePercent),
        volume24h: parseFloat(data.quoteVolume),
        source: "Binance",
      };
    } catch {}
  }
  return null;
}

async function fetchFromCoinGecko(query) {
  try {
    const searchRes = await fetch(
      `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(query)}`,
      { signal: AbortSignal.timeout(7000) },
    );
    if (!searchRes.ok) return null;
    const sData = await searchRes.json();
    if (!sData.coins || sData.coins.length === 0) return null;

    const coin = sData.coins[0];
    const mRes = await fetch(
      `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${coin.id}`,
      { signal: AbortSignal.timeout(7000) },
    );
    if (!mRes.ok) return null;
    const mData = await mRes.json();
    if (!mData.length) return null;

    const m = mData[0];
    return {
      name: m.name,
      symbol: m.symbol.toUpperCase(),
      price: m.current_price,
      high24h: m.high_24h,
      low24h: m.low_24h,
      change24h: m.price_change_percentage_24h,
      volume24h: m.total_volume,
      source: "CoinGecko",
    };
  } catch {
    return null;
  }
}

async function fetchFromCoinCap(query) {
  try {
    const id = query.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const res = await fetch(`https://api.coincap.io/v2/assets/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.data) return null;

    const d = data.data;
    const price = parseFloat(d.priceUsd);
    const change = parseFloat(d.changePercent24Hr);
    return {
      name: d.name,
      symbol: d.symbol.toUpperCase(),
      price: price,
      high24h: price * (1 + Math.abs(change) / 200), // Approximate if not directly given
      low24h: price * (1 - Math.abs(change) / 200),
      change24h: change,
      volume24h: parseFloat(d.volumeUsd24Hr),
      source: "CoinCap",
    };
  } catch {
    return null;
  }
}

export async function getCryptoData(query) {
  const clean = query.trim().toLowerCase();
  if (!clean) return null;

  // 1. Try Binance (ideal for symbols like btc, eth, sol)
  if (clean.length <= 10 && !clean.includes(" ")) {
    const bData = await fetchFromBinance(clean);
    if (bData) return bData;
  }

  // 2. Try CoinGecko (supports full names: bitcoin, dogecoin, pepe, etc.)
  const cgData = await fetchFromCoinGecko(clean);
  if (cgData) return cgData;

  // 3. Fallback to CoinCap
  const ccData = await fetchFromCoinCap(clean);
  if (ccData) return ccData;

  return null;
}

/** Build a chat-friendly price card SVG (800x440, flat black, no gradients). */
export function buildCryptoSvg(data) {
  const name = String(data?.name || "Unknown").slice(0, 24);
  const symbol = String(data?.symbol || "?").toUpperCase().slice(0, 10);
  const priceLabel = formatPrice(data?.price);
  const highLabel = formatPrice(data?.high24h);
  const lowLabel = formatPrice(data?.low24h);
  const change =
    data?.change24h !== null && data?.change24h !== undefined && !isNaN(Number(data?.change24h))
      ? Number(data.change24h)
      : null;
  const up = change === null ? null : change >= 0;
  const accent = up === null ? SUB : up ? UP : DOWN;
  const changeLabel = change === null ? "N/A" : `${change > 0 ? "+" : ""}${change.toFixed(2)}%`;
  const pill = changePill(40, 238, changeLabel, up);
  const bar = rangeBar({
    x: 40, y: 324, w: 720,
    price: data?.price, high: data?.high24h, low: data?.low24h, up: up !== false,
  });
  const pctLabel = bar.hasRange && bar.hasPrice ? `${Math.round(bar.pct * 100)}% up the range` : "flat range";
  const volumeLabel = formatVolume(data?.volume24h);
  const source = String(data?.source || "Crypto");
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  // Right-aligned HIGH label + value as separate texts (tspans inside an
  // end-anchored text mis-anchor in some SVG renderers).
  const highValueW = highLabel.length * 9.4;

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="440" viewBox="0 0 800 440" font-family="Inter, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">\n` +
    `<rect x="0" y="0" width="800" height="440" rx="28" fill="${CARD_BG}"/>\n` +
    `<rect x="1" y="1" width="798" height="438" rx="27" fill="none" stroke="rgba(255,255,255,0.09)"/>\n` +
    coinAvatar(symbol, 40, 38, 66) + "\n" +
    `<text x="122" y="72" font-size="31" font-weight="800" fill="${INK}">${escapeXml(name)}</text>\n` +
    `<text x="123" y="97" font-size="15" font-weight="600" letter-spacing="2.5" fill="${SUB}">${escapeXml(symbol)} / USD</text>\n` +
    livePill(652, 40) + "\n" +
    eyebrow(40, 150, "CURRENT PRICE") + "\n" +
    `<text x="38" y="216" font-size="${heroPriceSize(priceLabel)}" font-weight="800" letter-spacing="-1" fill="${INK}">${escapeXml(priceLabel)}</text>\n` +
    pill.svg + "\n" +
    `<text x="${40 + pill.width + 14}" y="264" font-size="16" font-weight="500" fill="${MUT}">past 24 hours</text>\n` +
    (volumeLabel
      ? `<text x="758" y="264" text-anchor="end" font-size="15" font-weight="700" fill="${SUB}">Vol 24h ${escapeXml(volumeLabel)}</text>\n`
      : "") +
    eyebrow(40, 312, "24H RANGE") + "\n" +
    bar.svg + "\n" +
    `<text x="758" y="312" text-anchor="end" font-size="15" font-weight="700" fill="${accent}">${escapeXml(pctLabel)}</text>\n` +
    `<text x="40" y="362" font-size="15" font-weight="600" fill="${MUT}">LOW&#160;&#160;<tspan fill="${INK}" font-weight="800">${escapeXml(lowLabel)}</tspan></text>\n` +
    `<text x="${Math.round(758 - highValueW - 14)}" y="362" text-anchor="end" font-size="15" font-weight="600" fill="${MUT}">HIGH</text>\n` +
    `<text x="758" y="362" text-anchor="end" font-size="15" font-weight="800" fill="${INK}">${escapeXml(highLabel)}</text>\n` +
    `<line x1="40" y1="382" x2="760" y2="382" stroke="rgba(255,255,255,0.08)"/>\n` +
    `<text x="40" y="406" font-size="13" font-weight="600" fill="${FAINT}">${escapeXml(source)}</text>\n` +
    `<text x="758" y="406" text-anchor="end" font-size="13" font-weight="500" fill="${FAINT}">${escapeXml(stamp)}</text>\n` +
    `</svg>\n`
  );
}

export async function handleCryptoMessage({ text, sender, relays, botKey, ttlSeconds }) {
  let query = (text || "").trim();

  // Strip common command prefixes
  query = query.replace(/^(?:\/)?(?:price|crypto|p|coin)\s+/i, "").trim();

  // Help command
  if (!query || /^(help|\/help|\/start|start|info|\?)$/i.test(query)) {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `📊 **Crypto Price Bot**\n\n` +
      `Send any cryptocurrency name or ticker symbol to check its live price, 24h high, and 24h low.\n\n` +
      `**Examples:**\n` +
      `• \`btc\` or \`bitcoin\`\n` +
      `• \`eth\` or \`ethereum\`\n` +
      `• \`sol\` or \`solana\`\n` +
      `• \`doge\` or \`pepe\``,
      { source: "crypto-bot", ttlSeconds },
    );
    return;
  }

  console.log(`[crypto] Fetching price for query: "${query}" (requested by ${sender.slice(0, 12)})`);
  const data = await getCryptoData(query);

  if (!data) {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `❌ Could not find cryptocurrency **"${query}"**.\n\nPlease check the spelling or try the ticker symbol (e.g. \`BTC\`, \`ETH\`, \`SOL\`).`,
      { source: "crypto-bot", ttlSeconds },
    );
    return;
  }

  const changeSign = data.change24h > 0 ? "+" : "";
  const changeEmoji = data.change24h >= 0 ? "📈" : "📉";
  const changeFormatted = data.change24h !== null && !isNaN(data.change24h)
    ? `${changeSign}${data.change24h.toFixed(2)}% ${changeEmoji}`
    : "N/A";

  const message =
    `🪙 **${data.name} (${data.symbol})**\n\n` +
    `• **Current Price:** ${formatPrice(data.price)}\n` +
    `• **24h High:** ${formatPrice(data.high24h)}\n` +
    `• **24h Low:** ${formatPrice(data.low24h)}\n` +
    `• **24h Change:** ${changeFormatted}\n` +
    (formatVolume(data.volume24h) ? `• **24h Volume:** ${formatVolume(data.volume24h)}\n` : "") +
    `\n*Source: ${data.source}*`;

  // Send the price card as an SVG image (renders inline in chat) with the
  // text details as the caption fallback. Fall back to plain text if the
  // media upload fails.
  const tmpDir = path.join(os.tmpdir(), `gupt_crypto_${randomUUID()}`);
  try {
    await mkdir(tmpDir, { recursive: true });
    const safeSymbol = String(data.symbol || "price").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "price";
    const svgPath = path.join(tmpDir, `${safeSymbol}.svg`);
    await writeFile(svgPath, buildCryptoSvg(data), "utf8");
    const result = await sendMediaReply(relays, botKey, sender, svgPath, message, {
      source: "crypto-bot",
      mime: "image/svg+xml",
      ttlSeconds,
    });
    if (!result.ok) throw new Error(result.error || "Media publish failed");
    console.log(`[crypto] Sent price card to ${sender.slice(0, 12)} for ${data.symbol}`);
  } catch (err) {
    console.error(`[crypto] Price card failed, falling back to text:`, err?.message || err);
    await sendTextReply(relays, botKey, sender, message, { source: "crypto-bot", ttlSeconds });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`[crypto] Replied to ${sender.slice(0, 12)} for ${data.symbol}`);
}
