import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadPrompt } from "@video/prompts";
import {
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  TranslateArticleError,
  canonicalLanguage,
  captionsSourceFor,
  hasL10n,
  translateArticle,
} from "./translate-article.js";
import type { Provider } from "@video/llm";

const CANONICAL = `---
project: 测试项目
language: zh-CN
duration_target_sec: 60
voice: narrator-zh
image_style: editorial
---

# 测试项目

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    caption: 标题场景
    visual: 深蓝会议桌上的一份提案卡片，冷白顶灯
    narration: |
      第一段的旁白内容。
  - id: scene_2
    duration: 12
    caption: 第二场景
    visual: 一本摊开的技术书，细金线串起光点
    narration: |
      第二段的旁白内容。
\`\`\`
`;

const AUDIO_CONFIG = `voice: zh-CN-YunjianNeural
bgm: calm
sfx: {}
`;

/** Fake provider: returns a canned "translation" with the visual lines
 *  MANGLED — the module must pin them back to canonical byte-for-byte. */
function fakeProvider(response: () => string): Provider {
  return {
    name: "fake",
    chat: async () => ({ content: response(), usage: { input: 1, output: 1 } }),
  };
}

const TRANSLATED = (visualOverride?: (v: string) => string): string => `---
project: 测试项目
language: zh-CN
duration_target_sec: 60
voice: narrator-zh
---

# Test project

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    caption: Title scene
    visual: ${(visualOverride ?? ((v) => v))("深蓝会议桌上的一份提案卡片，冷白顶灯")}
    narration: |
      Narration for the first scene.
  - id: scene_2
    duration: 12
    caption: Second scene
    visual: ${(visualOverride ?? ((v) => v))("一本摊开的技术书，细金线串起光点")}
    narration: |
      Narration for the second scene.
\`\`\`
`;

/** The rewrite ask lists `scene_id: narration` — echo them back, which
 *  is what a model answers when the English already reads well. */
function echoAskedNarrations(prompt: string): string {
  return [...prompt.matchAll(/^(scene_\d+): (.*)$/gm)]
    .map((m) => `${m[1]}: ${m[2]}`)
    .join("\n");
}

async function makeProject(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "vidtranslate-"));
  await writeFile(path.join(root, "article.md"), CANONICAL, "utf8");
  await writeFile(path.join(root, "audio-config.yaml"), AUDIO_CONFIG, "utf8");
  await mkdir(path.join(root, "assets", "images"), { recursive: true });
  return root;
}

/** A canonical article with `n` scenes — the fixture a long film needs
 *  (the batching test needs more than one batch of overflow). */
function canonicalWithScenes(n: number): string {
  const scenes = Array.from({ length: n }, (_, i) => {
    const id = i + 1;
    return `  - id: scene_${id}
    duration: 10
    caption: 标题${id}
    visual: 视觉描述${id}
    narration: |
      第${id}段的旁白内容。`;
  }).join("\n");
  return `---
project: 测试项目
language: zh-CN
duration_target_sec: ${n * 10}
voice: narrator-zh
image_style: editorial
---

# 测试项目

## Scenes

\`\`\`yaml
scenes:
${scenes}
\`\`\`
`;
}

/** The English translation of that article — every narration over the
 *  caption budget, which is what forces the condensation call. */
function translatedWithScenes(n: number, long: (i: number) => string): string {
  const scenes = Array.from({ length: n }, (_, i) => {
    const id = i + 1;
    return `  - id: scene_${id}
    duration: 10
    caption: Title ${id}
    visual: 视觉描述${id}
    narration: |
      ${long(id)}`;
  }).join("\n");
  return `---
project: 测试项目
language: zh-CN
duration_target_sec: ${n * 10}
voice: narrator-zh
---

# Test project

## Scenes

\`\`\`yaml
scenes:
${scenes}
\`\`\`
`;
}

async function makeProjectWithScenes(n: number): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "vidtranslate-"));
  await writeFile(
    path.join(root, "article.md"),
    canonicalWithScenes(n),
    "utf8",
  );
  await writeFile(path.join(root, "audio-config.yaml"), AUDIO_CONFIG, "utf8");
  await mkdir(path.join(root, "assets", "images"), { recursive: true });
  return root;
}

