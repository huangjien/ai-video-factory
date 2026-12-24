import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArticle } from "@video/draft";
import { planStory, type SceneImageRoute } from "@video/make";
import { storyHtml } from "./story-review.js";

/**
 * The review sheet is the operator's only look at the film before the
 * spend: it must escape everything the plan can inject, say whether it
 * shows a proposal or the disk state, name the drawing model per shot,
 * and resolve the project's BGM (or say plainly that it did not).
 */

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const MD = `---
project: review-demo
language: zh-CN
duration_target_sec: 10
voice: Chinese (Mandarin)_Radio_Host
story:
  art: 工笔
  roles:
    guest: { look: 红衣, voice: Chinese (Mandarin)_Gentle_Youth }
---
# 书生夜读

一位书生。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    visual: 雪窗 <script>alert(1)</script>
    caption: 雪窗 & "灯"
    on_screen: [guest]
    speakers: []
    narration: 下雪了。
  - id: scene_2
    duration: 5
    visual: 对饮
    caption: 对饮
    on_screen: [guest]
    speakers: []
    narration: 他们喝了很多。
\`\`\`
`;

function reviewRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "story-review-"));
  dirs.push(root);
  return root;
}

const article = parseArticle(MD);
const shots = planStory(article)!;

describe("storyHtml", () => {
  it("escapes plan-supplied text everywhere it is interpolated", () => {
    const html = storyHtml(reviewRoot(), article, shots, true);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("雪窗 &amp; &quot;灯&quot;");
    expect(html).toContain("候选方案 · 未写入稿件");
    // proposal=true never references disk images
    expect(html).not.toContain("<img");
  });

  it("falls back to the frontmatter project when there is no H1", () => {
    const untitled = parseArticle(
      MD.replace("# 书生夜读\n\n", "").replace(
        "project: review-demo",
        "project: 无题",
      ),
    );
    const html = storyHtml(reviewRoot(), untitled, planStory(untitled)!, true);
    expect(html).toContain("<h1>无题</h1>");
  });

  it("shows the disk image only when it exists and not a proposal", () => {
    const root = reviewRoot();
    expect(storyHtml(root, article, shots, false)).not.toContain("<img");

    mkdirSync(path.join(root, "assets", "images"), { recursive: true });
    writeFileSync(path.join(root, "assets", "images", "scene_1.jpg"), "x");
    const html = storyHtml(root, article, shots, false);
    expect(html).toContain(
      '<img loading="lazy" src="../assets/images/scene_1.jpg"',
    );
    // scene 2 has no frame on disk — no second <img>
    expect(html).not.toContain("scene_2.jpg");
    expect(html).toContain("当前稿件 · 图片为磁盘现有版本");
  });

  it("names the drawing model for routed shots, mapped reason and raw fallback", () => {
    const root = reviewRoot();
    const routes: readonly SceneImageRoute[] = [
      { sceneNumber: 1, provider: "minimax", reason: "multi-character" },
      { sceneNumber: 2, provider: "openai", reason: "style-lock" },
    ];
    const html = storyHtml(root, article, shots, true, routes);
    expect(html).toContain("minimax · 多人同框");
    // a reason with no Chinese label is shown verbatim — never dropped
    expect(html).toContain("openai · style-lock");
    expect(html).toContain('class="model"');
  });

  it("shows no model badge for unrouted or single-model shots", () => {
    const root = reviewRoot();
    const html = storyHtml(root, article, shots, true, [
      { sceneNumber: 1, provider: "minimax", reason: "single" },
    ]);
    expect(html).not.toContain('class="model"');
    expect(storyHtml(root, article, shots, true)).not.toContain(
      'class="model"',
    );
  });

  it("omits the audio block when there is no usable audio-config.yaml", () => {
    const root = reviewRoot();
    expect(storyHtml(root, article, shots, true)).not.toContain("<audio");
  });

  it("ignores a bgm tag that is empty, not a string, or carries a path", () => {
    for (const bgm of ['""', "[a, b]", '"calm/evil"', '".."']) {
      const root = reviewRoot();
      writeFileSync(path.join(root, "audio-config.yaml"), `bgm: ${bgm}\n`);
      expect(storyHtml(root, article, shots, true)).not.toContain("<audio");
    }
  });

  it("says the track was not found when the tag resolves to nothing", () => {
    const root = reviewRoot();
    writeFileSync(path.join(root, "audio-config.yaml"), "bgm: calm\n");
    const html = storyHtml(root, article, shots, true);
    expect(html).toContain("配乐未找到 · calm");
    expect(html).not.toContain("<audio");
  });

  it("links the resolved project-local track with a review-relative src", () => {
    const root = reviewRoot();
    writeFileSync(path.join(root, "audio-config.yaml"), "bgm: calm\n");
    mkdirSync(path.join(root, "assets", "audio-assets", "bgm"), {
      recursive: true,
    });
    writeFileSync(
      path.join(root, "assets", "audio-assets", "bgm", "calm.wav"),
      "x",
    );
    const html = storyHtml(root, article, shots, true);
    expect(html).toContain("配乐试听 · calm");
    expect(html).toContain('src="../assets/audio-assets/bgm/calm.wav"');
  });
});
