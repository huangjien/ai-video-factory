import { sha256OfMessages } from "@video/prompts";
import type { Command } from "commander";
import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { resolveProjectDir, slugForProjectRoot } from "./project-path.js";
import { findRepoRoot } from "./repo-root.js";
import { recordProgress } from "./backlog-store.js";
import { syncStoreToCloudflareQuietly } from "./db-mirror-push.js";
import { isHeadless } from "./headless.js";
import { existsSync, readFileSync } from "node:fs";
import {
  modelLabel,
  DeepSeekProvider,
  GLMProvider,
  loadProviderConfig,
  MiniMaxProvider,
} from "@video/llm";
import {
  YOUTUBE_MANAGE_SCOPE,
  YOUTUBE_UPLOAD_SCOPE,
  buildAuthUrl,
  callYouTube,
  chaptersToVtt,
  deleteVideo,
  exchangeCodeForTokens,
  refreshAccessToken,
  YOUTUBE_ANALYTICS_SCOPE,
  setVideoPrivacy,
  parseClientSecret,
  uploadPreparedProject,
  YouTubeUploadError,
  type PrivacyStatus,
  type YouTubeCredentials,
  type YouTubeInput,
} from "@video/youtube";
import { parseArticleWithRecovery, type Scene } from "@video/draft";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import type { Provider } from "@video/llm";
import { safeGitHead, formatRunId } from "@video/workflow";
import { sha256Hex } from "@video/shared";
import {
  MARK_FAIL,
  MARK_OK,
  MARK_RUN,
  brandBannerLine,
  channelHeader,
} from "./ui.js";

/** The sha256 of a file's bytes — the identity of the file that was
 *  published (PR 09). Null when the file cannot be read. */
function fileSha256(filePath: string): string | null {
  try {
    return sha256Hex(readFileSync(filePath));
  } catch {
    return null;
  }
}

/** The upload receipt of a project — the record of what was published.
 *  Null when there is no receipt (or it cannot be read). */
interface UploadReceipt {
  videoId: string;
  watchUrl: string;
  /** The digest of the published file — absent in older receipts. */
  fileSha256?: string;
}

function readUploadReceipt(receiptPath: string): UploadReceipt | null {
  try {
    const raw = JSON.parse(readFileSync(receiptPath, "utf8")) as {
      videoId?: unknown;
      watchUrl?: unknown;
      fileSha256?: unknown;
    };
    if (typeof raw.videoId !== "string" || typeof raw.watchUrl !== "string") {
      return null;
    }
    return {
      videoId: raw.videoId,
      watchUrl: raw.watchUrl,
      ...(typeof raw.fileSha256 === "string"
        ? { fileSha256: raw.fileSha256 }
        : {}),
    };
  } catch {
    return null;
  }
}

/** The receipt of a film that is ALREADY published — the receipt's
 *  digest must be the digest of the file on disk. Null when the film was
 *  never published, or when the file changed since (a new cut is a new
 *  film and must be published again). */
export function publishedReceipt(
  projectRoot: string,
): UploadReceipt | null {
  const digest = fileSha256(
    path.join(projectRoot, "output", "final-mixed.mp4"),
  );
  if (digest === null) return null;
  const receipt = readUploadReceipt(
    path.join(projectRoot, "youtube", "upload.json"),
  );
  return receipt?.fileSha256 === digest ? receipt : null;
}

export interface YouTubeOptions {
  project: string;
  cwd?: string | undefined;
  model?: "minimax" | "glm" | undefined;
  /** v0.9.1: upload output/final-mixed.mp4 after packaging. */
  upload?: boolean;
  /** Upload privacy (default private — testing-mode OAuth apps lock
   *  uploads private anyway until the app is verified). */
  privacy?: PrivacyStatus;
  /** Path to client_secret.json for --upload / --auth. */
  clientSecretPath?: string | undefined;
  /** Image provider for the thumbnail that `--upload` generates. Default
   *  `minimax` — a real thumbnail needs a real image model. `mock` keeps the
   *  offline path (deterministic placeholder). */
  thumbnailProvider?: "mock" | "minimax" | undefined;
  /** Skip thumbnail generation entirely (upload without one). */
  noThumbnail?: boolean;
}

function providerInstance(name: string): Provider {
  if (name === "glm") return new GLMProvider();
  if (name === "deepseek") return new DeepSeekProvider();
  if (name === "minimax") return new MiniMaxProvider();
  throw new Error(`unsupported provider: ${name}`);
}

/** Where client_secret.json lives unless --client-secret says otherwise. */
export function defaultClientSecretPath(): string {
  return (
    process.env["YOUTUBE_CLIENT_SECRET_FILE"] ??
    path.join(
      process.env["HOME"] ?? "~",
      ".config",
      "secrets",
      "client_secret_youtube.json",
    )
  );
}

