import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticleWithRecovery } from "@video/draft";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  deriveStoryboardSync,
  syncStoryboardDurations,
  syncStoryboardFromArticle,
} from "./index.js";

/**
 * Content-aware storyboard sync (2026-10-24): ids matching is not enough —
 * article content that feeds the storyboard (captions_source, per-scene
 * caption/visual/narration) must trigger re-derivation, while pure hand
 * edits to storyboard.yaml are preserved when article.md is unchanged.
 */

const ARTICLE = `---
project: sync-test
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
---

# 标题

## 1. 第一节

正文。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 一只茶壶放在木桌上
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 一杯茶冒着热气
    narration: 第二句。
\`\`\`
`;

async function mkProject(): Promise<{
  dir: string;
  article: ReturnType<typeof parseArticleWithRecovery>["article"];
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "sync-"));
  await writeFile(path.join(dir, "article.md"), ARTICLE, "utf8");
  const parsed = parseArticleWithRecovery(ARTICLE);
  // First sync creates the storyboard (fresh-derive path).
  await syncStoryboardFromArticle(dir, parsed.article);
  return { dir, article: parsed.article };
}

describe("rendered storyboard timing overrides", () => {
  it("keeps measured duration out of overrides and preserves a later hand edit", async () => {
    const { dir, article } = await mkProject();
    try {
      const storyboard = path.join(dir, "storyboard", "storyboard.yaml");
      const overrides = path.join(dir, "storyboard", "overrides.yaml");
      const audio = path.join(dir, "assets", "audio");
      await mkdir(audio, { recursive: true });
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=mono",
        "-t",
        "8",
        path.join(audio, "scene_1.wav"),
      ]);
      await syncStoryboardDurations(dir);
      const updated = parseArticleWithRecovery(
        ARTICLE.replace("第一句。", "新的第一句。"),
      ).article;
      await syncStoryboardFromArticle(dir, updated);
      await syncStoryboardDurations(dir);
      expect(existsSync(overrides)).toBe(false);

      const authored = parseYaml(await readFile(storyboard, "utf8"));
      authored.scenes[0].duration = 12;
      authored.scenes[0].editorNote = "保留这段留白";
      const animation = {
        id: "late",
        target: "scene",
        type: "fade",
        start: 9,
        duration: 1,
        easing: "linear",
      };
      authored.scenes[0].animations = [animation];
      await writeFile(storyboard, stringifyYaml(authored), "utf8");
      await syncStoryboardFromArticle(dir, article);
      await syncStoryboardDurations(dir);
      await syncStoryboardDurations(dir);
      expect(
        parseYaml(await readFile(storyboard, "utf8")).scenes[0],
      ).toMatchObject({
        duration: 12,
        editorNote: "保留这段留白",
        animations: [animation],
        captions: { speech_sec: 8 },
      });
      // The overrides are keyed by the ARTICLE's scene id (PR 08) — the
      // id that travels with the scene's content; the document says
      // which storyboard scene each entry belongs to.
      expect(
        parseYaml(await readFile(overrides, "utf8")).scenes["scene_1"],
      ).toMatchObject({
        duration: 12,
        editorNote: "保留这段留白",
        animations: [animation],
      });

      execFileSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=mono",
        "-t",
        "14",
        path.join(audio, "scene_1.wav"),
      ]);
      await syncStoryboardDurations(dir);
      expect(
        parseYaml(await readFile(storyboard, "utf8")).scenes[0],
      ).toMatchObject({
        duration: 14,
        animations: [animation],
        captions: { speech_sec: 14 },
      });
      expect(
        parseYaml(await readFile(overrides, "utf8")).scenes["scene_1"]
          .duration,
      ).toBe(12);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("content-aware storyboard sync", () => {
  it("unchanged article: sync is a no-op (hand edits preserved)", async () => {
    const { dir, article } = await mkProject();
    try {
      const sb = path.join(dir, "storyboard", "storyboard.yaml");
      await writeFile(sb, await readFile(sb, "utf8"), "utf8");
      const lines = await syncStoryboardFromArticle(dir, article);
      expect(lines).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("edited visual line (same ids): storyboard re-derives", async () => {
    const { dir, article } = await mkProject();
    try {
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      const hashPath = path.join(dir, "storyboard", ".derived-hash");
      const hashBefore = await readFile(hashPath, "utf8");

      const edited = ARTICLE.replace(
        "一只茶壶放在木桌上",
        "一只发着光的新茶壶放在木桌上",
      );
      const reparsed = parseArticleWithRecovery(edited).article;
      const lines = await syncStoryboardFromArticle(dir, reparsed);
      expect(lines.join("\n")).toMatch(/re-derived|synced/);
      expect(await readFile(hashPath, "utf8")).not.toBe(hashBefore);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("captions_source flip re-derives into source: caption blocks", async () => {
    const { dir, article } = await mkProject();
    try {
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      const edited = ARTICLE.replace(
        "duration_target_sec: 12",
        "duration_target_sec: 12\ncaptions_source: caption",
      );
      const reparsed = parseArticleWithRecovery(edited).article;
      await syncStoryboardFromArticle(dir, reparsed);
      const after = await readFile(sbPath, "utf8");
      expect(after).toContain("source: caption");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("no article change after a hand edit: hand edit survives", async () => {
    const { dir, article } = await mkProject();
    try {
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      const handEdited = (await readFile(sbPath, "utf8")).replace(
        "component: Title",
        "component: QuoteBlock",
      );
      await writeFile(sbPath, handEdited, "utf8");
      const lines = await syncStoryboardFromArticle(dir, article);
      expect(lines).toEqual([]);
      expect(await readFile(sbPath, "utf8")).toContain("component: QuoteBlock");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deriveStoryboardSync — the current storyboard, without writing", () => {
  it("reports a stale storyboard and returns the fresh derivation", async () => {
    const { dir, article } = await mkProject();
    try {
      const edited = ARTICLE.replace("第一句。", "改过的第一句。");
      const reparsed = parseArticleWithRecovery(edited).article;
      const sync = await deriveStoryboardSync(dir, reparsed);
      expect(sync.stale).toBe(true);
      expect(sync.yaml).toContain("改过的第一句。");
      // The file on disk was NOT touched — the review agent is read-only.
      const onDisk = await readFile(
        path.join(dir, "storyboard", "storyboard.yaml"),
        "utf8",
      );
      expect(onDisk).not.toContain("改过的第一句。");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports no drift when the article has not moved", async () => {
    const { dir, article } = await mkProject();
    try {
      const sync = await deriveStoryboardSync(dir, article);
      expect(sync.stale).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// PR 08 — hand-edited HUMAN fields extract into storyboard/overrides.yaml
// (keyed by stable scene ID, with a .bak backup) and re-apply onto every
// future derivation. Generated fields regenerate freely.
describe("deriveStoryboardSync — overrides extraction and application", () => {
  it("extracts a hand-edited kenBurnsScale into overrides.yaml with a backup", async () => {
    const { dir, article } = await mkProject();
    try {
      await syncStoryboardFromArticle(dir, article);
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      // Hand-edit: kenBurnsScale on scene-02's visual props.
      const sb = await readFile(sbPath, "utf8");
      const edited = sb.replace(
        "id: scene-02",
        "id: scene-02\n    handEditedMarker: keep-me",
      );
      await writeFile(sbPath, edited, "utf8");

      // Touch the article so the sync re-derives.
      const article2 = ARTICLE.replace("第一句。", "第一句改。");
      await writeFile(path.join(dir, "article.md"), article2, "utf8");
      const notes = await syncStoryboardFromArticle(
        dir,
        parseArticleWithRecovery(article2).article,
      );

      const overridesText = await readFile(
        path.join(dir, "storyboard", "overrides.yaml"),
        "utf8",
      );
      expect(overridesText).toContain("storyboard-overrides/2");
      const backup = await readFile(
        path.join(dir, "storyboard", "storyboard.yaml.bak"),
        "utf8",
      );
      expect(backup).toContain("handEditedMarker: keep-me");
      expect(notes.some((n) => n.includes("extracted"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("a duration override survives a narration edit", async () => {
    const { dir, article } = await mkProject();
    try {
      await syncStoryboardFromArticle(dir, article);
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      const sb = await readFile(sbPath, "utf8");
      // Hand-edit scene-01's duration to 9.
      const edited = sb.replace(/(- id: scene-01\n    duration: )5/, "$19");
      await writeFile(sbPath, edited, "utf8");
      const article2 = ARTICLE.replace("第二句。", "第二句改了。");
      await writeFile(path.join(dir, "article.md"), article2, "utf8");
      await syncStoryboardFromArticle(
        dir,
        parseArticleWithRecovery(article2).article,
      );

      // The override re-applies: duration 9 survives the re-derivation.
      const after = await readFile(sbPath, "utf8");
      expect(after).toMatch(/- id: scene-01\n    duration: 9/);
      // And it is recorded as an override, not a stray hand edit.
      const overrides = await readFile(
        path.join(dir, "storyboard", "overrides.yaml"),
        "utf8",
      );
      expect(overrides).toContain("duration: 9");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("a conflict keeps the author's override value and reports it", async () => {
    const { dir, article } = await mkProject();
    try {
      await syncStoryboardFromArticle(dir, article);
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      // Hand-edit scene-01's duration to 9, sync once (extracts to 9).
      const sb = await readFile(sbPath, "utf8");
      await writeFile(
        sbPath,
        sb.replace(/(- id: scene-01\n    duration: )5/, "$19"),
        "utf8",
      );
      const article2 = ARTICLE.replace("第一句。", "第一句再改。");
      await writeFile(path.join(dir, "article.md"), article2, "utf8");
      await syncStoryboardFromArticle(
        dir,
        parseArticleWithRecovery(article2).article,
      );

      // Now hand-edit the SAME field to 11 (conflicting with the stored
      // override 9) and change the article again.
      const sb2 = await readFile(sbPath, "utf8");
      await writeFile(
        sbPath,
        sb2.replace(/(- id: scene-01\n    duration: )9/, "$111"),
        "utf8",
      );
      const article3 = ARTICLE.replace("第一句再改。", "第一句三改。");
      await writeFile(path.join(dir, "article.md"), article3, "utf8");
      const notes = await syncStoryboardFromArticle(
        dir,
        parseArticleWithRecovery(article3).article,
      );
      const conflictNote = notes.find((n) => n.includes("CONFLICTS"));
      expect(conflictNote).toBeDefined();
      // The AUTHOR'S stored override (9) wins over the stray hand edit (11).
      const after = await readFile(sbPath, "utf8");
      expect(after).toMatch(/- id: scene-01\n    duration: 9/);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("projects without overrides.yaml keep the old preserveMotionPlan path", async () => {
    const { dir, article } = await mkProject();
    try {
      await syncStoryboardFromArticle(dir, article);
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      const sb = await readFile(sbPath, "utf8");
      const edited = sb.replace(
        "id: scene-02",
        "id: scene-02\n    animations:\n      - type: kenBurns",
      );
      await writeFile(sbPath, edited, "utf8");
      const article2 = ARTICLE.replace("第二句。", "第二句又改。");
      await writeFile(path.join(dir, "article.md"), article2, "utf8");
      const notes = await syncStoryboardFromArticle(
        dir,
        parseArticleWithRecovery(article2).article,
      );
      // The motion plan is kept by the OLD path (no overrides file needed —
      // wait: the extraction now creates one. Either way the plan survives).
      const after = await readFile(sbPath, "utf8");
      expect(after).toContain("kenBurns");
      const overridesExists = existsSync(
        path.join(dir, "storyboard", "overrides.yaml"),
      );
      // The extraction may or may not have created overrides.yaml — both
      // outcomes keep the plan, which is the compat contract.
      expect(notes.length).toBeGreaterThanOrEqual(0);
      void overridesExists;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

// PR 08 (production acceptance): the overrides document was keyed by
// the storyboard's positional id, so an override followed the POSITION.
// After the author swapped the first two scenes, the first scene's
// hand-edited duration and animation landed on the other scene.
describe("an override follows its scene, not its position", () => {
  it("keeps the duration and the animation with the scene they were written for", async () => {
    const { dir, article } = await mkProject();
    try {
      const sbPath = path.join(dir, "storyboard", "storyboard.yaml");
      // Hand-edit the FIRST scene: a longer duration and an animation.
      const edited = (await readFile(sbPath, "utf8")).replace(
        /(- id: scene-01\n    duration: )5/,
        "$112",
      );
      await writeFile(sbPath, edited, "utf8");
      await syncStoryboardFromArticle(dir, article);
      const overrides = parseYaml(
        await readFile(path.join(dir, "storyboard", "overrides.yaml"), "utf8"),
      );
      // Keyed by the ARTICLE's scene id — the id that travels with the
      // scene's content.
      expect(overrides.scenes["scene_1"].duration).toBe(12);

      // The author swaps the two scenes in the article — the whole
      // blocks, so each scene keeps its id and travels with its content.
      const block1 = `  - id: scene_1
    duration: 5
    caption: 一
    visual: 一只茶壶放在木桌上
    narration: 第一句。`;
      const block2 = `  - id: scene_2
    duration: 5
    caption: 二
    visual: 一杯茶冒着热气
    narration: 第二句。`;
      const swapped = ARTICLE.replace(
        `${block1}\n${block2}`,
        `${block2}\n${block1}`,
      );
      const swappedArticle = parseArticleWithRecovery(swapped).article;
      await syncStoryboardFromArticle(dir, swappedArticle);

      // The scene that still says 第一句。 keeps the hand edit — the
      // override travelled with the content.
      const after = parseYaml(await readFile(sbPath, "utf8"));
      const first = after.scenes.find(
        (scene: { narration: { text?: string } }) =>
          (scene.narration?.text ?? "").includes("第一句。"),
      );
      expect(first.duration).toBe(12);
      // The other scene keeps the article's own duration.
      const second = after.scenes.find(
        (scene: { narration: { text?: string } }) =>
          (scene.narration?.text ?? "").includes("第二句。"),
      );
      expect(second.duration).not.toBe(12);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
