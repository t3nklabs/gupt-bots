# AGENTS.md — Gupt bots: `src/index.js` polls relays, dispatches `src/bots/*.js`.
## RULE Step 0 (mandatory): diff upstream before any wire-format change.
**Only upstream:** https://github.com/besoeasy/gupt (`main`) — no gists, forks, mirrors, other repos.
**No backward compatibility:** match upstream exactly; migrate outright, no shims or dual formats.
Verified: `besoeasy/gupt@baf8deb` (2026-12-13). Update sha/date whenever re-verifying.
Consult: `src/lib/rabta/index.js`, `upload.js`, `mediaDecrypt.js`, `messageFormat.js`, `bots.js`, `crypto.js`, config, upstream tests.
Procedure: fetch upstream, MATCH/DIFF table, fix code+AGENTS.md together, run `npm test`. Commit+push `main` via `gh` after each edit.
Client code wins over upstream prose. Sign only normalized envelopes (`ownerHex()`).
Identity: Ed25519 `ed25519:<64-hex>`; key `sha256(X25519-ECDH)`; AES-256-GCM, 12-byte nonce.
Profile `gupt/profiles` kind0: name≤100 about≤500 website≤500 status≤150, 90-day expiry.
Beacon `gupt/bot/beacon`: v1, name≤64, description≤280, owner≤80, website≤300 http(s)-only.
Beacon expires_at=created+30h, but /bots lists created<1h old: re-beat every 50min.
DM `gupt/chat/dm`: labels `["gupt-dm",recipient]`, data{v,nonce,ciphertext}, template:true payloads.
Mirror sender TTL (floor60s, default30d). Poll drains cursor pages (50×10); relay limit≤100/page.
Blobs RABTA1: `"RABTA1"‖0x01‖salt16‖ct+tag`, HKDF `rabta/blob/v1`; ≤2MiB=1 part, >2MiB=8.
Check sealed size vs `upload.max_single_bytes` before uploading; `.slice()` never `.subarray()`.
Announce per-relay (bot+relay attribution); verifyBots drains pages, retries; listedBots verifies signatures.
Bots: crypto, torrent, bitcoinbuddy, weather, converter, wikipedia, books, media. Keyless upstreams only; no secrets.
Torrent: seeders≥2, ≤100 sorted. Weather: whole-string place, country hint. Converter: units first. Media: caption format, ≤100MB, queue-serialized.
Add bot: `src/bots/mybot.js` + `BOTS` entry + banner block; test via `test-client.mjs`. Image base: `node:lts-alpine` always.