/** The refresh token `video youtube --auth` asked the operator to store:
 *  the `YOUTUBE_REFRESH_TOKEN=` line in ~/.config/secrets/ai.env, or
 *  undefined when the file or the line is absent. The store is the
 *  source of truth for a re-minted token — a launchd plist or a shell
 *  snapshot bakes the token that was current when it was written, so a
 *  token revoked and re-minted later is only visible here (the nightly
 *  plist baked a revoked token on 2026-11-23 and every auto-run's upload
 *  failed with invalid_grant until the plist was re-installed). */
export function storedYouTubeRefreshToken(
  file: string = path.join(
    process.env["HOME"] ?? "~",
    ".config",
    "secrets",
    "ai.env",
  ),
): string | undefined {
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("YOUTUBE_REFRESH_TOKEN="));
  return line === undefined
    ? undefined
    : line.slice("YOUTUBE_REFRESH_TOKEN=".length).trim();
}

/** Load OAuth credentials for upload. Every failure message says what to
 *  do next — the one-time `video youtube --auth` is the usual fix. The
 *  stored token wins over the environment for the reason on
 *  `storedYouTubeRefreshToken`. */
export async function resolveYouTubeCredentials(
  clientSecretPath?: string,
): Promise<YouTubeCredentials> {
  const file = clientSecretPath ?? defaultClientSecretPath();
  if (!existsSync(file)) {
    throw new YouTubeUploadError(
      `client secret not found: ${file}\n` +
        "  Create a Google Cloud project → enable YouTube Data API v3 → OAuth consent screen\n" +
        "  (add your account as Test user, scope youtube.upload) → Credentials → OAuth client\n" +
        "  ID (Desktop app) → download client_secret.json, then run `video youtube --auth`.",
    );
  }
  const { readFile } = await import("node:fs/promises");
  const { clientId, clientSecret } = parseClientSecret(
    await readFile(file, "utf8"),
  );
  const refreshToken =
    storedYouTubeRefreshToken() ?? process.env["YOUTUBE_REFRESH_TOKEN"];
  if (!refreshToken) {
    throw new YouTubeUploadError(
      "YOUTUBE_REFRESH_TOKEN not set in ~/.config/secrets/ai.env or the environment — run `video youtube --auth` once to mint it",
    );
  }
  return { clientId, clientSecret, refreshToken };
}

/** One-time OAuth consent (loopback redirect). Opens the browser, waits
 *  for the code, exchanges it, prints the env lines to store.
 *
 *  `openBrowser: false` (or `VIDEO_HEADLESS=1`) suppresses the browser
 *  launch — the consent URL is still printed, so the flow completes the
 *  same way, just without a window appearing. The test suite relies on
 *  this: driving the consent step used to spawn the OS opener for real,
 *  which put a Chrome window on the user's screen mid-run. */
