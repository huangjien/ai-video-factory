#!/usr/bin/env node
/**
 * Keyframes for the manual-draft flow — the first and the last frame of
 * every shot listed in production/shots.json.
 *
 *   node scripts/keyframes.mjs --project projects/<slug> [--only scene-03,scene-04]
 *                               [--concurrency 6]
 *
 * Reads   production/shots.json   — the shot list (ids, entry/exit, frame paths)
 *         article.md              — frontmatter (cast, image_style, setting) + the scene visuals
 *         assets/characters/<id>/character.yaml — identity anchors + the approved sheet
 * Writes  assets/frames/<shot>-first.png / <shot>-last.png (1920×1080)
 *         assets/frames/<shot>-<frame>.prompt.txt — the prompt that was sent
 *         production/storyboard-review-v1.json — per frame: model, seconds, references, path
 *
 * The provider chain comes from config/llm.yaml. A shot with a character
 * sheet attached goes to the reference-capable providers first (generateWithChain
 * skips a provider that would ignore the reference); a shot without one starts
 * at minimax. Both fall back down the configured chain.
 *
 * The identity anchors come from the shot's cast binding — the same binding
 * `video make` resolves — so a frame and the film it belongs to cannot
 * disagree about who is in it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function parseArgs(argv) {
  const args = {
    project: undefined,
    only: undefined,
    concurrency: 6,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--project") args.project = argv[++i];
    else if (flag === "--only") args.only = new Set(argv[++i].split(","));
    else if (flag === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (flag === "--force") args.force = true;
    else throw new Error(`unknown flag ${flag}`);
  }
  if (args.project === undefined) {
    throw new Error(
      "usage: node scripts/keyframes.mjs --project projects/<slug>",
    );
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const projectRoot = path.resolve(repoRoot, args.project);

const draft = await import(path.join(repoRoot, "packages/draft/dist/index.js"));
const make = await import(path.join(repoRoot, "packages/make/dist/index.js"));
const { resolveSceneCast } = await import(
  path.join(repoRoot, "packages/make/dist/scene-cast.js")
);
const llm = await import(path.join(repoRoot, "packages/llm/dist/index.js"));

const { parseArticle, expandSceneBrief, resolveImageStyle } = draft;
const {
  buildCastBlock,
  createImageChain,
  generateWithChain,
  IMAGE_PROMPT_BUDGET,
} = make;
const { loadProviderConfig, mediaRouting, providerChain } = llm;

function chatProvider(name) {
  if (name === "minimax") return new llm.MiniMaxProvider();
  if (name === "glm") return new llm.GLMProvider();
  if (name === "openai") return new llm.OpenAIProvider();
  if (name === "gemini") return new llm.GeminiProvider();
  throw new Error(`unsupported visual provider ${name}`);
}

const shotsDoc = JSON.parse(
  readFileSync(path.join(projectRoot, "production/shots.json"), "utf8"),
);
const article = parseArticle(
  readFileSync(path.join(projectRoot, "article.md"), "utf8"),
);
/** A frame from an earlier run keeps its record (which model served it)
 *  — the review document is the cost record, and a resume must not
 *  rewrite it into "on-disk, model unknown". */
const reviewPath = path.join(
  projectRoot,
  "production/storyboard-review-v1.json",
);
const previousFrames = new Map(
  (existsSync(reviewPath)
    ? (JSON.parse(readFileSync(reviewPath, "utf8")).frames ?? [])
    : []
  ).map((frame) => [`${frame.shot}:${frame.frame}`, frame]),
);
const style = resolveImageStyle(article.frontmatter.image_style);
const visualRoute = loadProviderConfig().visual;
const promptProvider = chatProvider(visualRoute.primary);
const promptFallback =
  visualRoute.fallback && visualRoute.fallback !== visualRoute.primary
    ? chatProvider(visualRoute.fallback)
    : undefined;
const route = mediaRouting("scene_image");
const plainChain = createImageChain(providerChain(route));
// Reference shots follow the config's own reference_fallback chain
// (h3 → image-01 → the Cloudflare-hosted H3 gateway, whose neurons
// budget is separate from the drained Token Plan), with OpenAI kept as
// the last resort for the shots that outlive every plan.
const referenceChain = createImageChain([
  ...new Set([...providerChain(route, "minimax-h3", true), "openai"]),
]);
const framesDir = path.join(projectRoot, "assets/frames");
mkdirSync(framesDir, { recursive: true });

/** The frames go out at the film's raster; a provider's native size is
 *  snapped to it here, exactly as the render expects. */
