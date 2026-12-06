import { selectVideoProvider } from "./video-routing.js";
import { Option, type Command } from "commander";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import {
  generateSceneVisuals,
  parseImageSourcesMode,
  readVisualsCheckpoint,
  rejectVisualsScene,
  writeVisualsCheckpoint,
  imageSceneNumbers,
  resolveImageProvider,
  type ImageSourcesMode,
} from "@video/make";
import { buildContactSheet } from "@video/media-generators";
import {
  defaultModel,
  mediaRouting,
  providerChain,
  MiniMaxProvider,
} from "@video/llm";
import {
  CloudflareH3LiteVideoProvider,
  MiniMaxH3VideoProvider,
} from "@video/media-generators";
import { parseArticleWithRecovery } from "@video/draft";
import { generateSceneClips } from "@video/make";
import { resolveProjectDir } from "./project-path.js";

/**
 * `video visuals` (v0.8 visual-guardrails plan, G3/G4): generate scene
 * images + a Pillow contact sheet for human review; per-scene rejection
 * force-regenerates on the next run; `video approve visuals` freezes the
 * current set into checkpoints/visuals.yaml, which `video make` enforces
 * when article.md sets `require_visual_approval: true`.
 */

export interface VisualsOptions {
  project: string;
  cwd?: string;
  imageProvider?:
    "minimax" | "minimax-h3" | "openai" | "gemini" | "mock" | "none";
  fake?: boolean;
  /** Historical-picture retrieval: auto (default) | off. */
  sources?: ImageSourcesMode;
  rejectScene?: number;
  reason?: string;
  cols?: number;
  /** Generate per-scene AI clips (multi-beat, H3 flagship) after images. */
  clipBeats?: boolean;
  videoProvider?: "minimax-h3" | "cloudflare-h3-lite";
  /** Restrict clip generation to these 1-based scene numbers. */
  clipScenes?: number[];
  /** Contact-sheet runner override (tests inject a fail-fast bin). */
  pythonBin?: string;
}

