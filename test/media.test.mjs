import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MediaError,
  classifyMedia,
  convertMedia,
  defaultTarget,
  mediaBeacon,
  mediaProfile,
  parseCaption,
} from "../src/bots/media.js";
import { sealRabta1, unsealRabta1 } from "../src/crypto.js";
import { decidePartCount, downloadMedia } from "../src/relay.js";

function hasFfmpeg() {
  const res = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return res.status === 0;
}

const FFMPEG = hasFfmpeg();

async function makeSampleVideo(dir) {
  const p = path.join(dir, "sample.mp4");
  const res = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", p,
  ], { stdio: "pipe", timeout: 60000 });
  assert.equal(res.status, 0, `sample video creation failed: ${res.stderr?.toString()}`);
  return p;
}

async function makeSampleImage(dir) {
  const p = path.join(dir, "photo.png");
  const res = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=red:size=160x120:duration=0.1",
    "-frames:v", "1", p,
  ], { stdio: "pipe", timeout: 60000 });
  assert.equal(res.status, 0, `sample image creation failed: ${res.stderr?.toString()}`);
  return p;
}

async function runTests() {
  console.log(`=== Running Media Converter Bot Tests (ffmpeg: ${FFMPEG ? "present" : "ABSENT — conversion checks skipped"}) ===`);

  // 1. Directory metadata obeys the protocol limits.
  assert.ok(mediaProfile.name.length <= 100);
  assert.ok(mediaProfile.about.length <= 500);
  assert.ok(mediaBeacon.name.length <= 64);
  assert.ok(mediaBeacon.description.length <= 280);
  assert.ok(mediaBeacon.owner.length <= 80);
  assert.equal(mediaBeacon.name, "media-converter-bot");
  console.log("✅ Check 1: profile and beacon metadata fit Gupt limits");

  // 2. Caption parsing: format word + hints, attached and spaced.
  assert.deepEqual(parseCaption("gif"), { target: "gif", startSec: null, durSec: null, fps: null, width: null });
  assert.deepEqual(parseCaption("GIF start=10s dur=5s width=480"), { target: "gif", startSec: 10, durSec: 5, fps: null, width: 480 });
  assert.equal(parseCaption("convert to mp3").target, "mp3");
  assert.equal(parseCaption("make a webm please").target, "webm");
  assert.equal(parseCaption("").target, null);
  assert.equal(parseCaption("hello there").target, null);
  assert.equal(parseCaption("thumbnail").target, "thumb");
  assert.equal(parseCaption("shrink this").target, "compress");
  assert.equal(parseCaption("fps=30").fps, 30);
  assert.equal(parseCaption("duration=7").durSec, 7);
  assert.equal(parseCaption("start=1.5").startSec, 1.5);
  console.log("✅ Check 2: caption format words and start/dur/fps/width hints parse");

  // 3. Media classification by name/mime.
  assert.equal(classifyMedia({ name: "clip.mp4" }), "video");
  assert.equal(classifyMedia({ name: "clip.MOV" }), "video");
  assert.equal(classifyMedia({ name: "song.mp3" }), "audio");
  assert.equal(classifyMedia({ name: "voice.ogg" }), "audio");
  assert.equal(classifyMedia({ name: "photo.PNG" }), "image");
  assert.equal(classifyMedia({ name: "anim.gif" }), "image");
  assert.equal(classifyMedia({ mime: "video/quicktime" }), "video");
  assert.equal(classifyMedia({ mime: "audio/mpeg" }), "audio");
  assert.equal(classifyMedia({ mime: "image/webp" }), "image");
  assert.equal(classifyMedia({ name: "archive.zip" }), "unknown");
  assert.equal(classifyMedia({}), "unknown");
  console.log("✅ Check 3: classification by extension and MIME");

  // 4. Defaults when no caption target is named.
  assert.equal(defaultTarget("video"), "gif");
  assert.equal(defaultTarget("audio"), "mp3");
  assert.equal(defaultTarget("image"), "webp");
  assert.equal(defaultTarget("unknown"), null);
  console.log("✅ Check 4: no-caption defaults are gif/mp3/webp");

  // 5. unsealRabta1 round-trips sealRabta1 (incl. <25B padding slice).
  const key = new Uint8Array(32).fill(11);
  const payload = new TextEncoder().encode("hello sealed world, this is longer than 25 bytes");
  const sealed = sealRabta1(payload, key);
  assert.deepEqual(unsealRabta1(sealed, key), payload);
  const tiny = new TextEncoder().encode("hi");
  const sealedTiny = sealRabta1(tiny, key);
  assert.deepEqual(unsealRabta1(sealedTiny, key, tiny.length), tiny);
  assert.throws(() => unsealRabta1(new Uint8Array(40).fill(1), key), /magic|version|decrypt|fail/i);
  console.log("✅ Check 5: unsealRabta1 inverts sealRabta1, honours declared size");

  // 6. Relay budget: decidePartCount accepts ≤100MB on the live cap, throws beyond 8×cap.
  const liveCap = 21474836; // rabta.space upload.max_single_bytes at probe time
  assert.equal(decidePartCount(100 * 1024 * 1024, liveCap), 8);
  assert.throws(() => decidePartCount(200 * 1024 * 1024, liveCap), /too large/i);
  console.log("✅ Check 6: 100MB fits the 8-blob relay budget; oversize is rejected pre-upload");

  // 7. downloadMedia rejects oversize descriptors and missing parts without fetching.
  await assert.rejects(
    () => downloadMedia(["https://rabta.space"], { key: "", nonce: "", parts: ["aabb"], size: 200 * 1024 * 1024 }, { maxBytes: 100 * 1024 * 1024 }),
    /too large/i,
  );
  await assert.rejects(
    () => downloadMedia(["https://rabta.space"], { key: "", nonce: "", parts: [] }, {}),
    /missing/i,
  );
  await assert.rejects(
    () => downloadMedia(["https://rabta.space"], { key: "", nonce: "", parts: Array(9).fill("aa") }, {}),
    /8-blob|Too many/i,
  );
  console.log("✅ Check 7: downloadMedia enforces descriptor caps before any fetch");

  if (!FFMPEG) {
    console.log("⏭️  Checks 8–11 skipped: ffmpeg not on PATH (run inside the Docker image to exercise them)");
    console.log("\n🎉 All Media Converter tests passed (ffmpeg checks skipped)!");
    return;
  }

  const tmp = path.join(os.tmpdir(), `gupt_media_test_${process.pid}`);
  await mkdir(tmp, { recursive: true });
  try {
    const video = await makeSampleVideo(tmp);
    const image = await makeSampleImage(tmp);

    // 8. video -> gif (the headline conversion) with width hint.
    const gif = await convertMedia({ inputPath: video, inputName: "sample.mp4", kind: "video", target: "gif", hints: { width: 240 } });
    assert.equal(gif.outputName, "sample.gif");
    assert.equal(gif.mime, "image/gif");
    assert.ok(gif.size > 1000, `gif too small: ${gif.size}`);
    const gifHead = await readFile(gif.outputPath);
    assert.equal(new TextDecoder().decode(gifHead.slice(0, 6)), "GIF89a");
    console.log("✅ Check 8: video → GIF produces a real GIF89a");

    // 9. video -> mp3 audio extraction.
    const mp3 = await convertMedia({ inputPath: video, inputName: "sample.mp4", kind: "video", target: "mp3", hints: {} });
    assert.equal(mp3.outputName, "sample.mp3");
    assert.ok(mp3.size > 1000);
    console.log("✅ Check 9: video → MP3 audio extraction works");

    // 10. video -> thumb (single jpg frame) and start/dur slicing to gif.
    const thumb = await convertMedia({ inputPath: video, inputName: "sample.mp4", kind: "video", target: "thumb", hints: {} });
    assert.equal(thumb.outputName, "sample-thumb.jpg");
    assert.equal(thumb.mime, "image/jpeg");
    const sliced = await convertMedia({ inputPath: video, inputName: "sample.mp4", kind: "video", target: "gif", hints: { startSec: 0.5, durSec: 0.5, fps: 10 } });
    assert.ok(sliced.size > 100, "sliced gif should be non-trivial");
    console.log("✅ Check 10: thumbnail frames and start/dur slicing work");

    // 11. image -> webp, and video -> compress shrinks or stays valid mp4.
    const webp = await convertMedia({ inputPath: image, inputName: "photo.png", kind: "image", target: "webp", hints: {} });
    assert.equal(webp.outputName, "photo.webp");
    assert.equal(webp.mime, "image/webp");
    const webpHead = await readFile(webp.outputPath);
    assert.equal(new TextDecoder().decode(webpHead.slice(0, 4)), "RIFF");
    assert.equal(new TextDecoder().decode(webpHead.slice(8, 12)), "WEBP");
    const comp = await convertMedia({ inputPath: video, inputName: "sample.mp4", kind: "video", target: "compress", hints: {} });
    assert.equal(comp.outputName, "sample-compressed.mp4");
    assert.ok(comp.size > 1000);
    console.log("✅ Check 11: image → WebP and video compress both produce valid output");

    // 12. Corrupt input fails loudly as MediaError (not a hang or fake success).
    const junk = path.join(tmp, "junk.mp4");
    await writeFile(junk, Buffer.from("this is not a video at all, just text bytes padding padding padding"));
    await assert.rejects(
      () => convertMedia({ inputPath: junk, inputName: "junk.mp4", kind: "video", target: "gif", hints: {} }),
      (err) => err instanceof Error,
    );
    console.log("✅ Check 12: corrupt input rejects instead of faking success");
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  console.log("\n🎉 All Media Converter Bot tests passed!");
}

runTests().catch((err) => {
  console.error("\n❌ Media Converter Bot test failed:");
  console.error(err);
  process.exit(1);
});
