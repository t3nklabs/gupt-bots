import assert from "node:assert/strict";
import { buildCryptoSvg, formatVolume } from "../src/bots/crypto.js";

const BTC = { name: "Bitcoin", symbol: "BTC", price: 97500.5, high24h: 98000, low24h: 96000, change24h: 1.5, source: "Binance" };

// Flat-black card with a 24h range bar; marker follows the data
{
  const svg = buildCryptoSvg(BTC);
  assert.match(svg, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(svg, /width="800" height="440"/);
  assert.match(svg, /fill="#000000"/, "background is one flat color");
  assert.doesNotMatch(svg, /gradient/i, "no gradients anywhere on the card");
  assert.match(svg, /Bitcoin/);
  assert.match(svg, /\$97,500\.50/);
  assert.match(svg, /\+1\.50%/);
  assert.match(svg, /#22c55e/, "up day -> green accent");
  // (97500.5-96000)/(98000-96000) = 75% -> marker at 40 + 0.75*720 = 580
  assert.match(svg, /cx="580"/);
  assert.match(svg, /75% up the range/);
  assert.match(svg, /LIVE/);
  assert.doesNotMatch(svg, /NaN|undefined/);
}

// Down day -> red accent, marker near the low end
{
  const svg = buildCryptoSvg({ name: "Ethereum", symbol: "ETH", price: 3420.25, high24h: 3650, low24h: 3380, change24h: -3.84, source: "CoinGecko" });
  assert.match(svg, /Ethereum/);
  assert.match(svg, /-3\.84%/);
  assert.match(svg, /#ef4444/, "down day -> red accent");
  // (3420.25-3380)/(3650-3380) ≈ 14.9% -> marker at 40 + 0.149*720 ≈ 147
  assert.match(svg, /cx="147"/);
  assert.match(svg, /15% up the range/);
}

// Tiny-priced coins shrink the hero price instead of overflowing the card
{
  const svg = buildCryptoSvg({ name: "Pepe", symbol: "PEPE", price: 0.00001234, high24h: 0.00001301, low24h: 0.00001102, change24h: -7.62, source: "CoinGecko" });
  assert.match(svg, /\$0\.00001234/);
  assert.match(svg, /font-size="60"/, "long price labels shrink the hero font");
}

// Flat/missing range -> centered marker, neutral pill, no crash
{
  const flat = buildCryptoSvg({ name: "Bitcoin", symbol: "BTC", price: 95000, high24h: 96000, low24h: 96000, change24h: 0, source: "X" });
  assert.match(flat, /cx="400"/);
  assert.match(flat, /flat range/);

  const empty = buildCryptoSvg(null);
  assert.match(empty, /N\/A/);
  assert.doesNotMatch(empty, /NaN|undefined|null/);
}

// Hostile coin names are XML-escaped (they arrive from public APIs)
{
  const svg = buildCryptoSvg({ ...BTC, name: '<script>&"x"' });
  assert.doesNotMatch(svg, /<script>/);
  assert.match(svg, /&lt;script&gt;&amp;&quot;x&quot;/);
}

// Every coordinate stays inside the 800x440 canvas
{
  const svg = buildCryptoSvg(BTC);
  const geometry = [...svg.matchAll(/\s(x|y|cx|cy|width|height|x1|x2|y1|y2)="(-?[\d.]+)"/g)];
  assert.ok(geometry.length > 20, "card has drawable geometry");
  for (const [, attr, value] of geometry) {
    const numeric = Number(value);
    const limit = /^(x|cx|x1|x2|width)$/.test(attr) ? 800 : 440;
    assert.ok(Number.isFinite(numeric), `${attr}="${value}" is not a number`);
    assert.ok(numeric >= 0 && numeric <= limit, `${attr}="${value}" falls outside the card`);
  }
}

// 24h volume: compact label on the card when the source provides one
{
  assert.equal(formatVolume(812_300_000), "$812.3M");
  assert.equal(formatVolume(9_400_000_000), "$9.4B");
  assert.equal(formatVolume(45_200), "$45.2K");
  assert.equal(formatVolume(950), "$950");
  assert.equal(formatVolume(null), null);
  assert.equal(formatVolume(undefined), null);
  assert.equal(formatVolume("nope"), null);
  assert.equal(formatVolume(-5), null);

  const withVol = buildCryptoSvg({ ...BTC, volume24h: 812_300_000 });
  assert.match(withVol, /Vol 24h \$812\.3M/);
  const noVol = buildCryptoSvg(BTC);
  assert.doesNotMatch(noVol, /Vol 24h/, "no volume stat when the source gave none");
}

console.log("crypto.test.mjs: all assertions passed");
