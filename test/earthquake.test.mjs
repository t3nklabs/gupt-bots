import assert from "node:assert/strict";
import {
  buildEarthquakeSvg,
  earthquakeBeacon,
  earthquakeProfile,
  fetchEarthquakes,
  formatEarthquakeCaption,
  magnitudeColor,
  parseEarthquakeQuery,
  timeAgo,
  windowLabel,
} from "../src/bots/earthquake.js";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

const FEATURES = [
  {
    id: "us7000ridge",
    properties: { mag: 5.4, place: "Mid-Indian Ridge", time: NOW - 3 * HOUR, felt: null, tsunami: 0, url: "https://example.test/ridge" },
    geometry: { coordinates: [70.5, -30.2, 10] },
  },
  {
    id: "us7000japan",
    properties: { mag: 7.2, place: "88 km S of Example, Japan", time: NOW - 12 * MIN, felt: 1204, tsunami: 1, url: "https://example.test/japan" },
    geometry: { coordinates: [142.1, 38.2, 41.5] },
  },
  {
    id: "us7000bad",
    properties: { mag: null, place: "Broken event", time: NOW - MIN, felt: 0, tsunami: 0 },
    geometry: { coordinates: [0, 0, 0] },
  },
  {
    id: "us7000chile",
    properties: { mag: 4.8, place: "10 km E of Somewhere, Chile", time: NOW - 26 * HOUR, felt: 12, tsunami: 0, url: "https://example.test/chile" },
    geometry: { coordinates: [-70.5, -30.5, 22.2] },
  },
];