export async function runYouTubeAuth(
  clientSecretPath?: string,
  scope: "upload" | "manage" = "upload",
  opts: { openBrowser?: boolean; waitMinutes?: number } = {},
): Promise<number> {
  const waitMinutes = opts.waitMinutes ?? 30;
  if (
    !Number.isSafeInteger(waitMinutes) ||
    waitMinutes < 1 ||
    !Number.isSafeInteger(Date.now() + waitMinutes * 60_000)
  ) {
    console.error(
      "OAuth wait time must be a positive whole number of minutes within the supported date range.",
    );
    return 1;
  }
  const file = clientSecretPath ?? defaultClientSecretPath();
  if (!existsSync(file)) {
    console.error(`${MARK_FAIL} client secret not found: ${file}`);
    console.error("  Get one (one-time, ~15 min):");
    console.error("  1. console.cloud.google.com → create project");
    console.error(
      "  2. APIs & Services → Library → enable YouTube Data API v3",
    );
    console.error(
      "  3. OAuth consent screen → External → add your Google account as Test user, scope youtube.upload",
    );
    console.error(
      "  4. Credentials → Create OAuth client ID → Desktop app → download client_secret.json",
    );
    console.error(
      `  5. Save it as ${file} (or pass --client-secret <path> / set YOUTUBE_CLIENT_SECRET_FILE)`,
    );
    return 1;
  }
  const { readFile } = await import("node:fs/promises");
  const { clientId, clientSecret } = parseClientSecret(
    await readFile(file, "utf8"),
  );

  const granted = await new Promise<{ code: string; redirectUri: string }>(
    (resolve, reject) => {
      let redirectUri = "";
      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          code
            ? "<h3>Authorized. Return to the terminal.</h3>"
            : `<h3>Failed: ${error ?? "no code"}</h3>`,
        );
        server.close();
        if (code) resolve({ code, redirectUri });
        else reject(new Error(`consent denied: ${error ?? "no code"}`));
      });
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        redirectUri = `http://127.0.0.1:${port}`;
        const authUrl = buildAuthUrl({
          clientId,
          redirectUri,
          ...(scope === "manage"
            ? {
                // 2026-12-13: the analytics pull (audience retention) needs
                // yt-analytics.readonly — the plain `youtube` scope does not
                // cover the youtubeAnalytics reports endpoint.
                scope: `${YOUTUBE_UPLOAD_SCOPE} ${YOUTUBE_MANAGE_SCOPE} ${YOUTUBE_ANALYTICS_SCOPE}`,
              }
            : {}),
        });
        // Headless mode (VIDEO_HEADLESS=1) or an explicit opt-out: print
        // the URL and let the caller visit it. Never open a window the
        // caller did not ask for.
        const mayOpenBrowser = opts.openBrowser !== false && !isHeadless();
        if (mayOpenBrowser) {
          console.log("opening browser for Google consent…");
          console.log(`  (if nothing opens, visit:)\n  ${authUrl}\n`);
          const opener = process.platform === "darwin" ? "open" : "xdg-open";
          try {
            spawn(opener, [authUrl], {
              stdio: "ignore",
              detached: true,
            }).unref();
          } catch {
            // URL is printed above; manual visit works the same.
          }
        } else {
          console.log("headless mode: no browser opened.");
          console.log(`  visit this URL to approve:\n  ${authUrl}\n`);
        }
      });
      const deadline = Date.now() + waitMinutes * 60_000;
      let timer: NodeJS.Timeout;
      function scheduleTimeout(): void {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          server.close();
          reject(new Error(`consent timed out after ${waitMinutes} minutes`));
          return;
        }
        // Node timers accept at most a signed 32-bit millisecond delay.
        timer = setTimeout(
          scheduleTimeout,
          Math.min(remaining, 2_147_483_647),
        ).unref();
      }
      scheduleTimeout();
      server.once("close", () => clearTimeout(timer));
    },
  );
  const tokens = await exchangeCodeForTokens({
    clientId,
    clientSecret,
    redirectUri: granted.redirectUri,
    code: granted.code,
  });
  console.log(brandBannerLine());
  console.log(`${MARK_OK} YouTube OAuth authorized`);
  console.log(
    "\nAdd these lines to ~/.config/secrets/ai.env (then restart your shell):\n",
  );
  console.log(`  YOUTUBE_CLIENT_SECRET_FILE=${file}`);
  console.log(`  YOUTUBE_REFRESH_TOKEN=${tokens.refreshToken}\n`);
  console.log(
    "Notes: while the OAuth app stays in Testing status, refresh tokens",
  );
  console.log(
    "  expire after 7 days (re-run --auth) and uploads land LOCKED PRIVATE —",
  );
  console.log(
    "  flip them to public in YouTube Studio, or push the app through Google's",
  );
  console.log("  verification to unlock public uploads + long-lived tokens.");
  return 0;
}

