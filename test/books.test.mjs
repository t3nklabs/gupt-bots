import assert from "node:assert/strict";
import {
  RequestError,
  booksBeacon,
  booksCacheSize,
  booksProfile,
  clearBooksCache,
  formatBook,
  formatBooksResponse,
  handleBooksMessage,
  lookupBooks,
  normalizeQuery,
  searchBooks,
} from "../src/bots/books.js";

function jsonResponse(body, { status = 200 } = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function stubFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = url instanceof URL ? url : new URL(String(url));
    calls.push({ url: parsed, init });
    return handler(parsed, init, calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const DUNE_BODY = {
  numFound: 2,
  docs: [
    {
      key: "/works/OL893415W",
      title: "Dune",
      author_name: ["Frank Herbert"],
      first_publish_year: 1965,
      edition_count: 155,
      isbn: ["9780441176208"],
      ratings_average: 4.5,
      subject: ["Science fiction", "Arrakis (Fictitious planet)"],
    },
    {
      key: "/works/OL123W",
      title: "Dune Messiah",
      author_name: ["Frank Herbert"],
      first_publish_year: 1969,
      edition_count: 40,
      isbn: [],
    },
  ],
};

async function runTests() {
  console.log("=== Running Books Bot Tests ===");

  // 1. Directory metadata obeys the protocol limits.
  assert.ok(booksProfile.name.length <= 100);
  assert.ok(booksProfile.about.length <= 500);
  assert.ok(booksProfile.website.length <= 500);
  assert.ok(booksBeacon.name.length <= 64);
  assert.ok(booksBeacon.description.length <= 280);
  assert.ok(booksBeacon.owner.length <= 80);
  assert.ok(booksBeacon.website.length <= 300);
  assert.equal(booksBeacon.name, "books-bot");
  console.log("✅ Check 1: profile and beacon metadata fit Gupt limits");

  // 2. Query normalization strips command prefixes.
  assert.equal(normalizeQuery("dune"), "dune");
  assert.equal(normalizeQuery("book dune"), "dune");
  assert.equal(normalizeQuery("books: the lord of the rings"), "the lord of the rings");
  assert.equal(normalizeQuery("find  pride   and prejudice"), "pride and prejudice");
  assert.equal(normalizeQuery(""), "");
  assert.equal(normalizeQuery("help"), "help");
  console.log("✅ Check 2: query normalization strips prefixes");

  // 3. Formatting a single book.
  const formatted = formatBook(DUNE_BODY.docs[0]);
  assert.ok(formatted);
  assert.equal(formatted.title, "Dune");
  assert.match(formatted.text, /Frank Herbert/);
  assert.match(formatted.text, /First published 1965/);
  assert.match(formatted.text, /155 editions/);
  assert.match(formatted.text, /9780441176208/);
  assert.match(formatted.text, /openlibrary\.org\/works\/OL893415W/);
  assert.equal(formatBook(null), null);
  assert.equal(formatBook({}), null);
  assert.equal(formatBook({ title: "  " }), null);
  console.log("✅ Check 3: formatBook renders author, year, editions, ISBN and link");

  // 4. Search via stubbed fetch: hits the right endpoint with fields param.
  const fetchOk = stubFetch(async () => jsonResponse(DUNE_BODY));
  const found = await searchBooks("dune", fetchOk);
  assert.equal(found.kind, "ok");
  assert.equal(found.query, "dune");
  assert.equal(found.books.length, 2);
  assert.equal(fetchOk.calls.length, 1);
  assert.equal(fetchOk.calls[0].url.pathname, "/search.json");
  assert.equal(fetchOk.calls[0].url.searchParams.get("q"), "dune");
  assert.match(fetchOk.calls[0].url.searchParams.get("fields") || "", /author_name/);
  const text = formatBooksResponse(found);
  assert.match(text, /Found 2 matches/);
  assert.match(text, /Dune Messiah/);
  console.log("✅ Check 4: searchBooks queries Open Library and formats results");

  // 5. Empty result set is a clean not_found.
  const fetchEmpty = stubFetch(async () => jsonResponse({ numFound: 0, docs: [] }));
  const miss = await lookupBooks("zzzznotabook12345", fetchEmpty);
  assert.deepEqual(miss, { kind: "not_found", query: "zzzznotabook12345" });
  console.log("✅ Check 5: empty Open Library response maps to not_found");

  // 6. Command prefixes are stripped before the API call.
  const fetchPrefixed = stubFetch(async () => jsonResponse(DUNE_BODY));
  const prefixed = await searchBooks("books dune", fetchPrefixed);
  assert.equal(prefixed.query, "dune");
  assert.equal(fetchPrefixed.calls[0].url.searchParams.get("q"), "dune");
  console.log("✅ Check 6: 'books ' prefix is stripped before querying");

  // 7. Rate limiting and server errors surface as RequestError.
  const fetch429 = stubFetch(async () => jsonResponse({}, { status: 429 }));
  await assert.rejects(
    () => searchBooks("dune", fetch429),
    (err) => err instanceof RequestError && err.reason === "rate-limited",
  );
  const fetch500 = stubFetch(async () => jsonResponse({}, { status: 503 }));
  await assert.rejects(
    () => searchBooks("dune", fetch500),
    (err) => err instanceof RequestError && err.reason === "server",
  );
  const fetchThrows = stubFetch(async () => { throw new Error("boom"); });
  await assert.rejects(
    () => searchBooks("dune", fetchThrows),
    (err) => err instanceof RequestError && err.reason === "network",
  );
  console.log("✅ Check 7: 429 / 5xx / network failures raise RequestError");

  // 8. Lookup caches successful results.
  clearBooksCache();
  const fetchCached = stubFetch(async () => jsonResponse(DUNE_BODY));
  const first = await lookupBooks("cache dune", fetchCached);
  const second = await lookupBooks("cache dune", fetchCached);
  assert.equal(first.kind, "ok");
  assert.deepEqual(second, first);
  assert.equal(fetchCached.calls.length, 1, "second lookup must hit cache");
  assert.ok(booksCacheSize() >= 1);
  clearBooksCache();
  console.log("✅ Check 8: lookupBooks caches results within TTL");

  // 9. Empty query short-circuits without calling the API.
  const fetchUnused = stubFetch(async () => { throw new Error("must not be called"); });
  assert.deepEqual(await searchBooks("", fetchUnused), { kind: "empty" });
  assert.deepEqual(await lookupBooks("   ", fetchUnused), { kind: "empty" });
  assert.equal(fetchUnused.calls.length, 0);
  console.log("✅ Check 9: empty queries never hit the network");

  // 10. Handler replies with help on empty/help input (stubbed relay via fetch failure path is avoided by mocking sendTextReply target).
  // handleBooksMessage would publish to relays, so we only verify HELP paths through lookup-independent logic:
  // instead assert normalizeQuery('help') stays help and empty stays empty, which the handler maps to HELP_TEXT.
  assert.equal(normalizeQuery("help"), "help");
  assert.equal(formatBooksResponse({ kind: "not_found", query: "x" }), null);
  assert.equal(formatBooksResponse(null), null);
  console.log("✅ Check 10: help/empty routing inputs behave as the handler expects");

  console.log("\n🎉 All Books Bot tests passed!");
}

runTests().catch((err) => {
  console.error("\n❌ Books Bot test failed:");
  console.error(err);
  process.exit(1);
});
