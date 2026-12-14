import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStoryboardMigrate } from "./storyboard-command.js";

/**
 * PR 08 (production acceptance): the plan asks for an explicit
 * migration preview and apply — the CLI had neither. The preview must
 * not write a byte; the apply must keep the old document as a backup.
 */

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ARTICLE = `---
project: demo
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
---

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 列表要点甲
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 列表要点乙
    narration: 第二句。
\`\`\`
`;

function seed(overrides: string): { cwd: string; project: string } {
  const cwd = mkdtempSync(path.join(tmpdir(), "storyboard-migrate-"));
  dirs.push(cwd);
  const project = path.join(cwd, "projects", "demo");
  mkdirSync(path.join(project, "storyboard"), { recursive: true });
  writeFileSync(path.join(project, "article.md"), ARTICLE, "utf8");
  writeFileSync(
    path.join(project, "storyboard", "overrides.yaml"),
    overrides,
    "utf8",
  );
  return { cwd, project };
}

const LEGACY =
  "schema: storyboard-overrides/1\nscenes:\n  scene-01:\n    duration: 13.28\n";

describe("video storyboard-migrate", () => {
  it("previews the new keys and writes nothing", async () => {
    const { cwd, project } = seed(LEGACY);
    const before = readFileSync(
      path.join(project, "storyboard", "overrides.yaml"),
      "utf8",
    );
    expect(await runStoryboardMigrate({ project: "demo", cwd })).toBe(0);
    expect(
      readFileSync(path.join(project, "storyboard", "overrides.yaml"), "utf8"),
    ).toBe(before);
    expect(
      existsSync(path.join(project, "storyboard", "overrides.yaml.bak")),
    ).toBe(false);
  });

  it("applies the migration and keeps the old document as a backup", async () => {
    const { cwd, project } = seed(LEGACY);
    expect(
      await runStoryboardMigrate({ project: "demo", cwd, apply: true }),
    ).toBe(0);
    const migrated = readFileSync(
      path.join(project, "storyboard", "overrides.yaml"),
      "utf8",
    );
    // Keyed by the article's scene id — the id that travels with the
    // scene's content.
    expect(migrated).toContain("scene_1");
    expect(migrated).toContain("13.28");
    expect(
      readFileSync(
        path.join(project, "storyboard", "overrides.yaml.bak"),
        "utf8",
      ),
    ).toBe(LEGACY);
  });

  it("says so when there is nothing to migrate", async () => {
    const { cwd, project } = seed(
      "schema: storyboard-overrides/2\nscenes:\n  scene_1:\n    duration: 13.28\n",
    );
    expect(await runStoryboardMigrate({ project: "demo", cwd })).toBe(0);
    expect(
      readFileSync(path.join(project, "storyboard", "overrides.yaml"), "utf8"),
    ).toContain("scene_1");
  });
});
