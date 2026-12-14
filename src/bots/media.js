import { spawn } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { downloadMedia, sendMediaReply, sendTextReply } from "../relay.js";
import { guessMime } from "../crypto.js";
import { globalMediaQueue } from "../queue.js";

export const mediaProfile = {
  name: "Media Converter Bot",
  about: "Attach a video, audio or image file (up to 100MB) with a caption like 'gif' to convert it. Formats: gif, mp4, webm, mp3, wav, webp, png, jpg, thumb, compress.",
  website: "https://github.com/t3nklabs/gupt-bots",
};

export const mediaBeacon = {
  name: "media-converter-bot",
  description: "Convert attached media ≤100MB with ffmpeg over encrypted DM. Caption 'gif', 'mp4', 'webm', 'mp3', 'wav', 'webp', 'png', 'jpg', 'thumb' or 'compress'; add start=/dur=/fps=/width= hints.",
  owner: "Antigravity",
  website: "https://github.com/t3nklabs/gupt-bots",
};

const MAX_INPUT_BYTES = clampInt(process.env.MEDIA_MAX_INPUT_MB, 100, 1, 500) * 1024 * 1024;
// Relay ceiling is 8 blobs × max_single_bytes (~20.5MiB on rabta.space ≈ 164MB),
// but keep conversions snappy and storage graphs friendly.
const MAX_OUTPUT_BYTES = clampInt(process.env.MEDIA_MAX_OUTPUT_MB, 150, 1, 500) * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = clampInt(process.env.MEDIA_FFMPEG_TIMEOUT_MS, 10 * 60 * 1000, 30_000, 30 * 60 * 1000);
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const PROBE_TIMEOUT_MS = 30000;

const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v", "3gp", "wmv", "flv", "ts", "mpg", "mpeg"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "oga", "opus", "m4a", "aac", "flac", "aiff", "aif", "wma"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "tif", "tiff", "svg"]);

const HELP_TEXT =
  "🎬 *Media Converter Bot*\n\n" +
  "Attach a video, audio or image file (max 100MB) and write the format you want as the caption.\n\n" +
  "Formats:\n" +
  "- `gif` — video → GIF\n" +
  "- `mp4` / `webm` — video re-encode\n" +
  "- `mp3` / `wav` — extract audio / audio convert\n" +
  "- `webp` / `png` / `jpg` — image convert\n" +
  "- `thumb` — video thumbnail (jpg)\n" +
  "- `compress` — shrink video (CRF 28), audio (128k) or image\n\n" +
  "Hints (any order): `start=10s dur=5s fps=15 width=480`\n\n" +
  "Examples: attach a clip with caption `gif`, or `gif start=10s dur=5s width=480`.\n" +
  "No caption → gif for video, mp3 for audio.";

