import type { Command } from "commander";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, writeFile } from "node:fs/promises";
import { loadStoryboardOverrides, overridesPath } from "@video/media";
import { parseArticleWithRecovery } from "@video/draft";
import { planOverridesMigration, serializeOverrides } from "@video/make";
import { resolveProjectDir } from "./project-path.js";

/**
 * `video storyboard migrate` (PR 08): rewrite a legacy overrides
 * document so its keys follow the SCENE, not the position.
 *
 * The legacy document is keyed by the storyboard's positional id
 * (`scene-01` is the first scene). After the author swapped two scenes,
 * the first scene's duration and animation landed on the other scene.
 * The new key is the article's scene id — the id that travels with the
 * scene's content.
 *
 * The default run is a READ-ONLY preview: it prints what each key would
 * become and what could not be resolved. `--apply` writes the new
 * document and keeps the old one as `overrides.yaml.bak`.
 */

export interface StoryboardMigrateOptions {
  project: string;
  cwd?: string;
  apply?: boolean;
}

export async function runStoryboardMigrate(
  opts: StoryboardMigrateOptions,
): Promise<number> {
  const resolved = resolveProjectDir(opts.project, opts.cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const projectRoot = resolved.root;
  const articlePath = path.join(projectRoot, "article.md");
  if (!existsSync(articlePath)) {
    console.error(`storyboard migrate: article.md not found at ${articlePath}`);
    return 1;
  }
  const article = parseArticleWithRecovery(
    readFileSync(articlePath, "utf8"),
  ).article;
  const existing = loadStoryboardOverrides(projectRoot);
  if (existing === null) {
    console.log(
      "storyboard migrate: no storyboard/overrides.yaml — nothing to migrate",
    );
    return 0;
  }
  const previousPath = path.join(
    projectRoot,
    "storyboard",
    ".previous-storyboard.yaml",
  );
  const currentPath = path.join(projectRoot, "storyboard", "storyboard.yaml");
  const plan = planOverridesMigration({
    article,
    existing,
    previousStoryboardText: existsSync(previousPath)
      ? readFileSync(previousPath, "utf8")
      : null,
    currentStoryboardText: existsSync(currentPath)
      ? readFileSync(currentPath, "utf8")
      : null,
  });
  console.log(`storyboard migrate: ${opts.project}`);
  for (const entry of plan.mapping) {
    console.log(
      `  ${entry.from} → ${entry.to}  (${entry.fields.join(", ") || "no fields"})` +
        (entry.verified
          ? ""
          : " — matched by position only; confirm it before applying"),
    );
  }
  for (const key of plan.unresolved) {
    if (plan.mapping.some((entry) => entry.from === key)) continue;
    console.log(
      `  ${key} → UNRESOLVED — the scene it meant cannot be identified; it keeps the old key and needs a human decision`,
    );
  }
  if (plan.mapping.length === 0 && plan.unresolved.length === 0) {
    console.log(
      "  nothing to migrate — the document is already keyed by scene",
    );
    return 0;
  }
  if (opts.apply !== true) {
    console.log(
      "\npreview only — re-run with --apply to write the migrated document",
    );
    return 0;
  }
  const target = overridesPath(projectRoot);
  if (existsSync(target)) {
    await copyFile(target, `${target}.bak`);
  }
  await writeFile(target, serializeOverrides(plan.doc), "utf8");
  console.log(
    `\n✓ migrated ${plan.mapping.length} key(s) — backup at storyboard/overrides.yaml.bak`,
  );
  return 0;
}

export function registerStoryboard(program: Command): void {
  program
    .command("storyboard-migrate")
    .description(
      "rewrite storyboard/overrides.yaml so its keys follow the scene, not the position (preview by default; --apply writes it)",
    )
    .argument("<project>", "project name or directory")
    .option("--cwd <dir>", "the projects directory to look in")
    .option("--apply", "write the migrated document (default: preview only)")
    .action(
      async (project: string, options: { cwd?: string; apply?: boolean }) => {
        const code = await runStoryboardMigrate({
          project,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.apply === true ? { apply: true } : {}),
        });
        if (code !== 0) process.exitCode = code;
      },
    );
}
