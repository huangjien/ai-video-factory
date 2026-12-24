import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { statSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import type { Command } from "commander";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import {
  initState,
  writeProjectState,
  approveCheckpoint,
} from "@video/workflow";
import {
  callDraft,
  articleToStoryboardYaml,
  parseArticleWithRecovery,
  splitFrontmatterParts,
  type ParsedArticle,
} from "@video/draft";
import { resolveProjectDir } from "./project-path.js";
import {
  enforceProductionGates,
  productionProjectContext,
} from "./production-gates.js";
import { recordProgress } from "./backlog-store.js";
import { syncStoreToCloudflareQuietly } from "./db-mirror-push.js";
import { providerInstance } from "./draft-command.js";
import { loadProviderConfig } from "@video/llm";
import { parseImageSourcesMode, readVisualsCheckpoint } from "@video/make";
import { probeDurationSec, selectShortsWindow } from "./shorts-command.js";
import { readSceneTimings } from "@video/media";
import { runMakeCli } from "./make-command.js";
import {
  rejectedSceneNumbers,
  reuseBaseVerticalFrames,
} from "./l10n-vertical-reuse.js";

const execFileAsync = promisify(execFile);

/** YouTube Shorts cap for a vertical master. */
const SHORTS_CAP_SEC = 180;

/** Parse one SRT timestamp `HH:MM:SS,mmm` into seconds. */
function srtTimestampToSec(text: string): number {
  const match = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(text.trim());
  if (match === null) return Number.NaN;
  return (
    Number(match[1]) * 3600 +
    Number(match[2]) * 60 +
    Number(match[3]) +
    Number(match[4]) / 1000
  );
}

/** Render seconds back into an SRT timestamp. */
function secToSrtTimestamp(total: number): string {
  const ms = Math.max(0, Math.round(total * 1000));
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${two(hours)}:${two(minutes)}:${two(seconds)},${String(millis).padStart(3, "0")}`;
}

interface SrtCue {
  start: number;
  end: number;
  lines: string[];
}

/** Parse SRT text into cues (numbering is implied by order). */
function parseSrt(text: string): SrtCue[] {
  const cues: SrtCue[] = [];
  for (const block of text
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n{2,}/)) {
    const lines = block.split("\n").filter((line) => line.trim() !== "");
    const arrow = lines.findIndex((line) => line.includes("-->"));
    if (arrow <= 0) continue;
    const timing = lines[arrow];
    if (timing === undefined) continue;
    const [rawStart, rawEnd] = timing.split("-->");
    const start = srtTimestampToSec(rawStart ?? "");
    const end = srtTimestampToSec(rawEnd ?? "");
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    cues.push({ start, end, lines: lines.slice(arrow + 1) });
  }
  return cues;
}

/** Keep the cues that start inside the shipped cut; a cue straddling the
 *  cut keeps playing until the video ends, so clamp its end to the cut. */
function clampSrt(cues: SrtCue[], cut: number): string {
  const kept = cues.filter((cue) => cue.start < cut);
  return (
    kept
      .map((cue, index) => {
        const end = Math.min(cue.end, cut);
        return `${index + 1}\n${secToSrtTimestamp(cue.start)} --> ${secToSrtTimestamp(end)}\n${cue.lines.join("\n")}`;
      })
      .join("\n\n") + (kept.length === 0 ? "" : "\n")
  );
}

/** A vertical master longer than the Shorts cap is trimmed after render —
 *  but the workdir's storyboard and captions still describe the full cut,
 *  so a later QA against the shipped video reads a 227 s plan over a 179 s
 *  file and fails every duration check (2026-12-17 偷桃: the wechat
 *  vertical lane could never pass). Rewrite both to the shipped window so
 *  the workdir describes exactly the video on disk. */
export async function applyShortsCut(
  verticalRoot: string,
  cut: number,
): Promise<void> {
  const storyboardPath = path.join(
    verticalRoot,
    "storyboard",
    "storyboard.yaml",
  );
  const doc = parseYaml(readFileSync(storyboardPath, "utf8")) as {
    scenes?: Array<Record<string, unknown> & { duration?: number }>;
  };
  const scenes = doc.scenes ?? [];
  let elapsed = 0;
  const kept: Array<Record<string, unknown> & { duration?: number }> = [];
  for (const scene of scenes) {
    const duration = Number(scene.duration ?? 0);
    if (elapsed >= cut) break;
    if (elapsed + duration > cut) {
      // A sub-second remainder would flash a stray scene frame; drop
      // the straggler unless a meaningful slice of it survives.
      const remainder = cut - elapsed;
      if (remainder >= 1) {
        kept.push({ ...scene, duration: Math.round(remainder * 100) / 100 });
      }
      break;
    }
    kept.push(scene);
    elapsed += duration;
  }
  doc.scenes = kept;
  writeFileSync(storyboardPath, yamlStringify(doc), "utf8");

  const captionsDir = path.join(verticalRoot, "captions");
  if (existsSync(captionsDir)) {
    for (const name of readdirSync(captionsDir)) {
      if (!name.endsWith(".srt")) continue;
      const srtPath = path.join(captionsDir, name);
      writeFileSync(
        srtPath,
        clampSrt(parseSrt(readFileSync(srtPath, "utf8")), cut),
        "utf8",
      );
    }
  }

  writeFileSync(
    path.join(verticalRoot, "storyboard", "shorts-window.json"),
    JSON.stringify({ start: 0, end: cut, reason: "shorts-cap-trim" }, null, 2) +
      "\n",
    "utf8",
  );
}

/**
 * Trim a rendered master to `seconds` (re-encode, so the cut lands on a
 * clean frame with intact audio). The master is replaced in place.
 */
async function trimMaster(masterPath: string, seconds: number): Promise<void> {
  const tmp = `${masterPath}.trimmed.mp4`;
  await execFileAsync("ffmpeg", [
    "-y",
    "-i",
    masterPath,
    "-t",
    String(seconds),
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "23",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    tmp,
  ]);
  renameSync(tmp, masterPath);
}

/**
 * `video vertical <project>` — a NATIVE vertical master of an existing
 * film (2026-11-20).
 *
 * Why not a crop: the renderer burns the caption band and the title card
 * INTO the scene mp4s, so cropping a landscape master can only cut them
 * away — the vertical cut had the wrong image, no title and misplaced
 * subtitles. A vertical master is produced instead: the same article is
 * re-declared `format: vertical` in a sibling workdir
 * (`projects/<slug>/vertical/`, the same shape as the l10n workdir), and
 * make renders it at 1080×1920 with the vertical-aware pieces the format
 * threading already provides — image prompts that compose tall, the
 * ratio-based caption band, the vertical title card, the scaled watermark.
 *
 * The short vertical cut for YouTube Shorts is cut from THIS master
 * (a trim, not a crop — no distortion).
 */

export interface VerticalOptions {
  project: string;
  cwd?: string | undefined;
  /** Re-render even when a vertical master already exists. */
  force?: boolean;
  /** Image provider for the vertical render (default: the project's own). */
  imageProvider?: string | undefined;
  /** Historical-picture retrieval for the vertical's scene images. Default
   *  on (pipeline default); films assembled from pre-approved stills run
   *  with "off" so the retrieval digest never invalidates their cache. */
  imageSources?: string | undefined;
}

export function verticalRootFor(projectRoot: string): string {
  return path.join(projectRoot, "vertical");
}

/** The source article with `format: vertical` declared. Everything else
 *  (script, scenes, voice) is the SAME film — only the frame changes. */
export function verticalArticleMd(sourceMd: string): string {
  const parts = splitFrontmatterParts(sourceMd);
  if (parts === null) {
    throw new Error(
      "article.md has no frontmatter block — cannot derive a vertical master",
    );
  }
  const fm = (parseYaml(parts.frontmatterRaw) ?? {}) as Record<string, unknown>;
  fm["format"] = "vertical";
  // The visual-approval gate belongs to the LANDSCAPE film: its frames are
  // the ones a human approved. The vertical is a derived edition of that
  // approved film — the same compositions re-rendered in 9:16 — and the
  // approval workflow has no second gate for it. Carrying the flag over
  // would make the vertical unrenderable without an approval nobody was
  // ever asked to give (2026-12-18: 《山市》).
  delete fm["require_visual_approval"];
  return `---\n${yamlStringify(fm)}---\n${parts.body}`;
}

function castIssue(
  source: ParsedArticle,
  vertical: ParsedArticle,
): string | undefined {
  const cast = source.frontmatter.cast;
  if (cast === undefined) return;
  const citations = vertical.scenes.flatMap((scene) => scene.characters ?? []);
  if (
    source.scenes.some((scene) => scene.characters?.length) &&
    (!vertical.frontmatter.cast || citations.length === 0)
  ) {
    return "missing scene character assignments from the source cast";
  }
  const unknown = citations.find(({ id }) => !Object.hasOwn(cast, id));
  if (unknown) return `unknown cast role "${unknown.id}"`;
}

export async function runVertical(opts: VerticalOptions): Promise<number> {
  const resolved = resolveProjectDir(opts.project, opts.cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const projectRoot = resolved.root;
  const articlePath = path.join(projectRoot, "article.md");
  if (!existsSync(articlePath)) {
    console.error(
      `missing article.md in ${projectRoot} — draft the film first`,
    );
    return 1;
  }
  const verticalRoot = verticalRootFor(projectRoot);
  const masterPath = path.join(verticalRoot, "output", "final-mixed.mp4");
  const verticalArticlePath = path.join(verticalRoot, "article.md");
  const sourceMd = readFileSync(articlePath, "utf8");
  const source = parseArticleWithRecovery(sourceMd).article;

  // Idempotent: an existing master that is newer than the source article
  // means the work is done — re-rendering 16 images is not free.
  if (existsSync(masterPath) && opts.force !== true) {
    const master = statSync(masterPath).mtimeMs;
    let reusable = master >= statSync(articlePath).mtimeMs;
    if (reusable && source.frontmatter.cast !== undefined) {
      try {
        const cached = parseArticleWithRecovery(
          readFileSync(verticalArticlePath, "utf8"),
        ).article;
        reusable =
          master >= statSync(verticalArticlePath).mtimeMs &&
          castIssue(source, cached) === undefined;
      } catch {
        reusable = false;
      }
    }
    const seconds = await probeDurationSec(masterPath);
    if (reusable && seconds > 0 && seconds <= SHORTS_CAP_SEC) {
      console.log(`✓ vertical master already built: ${masterPath}`);
      console.log(`  (article.md unchanged since — pass --force to re-render)`);
      return 0;
    }
  }

  const production = productionProjectContext(projectRoot, opts.cwd);
  const gate = enforceProductionGates({
    ...production,
    projectArg: opts.project,
    command: "vertical",
  });
  if (gate !== null) return gate;
  const { repoRoot, projectSlug, editionPath } = production;

  console.log(`▷ vertical master: ${verticalRoot}`);
  for (const dir of [
    "storyboard",
    path.join("assets", "audio"),
    path.join("assets", "fonts"),
    "captions",
    "checkpoints",
    "runs",
    "output",
  ]) {
    mkdirSync(path.join(verticalRoot, dir), { recursive: true });
  }

  // Re-run with an already-adapted, cast-valid article on disk: reuse it
  // byte-for-byte. Re-adapting would rewrite the visual lines behind the
  // visuals gate and permanently invalidate the approved vertical frames
  // (2026-12-15 马车夫的座位: every vertical run re-adapted, so no
  // visual set ever stayed approved). An article that fails the cast
  // check is re-adapted — the check needs a fresh adaptation to compare.
  const previouslyAdapted = existsSync(verticalArticlePath);
  let derived = verticalArticleMd(sourceMd);
  let reuseAdapted = false;
  if (previouslyAdapted) {
    try {
      const existing = parseArticleWithRecovery(
        readFileSync(verticalArticlePath, "utf8"),
      ).article;
      if (castIssue(source, existing) === undefined) {
        derived = readFileSync(verticalArticlePath, "utf8");
        reuseAdapted = true;
      }
    } catch {
      // unparsable leftover — fall through to a fresh adaptation
    }
  }
  if (
    !reuseAdapted &&
    Math.max(
      source.frontmatter.duration_target_sec,
      source.scenes.reduce((sum, scene) => sum + (scene.duration ?? 0), 0),
    ) > 180
  ) {
    const { primary, fallback } = loadProviderConfig().script;
    const summary = await callDraft(
      {
        topic: source.title ?? source.frontmatter.project,
        audience: "Viewers of the short vertical edition",
        language: source.frontmatter.language,
        duration: 150,
        fromContent: sourceMd,
        feedback:
          "Adapt the supplied landscape edition into a self-contained short. Keep the thesis, strongest evidence, essential caveats and conclusion. Drop secondary arguments. Rewrite transitions and narration for the shorter runtime. Use only facts from the source." +
          (source.frontmatter.cast === undefined
            ? ""
            : ' For every adapted scene, include a JSON characters array such as [{"id":"source_role","variant":"source_variant"}] for the cast members visible in its visual. Copy their exact role IDs and any appearance variants from the source, including when you merge or renumber scenes. Omit variant when the source uses the base appearance. Omit characters for shots with no cast members on screen.'),
      },
      providerInstance(primary),
      fallback ? providerInstance(fallback) : null,
    );
    const body = splitFrontmatterParts(summary.markdown)!.body;
    const metadata = parseYaml(splitFrontmatterParts(derived)!.frontmatterRaw);
    metadata.duration_target_sec = 150;
    derived = `---\n${yamlStringify(metadata)}---\n${body}`;
  }
  const vertical = parseArticleWithRecovery(derived).article;
  const issue = castIssue(source, vertical);
  if (issue !== undefined) {
    console.error(`✗ cannot render vertical master: ${issue}`);
    return 1;
  }
  if (!reuseAdapted) {
    writeFileSync(verticalArticlePath, derived, "utf8");
  }

  // Carry over the scenes whose narration survived the adaptation
  // unchanged: for those the parent's WAV is a TTS cache hit, so the
  // vertical make spends nothing and keeps the exact voices. A condensed
  // vertical script (a >180s film) shares no text with the parent, which
  // is why this copies per scene instead of wholesale — wholesale copies
  // re-key nothing and leave dead WAVs behind. Copying is only ever an
  // optimisation: a mismatched key simply re-synthesizes.
  const sourceAudioDir = path.join(projectRoot, "assets", "audio");
  const verticalAudioDir = path.join(verticalRoot, "assets", "audio");
  const parentScenes = new Map(
    parseArticleWithRecovery(sourceMd).article.scenes.map((scene) => [
      scene.id,
      scene.narration,
    ]),
  );
  for (const scene of vertical.scenes) {
    if (parentScenes.get(scene.id) !== scene.narration) continue;
    for (const suffix of [".wav", ".wav.json"] as const) {
      const source = path.join(sourceAudioDir, `${scene.id}${suffix}`);
      if (existsSync(source)) {
        copyFileSync(
          source,
          path.join(verticalAudioDir, `${scene.id}${suffix}`),
        );
      }
    }
  }

  // The audio plan travels with the film (same voice, BGM, SFX).
  const audioConfig = path.join(projectRoot, "audio-config.yaml");
  if (existsSync(audioConfig)) {
    writeFileSync(
      path.join(verticalRoot, "audio-config.yaml"),
      readFileSync(audioConfig, "utf8"),
      "utf8",
    );
  }

  // A state file makes the workdir a project root, so make can resolve it.
  const fm = parseYaml(
    splitFrontmatterParts(sourceMd)?.frontmatterRaw ?? "",
  ) as Record<string, unknown> | null;
  const projectId =
    typeof fm?.["project"] === "string"
      ? fm["project"]
      : path.basename(projectRoot);
  await writeProjectState(verticalRoot, initState(projectId));

  // Derive the vertical storyboard up front and approve it, so make's
  // render-preview passes its gate on the FIRST pass (the landscape flow
  // gets this for free because the draft step leaves an approved
  // storyboard behind; the vertical workdir is derived, not drafted).
  const verticalStoryboard = articleToStoryboardYaml(vertical);
  writeFileSync(
    path.join(verticalRoot, "storyboard", "storyboard.yaml"),
    verticalStoryboard,
    "utf8",
  );
  const approved = await approveCheckpoint(verticalRoot, {
    stage: "storyboard",
  });
  if (!approved.ok) {
    console.error(
      `✗ could not approve the vertical storyboard: ${approved.error}`,
    );
    return 1;
  }

  const imageSources =
    opts.imageSources === undefined
      ? undefined
      : parseImageSourcesMode(opts.imageSources);
  const reuse = reuseBaseVerticalFrames(verticalRoot, {
    sceneCount: vertical.scenes.length,
    skipScenes: rejectedSceneNumbers(readVisualsCheckpoint(verticalRoot)),
  });
  for (const line of reuse.lines) console.log(`  · ${line}`);

  const code = await runMakeCli({
    project: verticalRoot,
    cwd: repoRoot,
    // The narration arrives pre-cast in the seeded audio (the dub is
    // baked into the parent's scene WAVs) — re-deciding would only
    // re-synthesize the character segments.
    voiceCast: "off",
    ...(imageSources === undefined ? {} : { sources: imageSources }),
    ...(opts.imageProvider !== undefined
      ? {
          imageProvider: opts.imageProvider as "minimax" | "mock" | "none",
        }
      : {}),
  });
  if (code !== 0) {
    console.error(
      `✗ vertical make failed (exit ${code}) — rerun \`video vertical ${opts.project}\``,
    );
    return code;
  }
  const duration = await probeDurationSec(masterPath);
  if (duration <= 0) {
    console.error(
      `Vertical master failed duration check (${duration}s, maximum ${SHORTS_CAP_SEC}s).`,
    );
    return 1;
  }
  if (duration > SHORTS_CAP_SEC) {
    // The narration can run longer than the scripted scene durations (the
    // Edge voice reads slower than planned), so a master lands a few
    // seconds over the cap. Trim to the last scene boundary that fits
    // instead of failing the whole render — measured 2026-11-23: a
    // 150 s script produced a 183.8 s master and the stage failed.
    const timings = await readSceneTimings(verticalRoot).catch(() => []);
    const window = selectShortsWindow(timings, duration, SHORTS_CAP_SEC);
    const boundary = Math.floor(window.end);
    // Cut on a scene edge when the render tracks the script. When the TTS
    // outran the scripted durations (183.8 s rendered from a 150 s script),
    // the boundaries are stale and cutting on one would drop a whole
    // scene — trim the tail instead.
    const cut =
      boundary > 0 && duration - boundary <= 15
        ? Math.min(boundary, SHORTS_CAP_SEC - 1)
        : SHORTS_CAP_SEC - 1;
    if (cut <= 0) {
      console.error(
        `Vertical master failed duration check (${duration}s, maximum ${SHORTS_CAP_SEC}s).`,
      );
      return 1;
    }
    try {
      await trimMaster(masterPath, cut);
    } catch (err) {
      console.error(
        `✗ could not trim the vertical master: ${(err as Error).message}`,
      );
      return 1;
    }
    const trimmed = await probeDurationSec(masterPath);
    if (trimmed <= 0 || trimmed > SHORTS_CAP_SEC) {
      console.error(
        `Vertical master failed duration check after trim (${trimmed}s, maximum ${SHORTS_CAP_SEC}s).`,
      );
      return 1;
    }
    await applyShortsCut(verticalRoot, trimmed);
    console.log(
      `  ! vertical master trimmed ${duration}s → ${trimmed}s (${SHORTS_CAP_SEC}s Shorts cap)`,
    );
  }
  console.log(`✓ vertical master: ${masterPath}`);
  // 阶段回执（2026-12-08）：竖版母带上账本（vertical-<lang>）。
  recordProgress(repoRoot, projectSlug, [
    editionPath[0] === "l10n" ? "vertical-en" : "vertical-zh",
  ]);
  syncStoreToCloudflareQuietly(repoRoot);
  return 0;
}

export function registerVertical(program: Command): void {
  program
    .command("vertical")
    .argument(
      "<project>",
      "project to re-render vertically: topic, folder name, path, or unique prefix",
    )
    .description(
      "native 1080x1920 vertical master of an existing film (re-renders scenes with vertical composition, correct captions/title/watermark)",
    )
    .option("--cwd <dir>", "repo root (default: current directory)")
    .option("--force", "re-render even when a vertical master already exists")
    .option(
      "--image-provider <provider>",
      "image provider for the vertical render (default: the project's own)",
    )
    .option(
      "--image-sources <mode>",
      "historical-picture retrieval for the vertical's scene images: on (default) | off — films assembled from pre-approved stills want off",
    )
    .action(
      async (
        project: string,
        opts: {
          cwd?: string;
          force?: boolean;
          imageProvider?: string;
          imageSources?: string;
        },
      ) => {
        process.exitCode = await runVertical({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.force === true ? { force: true } : {}),
          ...(opts.imageProvider !== undefined
            ? { imageProvider: opts.imageProvider }
            : {}),
          ...(opts.imageSources !== undefined
            ? { imageSources: opts.imageSources }
            : {}),
        });
      },
    );
}
