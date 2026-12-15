import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { sendMediaReply, sendTextReply } from "../relay.js";
import {
  CARD_BG, INK, SUB, MUT,
  escapeXml, droplet, windIcon, clockIcon, pinIcon, weatherIcon,
} from "../lib/card.js";

// Open-Meteo: keyless geocoding + forecast, no signup and no rate limit worth
// worrying about at bot volume (free tier: 10k calls/day, 600/min).
const GEOCODE_BASE = (process.env.WEATHER_GEOCODE_BASE || "https://geocoding-api.open-meteo.com").replace(/\/+$/, "");
const FORECAST_BASE = (process.env.WEATHER_FORECAST_BASE || "https://api.open-meteo.com").replace(/\/+$/, "");
const FORECAST_DAYS = clampInt(process.env.WEATHER_FORECAST_DAYS, 3, 1, 7);
// 15-minutely steps to look ahead: 8 steps = the next 2 hours.
const NOWCAST_STEPS = clampInt(process.env.WEATHER_NOWCAST_STEPS, 8, 2, 24);
// Rain threshold per 15-min step. 0.1mm ≈ 0.4mm/h, i.e. light drizzle; below
// that Open-Meteo reports 0.0 for dry intervals anyway.
const NOWCAST_RAIN_MM = 0.1;
const NOWCAST_RAIN_IN = 0.004;
const CACHE_TTL_MS = clampInt(process.env.WEATHER_CACHE_TTL_MS, 5 * 60 * 1000, 0, 60 * 60 * 1000);
const CACHE_MAX_ENTRIES = 200;
const FETCH_TIMEOUT_MS = 8000;

export const weatherProfile = {
  name: "Weather Bot",
  about: "Send a city and get current conditions plus a 3-day forecast. Example: 'mumbai' or 'paris, france'.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const weatherBeacon = {
  name: "weather-bot",
  description: "Current weather and a 3-day forecast for any city. Send 'city' or 'city, country' (e.g. 'tokyo jp').",
  owner: "Antigravity",
  website: "https://github.com/t3nklabs/gupt-bots",
};

