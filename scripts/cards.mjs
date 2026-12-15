import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildCryptoSvg } from "../src/bots/crypto.js";
import { buildBitcoinBuddySvg } from "../src/bots/bitcoinbuddy.js";
import { buildWeatherSvg } from "../src/bots/weather.js";
import { buildEarthquakeSvg } from "../src/bots/earthquake.js";

// Writes one sample SVG per bot/variant into ${CARDS_DIR:-/tmp/opencode/cards}
// so card changes can be eyeballed (e.g. rendered with cairosvg) without
// sending real bot messages. Sample data only — no network.
const OUT = process.env.CARDS_DIR || "/tmp/opencode/cards";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

const weatherBase = {
  place: { name: "Mumbai", admin1: "Maharashtra", country: "India" },
  current: { temp: 31.6, feels: 32.7, humidity: 40, wind: 10.3, precip: 0, code: 61, label: "Slight rain", icon: "rain", isDay: true, time: "10:45" },
  daily: [
    { date: "2026-11-23", label: "Clear sky", icon: "sun", max: 34, min: 24, rainChance: 0 },
    { date: "2026-11-24", label: "Slight rain", icon: "rain", max: 33, min: 25, rainChance: 12 },
    { date: "2026-11-25", label: "Overcast", icon: "cloud", max: 32, min: 24, rainChance: null },
  ],
  nowcast: { kind: "starts", minutes: 30, window: "2 hours", text: "", short: "Rain in 30m" },
  unitLabels: { temp: "°C", wind: "km/h", precip: "mm" },
};

const samples = {
  "crypto-btc.svg": buildCryptoSvg({ name: "Bitcoin", symbol: "BTC", price: 97500.5, high24h: 98000, low24h: 96000, change24h: 1.5, source: "Binance", volume24h: 812_300_000 }),
  "crypto-eth-down.svg": buildCryptoSvg({ name: "Ethereum", symbol: "ETH", price: 3420.25, high24h: 3650, low24h: 3380, change24h: -3.84, source: "CoinGecko", volume24h: 9_400_000_000 }),
  "crypto-pepe.svg": buildCryptoSvg({ name: "Pepe", symbol: "PEPE", price: 0.00001234, high24h: 0.00001301, low24h: 0.00001102, change24h: -7.62, source: "CoinGecko" }),
  "bitcoinbuddy.svg": buildBitcoinBuddySvg({ name: "Bitcoin", symbol: "BTC", price: 97500.5, high24h: 98000, low24h: 96000, change24h: 1.5, source: "Binance" }),
  "bitcoinbuddy-down.svg": buildBitcoinBuddySvg({ name: "Bitcoin", symbol: "BTC", price: 96320, high24h: 98000, low24h: 96000, change24h: -2.31, source: "Binance" }),
  "weather-rain.svg": buildWeatherSvg(weatherBase),
  "weather-sun.svg": buildWeatherSvg({
    ...weatherBase,
    place: { name: "Cupertino", admin1: "California", country: "United States" },
    current: { temp: 24.2, feels: 25.1, humidity: 52, wind: 8.4, precip: 0, code: 0, label: "Clear sky", icon: "sun", isDay: true, time: "14:20" },
    daily: [
      { date: "2026-11-23", label: "Clear sky", icon: "sun", max: 27, min: 19, rainChance: 2 },
      { date: "2026-11-24", label: "Partly cloudy", icon: "partly", max: 26, min: 18, rainChance: 8 },
      { date: "2026-11-25", label: "Slight rain", icon: "rain", max: 22, min: 17, rainChance: 64 },
    ],
    nowcast: null,
  }),
  "weather-night.svg": buildWeatherSvg({
    ...weatherBase,
    current: { temp: 18.4, feels: 17.9, humidity: 63, wind: 6.1, precip: 0, code: 0, label: "Clear sky", icon: "sun", isDay: false, time: "23:12" },
    nowcast: null,
  }),
  "weather-storm.svg": buildWeatherSvg({
    ...weatherBase,
    place: { name: "Miami", admin1: "Florida", country: "United States" },
    current: { temp: 28.9, feels: 33.2, humidity: 81, wind: 22.6, precip: 4.2, code: 95, label: "Thunderstorm", icon: "storm", isDay: true, time: "16:05" },
    daily: [
      { date: "2026-11-23", label: "Thunderstorm", icon: "storm", max: 30, min: 26, rainChance: 90 },
      { date: "2026-11-24", label: "Slight rain", icon: "rain", max: 29, min: 25, rainChance: 70 },
      { date: "2026-11-25", label: "Partly cloudy", icon: "partly", max: 31, min: 25, rainChance: 30 },
    ],
    nowcast: { kind: "continuing", minutes: null, window: "2 hours", text: "", short: "Rain continues" },
  }),
  "weather-snow.svg": buildWeatherSvg({
    ...weatherBase,
    place: { name: "Tromsø", admin1: "Troms og Finnmark", country: "Norway" },
    current: { temp: -4.6, feels: -9.8, humidity: 74, wind: 14.2, precip: 1.1, code: 73, label: "Moderate snow", icon: "snow", isDay: true, time: "09:40" },
    daily: [
      { date: "2026-11-23", label: "Moderate snow", icon: "snow", max: -2, min: -9, rainChance: 80 },
      { date: "2026-11-24", label: "Slight snow", icon: "snow", max: -4, min: -11, rainChance: 65 },
      { date: "2026-11-25", label: "Overcast", icon: "cloud", max: -1, min: -7, rainChance: 40 },
    ],
    nowcast: null,
  }),
  "earthquake-latest.svg": buildEarthquakeSvg(
    {
      query: { minMag: 4.5, days: 1, place: null },
      generatedAt: new Date(NOW),
      quakes: [
        { mag: 7.2, place: "88 km S of Example, Japan", time: NOW - 12 * MIN, depthKm: 41.5, felt: 1204, tsunami: true },
        { mag: 5.4, place: "Mid-Indian Ridge", time: NOW - 3 * HOUR, depthKm: 10, felt: 0, tsunami: false },
        { mag: 4.8, place: "10 km E of Somewhere, Chile", time: NOW - 26 * HOUR, depthKm: 22.2, felt: 12, tsunami: false },
      ],
    },
    { now: new Date(NOW) },
  ),
  "earthquake-empty.svg": buildEarthquakeSvg(
    { query: { minMag: 6, days: 1, place: "Atlantis" }, generatedAt: new Date(NOW), quakes: [] },
    { now: new Date(NOW) },
  ),
};

await mkdir(OUT, { recursive: true });
for (const [name, svg] of Object.entries(samples)) {
  await writeFile(path.join(OUT, name), svg, "utf8");
  if (/gradient/i.test(svg)) throw new Error(`${name} contains a gradient`);
}
console.log(`Wrote ${Object.keys(samples).length} sample cards to ${OUT}`);
