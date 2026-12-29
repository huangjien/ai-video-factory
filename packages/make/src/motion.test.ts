import { inspectClip } from "./motion-qa.js";
import { it, expect, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { ParsedArticle } from "@video/draft";
import { generateMotion } from "./motion.js";
import { planMotion } from "./motion-plan.js";
import { projectReferences } from "./project-references.js";

it("keeps diagrams static and locks portrait motion", () => {
  expect(planMotion("行星旋转示意图", "", 6).dynamic).toBe(false);
  const plan = planMotion("居民走向住宅", "水墨", 6);
  expect(plan.camera.lens).toBe("50mm");
  expect(plan.prompts[0]).toMatch(/0-2s.*2-4s.*4-6s/);
  expect(plan.negative).toHaveLength(5);
});

it("motion:true forces a static-verb scene and the budget skips the rest", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "motion-budget-"));
  try {
    for (const dir of ["storyboard", "assets/images"])
      mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard/storyboard.yaml"),
      JSON.stringify({
        project: { width: 640, height: 360 },
        scenes: [
          {
            id: "scene-01",
            duration: 10,
            motion: true,
            visual: { component: "ImageBackground" },
          },
          {
            id: "scene-02",
            duration: 10,
            motion: true,
            visual: { component: "ImageBackground" },
          },
        ],
      }),
    );
    const frame = (n: number) =>
      path.join(root, `assets/images/scene_${n}.jpg`);
    const create = (input: string, target: string, frames: number) =>
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        input + ":s=640x360:r=5",
        "-frames:v",
        String(frames),
        target,
      ]);
    create("testsrc2=d=5", frame(1), 1);
    create("testsrc2=d=5", frame(2), 1);
    const clip = path.join(root, "sample.mp4");
    create("testsrc2=d=5", clip, 25);
    // Both visuals lack motion verbs — only `motion: true` puts them in.
    const article = {
      frontmatter: {},
      scenes: [
        { visual: "宅门前的石狮", motion: true },
        { visual: "庭院深锁", motion: true },
      ],
    } as unknown as ParsedArticle;
    const generate = vi.fn(async () => ({
      bytes: readFileSync(clip),
      contentType: "video/mp4" as const,
    }));
    // 10 s per scene (two 5 s clips); the cap admits the first only.
    const logs = await generateMotion(
      root,
      article,
      { name: "test", generate },
      { budgetSec: 10 },
    );
    expect(logs).toContain("scene_2 skipped: motion budget 10/10s (needs 10s)");
    expect(logs).toContain("motion budget: 10/10s");
    expect(existsSync(path.join(root, "assets/ai-video/scene_1.mp4"))).toBe(
      true,
    );
    expect(existsSync(path.join(root, "assets/ai-video/scene_2.mp4"))).toBe(
      false,
    );
    expect(generate).toHaveBeenCalledTimes(
      JSON.parse(
        readFileSync(
          path.join(root, "assets/ai-video/scene_1.mp4.motion.json"),
          "utf8",
        ),
      ).plan.prompts.length,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("checks frames before spending, chains clips, caches and preserves external files", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "motion-"));
  try {
    for (const dir of ["storyboard", "assets/images", "assets/references"])
      mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard/storyboard.yaml"),
      JSON.stringify({
        project: { width: 640, height: 360 },
        scenes: [
          {
            id: "scene-01",
            duration: 10,
            visual: { component: "ImageBackground" },
          },
        ],
      }),
    );
    const frame = path.join(root, "assets/images/scene_1.jpg");
    const clip = path.join(root, "sample.mp4");
    function create(input: string, target: string, frames: number) {
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        input + ":s=640x360:r=5",
        "-frames:v",
        String(frames),
        target,
      ]);
    }
    create("color=c=black", frame, 1);
    const article = {
      frontmatter: {},
      scenes: [{ visual: "薄雾漂过住宅" }],
    } as ParsedArticle;
    const generate = vi.fn(async () => ({
      bytes: readFileSync(clip),
      contentType: "video/mp4" as const,
    }));
    const run = () => generateMotion(root, article, { name: "test", generate });
    await expect(run()).rejects.toThrow("Blank");
    expect(generate).not.toHaveBeenCalled();
    create("testsrc2=d=5", frame, 1);
    create("testsrc2=d=5", clip, 25);
    create(
      "testsrc2=d=5",
      path.join(root, "assets/references/style-master.png"),
      1,
    );
    expect(projectReferences(root).key()).toContain(":refs:");
    generate.mockResolvedValueOnce({
      bytes: Buffer.from("broken"),
      contentType: "video/mp4",
    });
    await run();
    expect(await run()).toEqual(["scene_1 cached"]);
    expect(generate).toHaveBeenCalledTimes(3);
    const out = path.join(root, "assets/ai-video/scene_1.mp4");
    expect(
      Number(
        execFileSync("ffprobe", [
          "-v",
          "error",
          "-show_entries",
          "format=duration",
          "-of",
          "csv=p=0",
          out,
        ]),
      ),
    ).toBeGreaterThanOrEqual(10);
    const reports = () => JSON.parse(readFileSync(out + ".qa.json", "utf8"));
    expect(reports().map((r: { attempt: number }) => r.attempt)).toEqual([
      1, 2, 1,
    ]);
    const original = readFileSync(out);
    article.scenes[0]!.visual = "薄雾漂过城市";
    create("smptebars=d=5", clip, 25);
    expect(inspectClip(clip, frame, 5, 640, 360).issues).toContain(
      "frozen motion",
    );
    create("color=c=black:d=5", clip, 25);
    await expect(run()).rejects.toThrow("blank frames");
    expect(reports()).toHaveLength(2);
    expect(generate).toHaveBeenCalledTimes(5);
    expect(readFileSync(out).equals(original)).toBe(true);
    writeFileSync(out, "external");
    await run();
    expect(readFileSync(out, "utf8")).toBe("external");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