function clampInt(value, fallback, min, max) {
  const num = parseInt(value ?? "", 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function round1(value) {
  const parsed = num(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 10) / 10 : 0;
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

// ─── WMO weather interpretation codes ──────────────────────────────────────
// The API answers with a numeric code, never words. `icon` selects one of the
// hand-drawn vector glyphs in buildWeatherSvg, so no emoji font is involved.
const WMO_CODES = {
  0: { label: "Clear sky", icon: "sun" },
  1: { label: "Mainly clear", icon: "sun" },
  2: { label: "Partly cloudy", icon: "partly" },
  3: { label: "Overcast", icon: "cloud" },
  45: { label: "Fog", icon: "fog" },
  48: { label: "Depositing rime fog", icon: "fog" },
  51: { label: "Light drizzle", icon: "drizzle" },
  53: { label: "Moderate drizzle", icon: "drizzle" },
  55: { label: "Dense drizzle", icon: "drizzle" },
  56: { label: "Light freezing drizzle", icon: "drizzle" },
  57: { label: "Dense freezing drizzle", icon: "drizzle" },
  61: { label: "Slight rain", icon: "rain" },
  63: { label: "Moderate rain", icon: "rain" },
  65: { label: "Heavy rain", icon: "rain" },
  66: { label: "Light freezing rain", icon: "rain" },
  67: { label: "Heavy freezing rain", icon: "rain" },
  71: { label: "Slight snow", icon: "snow" },
  73: { label: "Moderate snow", icon: "snow" },
  75: { label: "Heavy snow", icon: "snow" },
  77: { label: "Snow grains", icon: "snow" },
  80: { label: "Light rain showers", icon: "rain" },
  81: { label: "Moderate rain showers", icon: "rain" },
  82: { label: "Violent rain showers", icon: "rain" },
  85: { label: "Light snow showers", icon: "snow" },
  86: { label: "Heavy snow showers", icon: "snow" },
  95: { label: "Thunderstorm", icon: "storm" },
  96: { label: "Thunderstorm with slight hail", icon: "storm" },
  99: { label: "Thunderstorm with heavy hail", icon: "storm" },
};

const ICON_EMOJI = {
  sun: "☀️",
  partly: "⛅",
  cloud: "☁️",
  fog: "🌫️",
  drizzle: "🌦️",
  rain: "🌧️",
  snow: "🌨️",
  storm: "⛈️",
};

const UNKNOWN_WEATHER = { label: "Unknown conditions", icon: "cloud" };

/** WMO code → { label, icon }; unknown or missing codes fall back to a plain cloud */
export function describeWeather(code) {
  if (code === null || code === undefined || code === "") return UNKNOWN_WEATHER;
  return WMO_CODES[Number(code)] || UNKNOWN_WEATHER;
}

// ─── Query parsing ─────────────────────────────────────────────────────────
// "weather in mumbai" → "mumbai"; "paris f" → { query: "paris", units: "imperial" }
const COMMAND_PREFIX_RE = /^(?:\/)?(?:weather|forecast|temperature|temp|w)\b[\s:,]*/i;
const FILLER_PREFIX_RE = /^(?:in|for|at)\b[\s:,]*/i;
const TRAILING_WORD_RE = /[\s,]+(?:weather|forecast|temperature|temp)$/i;
// Requires whitespace before the token, so a lone city is never eaten.
const UNIT_SUFFIX_RE = /\s+(?:°\s*)?(fahrenheit|f|°f|celsius|c|°c)$/i;

const COUNTRY_ALIASES = {
  uk: "GB",
  gb: "GB",
  britain: "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  usa: "US",
  us: "US",
  america: "US",
  uae: "AE",
  holland: "NL",
  netherlands: "NL",
};

function normalize(value) {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

/**
 * Pull the place out of a message, plus an explicit unit override.
 * Returns null when nothing but filler words is left.
 */
export function parseLocationQuery(text) {
  let raw = String(text || "").trim();
  let units = null;

  const unitMatch = raw.match(UNIT_SUFFIX_RE);
  if (unitMatch) {
    units = normalize(unitMatch[1]).startsWith("f") ? "imperial" : "metric";
    raw = raw.slice(0, unitMatch.index).trim();
  }

  raw = raw.replace(COMMAND_PREFIX_RE, "").replace(FILLER_PREFIX_RE, "").replace(TRAILING_WORD_RE, "");
  raw = raw.replace(/\s+/g, " ").replace(/[\s,.]+$/, "").trim();

  return raw ? { query: raw, units } : null;
}

/**
 * Split "city country" / "city, country" into a head and a hint. Only used
 * after the whole string fails to geocode, so "new york" stays intact.
 */
export function splitLocation(raw) {
  const comma = raw.lastIndexOf(",");
  if (comma > 0) {
    const head = raw.slice(0, comma).trim();
    const tail = raw.slice(comma + 1).trim();
    if (head.length >= 2 && tail.length >= 2) return { head, tail };
  }
  const space = raw.lastIndexOf(" ");
  if (space > 0) {
    const head = raw.slice(0, space).trim();
    const tail = raw.slice(space + 1).trim();
    if (head.length >= 2 && tail.length >= 2) return { head, tail };
  }
  return { head: raw, tail: "" };
}

/** A country hint as an ISO-3166 alpha-2 code the geocoder accepts, if possible */
function countryCodeFor(tail) {
  const token = normalize(tail);
  if (!token) return null;
  if (COUNTRY_ALIASES[token]) return COUNTRY_ALIASES[token];
  return /^[a-z]{2}$/.test(token) ? token.toUpperCase() : null;
}

function matchesCountry(place, tail) {
  const want = normalize(tail);
  const country = normalize(place?.country);
  const code = normalize(place?.country_code);
  const region = normalize(place?.admin1);
  return (
    country === want ||
    code === want ||
    (want.length >= 3 && country.startsWith(want)) ||
    region === want
  );
}

// ─── Upstream calls ────────────────────────────────────────────────────────
const FETCH_ATTEMPTS = 2;
const RETRY_DELAY_MS = 400;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Short reason a request failed, for the chat reply. Without this the user (and
 * whoever they report the problem to) only sees "could not reach", which hides
 * whether it was a timeout, DNS, a reset socket or a rate limit.
 */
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
  const err = new Error(`Weather service returned ${status}`);
  err.status = status;
  err.reason = status === 429 ? "rate limited by Open-Meteo" : `Open-Meteo returned HTTP ${status}`;
  return err;
}

/**
 * GET a JSON endpoint with one retry. A dead keep-alive socket (Cloudflare
 * closing an idle connection is the common one) fails the first attempt with
 * ECONNRESET and succeeds immediately on the second, so a single flake should
 * never reach the user. 4xx other than 429 is final: retrying a rejected query
 * cannot help.
 */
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

async function searchPlaces(name, { countryCode } = {}, fetchImpl = fetch) {
  const url = new URL(`${GEOCODE_BASE}/v1/search`);
  url.searchParams.set("name", name);
  url.searchParams.set("count", "5");
  url.searchParams.set("language", "en");
  url.searchParams.set("format", "json");
  if (countryCode) url.searchParams.set("countryCode", countryCode);

  let body;
  try {
    body = await requestJson(url, { fetchImpl });
  } catch (err) {
    // A rejected query ("???" or a stray emoji) is "no results", not an outage.
    if (err?.status >= 400 && err.status < 500 && err.status !== 429) return [];
    throw err;
  }

  const results = Array.isArray(body?.results) ? body.results : [];
  return results.filter(
    (place) => Number.isFinite(place?.latitude) && Number.isFinite(place?.longitude),
  );
}

/**
 * Best candidate: a populated place beats a region or an island (the geocoder
 * returns Vancouver Island with a bigger population than Vancouver itself),
 * and among cities the biggest population wins — "paris" → Paris, France.
 */
function bestMatch(places) {
  const isCity = (place) => (/^PPL/.test(String(place?.feature_code || "")) ? 1 : 0);
  return [...places].sort((a, b) => {
    const cityDelta = isCity(b) - isCity(a);
    if (cityDelta !== 0) return cityDelta;
    return (Number(b.population) || 0) - (Number(a.population) || 0);
  })[0];
}

/** "jammu & kathua", "delhi/mumbai", "pune and nashik" → the parts to try */
function splitAlternatives(query) {
  return String(query)
    .split(/\s*(?:[&|/+]|\band\b)\s*/i)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2);
}

/**
 * Resolve free text to one place. Tries the whole string first ("new york"),
 * then peels off a trailing country hint: an ISO code is sent to the API as a
 * filter, a country name is matched against the results. A hint that matches
 * nothing is dropped rather than turning into "not found". Finally, a message
 * naming several places answers the first one that exists, with a note.
 */
export async function resolvePlace(raw, { fetchImpl = fetch } = {}) {
  const query = String(raw || "").trim();
  if (!query) return { place: null, note: null };

  const direct = await searchPlaces(query, {}, fetchImpl);
  if (direct.length) return { place: bestMatch(direct), note: null };

  const { head, tail } = splitLocation(query);
  // "paris and france": the head keeps the conjunction once the tail is cut
  // off, so strip it before searching ("paris and" is not a place).
  const cleanHead = head.replace(/\s*(?:[&|/+]\s*|\s+and\s*)$/i, "").trim();
  if (tail && cleanHead) {
    const iso = countryCodeFor(tail);
    if (iso) {
      const filtered = await searchPlaces(cleanHead, { countryCode: iso }, fetchImpl);
      if (filtered.length) return { place: bestMatch(filtered), note: null };
    }

    const places = await searchPlaces(cleanHead, {}, fetchImpl);
    if (places.length) {
      if (iso) return { place: bestMatch(places), note: null };
      const named = places.filter((place) => matchesCountry(place, tail));
      if (named.length) return { place: bestMatch(named), note: null };
      // The tail matched nothing. With a single place in the message this is
      // just a stray word ("mumbai xyz") and the head wins silently; with a
      // separator ("jammu & kathua") it is probably a second place, so fall
      // through to the alternatives below instead of answering silently.
      if (splitAlternatives(query).length < 2) return { place: bestMatch(places), note: null };
    }
  }

  const alternatives = splitAlternatives(query);
  if (alternatives.length > 1) {
    for (const alternative of alternatives) {
      const found = await searchPlaces(alternative, {}, fetchImpl);
      if (found.length) {
        const place = bestMatch(found);
        return { place, note: `Answered for ${place.name} only — send one city per message.` };
      }
    }
  }

  return { place: null, note: null };
}

/** Convenience wrapper for callers that only need the place */
export async function geocodePlace(raw, options = {}) {
  const { place } = await resolvePlace(raw, options);
  return place || null;
}

// ─── Forecast cache ────────────────────────────────────────────────────────
// Weather moves slowly and users repeat themselves; a few minutes of memory
// keeps a chatty user from re-billing the same coordinates.
const cache = new Map();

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
  while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
}

/** Drop every cached forecast (tests) */
export function clearWeatherCache() {
  cache.clear();
}

export function weatherCacheSize() {
  return cache.size;
}

function unitLabels(units) {
  return units === "imperial"
    ? { temp: "°F", wind: "mph", precip: "in" }
    : { temp: "°C", wind: "km/h", precip: "mm" };
}

// ─── Nowcast (15-minutely precipitation) ───────────────────────────────────
// The API returns the whole day from 00:00, not from now, so the window has to
// be located by timestamp — index 0 is midnight.

/** "2026-11-23T11:07" → "2026-11-23T11:00" (the 15-min slot we are inside) */
function quarterFloor(isoLocal) {
  const match = String(isoLocal || "").match(/^(\d{4}-\d{2}-\d{2}T\d{2}):(\d{2})/);
  if (!match) return null;
  const slot = Math.floor(Number(match[2]) / 15) * 15;
  return `${match[1]}:${String(slot).padStart(2, "0")}`;
}

function windowLabel(steps) {
  const minutes = steps * 15;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!rest) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${hours}h ${rest}m`;
}

/**
 * First state change in the window. "starts"/"stops" carry how many minutes
 * from now; "dry"/"continuing" mean nothing changes before the window ends.
 */
export function summarizeNowcast(steps, { units = "metric" } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) return null;

  const threshold = units === "imperial" ? NOWCAST_RAIN_IN : NOWCAST_RAIN_MM;
  const wet = list.map((step) => num(step?.precip) >= threshold);
  const raining = wet[0];
  const flip = wet.indexOf(!raining);
  const minutes = flip > 0 ? flip * 15 : null;
  const window = windowLabel(list.length);

  if (raining) {
    if (minutes === null) {
      return { kind: "continuing", minutes: null, window, text: `☔ Rain continuing for the next ${window}`, short: "Rain continues" };
    }
    return { kind: "stops", minutes, window, text: `☔ Rain stops in ~${minutes} min`, short: `Stops in ${minutes}m` };
  }
  if (minutes === null) {
    return { kind: "dry", minutes: null, window, text: `☂ Dry for the next ${window}`, short: "Dry" };
  }
  return { kind: "starts", minutes, window, text: `🌧 Rain starts in ~${minutes} min`, short: `Rain in ${minutes}m` };
}

/** Slice the nowcast window out of the raw minutely_15 block */
function buildNowcast(body, { units }) {
  const minutely = body?.minutely_15 || {};
  const times = Array.isArray(minutely.time) ? minutely.time : [];
  const amounts = Array.isArray(minutely.precipitation) ? minutely.precipitation : [];
  const slot = quarterFloor(body?.current?.time);
  if (!slot || !times.length) return null;

  const start = times.findIndex((time) => String(time) >= slot);
  if (start < 0) return null;

  const window = [];
  for (let index = start; index < Math.min(times.length, start + NOWCAST_STEPS); index += 1) {
    const precip = num(amounts[index]);
    if (!Number.isFinite(precip)) return null;
    window.push({ time: times[index], precip });
  }

  return window.length >= 2 ? summarizeNowcast(window, { units }) : null;
}

/**
 * Current conditions plus a daily strip for `days` days, normalised into plain
 * numbers so the formatter and the SVG never see raw API shapes.
 */
export async function fetchForecast(place, { units = "metric", days = FORECAST_DAYS, fetchImpl = fetch } = {}) {
  const key = `${round1(place.latitude)},${round1(place.longitude)},${units},${days}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = new URL(`${FORECAST_BASE}/v1/forecast`);
  url.searchParams.set("latitude", String(place.latitude));
  url.searchParams.set("longitude", String(place.longitude));
  url.searchParams.set(
    "current",
    "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,is_day",
  );
  url.searchParams.set(
    "daily",
    "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
  );
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("forecast_days", String(days));
  url.searchParams.set("minutely_15", "precipitation");
  if (units === "imperial") {
    url.searchParams.set("temperature_unit", "fahrenheit");
    url.searchParams.set("wind_speed_unit", "mph");
    url.searchParams.set("precipitation_unit", "inch");
  }

  const body = await requestJson(url, { fetchImpl });
  if (!Number.isFinite(num(body?.current?.temperature_2m))) {
    throw new Error("Weather service returned no current conditions");
  }

  const currentCode = describeWeather(body.current.weather_code);
  const daily = body.daily || {};
  const dates = Array.isArray(daily.time) ? daily.time : [];
  const forecast = dates
    .slice(0, days)
    .map((date, index) => {
      const code = describeWeather(daily.weather_code?.[index]);
      const rain = num(daily.precipitation_probability_max?.[index]);
      return {
        date,
        code: daily.weather_code?.[index],
        label: code.label,
        icon: code.icon,
        max: num(daily.temperature_2m_max?.[index]),
        min: num(daily.temperature_2m_min?.[index]),
        rainChance: Number.isFinite(rain) ? rain : null,
      };
    })
    // A day without a usable high and low is dropped rather than drawn as 0°.
    .filter((day) => Number.isFinite(day.max) && Number.isFinite(day.min));

  const value = {
    place,
    units,
    unitLabels: unitLabels(units),
    timezone: body.timezone || place.timezone || "",
    timezoneAbbreviation: body.timezone_abbreviation || "",
    nowcast: buildNowcast(body, { units }),
    current: {
      time: String(body.current.time || "").slice(11, 16),
      temp: num(body.current.temperature_2m),
      feels: num(body.current.apparent_temperature),
      humidity: num(body.current.relative_humidity_2m),
      wind: num(body.current.wind_speed_10m),
      precip: num(body.current.precipitation),
      code: body.current.weather_code,
      label: currentCode.label,
      icon: currentCode.icon,
      isDay: body.current.is_day === null || body.current.is_day === undefined
        ? true
        : Number(body.current.is_day) !== 0,
    },
    daily: forecast,
  };

  cacheSet(key, value);
  return value;
}

