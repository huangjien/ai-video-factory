#!/usr/bin/env node
// Generate one sound effect via Cloudflare Workers AI
// (elevenlabs/eleven-text-to-sound-v3) and stage it as a WAV, ready for
// `video make --sfx-dir <dir>`. $0.002 per audio second.
//
// Usage:
//   node scripts/cf-sfx.mjs "text prompt" out.wav [--seconds 3] [--loop]
//   node scripts/cf-sfx.mjs "prompt" <dir>/tag.wav   # straight into a library
//
// Requires CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN in the environment
// (ai.env). Output: 44.1 kHz 16-bit PCM WAV (the API returns MP3; ffmpeg
// re-encodes, the same as the make pipeline).
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";

const execFileAsync = promisify(execFile);

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    seconds: { type: "string", default: "3" },
    loop: { type: "boolean", default: false },
  },
});

const [prompt, outPath] = positionals;
if (!prompt || !outPath) {
  console.error(
    'usage: node scripts/cf-sfx.mjs "text prompt" out.wav [--seconds N] [--loop]',
  );
  process.exit(2);
}
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !token) {
  console.error(
    "CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN missing (ai.env)",
  );
  process.exit(2);
}
const duration = Math.min(30, Math.max(0.5, Number(values.seconds) || 3));

const response = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "elevenlabs/eleven-text-to-sound-v3",
      input: {
        text: prompt,
        duration_seconds: duration,
        ...(values.loop ? { loop: true } : {}),
      },
    }),
    signal: AbortSignal.timeout(300_000),
  },
);
if (!response.ok) {
  console.error(
    `ai/run HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
  );
  process.exit(1);
}
// REVIEW — claims about Cloudflare Workers AI's response shape, unverified today: "Workers AI nests the output: { result: { state, result: { audio } } }" (payload read as .result.result.audio with a .result.audio fallback).
const payload = (await response.json())?.result;
const body = payload?.result?.audio ?? payload?.audio;
if (!body || !body.startsWith("https://")) {
  console.error("no HTTPS audio URL in response");
  process.exit(1);
}
const audio = await fetch(body, { signal: AbortSignal.timeout(60_000) });
if (!audio.ok) {
  console.error(`audio download HTTP ${audio.status}`);
  process.exit(1);
}
const mp3 = Buffer.from(await audio.arrayBuffer());
if (!mp3.length) {
  console.error("empty audio");
  process.exit(1);
}

const dir = await mkdtemp(path.join(tmpdir(), "cf-sfx-"));
try {
  const src = path.join(dir, "in.mp3");
  await writeFile(src, mp3);
  await execFileAsync("ffmpeg", [
    "-y",
    "-i",
    src,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "44100",
    outPath,
  ]);
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
const { stdout } = await execFileAsync("ffprobe", [
  "-v",
  "error",
  "-show_entries",
  "format=duration",
  "-of",
  "csv=p=0",
  outPath,
]);
console.log(
  `✓ ${outPath} (${Number(stdout.trim()).toFixed(1)}s) — $0.002/s → $${(duration * 0.002).toFixed(3)}`,
);