export async function runYouTube(opts: YouTubeOptions): Promise<number> {
  // The run record's duration is the WORK, not the wrapper: a
  // `duration_ms: 0` in a run record reads as "instant" and
  // hides the slow call that actually happened.
  const startedAt = Date.now();
  const cwd = path.resolve(opts.cwd ?? ".");
  const resolvedProject = resolveProjectDir(opts.project, opts.cwd);
  if (!resolvedProject.ok) {
    console.error(resolvedProject.message);
    return 1;
  }
  const projectRoot = resolvedProject.root;
  const { readFile } = await import("node:fs/promises");

  // Two input shapes supported: article.md (preferred) OR the legacy triple
  // (research.md + script.md + storyboard.yaml). The agent takes the
  // legacy triple; article.md is synthesized to that shape below.
  let articleInput: ReturnType<typeof synthFromArticle> | null = null;
  let legacyInput: YouTubeInput | null = null;
  // The RENDERED per-scene durations, when the project has them: the
  // chapter timestamps are derived from these, not from the model's
  // arithmetic on the declared (estimated) ones.
  let syncedDurations: number[] | undefined = undefined;
  const articlePath = path.join(projectRoot, "article.md");
  if (existsSync(articlePath)) {
    const articleMd = await readFile(articlePath, "utf8");
    // Prefer the RENDERED storyboard's durations when it covers the same
    // scenes — chapter offsets must sum to the real runtime.
    const renderedPath = path.join(
      projectRoot,
      "storyboard",
      "storyboard.yaml",
    );
    const rendered = existsSync(renderedPath)
      ? await readFile(renderedPath, "utf8")
      : undefined;
    const parsedArticle = parseArticleWithRecovery(articleMd).article;
    const sceneCount = parsedArticle.scenes.length;
    // The RENDERED durations when they cover the same scenes; otherwise
    // the article's DECLARED ones (estimates, but monotonic and in the
    // right order — better than no timeline at all, and what the packager
    // has always fallen back to).
    syncedDurations =
      readSyncedDurations(rendered, sceneCount) ??
      parsedArticle.scenes.map((sc) => sc.duration);
    articleInput = synthFromArticle(articleMd, parsedArticle, syncedDurations);
  } else {
    const sbPath = path.join(projectRoot, "storyboard", "storyboard.yaml");
    const scriptPath = path.join(projectRoot, "script", "script.zh-CN.md");
    const researchMdPath = path.join(projectRoot, "research", "research.md");
    for (const f of [sbPath, scriptPath, researchMdPath]) {
      if (!existsSync(f)) {
        console.error(`missing input: ${f}`);
        console.error(
          `  run \`video draft <topic>\` to generate article.md (preferred),`,
        );
        console.error(
          `  or supply research, script and storyboard artifacts for a legacy project`,
        );
        return 1;
      }
    }
    const storyboardText = await readFile(sbPath, "utf8");
    legacyInput = {
      storyboard: storyboardText,
      script: await readFile(scriptPath, "utf8"),
      research: await readFile(researchMdPath, "utf8"),
    };
    // The legacy path's storyboard IS the film's scene list, so its
    // durations place the chapters — no scene-count guess needed.
    syncedDurations = readStoryboardDurations(storyboardText);
  }
  const input: YouTubeInput = articleInput ?? (legacyInput as YouTubeInput);
  const inputFiles = articleInput
    ? ["article.md"]
    : [
        "storyboard/storyboard.yaml",
        "script/script.zh-CN.md",
        "research/research.md",
      ];

  const cfg = loadProviderConfig();
  const reviewCfg = cfg["review"];
  const chosenName = opts.model ?? reviewCfg.primary;
  const provider = providerInstance(chosenName);
  const fallbackName =
    chosenName === reviewCfg.primary
      ? reviewCfg.fallback
      : chosenName === reviewCfg.fallback
        ? reviewCfg.primary
        : undefined;
  const fallback = fallbackName ? providerInstance(fallbackName) : null;

  let result;
  try {
    result = await callYouTube(input, provider, fallback);
  } catch (err) {
    const msg = (err as Error).message;
    // v0.4 (T4): retry once if the validator caught a text-overlay
    // thumbnail prompt. We append an explicit negative-constraint to
    // the user prompt; one retry is enough — second failure surfaces.
    if (msg.includes("banned tokens") || msg.includes("thumbnail_prompt")) {
      console.warn(
        `  ${MARK_RUN} retrying once with stricter negative constraints…`,
      );
      try {
        const tightened: YouTubeInput = {
          ...input,
          hook:
            (input.hook ?? "") +
            "\n\nREMINDER: The thumbnail prompt must be a pure visual scene, never a poster with text. Avoid any text, subtitles, watermarks, logos, or captions in the image.",
        };
        result = await callYouTube(tightened, provider, fallback);
      } catch (retryErr) {
        console.error(
          `${MARK_FAIL} ${chosenName} youtube agent failed:`,
          (retryErr as Error).message,
        );
        return 1;
      }
    } else {
      console.error(`${MARK_FAIL} ${chosenName} youtube agent failed:`, msg);
      return 1;
    }
  }

  // The model names the scene each chapter starts at; the timestamps come
  // from the rendered scene durations (the declared ones are estimates and
  // the narration is measured — a model-computed timestamp drifts by that
  // gap, leaving the tail of the video outside any chapter).
  const { chapters, warning } = deriveChapterTimestamps(
    result.youtube.chapters,
    syncedDurations,
  );
  if (warning !== undefined) {
    console.warn(`  ! ${warning}`);
  }
  const totalDurationSec =
    syncedDurations !== undefined
      ? syncedDurations.reduce((a, b) => a + b, 0)
      : undefined;
  const packaged = { ...result.youtube, chapters };

  await mkdir(path.join(projectRoot, "youtube"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "youtube", "title.txt"),
    result.youtube.title + "\n",
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, "youtube", "description.md"),
    result.youtube.description + "\n",
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, "youtube", "package.yaml"),
    yamlStringify(packaged),
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, "youtube", "chapters.vtt"),
    chaptersToVtt(chapters, totalDurationSec),
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, "youtube", "thumbnail-prompt.txt"),
    result.youtube.thumbnail_prompt + "\n",
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, "youtube", "shorts-hook.txt"),
    result.youtube.shorts_hook + "\n",
    "utf8",
  );

  // Run record — model reflects the SERVING provider (may differ from the
  // chosen one after failover) and prompt_hash hashes the messages the
  // agent actually sent (result.messages), not a reconstructed placeholder.
  const runId = formatRunId("youtube");
  const servedModel = modelLabel("chat", result.providerName);
  const record = {
    run_id: runId,
    stage: "youtube",
    status: "succeeded" as const,
    actor: "agent" as const,
    tool: "video-youtube",
    input_commit: safeGitHead(projectRoot, { quiet: false }),
    input_files: inputFiles,
    output_files: [
      "youtube/title.txt",
      "youtube/description.md",
      "youtube/package.yaml",
      "youtube/chapters.vtt",
      "youtube/thumbnail-prompt.txt",
      "youtube/shorts-hook.txt",
    ],
    created_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    provider: result.providerName,
    model: servedModel,
    prompt_hash: sha256OfMessages(result.messages),
    tokens: result.usage,
    estimated_cost_usd:
      (result.usage.input / 1000) *
        (result.providerName === "glm" ? 0.0008 : 0.001) +
      (result.usage.output / 1000) *
        (result.providerName === "glm" ? 0.0008 : 0.001),
  };
  const { writeRun } = await import("@video/workflow");
  await writeRun(projectRoot, record);

  console.log(brandBannerLine());
  console.log(channelHeader(opts.project, `youtube · ${result.providerName}`));
  console.log("");
  // opts.project may be a PATH (l10n workdirs) — join from projectRoot and
  // print where the files actually landed, not a slug-joined guess.
  const ytDir = path.relative(process.cwd(), path.join(projectRoot, "youtube"));
  console.log(`${MARK_OK} packaged ${ytDir}/`);
  console.log(`  title: ${result.youtube.title}`);
  console.log(
    `  chapters: ${result.youtube.chapters.length} · vtt=youtube/chapters.vtt`,
  );
  if (!opts.upload) {
    console.log(
      `  next: \`video youtube ${opts.project} --upload\` publishes directly, or copy title + description into YouTube Studio`,
    );
    return 0;
  }

  // v0.9.1: direct publish. Credentials failures surface the one-time
  // `--auth` fix; upload failures keep the packaged files on disk.
  let creds: YouTubeCredentials;
  try {
    creds = await resolveYouTubeCredentials(opts.clientSecretPath);
  } catch (err) {
    if (err instanceof YouTubeUploadError) {
      console.error(`${MARK_FAIL} ${err.message}`);
      return 1;
    }
    throw err;
  }
  const privacy = opts.privacy ?? "private";
  // PR 09: publishing the SAME file twice is one upload. The receipt
  // records the digest of the file that was uploaded, so a repeat run
  // finds the receipt and skips the upload (0 provider calls) instead of
  // publishing the film twice.
  const uploadReceiptPath = path.join(projectRoot, "youtube", "upload.json");
  const published = publishedReceipt(projectRoot);
  if (published !== null) {
    console.log(
      `${MARK_OK} already published — ${published.watchUrl} (same file, no upload)`,
    );
    return 0;
  }
  // v0.9.2: the thumbnail is part of publishing, not a separate step. If
  // `youtube/thumbnail.{jpg,png}` is missing, generate it here so
  // `--upload` publishes a finished video. A hand-made thumbnail on disk
  // always wins — the operator's file is never overwritten.
  if (!opts.noThumbnail) {
    const existing = ["png", "jpg"]
      .map((ext) => path.join(projectRoot, "youtube", `thumbnail.${ext}`))
      .find((p) => existsSync(p));
    if (existing) {
      console.log(
        `  thumbnail: using ${path.relative(projectRoot, existing)} (on disk)`,
      );
    } else {
      console.log(
        `  thumbnail: generating (${opts.thumbnailProvider ?? "minimax"})…`,
      );
      const { generateThumbnailImage } = await import("./thumbnail-command.js");
      const generated = await generateThumbnailImage({
        projectRoot,
        projectLabel: opts.project,
        providerName: opts.thumbnailProvider ?? "minimax",
      });
      if (generated === null) {
        console.log(
          `  note: thumbnail generation failed — uploading without one`,
        );
      }
    }
  }
  console.log(`  uploading final-mixed.mp4 (${privacy})…`);
  try {
    const uploaded = await uploadPreparedProject({
      creds,
      projectRoot,
      privacyStatus: privacy,
    });
    console.log(`${MARK_OK} uploaded ${uploaded.watchUrl}`);
    console.log(
      uploaded.thumbnailSet
        ? `  thumbnail set from youtube/thumbnail.png|jpg`
        : `  note: no thumbnail was set — the video is published without one`,
    );
    // Upload receipt (2026-12-08): backlog status / publishLink read
    // youtube/upload.json — without it the publish-yt-* stage markers and
    // the yt links vanish from the board.
    await mkdir(path.join(projectRoot, "youtube"), { recursive: true });
    await writeFile(
      uploadReceiptPath,
      JSON.stringify(
        {
          videoId: uploaded.videoId,
          watchUrl: uploaded.watchUrl,
          privacy,
          thumbnailSet: uploaded.thumbnailSet,
          // The digest of the file that was published — the receipt's
          // identity for "this film is already on the platform" (PR 09).
          fileSha256: fileSha256(
            path.join(projectRoot, "output", "final-mixed.mp4"),
          ),
          uploadedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    // 阶段回执（2026-12-08）：YouTube 上传上账本（publish-yt-<lang>），
    // slug 从任意子目录（l10n/en-US 等）归一。
    recordProgress(findRepoRoot(cwd), slugForProjectRoot(projectRoot), [
      projectRoot.includes("l10n") ? "publish-yt-en" : "publish-yt-zh",
    ]);
    syncStoreToCloudflareQuietly(findRepoRoot(cwd));
    if (privacy === "private") {
      console.log(
        "  note: uploaded PRIVATE — testing-mode OAuth apps lock uploads private;",
      );
      console.log("  flip to public in YouTube Studio when ready");
    }
  } catch (err) {
    if (err instanceof YouTubeUploadError) {
      console.error(`${MARK_FAIL} upload failed: ${err.message}`);
      console.error("  package files remain on disk — nothing was published");
      return 1;
    }
    throw err;
  }
  return 0;
}

/** Build a legacy-shaped YouTubeInput from the new article.md —
 * the YouTube agent consumes three string fields; this maps each.
 * v0.4 (T4): also extract the article's hook (first 1-3 prose sentences)
 * and topic so the agent can anchor the thumbnail's emotional tone.
 *
 * `syncedDurations`, when supplied, come from the RENDERED storyboard.yaml
 * (see readSyncedDurations). Chapter timestamps are cumulative offsets into
 * the finished MP4, so they must be summed from the durations the renderer
 * actually used — not from the article's declared ones. */
function synthFromArticle(
  articleMd: string,
  article: ReturnType<typeof parseArticleWithRecovery>["article"],
  syncedDurations?: number[] | undefined,
): YouTubeInput {
  const storyboard = synthStoryboardYaml(article.scenes, syncedDurations);
  // The script header anchors the packager's output language too — the
  // translated slug ("AI时代App会消失吗") dragged an en-US title into
  // Chinese even after the topic fix. Same source as `topic` above.
  const script = `# ${article.title ?? article.frontmatter.project}\n\n${article.proseBody.trim()}\n`;
  const research = articleMd;
  return {
    storyboard,
    script,
    research,
    language: article.frontmatter.language,
    hook: extractHook(article.proseBody),
    // The topic anchors the packager's OUTPUT LANGUAGE. The frontmatter
    // `project:` slug survives translation unchanged (translate rule 7),
    // so an l10n article carries the CANONICAL language's slug here —
    // which dragged an en-US package's title into Chinese (2026-11-04).
    // The article's own H1 is the translated title; prefer it.
    topic: article.title ?? article.frontmatter.project,
    // v0.10.3: the thumbnail inherits the video's visual identity — same
    // style preset, same palette, same era anchoring as the scene briefs.
    ...(article.frontmatter.image_style
      ? { imageStyle: article.frontmatter.image_style }
      : {}),
    ...(article.frontmatter.setting
      ? { setting: article.frontmatter.setting }
      : {}),
  };
}

/**
 * Turn the model's scene positions into chapter timestamps on the
 * RENDERED timeline.
 *
 * The model names the scene each chapter starts at; the pipeline knows
 * when that scene actually starts (the storyboard's durations are the
 * measured ones, written by sync-durations). Deriving the timestamps
 * here removes the model's time arithmetic from the loop — its guesses
 * drift by the gap between the declared and the measured runtime, and the
 * tail chapters end up pointing past the end of the film.
 *
 * Falls back to the model's own timestamp when the scene positions are
 * unusable (no rendered durations, an out-of-range index, a non-ascending
 * order) — the package is still worth having.
 */
/** The durations a storyboard document declares, in scene order. */
function readStoryboardDurations(storyboardYaml: string): number[] | undefined {
  let parsed: { scenes?: { duration?: unknown }[] };
  try {
    parsed = parseYaml(storyboardYaml) as typeof parsed;
  } catch {
    return undefined;
  }
  const scenes = parsed.scenes;
  if (!Array.isArray(scenes) || scenes.length === 0) return undefined;
  const durations = scenes.map((s) =>
    typeof s.duration === "number" && Number.isFinite(s.duration)
      ? s.duration
      : Number.NaN,
  );
  return durations.every((d) => Number.isFinite(d)) ? durations : undefined;
}

/** A chapter as the packager returns it: the scene it starts at, its
 *  title, and the model's own timestamp guess (optional). */
export type ChapterWithTime = {
  scene: number;
  title: string;
  timestamp?: string | undefined;
};

export function deriveChapterTimestamps(
  chapters: ChapterWithTime[],
  syncedDurations: number[] | undefined,
): {
  chapters: ChapterWithTime[];
  warning?: string | undefined;
} {
  if (syncedDurations === undefined || syncedDurations.length === 0) {
    // Nothing measured to place the chapters on — keep the model's own
    // timestamps (or start at zero so the file is still valid).
    return {
      chapters: chapters.map((c) => ({
        ...c,
        timestamp: c.timestamp ?? "00:00",
      })),
      warning:
        "no rendered scene durations — chapter timestamps are the model's own",
    };
  }
  const starts: number[] = [];
  let t = 0;
  for (const d of syncedDurations) {
    starts.push(t);
    t += d;
  }
  const stamp = (sec: number): string =>
    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(
      Math.floor(sec % 60),
    ).padStart(2, "0")}`;
  // Chapters that do not move forward through the film cannot be placed
  // by scene position — keep the model's own timestamps for those.
  const scenes = chapters.map((c) => c.scene);
  const ascending = scenes.every((s, i) => i === 0 || s > (scenes[i - 1] ?? 0));
  if (!ascending) {
    return {
      chapters: chapters.map((c) => ({
        ...c,
        timestamp: c.timestamp ?? "00:00",
      })),
      warning:
        "chapter scene positions are not ascending — kept the model's timestamps",
    };
  }
  const out = chapters.map((c) => {
    const index = c.scene - 1;
    if (!Number.isInteger(index) || index < 0 || index >= starts.length) {
      // The scene is unusable — keep the model's own timestamp, or start at
      // zero so the chapter still lands on the timeline.
      return { ...c, timestamp: c.timestamp ?? "00:00" };
    }
    return { ...c, timestamp: stamp(starts[index] ?? 0) };
  });
  return { chapters: out };
}

/** Read the per-scene durations from the rendered storyboard.yaml, when it
 * describes the same scene count as the article.
 *
 * `video make` rewrites those durations from the real TTS WAVs
 * (syncStoryboardDurations), so they are the only numbers that match the
 * rendered MP4. Without this, packaging sums the article's DECLARED
 * durations: chapters drift by the difference, and once the declared total
 * exceeds the real runtime the tail chapters point past the end of the
 * video — which YouTube silently drops, leaving the chapter list wrong for
 * everything after the first divergence.
 *
 * Returns null when there is no rendered storyboard, when it cannot be
 * parsed, or when its scene count differs from the article's (in which case
 * its index→scene mapping is unknown and trusting it would be worse than
 * falling back to the declared values). */
function readSyncedDurations(
  storyboardYaml: string | undefined,
  sceneCount: number,
): number[] | undefined {
  if (storyboardYaml === undefined) return undefined;
  let parsed: { scenes?: { duration?: unknown }[] };
  try {
    parsed = parseYaml(storyboardYaml) as typeof parsed;
  } catch {
    return undefined;
  }
  const scenes = parsed.scenes;
  if (!Array.isArray(scenes) || scenes.length !== sceneCount) return undefined;
  const durations = scenes.map((s) =>
    typeof s.duration === "number" && Number.isFinite(s.duration)
      ? s.duration
      : Number.NaN,
  );
  return durations.every((d) => Number.isFinite(d)) ? durations : undefined;
}

/** Pull the first 1-3 sentences of the prose body. Falls back to empty
 *  string when the body starts with a heading (e.g. when the LLM wrote
 *  an empty body). */
function extractHook(proseBody: string): string {
  const trimmed = proseBody.trim();
  // Skip leading H1 / H2 heading lines.
  const lines = trimmed.split("\n").filter((l) => !l.startsWith("#"));
  const text = lines.join(" ").trim();
  if (!text) return "";
  const sentences: string[] = [];
  const re = /[^。.!?！？\n]+[。.!?！？]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && sentences.length < 3) {
    sentences.push(m[0].trim());
  }
  return sentences.join(" ").slice(0, 400);
}

function synthStoryboardYaml(
  scenes: Scene[],
  syncedDurations?: number[] | undefined,
): string {
  const lines = [
    `scenes:`,
    ...scenes.flatMap((s, i) => [
      `  - id: ${s.id}`,
      `    duration: ${syncedDurations?.[i] ?? s.duration}`,
      `    caption: ${yamlScalar(s.caption)}`,
      `    visual: ${yamlScalar(s.visual)}`,
    ]),
  ];
  return lines.join("\n") + "\n";
}

function yamlScalar(s: string): string {
  if (/[:#\n]/.test(s)) return JSON.stringify(s);
  return s;
}

/** Manage an EXISTING YouTube upload: flip visibility or delete it.
 * Both calls need the MANAGE OAuth scope — an upload-only token answers
 * 403 "insufficient authentication scopes" (2026-10-24). */
export async function runYouTubeManage(opts: {
  videoId: string;
  setPrivacy?: string | undefined;
  delete?: boolean | undefined;
  clientSecretPath?: string | undefined;
}): Promise<number> {
  if (opts.setPrivacy === undefined && opts.delete !== true) {
    console.error(
      "nothing to do — pass --set-privacy <status> and/or --delete with --video-id",
    );
    return 1;
  }
  if (
    opts.setPrivacy !== undefined &&
    !["private", "unlisted", "public"].includes(opts.setPrivacy)
  ) {
    console.error(
      `--set-privacy must be private|unlisted|public (got ${opts.setPrivacy})`,
    );
    return 1;
  }
  let creds: YouTubeCredentials;
  try {
    creds = await resolveYouTubeCredentials(opts.clientSecretPath);
  } catch (err) {
    console.error(`${MARK_FAIL} ${(err as Error).message}`);
    return 1;
  }
  let accessToken: string;
  try {
    accessToken = await refreshAccessToken(creds);
  } catch (err) {
    console.error(
      `${MARK_FAIL} token refresh failed: ${(err as Error).message}\n  hint: re-run \`video youtube --auth --scope manage\``,
    );
    return 1;
  }
  try {
    if (opts.setPrivacy !== undefined) {
      await setVideoPrivacy({
        accessToken,
        videoId: opts.videoId,
        privacyStatus: opts.setPrivacy as PrivacyStatus,
      });
      console.log(
        `${MARK_OK} ${opts.videoId} → ${opts.setPrivacy} (https://youtu.be/${opts.videoId})`,
      );
    }
    if (opts.delete === true) {
      await deleteVideo({ accessToken, videoId: opts.videoId });
      console.log(`${MARK_OK} deleted ${opts.videoId}`);
    }
  } catch (err) {
    console.error(`${MARK_FAIL} ${(err as Error).message}`);
    console.error(
      "  hint: an upload-only OAuth token cannot manage videos — re-run `video youtube --auth --scope manage`",
    );
    return 1;
  }
  return 0;
}