// ─── Text reply ────────────────────────────────────────────────────────────
export function placeLabel(place) {
  const parts = [place?.name];
  // "New York, New York, United States" reads like a stutter.
  if (place?.admin1 && normalize(place.admin1) !== normalize(place.name)) parts.push(place.admin1);
  if (place?.country) parts.push(place.country);
  return parts.filter(Boolean).join(", ");
}

/** Region line for the card: admin1 (when it adds something) + country */
function regionLabel(place) {
  const parts = [];
  if (place?.admin1 && normalize(place.admin1) !== normalize(place.name)) parts.push(place.admin1);
  if (place?.country) parts.push(place.country);
  return parts.join(", ");
}

function dayName(date) {
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return String(date).slice(0, 3);
  return parsed.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
}

export function formatWeatherCaption(data) {
  const { place, current, daily, nowcast, unitLabels: units } = data;
  const night = !current.isDay && (current.icon === "sun" || current.icon === "partly");
  const emoji = night ? "🌙" : ICON_EMOJI[current.icon] || "🌡️";
  const lines = [
    `${emoji} **${placeLabel(place)}**`,
    "",
    `Now: **${round1(current.temp)}${units.temp}** (feels ${round1(current.feels)}${units.temp}) — ${current.label}`,
  ];

  if (nowcast) lines.push(nowcast.text);
  lines.push(
    `💧 ${Math.round(current.humidity)}% · 💨 ${round1(current.wind)} ${units.wind} · ☔ ${round1(current.precip)} ${units.precip}`,
    "",
    `**Next ${daily.length} day${daily.length === 1 ? "" : "s"}**`,
  );

  for (const day of daily) {
    const rain = day.rainChance === null ? "—" : `${Math.round(day.rainChance)}%`;
    lines.push(
      `${dayName(day.date)} ${Math.round(day.max)}°/${Math.round(day.min)}° · ${rain} rain · ${day.label}`,
    );
  }

  if (current.time) lines.push("", `*Local time ${current.time} · Open-Meteo*`);
  return lines.join("\n");
}

