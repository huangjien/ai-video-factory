#!/usr/bin/env node
/**
 * Place the approved keyframes where `video make` looks for scene images —
 * assets/images/scene_N.jpg — together with the cache sidecar whose key
 * matches make's own computation, so the image stage adopts every frame
 * and spends nothing re-generating unapproved visuals.
 *
 *   node scripts/place-keyframes.mjs --project projects/<slug> [--image-provider minimax]
 *
 * Requires the keyframes to exist (scripts/keyframes.mjs) and the article
 * to carry the cast block; run make with --sources off afterwards so the
 * sourceDigest stays "" exactly as keyed here.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { project: undefined, imageProvider: "minimax" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project") args.project = argv[++i];
    else if (argv[i] === "--image-provider") args.imageProvider = argv[++i];
    else throw new Error(`unknown flag ${argv[i]}`);
  }
  if (args.project === undefined)
    throw new Error("usage: node scripts/place-keyframes.mjs --project projects/<slug>");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const projectRoot = path.resolve(repoRoot, args.project);

const draft = await import(path.join(repoRoot, "packages/draft/dist/index.js"));
const make = await import(path.join(repoRoot, "packages/make/dist/index.js"));
const visualCache = await import(path.join(repoRoot, "packages/make/dist/visual-cache.js"));
const generators = await import(path.join(repoRoot, "packages/media-generators/dist/index.js"));
const learn = await import(path.join(repoRoot, "packages/learn/dist/index.js"));
const { resolveSceneCast } = await import(
  path.join(repoRoot, "packages/make/dist/scene-cast.js")
);

const article = draft.parseArticle(
  readFileSync(path.join(projectRoot, "article.md"), "utf8"),
);
const imageStyle = draft.resolveImageStyle(article.frontmatter.image_style);
const wsRoot = make.workspaceRootFor(projectRoot);
const learned = wsRoot
  ? learn.promptRules(learn.loadLessonStore(wsRoot), "image-prompt")
  : "";
const imageDir = path.join(projectRoot, "assets/images");
const bakeManifest = await generators.loadBakeManifest(imageDir);
const size = visualCache.requestedImageSize(args.imageProvider, article.frontmatter.format ?? "landscape");

let placed = 0;
let missing = [];
for (let i = 0; i < article.scenes.length; i++) {
  const scene = article.scenes[i];
  const n = i + 1;
  const firstFrame = path.join(
    projectRoot,
    "assets/frames",
    `scene-${String(i + 1).padStart(2, "0")}-first.png`,
  );
  if (!existsSync(firstFrame)) {
    missing.push(`scene-${String(i + 1).padStart(2, "0")}`);
    continue;
  }
  const cast = resolveSceneCast(projectRoot, article, i);
  const key = visualCache.imageCacheKey({
    sceneNumber: n,
    visual: scene.visual ?? "",
    imageStyle,
    provider: args.imageProvider,
    learnedDigest: learn.rulesDigest(learned),
    promptRevision: draft.IMAGE_PROMPT_REVISION,
    bakeDigest: generators.bakeDigestFor(n, bakeManifest),
    sourceDigest: "",
    ...(cast === null ? {} : { castDigest: cast.digest }),
    width: size.width,
    height: size.height,
  });
  const imagePath = path.join(imageDir, `scene_${n}.jpg`);
  execFileSync("python3", [
    "-c",
    [
      "from PIL import Image",
      "import sys",
      "Image.open(sys.argv[1]).convert('RGB').save(sys.argv[2], 'JPEG', quality=92)",
    ].join("\n"),
    firstFrame,
    imagePath,
  ]);
  writeFileSync(
    visualCache.imageCacheSidecarPath(imagePath),
    JSON.stringify({ cacheKey: key, createdAt: new Date().toISOString() }, null, 2),
    "utf8",
  );
  placed++;
}
console.log(
  `✓ ${placed}/${article.scenes.length} scene images placed from approved keyframes` +
    (missing.length > 0 ? ` — missing frames: ${missing.join(", ")}` : ""),
);
if (missing.length > 0) process.exitCode = 1;