/** Minimal fetch stub: records every URL, answers with the given features */
function stubFetch({ features = FEATURES, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const parsed = url instanceof URL ? url : new URL(String(url));
    calls.push(parsed);
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    return { ok: true, json: async () => ({ type: "FeatureCollection", features }) };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

async function runTests() {
  console.log("=== Running Earthquake Bot Tests ===");

  // 1. Profile and beacon metadata fit Gupt limits
  assert.ok(earthquakeProfile.name.length <= 100);
  assert.ok(earthquakeProfile.about.length <= 500, `about is ${earthquakeProfile.about.length} chars`);
  assert.ok(earthquakeProfile.website.length <= 500);
  assert.ok(earthquakeBeacon.name.length <= 64);
  assert.ok(earthquakeBeacon.description.length <= 280, `description is ${earthquakeBeacon.description.length} chars`);
  assert.ok(earthquakeBeacon.owner.length <= 80);
  assert.ok(earthquakeBeacon.website.length <= 300);
  console.log("✅ Check 1: profile and beacon metadata fit Gupt limits");

  // 2. Query parsing: defaults, magnitude, place, window
  assert.deepEqual(parseEarthquakeQuery("earthquakes"), { minMag: 4.5, days: 1, place: null });
  assert.deepEqual(parseEarthquakeQuery("M6+ this week"), { minMag: 6, days: 7, place: null });
  assert.deepEqual(parseEarthquakeQuery("quake in Chile"), { minMag: 4.5, days: 1, place: "Chile" });
  assert.deepEqual(parseEarthquakeQuery("japan"), { minMag: 4.5, days: 1, place: "japan" });
  assert.deepEqual(parseEarthquakeQuery("earthquakes near Tokyo"), { minMag: 4.5, days: 1, place: "Tokyo" });
  assert.deepEqual(parseEarthquakeQuery("M5+"), { minMag: 5, days: 7, place: null }, "an explicit magnitude widens the default window to 7 days");
  assert.deepEqual(parseEarthquakeQuery("5+ today"), { minMag: 5, days: 1, place: null });
  assert.deepEqual(parseEarthquakeQuery("magnitude 3.5+ in Fiji this month"), { minMag: 3.5, days: 30, place: "Fiji" });
  assert.deepEqual(parseEarthquakeQuery("M12+"), { minMag: 9, days: 7, place: null }, "magnitude clamps to the USGS-sensible max");
  assert.deepEqual(parseEarthquakeQuery("M1+"), { minMag: 2.5, days: 1, place: null }, "magnitude clamps to the floor");
  for (const help of ["", "help", "/help", "start", "?"]) {
    assert.equal(parseEarthquakeQuery(help), null, `"${help}" is a help message`);
  }
  assert.equal(windowLabel(1), "past 24 hours");
  assert.equal(windowLabel(7), "past 7 days");
  assert.equal(windowLabel(30), "past 30 days");
  console.log("✅ Check 2: queries parse to magnitude, window and optional place");

  // 3. Fetch: URL shape, normalization, sorting, place filter, bad rows dropped
  {
    const fetchImpl = stubFetch();
    const data = await fetchEarthquakes({ minMag: 4.5, days: 1, place: null }, { fetchImpl, now: NOW });
    assert.equal(fetchImpl.calls.length, 1);
    const url = fetchImpl.calls[0];
    assert.equal(url.pathname, "/fdsnws/event/1/query");
    assert.equal(url.searchParams.get("format"), "geojson");
    assert.equal(url.searchParams.get("orderby"), "time");
    assert.equal(url.searchParams.get("minmagnitude"), "4.5");
    assert.equal(url.searchParams.get("limit"), "50");
    const span = Date.parse(url.searchParams.get("endtime")) - Date.parse(url.searchParams.get("starttime"));
    assert.equal(span, 24 * 60 * 60 * 1000, "window is exactly `days` long");

    assert.equal(data.quakes.length, 3, "the mag-less feature is dropped");
    assert.deepEqual(
      data.quakes.map((q) => q.mag),
      [7.2, 5.4, 4.8],
      "newest first regardless of upstream order",
    );
    const hero = data.quakes[0];
    assert.equal(hero.place, "88 km S of Example, Japan");
    assert.equal(hero.depthKm, 41.5, "depth comes from geometry coordinates[2]");
    assert.equal(hero.felt, 1204);
    assert.equal(hero.tsunami, true);
    assert.equal(data.quakes[1].felt, 0, "a null felt count normalizes to 0");
    assert.equal(data.quakes[1].tsunami, false);
    console.log("✅ Check 3: fetch hits the FDSN query API and normalizes features");

    const japanOnly = await fetchEarthquakes(
      { minMag: 4.5, days: 7, place: "japan" },
      { fetchImpl: stubFetch(), now: NOW },
    );
    assert.deepEqual(japanOnly.quakes.map((q) => q.mag), [7.2], "place filter matches the USGS place string");
    console.log("✅ Check 3b: place filtering keeps only matching events");
  }

  // 4. One retry: a dropped first attempt succeeds on the second
  {
    let attempts = 0;
    const flaky = async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error("fetch failed");
        err.cause = { code: "ECONNRESET" };
        throw err;
      }
      return { ok: true, json: async () => ({ features: FEATURES }) };
    };
    const data = await fetchEarthquakes({}, { fetchImpl: flaky, now: NOW });
    assert.equal(attempts, 2, "the first failure is retried once");
    assert.equal(data.quakes.length, 3);
    console.log("✅ Check 4: a single flaky request is retried instead of shown as an outage");
  }

  // 5. Persistent upstream failure rejects instead of faking data
  {
    await assert.rejects(
      () => fetchEarthquakes({}, { fetchImpl: stubFetch({ status: 503 }), now: NOW }),
      /503/,
    );
    console.log("✅ Check 5: upstream failures reject instead of faking data");
  }

  // 6. Relative time and magnitude colors
  assert.equal(timeAgo(NOW - 30_000, NOW), "just now");
  assert.equal(timeAgo(NOW - 12 * MIN, NOW), "12m ago");
  assert.equal(timeAgo(NOW - 3 * HOUR, NOW), "3h ago");
  assert.equal(timeAgo(NOW - 26 * HOUR, NOW), "1d ago");
  assert.equal(magnitudeColor(3.2).bg, "#38bdf8");
  assert.equal(magnitudeColor(4.8).bg, "#22c55e");
  assert.equal(magnitudeColor(5.4).bg, "#eab308");
  assert.equal(magnitudeColor(6.1).bg, "#f97316");
  assert.equal(magnitudeColor(7.2).bg, "#ef4444");
  assert.equal(magnitudeColor(null).bg, "#334155");
  console.log("✅ Check 6: time-ago buckets and magnitude color bands");

  // 7. Caption: header variants and one line per event
  const data = await fetchEarthquakes({ minMag: 4.5, days: 1, place: null }, { fetchImpl: stubFetch(), now: NOW });
  const caption = formatEarthquakeCaption(data, { now: new Date(NOW) });
  assert.match(caption, /Latest earthquakes — M4\.5\+ · past 24 hours/);
  assert.match(caption, /• \*\*M7\.2\*\* 88 km S of Example, Japan · 12m ago · 42 km deep · felt by 1204 · ⚠ tsunami statement issued/);
  assert.match(caption, /• \*\*M5\.4\*\* Mid-Indian Ridge · 3h ago · 10 km deep/);
  assert.match(caption, /\*Source: USGS · 2026-12-15 12:00 UTC\*/);
  assert.doesNotMatch(caption, /NaN|undefined/);

  const japanCaption = formatEarthquakeCaption(
    await fetchEarthquakes({ minMag: 4.5, days: 7, place: "japan" }, { fetchImpl: stubFetch(), now: NOW }),
    { now: new Date(NOW) },
  );
  assert.match(japanCaption, /Earthquakes near japan — M4\.5\+ · past 7 days/);
  console.log("✅ Check 7: caption has one line per event with depth, felt and tsunami flags");

  // 8. Card: flat black, hero badge follows magnitude, rows list the rest
  const svg = buildEarthquakeSvg(data, { now: new Date(NOW) });
  assert.match(svg, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(svg, /width="800" height="544"/);
  assert.match(svg, /fill="#000000"/, "background is one flat color");
  assert.doesNotMatch(svg, /gradient/i, "no gradients on the card");
  assert.match(svg, /88 km S of Example, Japan/);
  assert.match(svg, /7\.2/, "hero magnitude badge");
  assert.match(svg, /#ef4444/, "M7.2 badge is red");
  assert.match(svg, /RECENT EVENTS/);
  assert.match(svg, /Mid-Indian Ridge/, "next events listed below the hero");
  assert.match(svg, /Warning/, "tsunami tile warns");
  assert.doesNotMatch(svg, /NaN|undefined|null/);

  const yellow = buildEarthquakeSvg(
    { query: { minMag: 5, days: 7, place: null }, generatedAt: new Date(NOW), quakes: [data.quakes[1]] },
    { now: new Date(NOW) },
  );
  assert.match(yellow, /#eab308/, "M5.4 badge is yellow");
  assert.match(yellow, /No other events in this window\./);
  console.log("✅ Check 8: card hero, tiles and event rows render clean");

  // 9. Empty and hostile inputs stay clean
  const empty = buildEarthquakeSvg(
    { query: { minMag: 6, days: 1, place: "Atlantis" }, generatedAt: new Date(NOW), quakes: [] },
    { now: new Date(NOW) },
  );
  assert.match(empty, /No earthquakes found/);
  assert.match(empty, /Nothing at M6\.0\+ near Atlantis/);
  assert.doesNotMatch(empty, /NaN|undefined|null/);

  const hostile = buildEarthquakeSvg(
    {
      query: { minMag: 4.5, days: 1, place: null },
      generatedAt: new Date(NOW),
      quakes: [{ mag: 5.1, place: '<script>&"x" <b>very long place name to truncate in the card header</b>', time: NOW - MIN, depthKm: 10, felt: 0, tsunami: false }],
    },
    { now: new Date(NOW) },
  );
  assert.doesNotMatch(hostile, /<script>|<b>/);
  assert.match(hostile, /&lt;script&gt;&amp;&quot;x&quot;/);
  console.log("✅ Check 9: empty results and hostile place names render clean");

  // 10. Card geometry stays on the canvas
  const geometry = [...svg.matchAll(/\s(x|y|cx|cy|width|height|x1|x2|y1|y2)="(-?[\d.]+)"/g)];
  assert.ok(geometry.length > 20, "card has drawable geometry");
  for (const [, attr, value] of geometry) {
    const numeric = Number(value);
    const limit = /^(x|cx|x1|x2|width)$/.test(attr) ? 800 : 544;
    assert.ok(Number.isFinite(numeric), `${attr}="${value}" is not a number`);
    assert.ok(numeric >= 0 && numeric <= limit, `${attr}="${value}" falls outside the card`);
  }
  console.log("✅ Check 10: every coordinate stays inside the 800x544 canvas");

  console.log("\n🎉 All Earthquake Bot tests passed!");
}

runTests().catch((err) => {
  console.error("\n❌ Earthquake Bot tests failed:", err);
  process.exit(1);
});
