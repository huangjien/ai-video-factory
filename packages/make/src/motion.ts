import { qaSettings } from "./motion-qa.js";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { parse } from "yaml";
import type { ParsedArticle } from "@video/draft";
import {
  MiniMaxH3VideoProvider,
  type VideoProvider,
} from "@video/media-generators";
import { readSceneSource } from "@video/image-sources";
import { planMotion, type MotionPlan } from "./motion-plan.js";
import { animate, checkFrame, ff } from "./motion-media.js";

const digest = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
export async function generateMotion(
  root: string,
  article: ParsedArticle,
  provider: VideoProvider = new MiniMaxH3VideoProvider(),
  options: { budgetSec?: number | undefined } = {},
) {
  const settings = qaSettings();
  const board = parse(
    readFileSync(path.join(root, "storyboard/storyboard.yaml"), "utf8"),
  );
  const { width, height } = board.project;
  const dir = path.join(root, "assets/ai-video"),
    images = path.join(root, "assets/images");
  mkdirSync(dir, { recursive: true });
  const logs: string[] = [];
  // Pre-pass: candidates in article order. A scene animates when the plan
  // is dynamic OR the author forced it (`motion: true` — the climax scenes
  // a film wants moving even without motion verbs in the visual). Planned
  // generated seconds = clips × per-clip duration; the clips stitch back
  // to the scene's length.
  type Candidate = {
    index: number;
    scene: (typeof board.scenes)[number];
    plan: MotionPlan;
    key: string;
    seconds: number;
    forced: boolean;
    out: string;
    meta: string;
    name: string;
  };
  const candidates: Candidate[] = [];
  for (const [index, scene] of board.scenes.entries()) {
    const n = Number(scene.id.match(/scene[-_]?(\d+)/)?.[1] ?? index + 1);
    const name = "scene_" + n;
    const out = path.join(dir, name + ".mp4"),
      meta = out + ".motion.json";
    const old = existsSync(meta)
      ? JSON.parse(readFileSync(meta, "utf8"))
      : null;
    if (existsSync(out) && old?.hash !== digest(readFileSync(out))) continue;
    const visual = article.scenes[index]?.visual ?? "";
    const plan = planMotion(
      visual,
      article.frontmatter.image_style ?? "",
      scene.duration,
    );
    const forced = scene.motion === true;
    const active =
      (plan.dynamic || forced) &&
      scene.visual?.component === "ImageBackground" &&
      !existsSync(path.join(root, "assets/video", name + ".mp4")) &&
      readSceneSource(images, n)?.mode !== "direct";
    const frame = path.join(images, "scene_" + (index + 1) + ".jpg");
    const key = active
      ? digest(
          JSON.stringify([
            plan,
            width,
            height,
            provider.name,
            settings.revision,
            settings.reviewer,
            settings.reviewer ? process.env.MOTION_REVIEW_MODEL : "",
            digest(readFileSync(frame)),
          ]),
        )
      : "";
    if (active && old?.key === key && existsSync(out)) {
      logs.push(name + " cached");
      continue;
    }
    if (!active) {
      if (existsSync(out)) rmSync(out);
      writeFileSync(meta, JSON.stringify({ active, plan }, null, 2));
      logs.push(name + " static or external");
      continue;
    }
    candidates.push({
      index,
      scene,
      plan,
      key,
      seconds: plan.prompts.length * plan.durationSec,
      forced,
      out,
      meta,
      name,
    });
  }
  // Budget: forced scenes (`motion: true`) admit first — the named climax
  // beats must not lose their slot to a regex-dynamic middle scene — then
  // the rest in article order. A scene that would blow the cap is skipped
  // without a receipt, so a later, larger budget picks it up.
  const budget = options.budgetSec;
  let used = 0;
  const admitted = new Set<number>();
  for (const c of [...candidates].sort(
    (a, b) => Number(b.forced) - Number(a.forced) || a.index - b.index,
  )) {
    if (budget !== undefined && used + c.seconds > budget) {
      logs.push(
        `${c.name} skipped: motion budget ${used}/${budget}s (needs ${c.seconds}s)`,
      );
      continue;
    }
    used += c.seconds;
    admitted.add(c.index);
  }
  for (const c of candidates.filter((x) => admitted.has(x.index))) {
    const { index, scene, plan, key, out, meta, name } = c;
    const active = true;
    const frame = path.join(images, "scene_" + (index + 1) + ".jpg");
    checkFrame(frame, width, height);
    const tmp = mkdtempSync(path.join(dir, ".motion-"));
    try {
      const result = await animate(
        tmp,
        readFileSync(frame),
        plan,
        provider,
        width,
        height,
        settings,
        out + ".qa.json",
      );
      // Delivery contract (validate-project): project frame size, silent,
      // full scene coverage. Providers return their native resolution and
      // (muse) an audio track — normalize before anything reads the clip.
      ff(
        "-i",
        result,
        "-vf",
        `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`,
        "-an",
        "-c:v",
        "libx264",
        "-crf",
        "17",
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        out,
      );
      rmSync(result, { force: true });
      // Provenance sidecar (scene-ai-video/1): the validator refuses an
      // AI clip on screen without a record of model + prompt + cost.
      writeFileSync(
        out.replace(/\.mp4$/, ".source.json"),
        JSON.stringify(
          {
            schema: "scene-ai-video/1",
            model: provider.name,
            prompt: plan.prompts.join("\n---\n"),
            seconds: plan.prompts.length * plan.durationSec,
            ...(provider.name === "meta-muse-video"
              ? {
                  cost_usd: Number(
                    (plan.prompts.length * plan.durationSec * 0.08).toFixed(2),
                  ),
                }
              : {}),
            generated_at: new Date().toISOString(),
          },
          null,
          2,
        ),
      );
      writeFileSync(
        meta,
        JSON.stringify(
          { active, plan, key, hash: digest(readFileSync(out)) },
          null,
          2,
        ),
      );
      logs.push(name + " generated " + plan.prompts.length + " clips");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (budget !== undefined) {
    const rate =
      provider.name === "meta-muse-video" || provider.name === "meta-muse"
        ? 0.08
        : undefined;
    const cost = rate === undefined ? "" : ` ($${(used * rate).toFixed(2)})`;
    logs.push(`motion budget: ${used}/${budget}s${cost}`);
  }
  return logs;
}
