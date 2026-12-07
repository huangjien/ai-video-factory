import type { Command } from "commander";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync, execSync } from "node:child_process";
import path from "node:path";
import { resolveProjectDir } from "./project-path.js";
import { existsSync } from "node:fs";
import { mediaRouting, providerChain } from "@video/llm";
import {
  createImageChain,
  generateWithChain,
  type ImageProviderName,
} from "@video/make";
import { formatRunId } from "@video/workflow";
import {
  parseArticleWithRecovery,
  resolveImageStyle,
  stylePromptSuffix,
} from "@video/draft";

export interface ThumbnailOptions {
  project: string;
  cwd?: string | undefined;
  width?: number;
  height?: number;
  /** 2026-11-20: vertical (720x1280, Shorts/抖音 cover) — writes
   *  youtube/thumbnail-vertical.jpg; landscape (default) keeps
   *  youtube/thumbnail.jpg. */
  format?: "landscape" | "vertical";
  providerName?: Exclude<ImageProviderName, "none"> | undefined;
  /** Reference image for edit-capable providers (minimax-h3). Read from
   *  disk, Base64-encoded, and sent as the edit's reference. */
  referencePath?: string | undefined;
  /** Auto-pick `assets/images/scene_1.jpg` as the style reference when no
   *  `referencePath` is given (2026-12-07: the film's own frame pins
   *  medium/palette/lighting a text suffix cannot). `video thumbnail`
   *  defaults it on (`--no-auto-reference` disables); `video youtube`
   *  opts in at its auto-generate call. */
  autoReference?: boolean | undefined;
  /** True when a human passed `--provider` — their choice wins for the
   *  run, so the auto-pick stands down. `video youtube`'s providerName
   *  ("minimax") is a pipeline default, not a choice, and omits this. */
  providerExplicit?: boolean | undefined;
}

/**
 * Fold the video's visual identity into the thumbnail prompt (v0.10.3).
 *
 * The scene briefs carry two contracts the thumbnail historically did not: the
 * verbatim style preset (`stylePromptSuffix`) and, for historical topics, the
 * declared setting. The result was a video rendered as editorial illustration
 * with a cinematic-35mm photographic thumbnail — the shop window selling a
 * different product than the shop.
 *
 * This is code, not a prompt instruction, on purpose: the contract rides along
 * even when `youtube/thumbnail-prompt.txt` was written by an older agent (or
 * hand-edited), the same way `expandScenePrompt` appends the style contract
 * after the LLM-authored brief so the image model always sees it.
 */
export function applyVisualIdentity(
  prompt: string,
  article: {
    image_style?: string | undefined;
    setting?: string | undefined;
  } | null,
): string {
  if (!article) return prompt;
  const parts: string[] = [prompt];
  if (article.image_style) {
    // A typo'd preset coerces to the default the same way `video make`
    // treats it, rather than failing the thumbnail over a style name.
    parts.push(stylePromptSuffix(resolveImageStyle(article.image_style)));
  }
  if (article.setting?.trim()) {
    parts.push(
      `Setting (the whole video is set here — era, region and culture; the image must stay inside it): ${article.setting.trim()}`,
    );
  }
  return parts.join("\n");
}

/** Edit-mode brief prepended when a frame rides along (2026-12-07): the
 *  prompt must tell the model to KEEP the reference's look while
 *  re-composing — without it an edit prompt reads as free scene text and
 *  the model may redraw in its own taste. The v0.10.3 style suffix stays
 *  behind it as the redundancy net. */
export const THUMBNAIL_REFERENCE_BRIEF =
  "The attached reference is a frame from the finished video. Keep its exact art medium, palette, linework and lighting; re-compose it as this video's thumbnail with one clear focal subject that stays readable at small size.";

/**
 * Which image anchors the thumbnail's style, if any. An explicit
 * `--reference` wins; then the auto-picked first scene frame — the film's
 * own pixels are the only style contract the model cannot drift from (the
 * text-only style suffix shipped in v0.10.3 still left thumbnails looking
 * like a different film). An explicit `--provider` stands the auto-pick
 * down; a chosen provider the frame can't help would ignore or misread
 * it, so the reference only ever rides the minimax-h3 chain (decided by
 * the caller).
 */
export function resolveThumbnailReference(opts: {
  projectRoot: string;
  referencePath?: string | undefined;
  autoReference?: boolean | undefined;
  providerExplicit?: boolean | undefined;
}): { path: string; auto: boolean } | null {
  if (opts.referencePath !== undefined) {
    return { path: opts.referencePath, auto: false };
  }
  if (!opts.autoReference || opts.providerExplicit) return null;
  const frame = path.join(opts.projectRoot, "assets", "images", "scene_1.jpg");
  return existsSync(frame) ? { path: frame, auto: true } : null;
}