// ─── Weather card (SVG on flat black, drawn with shapes, no emoji font) ────
const CARD_WIDTH = 800;
const CARD_HEIGHT = 510;

function statTile(x, iconSvg, label, value, valueSize = 22) {
  return (
    `<rect x="${x}" y="306" width="232" height="78" rx="16" fill="rgba(255,255,255,0.045)" stroke="rgba(255,255,255,0.08)"/>` +
    iconSvg +
    `<text x="${x + 64}" y="334" font-size="11" font-weight="700" letter-spacing="2" fill="${MUT}">${escapeXml(label)}</text>` +
    `<text x="${x + 64}" y="362" font-size="${valueSize}" font-weight="800" fill="${INK}">${escapeXml(value)}</text>`
  );
}

/** Build a chat-friendly weather card SVG (800x510, flat black, no gradients). */
export function buildWeatherSvg(data) {
  const { place, current, daily, nowcast, unitLabels: units } = data;
  const name = truncate(place?.name || "Unknown", 26);
  const region = truncate(regionLabel(place), 46);
  const nameSize = name.length > 18 ? 30 : 36;
  const night = !current.isDay && (current.icon === "sun" || current.icon === "partly");
  const iconKind = night ? (current.icon === "partly" ? "partly" : "moon") : current.icon;

  const halo =
    `<circle cx="632" cy="168" r="102" fill="rgba(255,255,255,0.04)"/>` +
    `<circle cx="632" cy="168" r="102" fill="none" stroke="rgba(255,255,255,0.09)"/>`;
  const iconSvg = halo + weatherIcon(iconKind, 632, 168, 1.5, { night });

  const humidityTile = statTile(
    40,
    droplet(78, 338, 1.15),
    "HUMIDITY",
    `${Math.round(current.humidity)}%`,
  );
  const windTile = statTile(
    284,
    windIcon(322, 345),
    "WIND",
    `${round1(current.wind)} ${units.wind}`,
  );
  const thirdTile = nowcast
    ? statTile(
        528,
        clockIcon(566, 345),
        `NEXT ${String(nowcast.window).toUpperCase()}`,
        nowcast.short,
        String(nowcast.short).length > 12 ? 20 : 22,
      )
    : statTile(
        528,
        droplet(566, 345, 1.15),
        "PRECIPITATION",
        `${Number(current.precip).toFixed(1)} ${units.precip}`,
      );

  const days = (daily || []).slice(0, 3);
  let forecast = "";
  if (days.length) {
    const allMin = Math.min(...days.map((d) => d.min));
    const allMax = Math.max(...days.map((d) => d.max));
    const span = Math.max(1, allMax - allMin);
    forecast = days
      .map((day, i) => {
        const x = 40 + i * 244;
        const y = 398;
        const w = 232;
        const tempSize = `${Math.round(day.max)}°`;
        const rain = day.rainChance === null || day.rainChance === undefined ? "—" : `${Math.round(day.rainChance)}%`;
        const kind = night && (day.icon === "sun" || day.icon === "partly") ? "partly" : day.icon;
        const loX = x + 20 + ((day.min - allMin) / span) * (w - 40);
        const hiX = x + 20 + ((day.max - allMin) / span) * (w - 40);
        return (
          `<rect x="${x}" y="${y}" width="${w}" height="88" rx="16" fill="rgba(255,255,255,0.03)" stroke="rgba(255,255,255,0.07)"/>` +
          `<text x="${x + 20}" y="${y + 27}" font-size="12" font-weight="700" letter-spacing="2" fill="${MUT}">${escapeXml(dayName(day.date).toUpperCase())}</text>` +
          weatherIcon(kind, x + w - 38, y + 29, 0.42, { night }) +
          `<text x="${x + 20}" y="${y + 55}" font-size="20" font-weight="800" fill="${INK}">${escapeXml(tempSize)} <tspan fill="${MUT}" font-weight="600" font-size="16">/ ${escapeXml(`${Math.round(day.min)}°`)}</tspan></text>` +
          `<rect x="${x + 20}" y="${y + 64}" width="${w - 40}" height="6" rx="3" fill="rgba(255,255,255,0.09)"/>` +
          `<rect x="${Math.round(loX)}" y="${y + 64}" width="${Math.max(6, Math.round(hiX - loX))}" height="6" rx="3" fill="#38bdf8"/>` +
          droplet(x + 26, y + 77, 0.55) +
          `<text x="${x + 38}" y="${y + 81}" font-size="13" font-weight="600" fill="#7dd3fc">${escapeXml(rain)}</text>`
        );
      })
      .join("");
  }

  const label = truncate(current.label, 32);
  const timePill = current.time
    ? `<rect x="640" y="28" width="120" height="30" rx="15" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.08)"/>` +
      `<text x="700" y="48" text-anchor="middle" font-size="13" font-weight="600" fill="${SUB}">${escapeXml(current.time)} local</text>`
    : "";

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" font-family="Inter, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">\n` +
    `<rect x="0" y="0" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="28" fill="${CARD_BG}"/>\n` +
    `<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="27" fill="none" stroke="rgba(255,255,255,0.09)"/>\n` +
    pinIcon(50, 52) +
    `<text x="68" y="62" font-size="${nameSize}" font-weight="800" fill="${INK}">${escapeXml(name)}</text>\n` +
    `<text x="69" y="86" font-size="16" font-weight="500" fill="${SUB}">${escapeXml(region)}</text>\n` +
    timePill + "\n" +
    iconSvg + "\n" +
    `<text x="38" y="212" font-size="104" font-weight="800" letter-spacing="-2" fill="${INK}">${escapeXml(Math.round(current.temp))}°</text>\n` +
    `<rect x="40" y="230" width="${30 + label.length * 9}" height="34" rx="17" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.09)"/>` +
    `<text x="56" y="252" font-size="16" font-weight="700" fill="${INK}">${escapeXml(label)}</text>\n` +
    `<text x="40" y="288" font-size="16" fill="${MUT}">Feels like <tspan fill="${SUB}" font-weight="700">${escapeXml(`${round1(current.feels)}${units.temp}`)}</tspan></text>\n` +
    humidityTile +
    windTile +
    thirdTile +
    "\n" +
    forecast +
    "\n</svg>\n"
  );
}

