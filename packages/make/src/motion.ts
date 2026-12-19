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
import { planMotion } from "./motion-plan.js";
import { animate, checkFrame } from "./motion-media.js";

const digest = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
export async function generateMotion(
  root: string,
  article: ParsedArticle,
  provider: VideoProvider = new MiniMaxH3VideoProvider(),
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
    const active =
      plan.dynamic &&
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
      writeFileSync(
        meta,
        JSON.stringify(
          { active, plan, key, hash: digest(readFileSync(result)) },
          null,
          2,
        ),
      );
      renameSync(result, out);
      logs.push(name + " generated " + plan.prompts.length + " clips");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return logs;
}