export function registerYouTube(program: Command): void {
  program
    .command("youtube")
    .argument(
      "[project]",
      "project to package: topic, folder name, path, or unique prefix (omit with --auth)",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--model <provider>",
      "model provider: minimax|glm (default: review-role config)",
    )
    .option(
      "--upload",
      "after packaging, upload output/final-mixed.mp4 + thumbnail to YouTube (generates the thumbnail if missing; needs `video youtube --auth` once)",
    )
    .option(
      "--thumbnail-provider <name>",
      "image provider for the --upload thumbnail: minimax|mock (default minimax)",
    )
    .option(
      "--no-thumbnail",
      "skip thumbnail generation when uploading (publish without a thumbnail)",
    )
    .option(
      "--privacy <status>",
      "upload privacy: private|unlisted|public (default private)",
      "private",
    )
    .option(
      "--auth",
      "one-time OAuth consent: mint YOUTUBE_REFRESH_TOKEN (no project needed)",
    )
    .option(
      "--auth-wait-minutes <minutes>",
      "minutes to wait for Google consent (default: 30)",
    )
    .option(
      "--client-secret <path>",
      "client_secret.json location (default: $YOUTUBE_CLIENT_SECRET_FILE or ~/.config/secrets/client_secret_youtube.json)",
    )
    .option(
      "--scope <scope>",
      "scope requested by --auth: upload (default) | manage (also allows --set-privacy and --delete)",
      "upload",
    )
    .option(
      "--video-id <id>",
      "manage an EXISTING upload (no project needed): the YouTube video id",
    )
    .option(
      "--set-privacy <status>",
      "change an existing upload's visibility: private|unlisted|public (needs --video-id + manage scope)",
    )
    .option(
      "--delete",
      "delete an existing upload (needs --video-id + manage scope)",
    )
    .action(
      async (
        project: string | undefined,
        opts: {
          cwd?: string;
          model?: "minimax" | "glm";
          upload?: boolean;
          privacy?: string;
          auth?: boolean;
          authWaitMinutes?: string;
          clientSecret?: string;
          scope?: string;
          videoId?: string;
          setPrivacy?: string;
          delete?: boolean;
          thumbnailProvider?: string;
          thumbnail?: boolean;
        },
      ) => {
        if (opts.auth) {
          process.exitCode = await runYouTubeAuth(
            opts.clientSecret,
            opts.scope === "manage" ? "manage" : "upload",
            opts.authWaitMinutes === undefined
              ? {}
              : { waitMinutes: Number(opts.authWaitMinutes) },
          );
          return;
        }
        if (opts.videoId !== undefined) {
          process.exitCode = await runYouTubeManage({
            videoId: opts.videoId,
            ...(opts.setPrivacy !== undefined
              ? { setPrivacy: opts.setPrivacy }
              : {}),
            ...(opts.delete === true ? { delete: true } : {}),
            ...(opts.clientSecret !== undefined
              ? { clientSecretPath: opts.clientSecret }
              : {}),
          });
          return;
        }
        if (!project) {
          console.error(
            "project required (or use `video youtube --auth` for the one-time OAuth setup)",
          );
          process.exitCode = 1;
          return;
        }
        if (
          opts.privacy !== undefined &&
          !["private", "unlisted", "public"].includes(opts.privacy)
        ) {
          console.error(
            `--privacy must be private|unlisted|public (got ${opts.privacy})`,
          );
          process.exitCode = 1;
          return;
        }
        process.exitCode = await runYouTube({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.model !== undefined ? { model: opts.model } : {}),
          ...(opts.upload ? { upload: true } : {}),
          ...(opts.privacy !== undefined
            ? { privacy: opts.privacy as PrivacyStatus }
            : {}),
          ...(opts.clientSecret !== undefined
            ? { clientSecretPath: opts.clientSecret }
            : {}),
          ...(opts.thumbnailProvider !== undefined
            ? {
                thumbnailProvider: opts.thumbnailProvider as "mock" | "minimax",
              }
            : {}),
          ...(opts.thumbnail === false ? { noThumbnail: true } : {}),
        });
      },
    );
}