// ─── Handler ───────────────────────────────────────────────────────────────
const HELP_TEXT =
  `🌦 **Weather Bot**\n\n` +
  `Send a city for current conditions and a ${FORECAST_DAYS}-day forecast.\n\n` +
  `**Examples**\n` +
  `• \`mumbai\`\n` +
  `• \`paris, france\`\n` +
  `• \`tokyo jp\`\n` +
  `• \`new york\`\n\n` +
  `Country names and 2-letter codes both work. Add \`f\` for °F or \`c\` for °C ` +
  `(places in the United States default to °F).\n\n` +
  `One city per message — \`jammu & kathua\` answers Jammu only.`;

export async function handleWeatherMessage({ text, sender, relays, botKey, ttlSeconds }) {
  const raw = String(text || "").trim();

  if (!raw || /^(?:\/)?(?:help|start|info|\?)$/i.test(raw)) {
    await sendTextReply(relays, botKey, sender, HELP_TEXT, { source: "weather-bot", ttlSeconds });
    return;
  }

  const parsed = parseLocationQuery(raw);
  if (!parsed) {
    await sendTextReply(relays, botKey, sender, HELP_TEXT, { source: "weather-bot", ttlSeconds });
    return;
  }

  console.log(`[weather] Looking up "${parsed.query}" (requested by ${sender.slice(0, 12)})`);

  let resolution;
  try {
    resolution = await resolvePlace(parsed.query);
  } catch (err) {
    console.error(`[weather] Geocoding failed:`, err?.message || err);
    await sendTextReply(
      relays,
      botKey,
      sender,
      `⚠️ ${err?.reason || `Could not fetch "${parsed.query}" (${describeFetchError(err)})`}. Please try again in a moment.`,
      { source: "weather-bot", ttlSeconds },
    );
    return;
  }

  const place = resolution.place;
  const lookupNote = resolution.note;

  if (!place) {
    const askedForSeveral = splitAlternatives(parsed.query).length > 1;
    await sendTextReply(
      relays,
      botKey,
      sender,
      `❌ Could not find **"${parsed.query}"**.\n\n` +
        (askedForSeveral
          ? `I can look up one city at a time — try \`jammu\` or \`kathua\` on its own.\n\n`
          : `Try adding the country: \`paris, france\` or \`tokyo jp\`. Send one city per message.`),
      { source: "weather-bot", ttlSeconds },
    );
    return;
  }

  const units = parsed.units || (place.country_code === "US" ? "imperial" : "metric");

  let data;
  try {
    data = await fetchForecast(place, { units });
  } catch (err) {
    console.error(`[weather] Forecast failed for ${placeLabel(place)}:`, err?.message || err);
    await sendTextReply(
      relays,
      botKey,
      sender,
      `⚠️ ${err?.reason || `Could not fetch the forecast for **${placeLabel(place)}** (${describeFetchError(err)})`}. Please try again in a moment.`,
      { source: "weather-bot", ttlSeconds },
    );
    return;
  }

  const caption = (lookupNote ? `${lookupNote}\n\n` : "") + formatWeatherCaption(data);

  // Send the card as an SVG image (renders inline in chat), with the text
  // details as the caption. Fall back to plain text if the upload fails.
  const tmpDir = path.join(os.tmpdir(), `gupt_weather_${randomUUID()}`);
  try {
    await mkdir(tmpDir, { recursive: true });
    const safeCity =
      String(place.name || "weather")
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 16) || "weather";
    const svgPath = path.join(tmpDir, `${safeCity}.svg`);
    await writeFile(svgPath, buildWeatherSvg(data), "utf8");
    const result = await sendMediaReply(relays, botKey, sender, svgPath, caption, {
      source: "weather-bot",
      mime: "image/svg+xml",
      ttlSeconds,
    });
    if (!result.ok) throw new Error(result.error || "Media publish failed");
    console.log(`[weather] Sent card to ${sender.slice(0, 12)} for ${placeLabel(place)}`);
  } catch (err) {
    console.error(`[weather] Card failed, falling back to text:`, err?.message || err);
    await sendTextReply(relays, botKey, sender, caption, { source: "weather-bot", ttlSeconds });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