export async function runVisualsCli(opts: VisualsOptions): Promise<number> {
  if (opts.videoProvider && !opts.clipBeats) {
    console.error("--video-provider requires --clip-beats");
    return 1;
  }
  const resolved = resolveProjectDir(opts.project, opts.cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const projectRoot = resolved.root;
  const articlePath = path.join(projectRoot, "article.md");
  if (!existsSync(articlePath)) {
    console.error(`visuals: article.md not found at ${articlePath}`);
    return 1;
  }
  const article = parseArticleWithRecovery(
    readFileSync(articlePath, "utf8"),
  ).article;

  // Rejection path: mark the scene + delete its jpg/sidecar so the next
  // generate pass (this run, below) must recreate it.
  if (opts.rejectScene !== undefined) {
    if (!opts.reason || opts.reason.trim() === "") {
      console.error('visuals: --reject requires --reason "<why>"');
      return 1;
    }
    if (readVisualsCheckpoint(projectRoot) === null) {
      console.error(
        "visuals: no approved checkpoint to reject against — run `video visuals <project>` and `video approve visuals <project>` first",
      );
      return 1;
    }
    rejectVisualsScene(projectRoot, opts.rejectScene, opts.reason.trim());
    const imageDir = path.join(projectRoot, "assets", "images");
    const jpg = path.join(imageDir, `scene_${opts.rejectScene}.jpg`);
    await rm(jpg, { force: true });
    await rm(`${jpg.replace(/\.jpg$/, "")}.cache.json`, { force: true });
    console.log(
      `✓ scene_${opts.rejectScene} rejected (${opts.reason.trim()}) — regenerating below`,
    );
  }

  const provider = resolveImageProvider(
    opts.fake,
    opts.imageProvider,
    article.frontmatter.image_provider,
  );
  if (provider !== "none") {
    console.log(`▷ generate-visuals (${provider})`);
    const outputs = await generateSceneVisuals(projectRoot, article, {
      provider,
      onEvent: (e) => {
        if (e.kind === "start") console.error(`  ⏳ ${e.label}`);
      },
      ...(opts.sources !== undefined ? { sources: opts.sources } : {}),
    });
    for (const o of outputs) console.log(`  · ${o}`);
  } else {
    console.log("▷ generate-visuals skipped (--fake / provider none)");
  }

  // Multi-beat AI clips (H3 flagship, keyframe as character reference).
  // Spend-heavy: opt-in via --clip-beats, subset via --clip-scenes.
  if (opts.clipBeats && provider !== "none") {
    const beatProvider = new MiniMaxProvider();
    const videoProvider = selectVideoProvider(
      providerChain(mediaRouting("clip_beats"), opts.videoProvider),
    );
    const clipProvider =
      videoProvider === "cloudflare-h3-lite"
        ? new CloudflareH3LiteVideoProvider()
        : new MiniMaxH3VideoProvider();
    console.log(`▷ generate-scene-clips (${clipProvider.name}, multi-beat)`);
    const clipLines = await generateSceneClips({
      projectRoot,
      article,
      beatProvider,
      videoProvider: clipProvider,
      videoModel: defaultModel("video", videoProvider),
      ...(opts.clipScenes !== undefined ? { onlyScenes: opts.clipScenes } : {}),
      ...(article.frontmatter.image_style !== undefined
        ? { imageStyle: article.frontmatter.image_style }
        : {}),
      onLog: (line) => console.error(`  ⏳ ${line}`),
    });
    for (const line of clipLines) console.log(`  · ${line}`);
  }

  // Contact sheet over whatever images exist now.
  const imageDir = path.join(projectRoot, "assets", "images");
  const captions: Record<string, string> = {};
  article.scenes.forEach((scene, i) => {
    captions[`scene_${i + 1}`] = scene.caption ?? "";
  });
  const sheet = await buildContactSheet({
    imagesDir: imageDir,
    outPath: path.join(imageDir, "contact-sheet.png"),
    captions,
    ...(opts.cols !== undefined ? { cols: opts.cols } : {}),
    ...(opts.pythonBin !== undefined ? { pythonBin: opts.pythonBin } : {}),
  });
  if (sheet.ok) {
    console.log(
      `✓ contact sheet: ${path.relative(projectRoot, sheet.outPath)}`,
    );
  } else {
    console.error(`! contact sheet failed: ${sheet.error}`);
  }

  const nums = imageSceneNumbers(projectRoot);
  const checkpoint = readVisualsCheckpoint(projectRoot);
  const gateOn = article.frontmatter["require_visual_approval"] === true;
  if (gateOn) {
    if (checkpoint === null) {
      console.log(
        `\nnext: review the sheet, fix with \`video visuals <project> --reject <n> --reason "…"\`, then approve:`,
      );
      console.log(`  video approve visuals ${opts.project}`);
    } else {
      console.log(
        `\nnext: \`video approve visuals ${opts.project}\` to freeze this set (make enforces it)`,
      );
    }
  } else {
    console.log(
      `\n${nums.length} scene image(s). Gate is OFF — add \`require_visual_approval: true\` to article.md frontmatter to have make enforce approval.`,
    );
  }
  return 0;
}

/** `video approve visuals` — freeze the current image set (G4). */
export async function approveVisualsCheckpointCli(
  project: string,
  cwd?: string,
): Promise<number> {
  const resolved = resolveProjectDir(project, cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const projectRoot = resolved.root;
  const nums = imageSceneNumbers(projectRoot);
  if (nums.length === 0) {
    console.error(
      `approve visuals: no scene images in ${path.join(projectRoot, "assets", "images")} — run \`video visuals ${project}\` first`,
    );
    return 1;
  }
  const checkpoint = writeVisualsCheckpoint(projectRoot);
  console.log(
    `✓ approved ${Object.keys(checkpoint.scenes).length} scene image(s) → ${path.relative(projectRoot, path.join(projectRoot, "checkpoints", "visuals.yaml"))}`,
  );
  return 0;
}

export function registerVisuals(program: Command): void {
  program
    .command("visuals")
    .argument(
      "<project>",
      "project: topic, folder name, path, or unique prefix",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--image-provider <provider>",
      "image provider: minimax (default) | minimax-h3 | openai | gemini | mock | none",
    )
    .option(
      "--image-sources <mode>",
      "historical-picture retrieval: on (default) | off",
    )
    .option(
      "--clip-beats",
      "after images, generate per-scene AI clips (multi-beat)",
    )
    .addOption(
      new Option(
        "--video-provider <name>",
        "clip generation provider (default minimax-h3)",
      ).choices(["minimax-h3", "cloudflare-h3-lite"]),
    )
    .option(
      "--clip-scenes <n,n>",
      "restrict --clip-beats to these scene numbers, 1-based (e.g. 1,12)",
    )
    .option("--fake", "skip generation (contact sheet over existing images)")
    .option(
      "--reject <scene>",
      "scene NUMBER to reject (force-regenerates this run)",
      (v) => {
        const n = parseInt(v, 10);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(
            `--reject must be a positive scene number, got: ${v}`,
          );
        }
        return n;
      },
    )
    .option("--reason <text>", "why the rejected scene is rejected")
    .option("--cols <n>", "contact sheet columns (default 4)", (v) =>
      parseInt(v, 10),
    )
    .action(
      async (
        project: string,
        opts: {
          cwd?: string;
          imageProvider?:
            "minimax" | "minimax-h3" | "openai" | "gemini" | "mock" | "none";
          fake?: boolean;
          imageSources?: string;
          clipBeats?: boolean;
          videoProvider?: VisualsOptions["videoProvider"];
          clipScenes?: string;
          reject?: number;
          reason?: string;
          cols?: number;
        },
      ) => {
        const sources = parseImageSourcesMode(opts.imageSources);
        const clipScenes = opts.clipScenes
          ? opts.clipScenes
              .split(",")
              .map((v) => parseInt(v.trim(), 10))
              .filter((n) => Number.isInteger(n) && n >= 1)
          : undefined;
        process.exitCode = await runVisualsCli({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.imageProvider !== undefined
            ? { imageProvider: opts.imageProvider }
            : {}),
          ...(opts.fake !== undefined ? { fake: opts.fake } : {}),
          ...(sources !== undefined ? { sources } : {}),
          ...(opts.clipBeats !== undefined
            ? { clipBeats: opts.clipBeats }
            : {}),
          ...(opts.videoProvider ? { videoProvider: opts.videoProvider } : {}),
          ...(clipScenes !== undefined && clipScenes.length > 0
            ? { clipScenes }
            : {}),
          ...(opts.reject !== undefined ? { rejectScene: opts.reject } : {}),
          ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
          ...(opts.cols !== undefined ? { cols: opts.cols } : {}),
        });
      },
    );
}