function clampInt(value, fallback, min, max) {
  const num = parseInt(value ?? "", 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function extOf(nameOrMime) {
  const s = String(nameOrMime || "").toLowerCase();
  const slash = s.lastIndexOf("/");
  if (slash >= 0 && !s.includes(".")) {
    const mime = s.slice(slash + 1);
    const map = { mpeg: "mp3", "x-matroska": "mkv", quicktime: "mov", "x-ms-wmv": "wmv", jpeg: "jpg" };
    return map[mime] || mime;
  }
  const dot = s.lastIndexOf(".");
  return dot >= 0 ? s.slice(dot + 1).replace(/[^a-z0-9]/g, "") : "";
}

export function classifyMedia({ name = "", mime = "" } = {}) {
  const ext = extOf(name) || extOf(mime);
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("video/") || VIDEO_EXTS.has(ext)) return "video";
  if (m.startsWith("audio/") || AUDIO_EXTS.has(ext)) return "audio";
  if (m.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
  return "unknown";
}

const TARGET_ALIASES = {
  gif: "gif",
  mp4: "mp4",
  webm: "webm",
  mp3: "mp3",
  wav: "wav",
  webp: "webp",
  png: "png",
  jpg: "jpg",
  jpeg: "jpg",
  thumb: "thumb",
  thumbnail: "thumb",
  compress: "compress",
  shrink: "compress",
};

/**
 * Parse the attachment caption: first format word wins, plus start=/dur=/
 * fps=/width= hints. Returns { target|null, startSec, durSec, fps, width }.
 */
export function parseCaption(caption) {
  const text = String(caption || "").toLowerCase();
  let target = null;
  for (const word of text.match(/[a-z0-9]+/g) || []) {
    if (TARGET_ALIASES[word]) {
      target = TARGET_ALIASES[word];
      break;
    }
  }

  const seconds = (re) => {
    const m = text.match(re);
    if (!m) return null;
    const v = parseFloat(m[1]);
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const startSec = seconds(/start=([0-9]+(?:\.[0-9]+)?)s?/);
  const durSec = seconds(/dur(?:ation)?=([0-9]+(?:\.[0-9]+)?)s?/);
  const fpsMatch = text.match(/fps=([0-9]+(?:\.[0-9]+)?)/);
  const fps = fpsMatch ? clampInt(fpsMatch[1], 15, 1, 60) : null;
  const widthMatch = text.match(/width=([0-9]+)/);
  const width = widthMatch ? clampInt(widthMatch[1], 480, 16, 3840) : null;
  return { target, startSec, durSec, fps, width };
}

/** Default target when the caption names none. */
export function defaultTarget(kind) {
  if (kind === "video") return "gif";
  if (kind === "audio") return "mp3";
  if (kind === "image") return "webp";
  return null;
}

export class MediaError extends Error {
  constructor(userMessage) {
    super(userMessage);
    this.name = "MediaError";
    this.userMessage = userMessage;
  }
}

function buildFfmpegArgs({ inputPath, outputPath, target, kind, hints }) {
  const { startSec, durSec, fps, width } = hints;
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  if (startSec != null) args.push("-ss", String(startSec));
  args.push("-i", inputPath);
  if (durSec != null) args.push("-t", String(durSec));

  const scale = width ? `scale=${width}:-2` : null;

  switch (target) {
    case "gif": {
      const f = fps ?? 15;
      const w = width ?? 480;
      // High-quality GIF via palettegen/paletteuse (two-pass, single graph).
      args.push(
        "-vf", `fps=${f},scale=${w}:-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
        "-loop", "0",
      );
      break;
    }
    case "mp4":
      args.push("-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-pix_fmt", "yuv420p", "-movflags", "+faststart");
      if (scale) args.push("-vf", scale);
      args.push("-c:a", "aac", "-b:a", "160k");
      break;
    case "webm":
      args.push("-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-pix_fmt", "yuv420p");
      if (scale) args.push("-vf", scale);
      args.push("-c:a", "libopus", "-b:a", "128k");
      break;
    case "mp3":
      args.push("-vn", "-c:a", "libmp3lame", "-b:a", "192k", "-id3v2_version", "3");
      break;
    case "wav":
      args.push("-vn", "-c:a", "pcm_s16le");
      break;
    case "webp":
      args.push("-c:v", "libwebp", "-quality", "82");
      if (scale) args.push("-vf", scale);
      break;
    case "png":
      if (scale) args.push("-vf", scale);
      break;
    case "jpg":
      args.push("-frames:v", "1", "-q:v", "3");
      if (scale) args.push("-vf", scale);
      break;
    case "thumb":
      args.push("-frames:v", "1", "-q:v", "3");
      break;
    case "compress":
      if (kind === "video") {
        args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-c:a", "aac", "-b:a", "128k");
        if (scale) args.push("-vf", scale);
        // Keep the original container when it is already mp4-family.
        break;
      }
      if (kind === "audio") {
        // Output is always .mp3 for compressed audio (see outputNameFor).
        args.push("-vn", "-c:a", "libmp3lame", "-b:a", "128k");
        break;
      }
      // image: re-encode webp at moderate quality
      args.push("-c:v", "libwebp", "-quality", "75");
      if (scale) args.push("-vf", scale);
      break;
    default:
      throw new MediaError(`Unsupported conversion target: ${target}`);
  }
  args.push(outputPath);
  return args;
}

function outputNameFor(inputName, target, kind) {
  const base = path.parse(String(inputName || "file")).name.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "file";
  if (target === "thumb") return `${base}-thumb.jpg`;
  if (target === "compress") {
    if (kind === "audio") return `${base}-compressed.mp3`;
    if (kind === "image") return `${base}-compressed.webp`;
    return `${base}-compressed.mp4`;
  }
  const extMap = { jpg: "jpg", jpeg: "jpg" };
  return `${base}.${extMap[target] || target}`;
}

function runProcess(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.length > 8192) stdout = stdout.slice(-8192);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (err && err.code === "ENOENT") {
        reject(new MediaError("ffmpeg is not installed on this bot. The operator needs to add it to the image."));
        return;
      }
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(-500) || "no output"}`));
    });
  });
}

async function probeKind(inputPath) {
  // Prefer the descriptor classification; fall back to ffprobe when unknown.
  try {
    const { stdout } = await runProcess("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_type",
      "-of", "csv=p=0", inputPath,
    ], PROBE_TIMEOUT_MS);
    const types = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    return types.length ? types : null;
  } catch {
    return null;
  }
}

/** Convert one file with ffmpeg. Returns { outputPath, outputName, mime }. */
export async function convertMedia({ inputPath, inputName, kind, target, hints = {} }) {
  const outputName = outputNameFor(inputName, target, kind);
  const outDir = path.dirname(inputPath);
  const outputPath = path.join(outDir, outputName);
  const args = buildFfmpegArgs({ inputPath, outputPath, target, kind, hints });

  await runProcess(FFMPEG_BIN, args, FFMPEG_TIMEOUT_MS);

  let info;
  try {
    info = await stat(outputPath);
  } catch {
    throw new MediaError("Conversion produced no output. The input may be corrupt or in an unsupported format.");
  }
  if (!info.size) throw new MediaError("Conversion produced an empty file.");

  const mimeByExt = {
    gif: "image/gif", mp4: "video/mp4", webm: "video/webm",
    mp3: "audio/mpeg", wav: "audio/wav", webp: "image/webp",
    png: "image/png", jpg: "image/jpeg",
  };
  const mime = mimeByExt[path.extname(outputName).slice(1).toLowerCase()] || guessMime(outputName);
  return { outputPath, outputName, mime, size: info.size };
}

