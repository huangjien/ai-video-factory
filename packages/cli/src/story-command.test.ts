import { it, expect, vi } from "vitest";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseArticle } from "@video/draft";
import { MiniMaxProvider } from "@video/llm";
import { runStory, annotateStory } from "./story-command.js";
import { storyHtml } from "./story-review.js";
import { planStory } from "@video/make";
const md = `---
project: example
language: zh-CN
tts_provider: minimax
voice: Chinese (Mandarin)_Radio_Host
duration_target_sec: 10
---
# 读书人

一位书生。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    visual: 房间
    caption: 举杯
    narration: 他说，“来。”
\`\`\`
`;
const plan = {
  art: "工笔",
  roles: { guest: { look: "红衣", voice: "Chinese (Mandarin)_Gentle_Youth" } },
  shots: {
    scene_1: {
      visual: "<script>test</script>",
      on_screen: ["guest"],
      speakers: ["guest"],
      narration: "bad",
    },
  },
};
it("selects only annotations and escapes HTML", () => {
  const a = parseArticle(annotateStory(md, plan));
  expect(a.scenes[0]!.narration).toBe("他说，“来。”");
  expect(a.frontmatter.require_visual_approval).toBe(true);
  expect(storyHtml(".", a, planStory(a)!, true)).not.toContain("<script>");
  expect(() => annotateStory(md, { ...plan, shots: {} })).toThrow(
    /every scene/,
  );
});
it("reviews a MiniMax plan locally, reuses it and refuses stale application", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "story-cli-"));
  const file = path.join(root, "article.md");
  const spy = vi
    .spyOn(MiniMaxProvider.prototype, "chat")
    .mockResolvedValue({ content: JSON.stringify(plan) } as Awaited<
      ReturnType<MiniMaxProvider["chat"]>
    >);
  try {
    await writeFile(file, md);
    expect(await runStory(root, { plan: true })).toBe(0);
    await runStory(root, { plan: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await readFile(file, "utf8")).toBe(md);
    await writeFile(file, md + "\n");
    await expect(runStory(root, { apply: true })).rejects.toThrow(
      "article.md changed",
    );
    await writeFile(file, md);
    await runStory(root, { apply: true });
    expect(await readFile(file, "utf8")).toContain("on_screen");
    await runStory(root, {});
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * The hybrid route on the review sheet: the operator must see WHICH
 * model draws each shot before the spend, not after it.
 */
const hybridMd = `---
project: hybrid
language: zh-CN
tts_provider: minimax
voice: Chinese (Mandarin)_Radio_Host
duration_target_sec: 20
image_provider: hybrid
story:
  art: 工笔
  roles:
    che: { look: 书生, voice: Chinese (Mandarin)_Sincere_Adult }
    guest: { look: 狐客, voice: Chinese (Mandarin)_Gentle_Youth }
---
# 两位

他们喝酒。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    visual: 雪窗
    caption: 雪窗
    on_screen: [che]
    speakers: []
    narration: 下雪了。
  - id: scene_2
    duration: 5
    visual: 两人对饮
    caption: 对饮
    on_screen: [che, guest]
    speakers: []
    narration: 他们喝了很多。
\`\`\`
`;

it("the review sheet names the model of every shot under the hybrid route", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "story-hybrid-"));
  try {
    await writeFile(path.join(root, "article.md"), hybridMd);
    expect(await runStory(root, {})).toBe(0);
    const json = JSON.parse(
      await readFile(path.join(root, "review", "story.json"), "utf8"),
    ) as { summary: { imageProviders: string[] } };
    expect(json.summary.imageProviders).toEqual(["minimax", "openai"]);
    const html = await readFile(
      path.join(root, "review", "story.html"),
      "utf8",
    );
    expect(html).toContain("openai · 多人同框");
    expect(html).toContain("minimax · 常规");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