function safeGitHead(cwd: string): string {
  try {
    return execSync("git rev-parse HEAD", { cwd, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/**
 * Generate the thumbnail image for a project into `youtube/thumbnail.{jpg,png}`.
 *
 * Split out of `runThumbnail` so `video youtube --upload` can call it
 * directly: the upload path needs a thumbnail on disk, and making the
 * operator run a second command between "package" and "publish" is a step
 * that gets forgotten. Returns the written path, or null when generation
 * failed (the caller decides whether that is fatal — an upload without a
 * thumbnail still succeeds, it just looks unfinished in Studio).
 */
export async function generateThumbnailImage(opts: {
  projectRoot: string;
  providerName?: Exclude<ImageProviderName, "none"> | undefined;
  width?: number | undefined;
  height?: number | undefined;
  /** Output base name (default "thumbnail" → thumbnail.jpg|png). The
   *  vertical format writes thumbnail-vertical.* so the landscape master
   *  is never clobbered. */
  baseName?: string | undefined;
  /** Project label for log lines. */
  projectLabel: string;
  /** Reference image for edit-capable providers (minimax-h3): the edit
   *  re-renders the subject from this image instead of from text alone. */
  referencePath?: string | undefined;
  /** See {@link ThumbnailOptions.autoReference}. */
  autoReference?: boolean | undefined;
  /** See {@link ThumbnailOptions.providerExplicit}. */
  providerExplicit?: boolean | undefined;
}): Promise<string | null> {
  const projectRoot = opts.projectRoot;
  // The run record's duration is the WORK, not the wrapper: a
  // `duration_ms: 0` in a run record reads as "instant" and hides the
  // slow call that actually happened.
  const startedAt = Date.now();
  const promptPath = path.join(projectRoot, "youtube", "thumbnail-prompt.txt");
  if (!existsSync(promptPath)) {
    console.error(`missing thumbnail prompt: ${promptPath}`);
    return null;
  }
  const { readFile } = await import("node:fs/promises");
  const basePrompt = (await readFile(promptPath, "utf8")).trim();
  if (!basePrompt) {
    console.error(`empty thumbnail prompt: ${promptPath}`);
    return null;
  }
  // v0.10.3: match the thumbnail to the video's content style. article.md is
  // the human-editable source of truth for both keys; absent (or unparseable)
  // means no identity declared, and the prompt is used as-is.
  let identity: {
    image_style?: string | undefined;
    setting?: string | undefined;
  } | null = null;
  const articlePath = path.join(projectRoot, "article.md");
  if (existsSync(articlePath)) {
    try {
      identity = parseArticleWithRecovery(await readFile(articlePath, "utf8"))
        .article.frontmatter;
    } catch {
      identity = null;
    }
  }
  const route = mediaRouting("thumbnail");
  const reference = resolveThumbnailReference({
    projectRoot,
    ...(opts.referencePath !== undefined
      ? { referencePath: opts.referencePath }
      : {}),
    ...(opts.autoReference !== undefined
      ? { autoReference: opts.autoReference }
      : {}),
    ...(opts.providerExplicit !== undefined
      ? { providerExplicit: opts.providerExplicit }
      : {}),
  });
  // A reference needs a reference-capable chain, and it always rides
  // minimax-h3: `minimax` (image-01) has one reference slot and it means
  // CHARACTER likeness — a style frame would be misread as a person. An
  // explicit `--provider` other than minimax-h3 wins for that run and
  // goes text-only; the frame is dropped loudly, not silently ignored.
  let primary: Exclude<ImageProviderName, "none"> =
    opts.providerName ?? route.default;
  let referenceUsed: { path: string; auto: boolean } | null = null;
  if (reference !== null) {
    if (opts.providerExplicit && primary !== "minimax-h3") {
      console.log(
        `  reference dropped: --provider ${primary} cannot use a reference (minimax-h3 edit mode only)`,
      );
    } else {
      referenceUsed = reference;
      primary = "minimax-h3";
      console.log(
        `  reference: ${path.basename(reference.path)} (${reference.auto ? "auto-picked scene frame" : "explicit"}) — style comes from the film's own pixels`,
      );
    }
  }
  const referenceImages = referenceUsed
    ? [
        {
          base64: (await readFile(referenceUsed.path)).toString("base64"),
          contentType: referenceUsed.path.toLowerCase().endsWith(".png")
            ? "image/png"
            : "image/jpeg",
        },
      ]
    : undefined;
  const prompt = applyVisualIdentity(
    referenceImages !== undefined
      ? `${THUMBNAIL_REFERENCE_BRIEF}\n${basePrompt}`
      : basePrompt,
    identity,
  );
  if (prompt !== basePrompt) {
    console.log(
      `thumbnail: applied video visual identity (style/setting from article.md)`,
    );
  }

  // YouTube recommended thumbnail: 1280x720 (16:9). Vertical projects pass
  // 720x1280 explicitly (runThumbnail derives it from --format).
  const width = opts.width ?? 1280;
  const height = opts.height ?? 720;

  const chain = createImageChain(
    providerChain(route, primary, referenceImages !== undefined),
    { width, height },
  );
  let result;
  try {
    result = await generateWithChain(chain, {
      prompt,
      width,
      height,
      ...(referenceImages ? { referenceImages } : {}),
    });
  } catch (err) {
    console.error(`✗ thumbnail generation failed: ${(err as Error).message}`);
    return null;
  }
  const providerName = chain.find(({ name }) => name === result.servedBy)!
    .provider.name;

  await mkdir(path.join(projectRoot, "youtube"), { recursive: true });
  const baseName = opts.baseName ?? "thumbnail";
  const thumbPath = path.join(
    projectRoot,
    "youtube",
    result.contentType === "image/jpeg" ? `${baseName}.jpg` : `${baseName}.png`,
  );
  await writeFile(thumbPath, result.bytes);

  // Run record (provider: mock, no LLM tokens)
  const runId = formatRunId("thumbnail");
  const promptHash =
    "sha256:" + createHash("sha256").update(prompt).digest("hex");
  const record = {
    run_id: runId,
    stage: "thumbnail",
    status: "succeeded" as const,
    actor: "tool" as const,
    tool: providerName,
    input_commit: safeGitHead(projectRoot),
    input_files: [
      "youtube/thumbnail-prompt.txt",
      ...(referenceUsed !== null
        ? [path.relative(projectRoot, referenceUsed.path)]
        : []),
    ],
    output_files: [
      result.contentType === "image/jpeg"
        ? `youtube/${baseName}.jpg`
        : `youtube/${baseName}.png`,
    ],
    created_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    provider: providerName,
    model: `${width}x${height}`,
    prompt_hash: promptHash,
    tokens: { input: 0, output: 0 },
    estimated_cost_usd: 0,
  };
  const { writeRun } = await import("@video/workflow");
  await writeRun(projectRoot, record);

  console.log(
    `\u2713 generated ${opts.projectLabel}/youtube/${path.basename(thumbPath)}`,
  );
  console.log(
    `  provider=${providerName}  size=${width}x${height}  prompt_hash=${promptHash.slice(0, 16)}…`,
  );
  brandProjectThumbnail(projectRoot, baseName);
  // Branding writes <baseName>.jpg (expanded canvas) — prefer it over a raw
  // png so YouTube/Bilibili uploads always carry the brand mark.
  const branded = path.join(projectRoot, "youtube", `${baseName}.jpg`);
  return existsSync(branded) ? branded : thumbPath;
}

/**
 * `video thumbnail <project>` — generate the thumbnail image on its own.
 *
 * Kept as a standalone verb for re-generating a thumbnail after an edit
 * (the image is content-independent, so a re-run always overwrites), but the
 * upload path no longer requires it: `video youtube --upload` calls
 * `generateThumbnailImage` itself when no thumbnail exists yet.
 */
export async function runThumbnail(opts: ThumbnailOptions): Promise<number> {
  // The run record's duration is the WORK, not the wrapper: a
  // `duration_ms: 0` in a run record reads as "instant" and
  // hides the slow call that actually happened.
  const startedAt = Date.now();
  const resolvedProject = resolveProjectDir(opts.project, opts.cwd);
  if (!resolvedProject.ok) {
    console.error(resolvedProject.message);
    return 1;
  }
  // Vertical flips the raster (720x1280, Shorts/抖音 cover) and writes
  // thumbnail-vertical.* — the landscape master (youtube/thumbnail.jpg)
  // is never clobbered.
  const vertical = opts.format === "vertical";
  const baseName = vertical ? "thumbnail-vertical" : "thumbnail";
  const thumbPath = await generateThumbnailImage({
    projectRoot: resolvedProject.root,
    projectLabel: opts.project,
    ...(opts.providerName !== undefined
      ? { providerName: opts.providerName }
      : {}),
    providerExplicit: opts.providerName !== undefined,
    ...(opts.referencePath !== undefined
      ? { referencePath: opts.referencePath }
      : {}),
    autoReference: opts.autoReference,
    width: opts.width ?? (vertical ? 720 : 1280),
    height: opts.height ?? (vertical ? 1280 : 720),
    baseName,
  });
  if (thumbPath === null) return 1;
  const branded = path.join(resolvedProject.root, "youtube", `${baseName}.jpg`);
  const finalPath = existsSync(branded) ? branded : thumbPath;
  console.log(`  next: upload ${path.basename(finalPath)} to YouTube Studio`);
  return 0;
}

/** Brand a generated thumbnail (scripts/thumbnail-brand.py): expanded
 *  朱红 canvas + top-left mascot badge — the channel mark on every
 *  thumbnail (owner mandate 2026-11-19). Best-effort: an unbranded
 *  thumbnail still uploads when Pillow or the script is missing.
 *  baseName selects which youtube/<base>.* file to brand. */
export function brandProjectThumbnail(
  projectRoot: string,
  baseName = "thumbnail",
): void {
  const ytDir = path.join(projectRoot, "youtube");
  if (!existsSync(ytDir)) return;
  let script = path.join(
    projectRoot,
    "..",
    "..",
    "scripts",
    "thumbnail-brand.py",
  );
  if (!existsSync(script)) {
    // l10n workdirs sit deeper — walk up until the repo scripts dir turns up
    let dir = projectRoot;
    for (let i = 0; i < 4 && !existsSync(script); i++) {
      dir = path.dirname(dir);
      script = path.join(dir, "scripts", "thumbnail-brand.py");
    }
  }
  if (!existsSync(script)) return;
  // Vertical covers normalize to 1080x1920 — providers snap the raster to
  // their own supported size, and Shorts covers want the recommended
  // 1080x1920 exactly.
  const target = baseName === "thumbnail-vertical" ? "1080x1920" : undefined;
  try {
    execFileSync(
      "python3",
      [
        script,
        ytDir,
        "--base",
        baseName,
        ...(target !== undefined ? ["--target", target] : []),
      ],
      { stdio: "inherit" },
    );
  } catch (err) {
    console.error(`  ! thumbnail branding skipped: ${(err as Error).message}`);
  }
}

export function registerThumbnail(program: Command): void {
  program
    .command("thumbnail")
    .argument(
      "<project>",
      "project for the thumbnail: topic, folder name, path, or unique prefix",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option("--width <px>", "thumbnail width (default 1280)", (v) =>
      parseInt(v, 10),
    )
    .option("--height <px>", "thumbnail height (default 720)", (v) =>
      parseInt(v, 10),
    )
    .option(
      "--format <format>",
      "thumbnail orientation: landscape (default, 1280x720) | vertical (720x1280 — writes youtube/thumbnail-vertical.jpg, Shorts/抖音 cover)",
      (v: string) => {
        const allowed = ["landscape", "vertical"];
        if (!allowed.includes(v)) {
          throw new Error(`--format must be ${allowed.join("|")}, got: ${v}`);
        }
        return v as "landscape" | "vertical";
      },
    )
    .option(
      "--provider <name>",
      "image provider: mock|minimax|minimax-h3|cloudflare-minimax-h3|openai|gemini (default and fallbacks in llm.yaml routing.thumbnail)",
    )
    .option(
      "--reference <path>",
      "reference image for minimax-h3 edit mode: the thumbnail re-renders this image's subject; overrides the auto-picked scene frame (jpg/png)",
    )
    .option(
      "--no-auto-reference",
      "don't auto-pick assets/images/scene_1.jpg as the style reference — text-only generation (style may drift from the video)",
    )
    .action(
      async (
        project: string,
        opts: {
          cwd?: string;
          width?: number;
          height?: number;
          format?: "landscape" | "vertical";
          provider?: Exclude<ImageProviderName, "none">;
          reference?: string;
          autoReference?: boolean;
        },
      ) => {
        process.exitCode = await runThumbnail({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.width !== undefined ? { width: opts.width } : {}),
          ...(opts.height !== undefined ? { height: opts.height } : {}),
          ...(opts.format !== undefined ? { format: opts.format } : {}),
          providerExplicit: opts.provider !== undefined,
          ...(opts.provider !== undefined
            ? { providerName: opts.provider }
            : {}),
          ...(opts.reference !== undefined
            ? { referencePath: opts.reference }
            : {}),
          autoReference: opts.autoReference,
        });
      },
    );
}