/** An article with the prose a reader sees: a hook line and a
 *  section body, each carrying the Chinese syntax the translation
 *  inherits. */
const CANONICAL_WITH_PROSE = `---
project: 测试项目
language: zh-CN
duration_target_sec: 60
voice: narrator-zh
image_style: editorial
---

# 测试项目

> **Hook** (≤20s): 全麻醒来时，你只记得自己数到七。

## 1. 两次醒来

一位麻醉医生觉得，这与深度全麻后的醒来很相似。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    caption: 标题场景
    visual: 深蓝会议桌上的一份提案卡片，冷白顶灯
    narration: |
      第一段的旁白内容。
\`\`\`
`;

const TRANSLATED_WITH_PROSE = `---
project: 测试项目
language: zh-CN
duration_target_sec: 60
voice: narrator-zh
---

# Test project

> **Hook** (≤20s): You wake from anesthesia remembering you just counted to seven.

## 1. Two awakenings

An anesthesiologist thinks this is like waking up from deep general anesthesia.

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    caption: Title scene
    visual: 深蓝会议桌上的一份提案卡片，冷白顶灯
    narration: |
      Narration for the first scene.
\`\`\`
`;

async function makeProjectWithProse(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "vidtranslate-"));
  await writeFile(path.join(root, "article.md"), CANONICAL_WITH_PROSE, "utf8");
  await writeFile(path.join(root, "audio-config.yaml"), AUDIO_CONFIG, "utf8");
  await mkdir(path.join(root, "assets", "images"), { recursive: true });
  return root;
}

describe("translate prompt — name localization rule", () => {
  it("instructs the model to localize placeholder names, never transliterate", () => {
    const prompt = loadPrompt("translate-article");
    expect(prompt).toContain("PLACEHOLDER PERSONAL NAMES");
    expect(prompt).toContain("never transliterate");
    expect(prompt).toContain("小王");
    expect(prompt).toContain("Elon Musk");
  });

  it("asks for the narration in full and carries no caption length budget", () => {
    // The renderer splits a long narration into timed cues itself, so
    // a length budget here only deletes content: the English edition of
    // ai-时代的意义感 (2026-12-26) lost two thirds of every argument to
    // "four lines / 185 characters". No prompt may reintroduce it, and
    // there is no condensation prompt to load.
    const translate = loadPrompt("translate-article");
    expect(translate).toContain("Translate each scene's narration IN FULL");
    expect(translate).not.toContain("185");
    expect(translate).not.toContain("caption block");
    const rewrite = loadPrompt("translate-rewrite");
    expect(rewrite).toContain("never cut content");
    expect(rewrite).not.toContain("185");
    expect(rewrite).not.toContain("Budget:");
    expect(() => loadPrompt("translate-condense")).toThrow();
  });

  it("names the translationese the pipeline produced", () => {
    const prompt = loadPrompt("translate-article");
    expect(prompt).toContain("{{TARGET_STYLE}}");
    // The calques this repo's own English edition actually shipped.
    expect(loadPrompt("translate-style-en")).toContain("the same living organ");
    expect(loadPrompt("translate-style-zh")).toContain("预算少了两成");
  });

  it("asks for a native-prose rewrite that keeps the meaning", () => {
    const rewrite = loadPrompt("translate-rewrite");
    expect(rewrite).toContain("Same meaning");
    expect(rewrite).toContain("Length follows the source");
    expect(rewrite).toContain("{{SCENES_JSON}}");
    expect(rewrite).toContain("return it UNCHANGED");
  });
});

