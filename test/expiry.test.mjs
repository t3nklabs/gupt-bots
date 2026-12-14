import assert from "node:assert/strict";
import { generateKeypair } from "../src/crypto.js";
import {
  BOT_BEACON_TTL_SECONDS,
  BLOB_MAX_PARTS,
  BLOB_SPLIT_THRESHOLD,
  clampTtl,
  decidePartCount,
  pollInbox,
  publishBeacon,
  sendTextReply,
} from "../src/relay.js";

const MAX_TTL = 30 * 24 * 60 * 60;
const published = [];

// Capture outbound envelopes instead of hitting a relay
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes("/api/v1/events")) {
    published.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ id: "stub-id" }) };
  }
  return { ok: false, json: async () => ({ error: "unexpected fetch" }) };
};

async function replyTtl(ttlSeconds) {
  published.length = 0;
  const bot = generateKeypair();
  const user = generateKeypair();
  const result = await sendTextReply(
    ["https://relay.test"],
    bot,
    user.pubkeyHex,
    "hello",
    { source: "test-bot", ttlSeconds },
  );
  assert.equal(result.ok, true, "reply should publish");
  const event = published[0];
  return {
    event,
    ttl: event.expires_at - event.created_at,
    tag: Number(event.tags.find(([k]) => k === "expiration")?.[1]),
  };
}

async function runTests() {
  console.log("=== Running Reply Expiry (TTL mirroring) Tests ===");

  // 1. Mirroring the gap of the message being answered
  const mirrored = await replyTtl(600);
  assert.equal(mirrored.ttl, 600, "reply should keep the incoming 10 minute gap");
  assert.equal(mirrored.tag, mirrored.event.expires_at, "expiration tag must match expires_at");
  console.log("✅ Check 1: 10 minute incoming gap is mirrored by the reply");

  // 2. Long custom gap (1 day)
  const day = await replyTtl(24 * 60 * 60);
  assert.equal(day.ttl, 24 * 60 * 60);
  console.log("✅ Check 2: 1 day incoming gap is mirrored by the reply");

  // 3. Unknown gap falls back to the default 30 day lifetime
  const fallback = await replyTtl(undefined);
  assert.equal(fallback.ttl, MAX_TTL);
  console.log("✅ Check 3: Missing gap falls back to the 30 day default");

  // 4. Tiny gaps are floored so the reply is not dead on arrival
  const tiny = await replyTtl(5);
  assert.equal(tiny.ttl, 60);
  console.log("✅ Check 4: Gaps under a minute are floored to 60 seconds");

  // 5. Absurd gaps are capped at the 30 day maximum
  const huge = await replyTtl(400 * 24 * 60 * 60);
  assert.equal(huge.ttl, MAX_TTL);
  console.log("✅ Check 5: Gaps over 30 days are capped at 30 days");

  // 6. clampTtl edge cases
  assert.equal(clampTtl(null), MAX_TTL);
  assert.equal(clampTtl(-10), MAX_TTL);
  assert.equal(clampTtl("nonsense"), MAX_TTL);
  assert.equal(clampTtl("900"), 900);
  console.log("✅ Check 6: clampTtl handles invalid input safely");

  // 7. Beacon lifetime matches upstream BOT_BEACON_TTL_SECONDS (30h), while the
  // /bots listing window stays 1h by created_at (covered in announce tests)
  published.length = 0;
  const beaconBot = generateKeypair();
  const beaconResult = await publishBeacon(["https://relay.test"], beaconBot, {
    name: "test-bot",
    description: "beacon ttl check",
    owner: "tester",
    website: "example.com/docs",
  });
  assert.equal(beaconResult.ok, true, "beacon should publish");
  const beacon = published[0];
  assert.equal(beacon.expires_at - beacon.created_at, BOT_BEACON_TTL_SECONDS);
  assert.equal(BOT_BEACON_TTL_SECONDS, 30 * 60 * 60);
  assert.equal(beacon.data.website, "https://example.com/docs");
  console.log("✅ Check 7: beacon expires_at is created_at + 30h, website normalized to https");

  // 8. Blob part count mirrors upstream decidePartCount: <=2MiB one part, above it 8
  assert.equal(decidePartCount(BLOB_SPLIT_THRESHOLD, 20 * 1024 * 1024), 1);
  assert.equal(decidePartCount(BLOB_SPLIT_THRESHOLD + 1, 20 * 1024 * 1024), BLOB_MAX_PARTS);
  assert.equal(decidePartCount(3 * 1024 * 1024, 20 * 1024 * 1024), 8);
  assert.throws(() => decidePartCount(100 * 1024 * 1024, 1024 * 1024), /blob budget/);
  console.log("✅ Check 8: part counts mirror upstream (1 at/below threshold, 8 above)");

  // 9. Inbox poll drains cursor pages instead of trusting one limit-50 page
  published.length = 0;
  const dmSender = generateKeypair();
  const dmRecipient = generateKeypair();
  const sent = await sendTextReply(["https://relay.test"], dmSender, dmRecipient.pubkeyHex, "page me", {
    source: "test-bot",
  });
  assert.equal(sent.ok, true);
  const dmEvent = published[0];
  const inboxCursors = [];
  globalThis.fetch = async (url) => {
    const target = new URL(String(url));
    const cursor = target.searchParams.get("cursor");
    inboxCursors.push(cursor);
    if (!cursor) {
      return { ok: true, json: async () => ({ events: [dmEvent], next_cursor: "inbox-p2" }) };
    }
    return { ok: true, json: async () => ({ events: [], next_cursor: null }) };
  };
  const inbox = await pollInbox(["https://relay.test"], dmRecipient, Math.floor(Date.now() / 1000) - 60);
  assert.deepEqual(inboxCursors, [null, "inbox-p2"], "poll follows next_cursor");
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].payload.text, "page me");
  assert.equal(inbox[0].sender, dmSender.pubkeyHex);
  console.log("✅ Check 9: inbox poll drains cursor pages and decrypts the DM");

  console.log("\n🎉 ALL REPLY EXPIRY TESTS PASSED!");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