export async function handleMediaMessage({ text, media, sender, relays, botKey, ttlSeconds }) {
  const caption = typeof text === "string" ? text : "";

  if (!media || !Array.isArray(media.parts) || !media.parts.length) {
    await sendTextReply(relays, botKey, sender, HELP_TEXT, { source: "media-bot", ttlSeconds });
    return;
  }

  const hints = parseCaption(caption);
  const kind = classifyMedia({ name: media.name, mime: media.mime });
  const target = hints.target || defaultTarget(kind);

  if (!target) {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `❌ I couldn't tell what kind of file that is. Send a video, audio or image attachment (max 100MB) with a caption like \`gif\`.\n\n${HELP_TEXT}`,
      { source: "media-bot", ttlSeconds },
    );
    return;
  }

  const declared = Number(media.size);
  if (Number.isFinite(declared) && declared > MAX_INPUT_BYTES) {
    await sendTextReply(
      relays,
      botKey,
      sender,
      `❌ That file is ${(declared / 1048576).toFixed(1)}MB — over the 100MB limit. Please send a smaller file.`,
      { source: "media-bot", ttlSeconds },
    );
    return;
  }

  // Heavy work (download + transcode + upload) goes through the shared queue:
  // one conversion at a time, one per user, so a 100MB clip cannot starve the poller.
  const job = await globalMediaQueue.enqueue({
    sender,
    label: `media-${target}`,
    onPosition: async (pos) => {
      await sendTextReply(
        relays, botKey, sender,
        `⏳ Converting in queue — position #${pos}. I'll reply here when it's ready.`,
        { source: "media-bot", ttlSeconds },
      ).catch(() => {});
    },
    onStart: async () => {
      await sendTextReply(
        relays, botKey, sender,
        `🎬 Got it — converting to ${target.toUpperCase()}… (this can take a minute on larger files)`,
        { source: "media-bot", ttlSeconds },
      ).catch(() => {});
    },
    run: async () => {
      const tmpDir = path.join(os.tmpdir(), `gupt_media_${randomUUID()}`);
      try {
        await mkdir(tmpDir, { recursive: true });
        const inputName = String(media.name || "input").replace(/[/\\]/g, "-").slice(0, 100) || "input";
        const inputPath = path.join(tmpDir, inputName);

        const bytes = await downloadMedia(relays, media, { maxBytes: MAX_INPUT_BYTES });
        await writeFile(inputPath, bytes);

        let effectiveKind = kind;
        if (effectiveKind === "unknown") {
          const probed = await probeKind(inputPath);
          if (probed) {
            if (probed.includes("video")) effectiveKind = "video";
            else if (probed.includes("audio")) effectiveKind = "audio";
            else if (probed.includes("image")) effectiveKind = "image";
          }
          if (effectiveKind === "unknown") {
            throw new MediaError("I couldn't recognize that file as video, audio or image. Try a common format (mp4, mov, mp3, wav, png, jpg, webm…).");
          }
        }

        const { outputPath, outputName, mime, size } = await convertMedia({
          inputPath,
          inputName,
          kind: effectiveKind,
          target: hints.target || defaultTarget(effectiveKind),
          hints,
        });

        if (size > MAX_OUTPUT_BYTES) {
          throw new MediaError(
            `The converted file is ${(size / 1048576).toFixed(1)}MB — too large to send back over the relay (limit ~${Math.round(MAX_OUTPUT_BYTES / 1048576)}MB). Try caption \`compress\` or add \`width=480\`.`,
          );
        }

        const inMB = (bytes.length / 1048576).toFixed(1);
        const outMB = (size / 1048576).toFixed(1);
        const captionOut =
          `✅ Converted ${inputName} → ${outputName}\n` +
          `${inMB}MB → ${outMB}MB · ${mime}`;

        const result = await sendMediaReply(relays, botKey, sender, outputPath, captionOut, {
          source: "media-bot",
          mime,
          ttlSeconds,
        });
        if (!result.ok) throw new MediaError(`Couldn't send the converted file back: ${result.error || "publish failed"}`);
      } catch (err) {
        if (err instanceof MediaError) {
          await sendTextReply(relays, botKey, sender, `❌ ${err.userMessage}`, { source: "media-bot", ttlSeconds });
          return;
        }
        const msg = String(err?.message || err);
        // Relay budget errors and oversize errors read fine as-is.
        const friendly = /too large|exceeds/i.test(msg)
          ? msg
          : "Conversion failed. The file may be corrupt or in an unsupported format — try again with a common format (mp4/mov/webm for video, mp3/wav for audio, png/jpg for images).";
        console.error(`[media] conversion failed for ${sender.slice(0, 12)}:`, msg);
        await sendTextReply(relays, botKey, sender, `❌ ${friendly}`, { source: "media-bot", ttlSeconds });
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  });

  if (!job.ok) {
    await sendTextReply(relays, botKey, sender, `❌ ${job.message}`, { source: "media-bot", ttlSeconds });
  }
}