describe("translateArticle", () => {
  it("falls back to the second provider when the first one's quota is exhausted", async () => {
    // 2026-12-09: GLM's weekly/monthly cap ("已达到每周/每月使用上限")
    // killed the whole translation. The role's fallback must take over.
    const root = await makeProject();
    const exhausted: Provider = {
      name: "exhausted",
      chat: async () => {
        throw new Error(
          'GLM API 429: {"code":"1310","message":"您已达到每周/每月使用上限"}',
        );
      },
    };
    const backup: Provider = {
      name: "backup",
      chat: async () => ({
        content: TRANSLATED(),
        usage: { input: 1, output: 1 },
      }),
    };
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: exhausted,
        fallback: backup,
        voice: "en-US-ChristopherNeural",
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain("language: en-US");
      expect(article).toContain("Narration for the first scene.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still fails when the primary is out of quota and no fallback is configured", async () => {
    const root = await makeProject();
    const exhausted: Provider = {
      name: "exhausted",
      chat: async () => {
        throw new Error("GLM API 429: usage limit reached");
      },
    };
    try {
      await expect(
        translateArticle({
          projectRoot: root,
          targetLang: "en-US",
          provider: exhausted,
          voice: "en-US-ChristopherNeural",
        }),
      ).rejects.toThrow(/429/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("quotes translated captions whose English text contains a colon", async () => {
    const root = await makeProject();
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: fakeProvider(() =>
          TRANSLATED().replace(
            "caption: Title scene",
            "caption: Cache: 68 GB, volumes: 4 GB",
          ),
        ),
        voice: "en-US-ChristopherNeural",
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain('caption: "Cache: 68 GB, volumes: 4 GB"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates an l10n workdir with pinned visuals, rewritten frontmatter, swapped voice, and its own copy of the image store", async () => {
    const root = await makeProject();
    await writeFile(
      path.join(root, "assets", "images", "scene_1.cache.json"),
      '{"cacheKey":"sha256:sentinel"}',
      "utf8",
    );
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: fakeProvider(() => TRANSLATED()),
        voice: "en-US-ChristopherNeural",
      });
      const article = readFileSync(res.articlePath, "utf8");
      // Pinned visuals survive a hostile translation.
      expect(article).toContain("visual: 深蓝会议桌上的一份提案卡片，冷白顶灯");
      expect(article).toContain("visual: 一本摊开的技术书，细金线串起光点");
      // Frontmatter rewrite. The caption source is NOT switched for
      // English: the label is already on screen (the Pillow banner at
      // the top), so burning it again at the bottom repeated the frame
      // and left no subtitle. A translation burns the narration.
      expect(article).toContain("language: en-US");
      expect(article).not.toContain("captions_source");
      // The landscape's visual-approval gate does not travel to the
      // translation: the translated film reuses the approved pictures.
      expect(article).not.toContain("require_visual_approval");
      // Structure preserved.
      expect(article).toContain("id: scene_1");
      expect(article).toContain("id: scene_2");
      expect(article).toContain("Narration for the first scene.");
      // audio-config voice swapped, other lines untouched.
      const cfg = readFileSync(
        path.join(res.l10nRoot, "audio-config.yaml"),
        "utf8",
      );
      expect(cfg).toContain("voice: en-US-ChristopherNeural");
      expect(cfg).toContain("bgm: calm");
      // Images: a COPY of the canonical store, not a symlink. The copy
      // starts from the Chinese film's pictures and stays independent —
      // a translated make that regenerates a scene must not overwrite
      // the canonical images (measured 2026-11-24: the English make
      // replaced 13 of 36 images in the shared store).
      const imagesDir = path.join(res.l10nRoot, "assets", "images");
      expect(statSync(imagesDir).isDirectory()).toBe(true);
      expect(lstatSync(imagesDir).isSymbolicLink()).toBe(false);
      expect(
        readFileSync(path.join(imagesDir, "scene_1.cache.json"), "utf8"),
      ).toContain("sentinel");
      // The copy is independent: writing into it leaves the canonical
      // store untouched.
      writeFileSync(
        path.join(imagesDir, "scene_1.cache.json"),
        '{"cacheKey":"changed"}',
        "utf8",
      );
      expect(
        readFileSync(
          path.join(root, "assets", "images", "scene_1.cache.json"),
          "utf8",
        ),
      ).toContain("sentinel");
      // Project-root markers so resolveProjectDir / make accept the workdir.
      expect(existsSync(path.join(res.l10nRoot, "state.yaml"))).toBe(true);
      expect(hasL10n(root, "en-US")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pins a visual value the model wrapped across several lines", async () => {
    // A long visual line comes back from the model as a wrapped multi-line
    // plain scalar. A line-based pin replaces only the first physical line,
    // leaving the continuation lines behind — the pinned text then parses
    // back to a DIFFERENT visual and the structure check rejects it.
    const root = await makeProject();
    const wrapped = `---
project: 测试项目
language: zh-CN
duration_target_sec: 60
voice: narrator-zh
---

# Test project

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    caption: Title scene
    visual: 深蓝会议桌上的一份提案卡片
      ，冷白顶灯从上方落下，桌面反射出微弱的光斑
    narration: |
      Narration for the first scene.
  - id: scene_2
    duration: 12
    caption: Second scene
    visual: 一本摊开的技术书，细金线串起光点
    narration: |
      Narration for the second scene.
\`\`\`
`;
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: fakeProvider(() => wrapped),
        voice: "en-US-ChristopherNeural",
      });
      const article = readFileSync(res.articlePath, "utf8");
      // The whole wrapped scalar collapsed back to the canonical one-liner.
      expect(article).toContain("visual: 深蓝会议桌上的一份提案卡片，冷白顶灯");
      expect(article).not.toContain("，冷白顶灯从上方落下");
      expect(article).toContain("visual: 一本摊开的技术书，细金线串起光点");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restores a visual key the model dropped", async () => {
    const root = await makeProject();
    const dropped = `---
project: 测试项目
language: zh-CN
duration_target_sec: 60
voice: narrator-zh
---

# Test project

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 10
    caption: Title scene
    narration: |
      Narration for the first scene.
  - id: scene_2
    duration: 12
    caption: Second scene
    visual: 一本摊开的技术书，细金线串起光点
    narration: |
      Narration for the second scene.
\`\`\`
`;
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: fakeProvider(() => dropped),
        voice: "en-US-ChristopherNeural",
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain("visual: 深蓝会议桌上的一份提案卡片，冷白顶灯");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("translates a reasoning-model reply that leads with a <think> block", async () => {
    // MiniMax (and other reasoning providers) answer with a leading
    // `<think>…</think>` block. Before the strip, the frontmatter check
    // failed and every scene read as "missing from translation" — a
    // provider wrapper, not a bad translation, threw the whole thing away.
    const root = await makeProject();
    const thinking = fakeProvider(
      () =>
        `<think>\n\nLet me translate each scene.\n</think>\n\n${TRANSLATED()}`,
    );
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: thinking,
        voice: "en-US-ChristopherNeural",
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).not.toContain("<think>");
      expect(article).toContain("Narration for the first scene.");
      expect(article).toContain("language: en-US");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects translating to the canonical language", async () => {
    const root = await makeProject();
    try {
      await expect(
        translateArticle({
          projectRoot: root,
          targetLang: "zh-CN",
          provider: fakeProvider(() => TRANSLATED()),
          voice: "zh-CN-YunjianNeural",
        }),
      ).rejects.toThrow(TranslateArticleError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite without --force", async () => {
    const root = await makeProject();
    try {
      const opts = {
        projectRoot: root,
        targetLang: "en-US",
        provider: fakeProvider(() => TRANSLATED()),
        voice: "en-US-ChristopherNeural",
      };
      await translateArticle(opts);
      await expect(translateArticle(opts)).rejects.toThrow(/--force/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails with violations when the translation breaks structure", async () => {
    const root = await makeProject();
    try {
      // Dropping a scene → scene-count violation, unrecoverable.
      const broken = TRANSLATED().replace(
        /  - id: scene_2[\s\S]*?\n```/,
        "```",
      );
      await expect(
        translateArticle({
          projectRoot: root,
          targetLang: "en-US",
          provider: fakeProvider(() => broken),
          voice: "en-US-ChristopherNeural",
          maxAttempts: 1,
        }),
      ).rejects.toThrow(/scene count/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a long narration whole: the renderer shows captions one timed cue at a time", async () => {
    // The budget the renderer actually enforces is PER TIMED CUE
    // (buildCaptionCues: at most MAX_CAPTION_LINES rows a cue, split at
    // sentence and token boundaries, nothing ever clipped). It has no
    // whole-scene limit. A 40-second scene carries ~100 English words,
    // and the first film with scenes that long (ai-时代的意义感,
    // 2026-12-26) lost two thirds of every argument to a four-line
    // whole-scene rule the renderer never applied. The narration below
    // is that film's scene_9 verbatim; it must come back byte-for-byte
    // with no condensation call at all.
    const root = await makeProject();
    const longNarration =
      "Sounds bad, but it is good news. To film the blast in Oppenheimer, Nolan used no computer effects: he lit real fire on the set, real gasoline, real explosives. In a 2023 interview on NPR he said what a computer makes is a bit safe, a bit anodyne. On this scale he was adding weight to a scene. The valuation study had a second half: people who first saw an AI-labelled painting, then a human one, rated the human painting higher for creativity. At least side by side, AI did not push the human down; being made by a person shone brighter.";
    const translated = TRANSLATED().replace(
      "Narration for the first scene.",
      longNarration,
    );
    const condenseCalls: string[] = [];
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: {
          name: "fake",
          chat: async ({ messages }) => {
            const prompt = messages.map((m) => m.content).join("\n");
            if (prompt.includes("Condense translated narration")) {
              condenseCalls.push(prompt);
              return {
                content: "scene_1: Sounds bad, but it is good news.",
                usage: { input: 1, output: 1 },
              };
            }
            if (prompt.includes("Rewrite translated narration")) {
              return {
                content: echoAskedNarrations(prompt),
                usage: { input: 1, output: 1 },
              };
            }
            return { content: translated, usage: { input: 1, output: 1 } };
          },
        },
        voice: "en-US-ChristopherNeural",
        maxAttempts: 1,
      });
      expect(condenseCalls).toEqual([]);
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain(longNarration);
      expect(res.warnings.join("\n")).not.toContain("trimmed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("names the real cause when the model returns empty content", async () => {
    const root = await makeProject();
    try {
      await expect(
        translateArticle({
          projectRoot: root,
          targetLang: "en-US",
          provider: fakeProvider(() => ""),
          voice: "en-US-ChristopherNeural",
          maxAttempts: 1,
        }),
      ).rejects.toThrow(/came back empty/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the translated wording when a rewrite answer is empty", async () => {
    // An empty rewrite answer keeps the translated wording. The pass is
    // polish: a model that fails to answer must never cost a translation.
    // (Narration and prose share one rewrite prompt, so one branch
    // covers both asks.)
    const root = await makeProject();
    const translated = TRANSLATED().replace(
      "Narration for the first scene.",
      "Its activity changed, but it stayed one living organ.",
    );
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: {
          name: "fake",
          chat: async ({ messages }) => {
            const prompt = messages.map((m) => m.content).join("\n");
            if (prompt.includes("Rewrite translated narration")) {
              return { content: "", usage: { input: 1, output: 1 } };
            }
            return { content: translated, usage: { input: 1, output: 1 } };
          },
        },
        voice: "en-US-ChristopherNeural",
        maxAttempts: 1,
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain("one living organ");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a rewrite that is longer than one screen of captions", async () => {
    // Length is not a defect: the renderer shows captions one timed cue
    // at a time. A rewrite that carries the same meaning in more words
    // must be kept, not discarded.
    const root = await makeProject();
    const translated = TRANSLATED().replace(
      "Narration for the first scene.",
      "It changed.",
    );
    const rewritten =
      "Its activity changed, but it stayed one living organ, the same organ it had been before anything in it moved.";
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: {
          name: "fake",
          chat: async ({ messages }) => {
            const prompt = messages.map((m) => m.content).join("\n");
            // Only scene_1 is asked for here: the prose rewrite is a
            // separate call that gets no id it asked for, so it keeps
            // the translated prose.
            if (prompt.includes("Rewrite translated narration")) {
              return {
                content: `scene_1: ${rewritten}`,
                usage: { input: 1, output: 1 },
              };
            }
            return { content: translated, usage: { input: 1, output: 1 } };
          },
        },
        voice: "en-US-ChristopherNeural",
        maxAttempts: 1,
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain(rewritten);
      expect(article).not.toContain("It changed.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rewrites the prose a reader sees, not only the narration", async () => {
    // The narration is what airs; the prose is what a reader reads and
    // what the vertical edition is drafted from, so it carries the
    // same syntax.
    const root = await makeProjectWithProse();
    try {
      const res = await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider: {
          name: "fake",
          chat: async ({ messages }) => {
            const prompt = messages.map((m) => m.content).join("\n");
            if (prompt.includes("Rewrite translated narration")) {
              return {
                content:
                  "hook: You wake from anesthesia and only remember counting to seven.\nsection_1: An anesthesiologist thinks this is much like waking from deep general anesthesia.",
                usage: { input: 1, output: 1 },
              };
            }
            return {
              content: TRANSLATED_WITH_PROSE,
              usage: { input: 1, output: 1 },
            };
          },
        },
        voice: "en-US-ChristopherNeural",
        maxAttempts: 1,
      });
      const article = readFileSync(res.articlePath, "utf8");
      expect(article).toContain(
        "You wake from anesthesia and only remember counting to seven.",
      );
      expect(article).toContain(
        "An anesthesiologist thinks this is much like waking from deep general anesthesia.",
      );
      // The heading, the hook prefix, the frontmatter and the scenes
      // all survive the prose splice.
      expect(article).toContain("## 1. Two awakenings");
      expect(article).toContain("> **Hook** (≤20s):");
      expect(article).toContain("language: en-US");
      expect(article).toContain("Narration for the first scene.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not switch the caption source for any target", () => {
    // The English auto-switch burned the scene's short label at the
    // bottom — the same text the Pillow banner already puts at the top,
    // so the frame repeated itself and showed no subtitle. A
    // translation burns the narration, like the source language.
    expect(captionsSourceFor("en-US")).toBeUndefined();
    expect(captionsSourceFor("zh-CN")).toBeUndefined();
  });

  it("reads the canonical language from frontmatter", () => {
    expect(canonicalLanguage(CANONICAL)).toBe("zh-CN");
  });
});

describe("translateArticle — the shape of the model call", () => {
  it("turns thinking off and sets a wall-clock and token budget", async () => {
    // Translation is a transformation: the structure comes from the
    // source article, so there is nothing to plan — but a reasoning
    // model plans anyway. Measured 2026-11-27 (24.8 KB article,
    // MiniMax-M3): thinking on cost 14,581 reasoning tokens and 181 s
    // for one call and 15+ minutes for the translation; thinking off
    // cost zero reasoning tokens and 92.1 s end to end.
    const root = await makeProject();
    const seen: {
      thinking?: "enabled" | "disabled" | undefined;
      timeoutMs?: number | undefined;
      maxTokens?: number | undefined;
    }[] = [];
    const provider: Provider = {
      name: "fake",
      chat: async (req) => {
        seen.push({
          thinking: req.thinking,
          timeoutMs: req.timeoutMs,
          maxTokens: req.maxTokens,
        });
        return { content: TRANSLATED(), usage: { input: 1, output: 1 } };
      },
    };
    try {
      await translateArticle({
        projectRoot: root,
        targetLang: "en-US",
        provider,
        voice: "en-US-ChristopherNeural",
      });
      expect(seen.length).toBeGreaterThan(0);
      for (const call of seen) {
        expect(call.thinking).toBe("disabled");
        expect(call.timeoutMs).toBeGreaterThan(0);
        expect(call.timeoutMs!).toBeLessThanOrEqual(600_000);
        expect(call.maxTokens).toBeGreaterThan(0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports an empty answer as a thinking-budget problem, not a template problem", async () => {
    // A reasoning model that spends its whole output budget thinking
    // returns nothing visible. The error has to name THAT, or the reader
    // goes hunting for a prompt bug that isn't there.
    const root = await makeProject();
    const provider: Provider = {
      name: "fake",
      chat: async () => ({
        content: "",
        usage: { input: 10, output: 24_000 },
      }),
    };
    try {
      await expect(
        translateArticle({
          projectRoot: root,
          targetLang: "en-US",
          provider,
          voice: "en-US-ChristopherNeural",
        }),
      ).rejects.toThrow(/reasoning|thinking/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
