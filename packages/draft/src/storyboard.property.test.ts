import * as fc from "fast-check";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  articleToStoryboardYaml,
  parseArticleWithRecovery,
  type ParsedArticle,
} from "./schemas.js";

it("carries generated scene timings and narration into the storyboard in article order", () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 5, max: 60 }), {
        minLength: 1,
        maxLength: 30,
      }),
      (durations) => {
        const article: ParsedArticle = {
          frontmatter: {
            project: "sample",
            language: "zh-CN",
            duration_target_sec: durations.reduce(
              (sum, duration) => sum + duration,
              0,
            ),
            voice: "zh-CN-YunjianNeural",
          },
          proseBody: "",
          markdown: "",
          scenes: durations.map((duration, index) => ({
            id: "scene_" + (index + 1),
            duration,
            caption: "第" + index + "场",
            visual: "示意图片",
            narration: "旁白：" + index,
          })),
        };
        const storyboard = parse(articleToStoryboardYaml(article)) as {
          scenes: unknown[];
        };
        expect(storyboard.scenes).toMatchObject(
          article.scenes.map(({ duration, narration }, index) => ({
            id: "scene-" + String(index + 1).padStart(2, "0"),
            duration,
            narration: { text: narration },
          })),
        );
      },
    ),
    { numRuns: 60 },
  );
});

it("recovers only missing narration from the corresponding generated prose sections", () => {
  fc.assert(
    fc.property(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 15 }),
      (missing) => {
        const sections = missing.map(
          (_, index) =>
            "## " +
            (index + 1) +
            ". Section\n\nRecovered sentence " +
            index +
            ".",
        );
        const scenes = missing.map((empty, index) => ({
          id: "scene_" + (index + 1),
          duration: 10,
          caption: "Scene " + index,
          visual: "An illustration",
          narration: empty ? "" : "Original narration " + index + ".",
        }));
        const markdown = [
          "---",
          "project: sample",
          "language: en-US",
          "duration_target_sec: 150",
          "voice: test",
          "---",
          "# Sample",
          ...sections,
          "## Scenes",
          "```yaml",
          stringify({ scenes }),
          "```",
        ]
          .join("\n\n")
          .replace(
            /^---[\s\S]*?---/,
            "---\nproject: sample\nlanguage: en-US\nduration_target_sec: 150\nvoice: test\n---",
          );
        const result = parseArticleWithRecovery(markdown);
        expect(result.recoveredCount).toBe(missing.filter(Boolean).length);
        expect(
          result.article.scenes.map(({ narration }) => narration.trim()),
        ).toEqual(
          missing.map(
            (empty, index) =>
              (empty ? "Recovered sentence " : "Original narration ") +
              index +
              ".",
          ),
        );
      },
    ),
  );
});