function writeFrame(bytes, outPath) {
  const tmp = `${outPath}.tmp`;
  writeFileSync(tmp, bytes);
  try {
    execFileSync("python3", [
      "-c",
      [
        "from PIL import Image",
        "import sys",
        "im = Image.open(sys.argv[1]).convert('RGB')",
        "im = im.resize((1920, 1080), Image.LANCZOS)",
        "im.save(sys.argv[2])",
      ].join("\n"),
      tmp,
      outPath,
    ]);
  } finally {
    // The resized frame is written; the raw provider bytes are spent
    // disk unless they go. 116 frames × ~3 MB is 340 MB of leak.
    rmSync(tmp, { force: true });
  }
}

const jobs = [];
for (const shot of shotsDoc.shots) {
  if (args.only !== undefined && !args.only.has(shot.id)) continue;
  const index = article.scenes.findIndex((s) => s.id === shot.scene);
  if (index < 0)
    throw new Error(`${shot.id}: no scene ${shot.scene} in article.md`);
  const scene = article.scenes[index];
  const cast = resolveSceneCast(projectRoot, article, index);
  for (const frame of ["first", "last"]) {
    const state =
      frame === "first"
        ? `Opening frame of the shot — at this exact moment: ${shot.entry}`
        : `Closing frame of the shot — at this exact moment: ${shot.exit}`;
    jobs.push({ shot, frame, scene, index, cast, state });
  }
}

const records = [];
const failures = [];
let cursor = 0;
async function worker() {
  for (;;) {
    const job = jobs[cursor++];
    if (job === undefined) return;
    const { shot, frame, scene, cast, state } = job;
    const outPath = path.join(
      projectRoot,
      frame === "first"
        ? shot.generation.first_frame
        : shot.generation.last_frame,
    );
    if (existsSync(outPath) && args.force !== true) {
      // A frame from an earlier (partial) run — it counts, and a re-run
      // never pays for it twice. Its record (which model served it)
      // carries over from the previous review document.
      const prior = previousFrames.get(`${shot.id}:${frame}`);
      records.push(
        prior ?? {
          shot: shot.id,
          frame,
          model: "on-disk (previous run)",
          references: cast?.references?.length ?? 0,
          path: path.relative(repoRoot, outPath),
        },
      );
      console.log(`· ${shot.id} ${frame} — already on disk, skipped`);
      continue;
    }
    mkdirSync(path.dirname(outPath), { recursive: true });
    const started = Date.now();
    const sceneInput = {
      id: `${shot.id}-${frame}`,
      visual: `${scene.visual}\n${state}`,
      caption: scene.caption,
      narration: scene.narration,
      ...(scene.characters !== undefined
        ? { characters: scene.characters }
        : {}),
    };
    const context = {
      style,
      ...(article.frontmatter.setting !== undefined
        ? { setting: article.frontmatter.setting }
        : {}),
      ...(article.frontmatter.format !== undefined
        ? { format: article.frontmatter.format }
        : {}),
      ...(cast === null
        ? {}
        : {
            identities: cast.identities,
            trailingBlockReserve: buildCastBlock(
              cast.identities,
              IMAGE_PROMPT_BUDGET,
            ).length,
          }),
    };
    let prompt;
    let expander;
    try {
      const result = await expandSceneBrief(
        sceneInput,
        promptProvider,
        context,
        promptFallback,
      );
      prompt = result.prompt;
      expander = result.providerName;
    } catch (err) {
      // The raw visual line plus the style contract is still a usable
      // prompt — the pipeline falls back the same way.
      prompt = `${scene.visual}\n${state}`;
      expander = `fallback: ${String(err?.message ?? err).slice(0, 60)}`;
    }
    if (cast !== null) {
      prompt += "\n" + buildCastBlock(cast.identities, IMAGE_PROMPT_BUDGET);
    }
    const references = cast?.references ?? [];
    const chain = references.length > 0 ? referenceChain : plainChain;
    try {
      const result = await generateWithChain(chain, {
        prompt,
        width: 1920,
        height: 1080,
        ...(references.length > 0 ? { referenceImages: references } : {}),
      });
      writeFrame(result.bytes, outPath);
      writeFileSync(outPath.replace(/\.png$/, ".prompt.txt"), prompt, "utf8");
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      records.push({
        shot: shot.id,
        frame,
        model: result.servedBy,
        references: references.length,
        duration_s: seconds,
        expander,
        path: path.relative(repoRoot, outPath),
      });
      console.log(
        `✓ ${shot.id} ${frame} — ${result.servedBy} (${seconds}s, ${references.length} ref)`,
      );
    } catch (err) {
      const message = String(err?.message ?? err);
      failures.push({ job, error: message.slice(0, 300) });
      console.error(`✗ ${shot.id} ${frame} — ${message.slice(0, 120)}`);
    }
  }
}

