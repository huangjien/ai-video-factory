import * as fc from "fast-check";
import { expect, it } from "vitest";
import { slugifyProjectName } from "./project-path.js";

const word = fc.stringMatching(/^[a-z0-9]{1,14}$/);

// 52012cf, 187bddf, 3f2e1e7: scaffolding and lookup must agree on directory names.
it("canonicalizes generated topics to reusable, bounded directory names", () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.string(),
        fc.stringMatching(/^[a-z]{39}$/).map((prefix) => `${prefix} next`),
        fc
          .array(fc.oneof(word, fc.constantFrom("旁白", "视频", "测试")), {
            minLength: 4,
            maxLength: 18,
          })
          .map((words) => words.join(" / ")),
      ),
      (topic) => {
        const slug = slugifyProjectName(topic);
        expect(slug).toMatch(
          /^[a-z0-9\u4e00-\u9fff]+(?:-[a-z0-9\u4e00-\u9fff]+)*$/,
        );
        expect(slug.length).toBeLessThanOrEqual(40);
        expect(slugifyProjectName(slug)).toBe(slug);
        expect(
          slugifyProjectName(
            topic.trim().replace(/[a-z]/g, (letter) => letter.toUpperCase()),
          ),
        ).toBe(slug);
      },
    ),
    { seed: 12957, numRuns: 180 },
  );
});
