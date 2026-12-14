# AGENTS.md — Developer & Agent Guide to Building Bots on Gupt

Starter template and reference implementation for two-way, end-to-end encrypted autonomous bots on [Gupt](https://gupt.app) and the [Rabta Relay Protocol](https://gist.githubusercontent.com/besoeasy/098bbed1f63a57a16f208c15155fbf7c/raw/SKILL.md).

Reference bots (`src/bots/`): `crypto.js` (live price + 24h card), `torrent.js` (IMDb → magnets), `bitcoinbuddy.js` (opt-in BTC beams every 4h), `weather.js` (city → forecast card; best "query → API → reply" template), `converter.js` (Frankfurter reference rates + offline unit conversion), `wikipedia.js` (topic → Wikipedia summary). Keyless upstreams only — no secrets in this repo.

Relays see only ciphertext envelopes + routing labels (`["gupt-dm", "<recipient_pubkey>"]`). Identity: Ed25519 (`ed25519:<64-hex>`); encryption: X25519 ECDH → `sha256(ecdh)`; AES-256-GCM with 12-byte nonce.

---

## RULE — Step 0: verify against upstream Gupt before touching the wire format (mandatory)

**No wire-format change ships from memory.** Before modifying anything in `src/crypto.js`, `src/relay.js`, `src/announce.js`, the announce/beat logic in `src/index.js`, any bot's profile/beacon constants, DM/media payload shapes, TTLs, blob splitting, or message formatting — and before adding a bot — re-check the latest upstream spec and diff it against this repo in the same change.

Sources of truth (fetch fresh copies; never rely on this file or training data alone):

- Client repo `https://github.com/besoeasy/gupt` (`main`):
  - `src/lib/rabta/index.js` — `RABTA_MAGIC` (`"RABTA1"`), `RABTA_VERSION`, `RABTA_MIN_BLOB_SIZE`, `BLOB_SPLIT_THRESHOLD` (2MiB), `BLOB_MAX_PARTS` (8), HKDF strings, canonical JSON, `digestEvent()` normalization + hashing.
  - `src/lib/upload.js` — `decidePartCount()`, attachment part budget.
  - `src/lib/mediaDecrypt.js` — part verify/decrypt/reassembly expectations.
  - `src/lib/messageFormat.js` — markdown grammar, `template` flag, `BUTTON_RE`/`LINK_RE` (only `http:`/`https:`/`mailto:` render — `magnet:` goes in a code block), `{{button ...}}`, `MAX_FORMAT_LENGTH` (8000 chars).
  - `src/lib/bots.js` — `/bots` tab: signature verify, `cleanBotText`/`normalizeBotWebsite` clamping, `users` parsing, newest-per-key dedupe, `BOT_ACTIVE_WINDOW_MS` listing window, cursor page draining.
  - `src/lib/crypto.js`, `src/config/servers.js` — DM envelope construction, writer stamp, default relays.
  - Upstream tests (`test/bots.test.js`, `test/messageFormat.test.js`, `test/rabta-*.test.js`) are the executable spec when prose is ambiguous.
- Gist docs (same repo owner): `SKILL.md` (wire format + attachments), `bots.md` + `gupt-bot-beacon.mjs` (beacon reference publisher), `programmatic-chat.md` (profile/DM/poll reference code), `message-format.md` (rendering grammar).

```bash
# Record what you diffed against, then diff it
curl -sSL https://api.github.com/repos/besoeasy/gupt/commits/main | grep -E '"sha"|"date"|"message"' | head -3
curl -sSL https://raw.githubusercontent.com/besoeasy/gupt/main/src/lib/rabta/index.js | grep -E "RABTA_|BLOB_"
curl -sSL https://raw.githubusercontent.com/besoeasy/gupt/main/src/lib/bots.js | grep -E "BOT_"
```

Procedure: (1) fetch the files above at current `main`; (2) build a diff table — constants, envelope fields, `digestEvent()` normalization, limits, TTLs — upstream vs local, marking each MATCH/DIFF; (3) fix code **and** the cheat sheet below in the same commit; (4) run `npm test` (plus `test/test-client.mjs` if a relay is reachable); (5) update the verified snapshot line just below.

Verified against upstream `besoeasy/gupt@baf8deb0e3c727222595d9575b179b6012c385bc` (2026-12-13). Update this sha/date every time you re-verify.

**When upstream docs and code disagree, the client code wins** for what renders/verifies — the docs describe intent, `src/lib/bots.js`/`messageFormat.js`/`rabta/index.js` decide acceptance. Keep the three beacon numbers separate: relay retention (`expires_at` = created + 30h, `BOT_BEACON_TTL_SECONDS`), listing window (only `created_at` within the last hour shows in `/bots`), and beat interval (this long-lived poller re-beats every 50min to stay listed; the reference publisher's 24h beat is for cron-style bots and would unlist between beats under the current window).

**Sign only the normalized envelope.** Upstream `digestEvent()` trims+lowercases `blobs`/`collection`/`owner`, trims `labels`, and floors timestamps before hashing; verification recomputes it, so any un-normalized field (e.g. a mixed-case owner hex) fails signature checks. Local envelopes are built pre-normalized (`ownerHex()` in `src/relay.js`) — keep it that way for any new event type.

---

## Protocol cheat sheet

- **Profile** (`gupt/profiles`, kind 0): `{name≤100, about≤500, website≤500, status≤150}`, 90-day expiry. Clients cache 12h.
- **Beacon** (`gupt/bot/beacon`): `{v:1, name≤64 (required), description≤280, owner≤80, website≤300}` — fields are cleaned like upstream `cleanBotText` (control chars stripped, whitespace collapsed) and website is `http(s)`-only (bare host → `https`). Optional `users` is a self-reported integer 0–10,000,000; omit it unless you publish a real count. `expires_at` = created + 30h (`BOT_BEACON_TTL_SECONDS`, relay retention), **but** `/bots` only lists beacons created within the last hour (`BOT_ACTIVE_WINDOW_MS`), so republish every 50 min (`BEACON_INTERVAL_MS` must stay under 60 min) regardless of the 30h expiry.
- **DM** (`gupt/chat/dm`): labels `["gupt-dm", "<recipient_hex>"]`, `data: {v:1, nonce, ciphertext}`. Text payload `{type:"text", text, source, ts, template:true}`; media payload adds `media: {key, nonce, mime, name, size, parts[]}` (media payloads also carry `template:true` so captions render like their text fallback). `pollInbox()` drains cursor pages (50/page, up to `INBOX_MAX_PAGES`) — a single page under the sliding `since` window would silently drop bursts. Relay event queries clamp `limit` to ≤100/page; never send a larger total as one page.
- **Attachments (RABTA1):** `"RABTA1"‖0x01‖salt16‖ciphertext+tag16`, per-part key `hkdf(sha256, mediaKey, salt, "rabta/blob/v1", 44)` (key `km[0..32]`, nonce `km[32..44]`). ≤2MiB = 1 part, **above 2MiB = 8 equal parts** (mirrors upstream `decidePartCount`; the receiver is part-count-agnostic and trims padding to `media.size`); every sealed part must fit the relay's `upload.max_single_bytes` — check **before** uploading (failed parts orphan blobs). Parts upload in one `Promise.all`. Chunk with `.slice()`, never `.subarray()` — noble/ciphers throws `RangeError` on unaligned offsets.

## Announcing (`src/announce.js`)

`announceAll()` publishes profile+beacon one request per relay so failures attribute to `(bot, relay)`, not `Promise.allSettled`. `verifyBots()` reads beacons back (retries — relays are eventually consistent), draining cursor pages like upstream `collectBotBeacons` (`BOT_LIST_LIMIT` 100 × `BOT_MAX_PAGES` 10 via `collectBeacons()`) so a busy relay can't crowd our bots past page one; `listedBots()` mirrors upstream `parseBotBeacon` (exact collection, Ed25519 signature verify, `v==1`, non-empty name) plus the 1-hour rule, so local read-back can't claim a bot is listed when the directory would drop it. Invariants: a bot outside the `BOTS` array in `src/index.js` is never announced and never polled.

## Replies

- Mirror the sender's TTL: pass `ttlSeconds` from `pollInbox` into `sendTextReply`/`sendMediaReply` (floored to 60s, default 30d).
- Media replies carry the same content as text caption; a failed upload falls back to `sendTextReply`.

## Bot notes (non-obvious rules only — code + tests are the reference)

**Torrent:** Torrentio `stream/movie/<ttid>.json` has no `.torrent` file — `infoHash`+`fileIdx`+`sources` only; Cinemeta metadata is best-effort with id fallback. Drop unknown seeder counts (can't prove ≥ `TORRENT_MIN_SEEDERS`, default 2); dedupe by hash, sort by seeders, cap `TORRENT_RESULTS` (≤100). 1-hour TTL cache with in-flight dedupe. One DM per torrent plus a summary first, `TORRENT_MESSAGE_DELAY_MS` gap. Quality prefix filter (`4k`≡`2160p`); unmatched filter answers with the qualities that exist.

**Weather:** Open-Meteo, no key. `resolvePlace()`: whole string first (`new york` never splits) → trailing country hint (ISO/alias → `countryCode` filter, name → match `country`/`admin1`, strip trailing `and`/`&` first) → unmatched hint dropped, unless the message names several places (`&`, `/`, `and`) → answer the first found with a note. Rank: `PPL*` place beats region/island, then population. US → imperial, trailing `f`/`c` overrides (API reports `mp/h` — labels set by bot). `describeWeather()` maps WMO 0–99 to 8 icon families; card is plain shapes (no emoji font), moon at night. `num()`: `null` stays `null` (`Number(null)` is 0). `minutely_15` starts at 00:00 local — locate the current slot by timestamp, report the first change in `WEATHER_NOWCAST_STEPS` (default 8). All reads via `requestJson()` (one retry); errors carry a `reason`/mapped cause for the reply, and 4xx other than 429 means "no results". Forecast cache 5 min.

**Converter:** Frankfurter v2 `GET /rate/{base}/{quote}` (keyless, dated reference rates — never describe them as live market quotes). Units resolve before currencies because aliases such as `min`, `cup`, and `c` can overlap three-letter currency codes; `USD to CUP` still means Cuban Peso. Currency successes cache for 1h and concurrent misses coalesce; 4xx other than 429 is final, 5xx/network gets one retry. Unit conversions are offline. `KB/MB/GB/TB/PB` are decimal and `KiB/MiB/GiB/TiB` binary; unqualified cooking volumes are US customary, with explicit UK-gallon aliases. Temperatures below absolute zero are rejected.

**Bitcoin Buddy:** Subscriber discovery (`discoverSubscribers`) pages DM history at ≤100 events/page via cursor up to `BITCOIN_BUDDY_SUBSCRIBER_LIMIT` total — the relay clamps/rejects larger single-page limits, which would silently zero out broadcasts. Mutes persist in `BITCOIN_BUDDY_BLOCKLIST_PATH` (JSON under `data/` by default).

## Queue (`src/queue.js`)

Unused — all bots reply instantly. `JobQueue` (concurrency 1, per-user limit, position DMs) exists if a future bot needs it.

## Add a bot

1. `src/bots/mybot.js`: `*Profile`, `*Beacon`, `handleMybotMessage({text, sender, relays, botKey, ttlSeconds})`.
2. `src/index.js`: entry in `BOTS` (`{key, profile, beacon, handler, label}`) **plus** a block in `printBanner()` — the banner destructures positionally, so no block means a silent start.
3. `node test/test-client.mjs <botPubkeyHex> "help"` against `npm start`.
4. Image is Alpine + `curl` + CA certs, no compilers. Build/run: see `podman.txt`.