await Promise.all(
  Array.from({ length: Math.max(1, args.concurrency) }, () => worker()),
);

// The providers answer 429 intermittently when a plan window is nearly
// drained (observed: the same OpenAI account 429'd one shot and served the
// next), so every failure gets one sequential retry before it is reported.
for (const failure of failures.splice(0)) {
  const job = failure.job;
  const { shot, frame, scene, cast } = job;
  const outPath = path.join(
    projectRoot,
    frame === "first"
      ? shot.generation.first_frame
      : shot.generation.last_frame,
  );
  if (existsSync(outPath)) continue;
  const started = Date.now();
  const references = cast?.references ?? [];
  const chain = references.length > 0 ? referenceChain : plainChain;
  try {
    console.log(`↻ retry ${shot.id} ${frame}`);
    const sceneInput = {
      id: `${shot.id}-${frame}`,
      visual: `${scene.visual}\n${
        frame === "first"
          ? `Opening frame of the shot — at this exact moment: ${shot.entry}`
          : `Closing frame of the shot — at this exact moment: ${shot.exit}`
      }`,
      caption: scene.caption,
      narration: scene.narration,
      ...(scene.characters !== undefined
        ? { characters: scene.characters }
        : {}),
    };
    const { prompt } = await expandSceneBrief(
      sceneInput,
      promptProvider,
      {
        style,
        ...(article.frontmatter.setting !== undefined
          ? { setting: article.frontmatter.setting }
          : {}),
        ...(article.frontmatter.format !== undefined
          ? { format: article.frontmatter.format }
          : {}),
        ...(cast === null
          ? {}
          : {
              identities: cast.identities,
              trailingBlockReserve: buildCastBlock(
                cast.identities,
                IMAGE_PROMPT_BUDGET,
              ).length,
            }),
      },
      promptFallback,
    ).then((r) => {
      let p = r.prompt;
      if (cast !== null)
        p += "\n" + buildCastBlock(cast.identities, IMAGE_PROMPT_BUDGET);
      return { prompt: p };
    });
    const result = await generateWithChain(chain, {
      prompt,
      width: 1920,
      height: 1080,
      ...(references.length > 0 ? { referenceImages: references } : {}),
    });
    writeFrame(result.bytes, outPath);
    writeFileSync(outPath.replace(/\.png$/, ".prompt.txt"), prompt, "utf8");
    records.push({
      shot: shot.id,
      frame,
      model: result.servedBy,
      references: references.length,
      duration_s: ((Date.now() - started) / 1000).toFixed(1),
      path: path.relative(repoRoot, outPath),
    });
    console.log(`✓ ${shot.id} ${frame} — ${result.servedBy} (retry)`);
  } catch (err) {
    const message = String(err?.message ?? err);
    failures.push({ shot: shot.id, frame, error: message.slice(0, 300) });
    console.error(`✗ ${shot.id} ${frame} — ${message.slice(0, 120)}`);
  }
}

records.sort((a, b) =>
  a.shot === b.shot
    ? a.frame.localeCompare(b.frame)
    : a.shot.localeCompare(b.shot),
);
const byModel = new Map();
for (const record of records) {
  byModel.set(record.model, (byModel.get(record.model) ?? 0) + 1);
}
const PRICE = {
  openai: { price: 0.0203, source: "https://platform.openai.com/docs/pricing" },
  minimax: {
    price: 0.0196,
    source: "https://platform.minimax.io/docs/pricing",
  },
};
const models = [...byModel.entries()].map(([model, generated]) => {
  const known = PRICE[model];
  return {
    model,
    generated,
    ...(known === undefined
      ? { estimated_usd: null, note: "单价未披露（Token Plan 窗口内）" }
      : {
          estimated_usd: Number((known.price * generated).toFixed(4)),
          official_pricing: known.source,
        }),
  };
});
const estimated = models.reduce((sum, m) => sum + (m.estimated_usd ?? 0), 0);
const doc = {
  version: 1,
  shots: new Set(records.map((r) => r.shot)).size,
  displayed_frames: records.length,
  models,
  estimated_usd: Number(estimated.toFixed(4)),
  actual_charge: "未能核实",
  frames: records,
  ...(failures.length > 0 ? { failed: failures } : {}),
};
writeFileSync(
  path.join(projectRoot, "production/storyboard-review-v1.json"),
  JSON.stringify(doc, null, 2),
  "utf8",
);
console.log(
  `✓ ${records.length} frames across ${doc.shots} shots → production/storyboard-review-v1.json (estimated $${doc.estimated_usd})` +
    (failures.length > 0
      ? ` — ${failures.length} frame(s) failed, re-run to fill them`
      : ""),
);
if (failures.length > 0) process.exitCode = 1;
