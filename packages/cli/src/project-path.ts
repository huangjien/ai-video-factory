import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

/** The project slug for any path under projects/<slug>/… — l10n/<lang>/
 *  and vertical/ subroots resolve to the same film slug (their basenames
 *  are a language tag or the literal "vertical", not the film). */
export function slugForProjectRoot(root: string): string {
  return path.basename(projectRootUnderProjects(root) ?? path.resolve(root));
}

/** Locate the master directory that owns an edition under projects/. */
export function projectRootUnderProjects(root: string): string | undefined {
  let cur = path.resolve(root);
  for (; path.dirname(cur) !== cur; cur = path.dirname(cur)) {
    if (path.basename(path.dirname(cur)) === "projects") return cur;
  }
}

/** Canonical slugify for a project directory name — used by `video new`,
 * `video research`, `video script`, and `video storyboard` so the same topic always
 * lands at the same directory regardless of which verb ran first.
 *
 * Rules: lowercase; any non-[a-z0-9 CJK] sequence collapses to a single
 * `-`; leading/trailing `-` stripped; truncated to 40 chars; empty falls
 * back to "project".
 *
 * The trailing `-` is stripped AFTER the truncation, not before it: a 40-char
 * cut can land mid-word and leave a dangling dash ("...missed-every-"), and
 * the directory name is produced by slugifying the slug ONE MORE TIME
 * (`video new` slugifies its argument) — which strips that dash. A slug that
 * is not idempotent names two different directories: the scaffold creates
 * "...missed-every", the lookup asks for "...missed-every-", and the draft
 * dies with "no project matching".
 *
 * Example: "orca 新一代 ADE 简介" → "orca-新一代-ade-简介"
 */
export function slugifyProjectName(s: string): string {
  return (
    s
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "project"
  );
}

/** Is this directory a project the CLI can speak about?
 *
 *  Three shapes the pipeline creates (a storyboard, a state file, an
 *  article), plus the shape a FINISHED film has: a directory with a
 *  rendered movie and nothing else. Two trees in this repo — `the-memento`,
 *  `october-and-june-en` — were produced by a Python pipeline, so they
 *  have no storyboard and no state.yaml, and the CLI could not resolve
 *  them at all: `video status` said "no project matching", while the
 *  films were sitting right there, published and uploaded. A finished
 *  film is a project, whoever rendered it. */
export function isProjectRoot(dir: string): boolean {
  return (
    existsSync(path.join(dir, "storyboard", "storyboard.yaml")) ||
    existsSync(path.join(dir, "state.yaml")) ||
    existsSync(path.join(dir, "article.md")) ||
    hasRenderedFilm(dir)
  );
}

/** A rendered movie in output/ — the artifact every pipeline leaves. */
export function hasRenderedFilm(dir: string): boolean {
  const output = path.join(dir, "output");
  try {
    return readdirSync(output).some((name) => name.endsWith(".mp4"));
  } catch {
    return false;
  }
}

/** Normalize for fuzzy comparison: lowercase, collapse any non-
 * alphanumeric/CJK run to a single `-`, trim `-`. "Harness_Engineering",
 * "harness engineering", and "harness-engineering" all normalize alike. */
function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-|-$/g, "");
}

export type ResolvedProject =
  { ok: true; root: string } | { ok: false; message: string };

/**
 * Resolve a user-supplied project argument to an existing project dir.
 *
 * Accepts any of:
 *   1. a direct path to a project root (e.g. `./projects/my-video`)
 *   2. the exact folder name under `projects/`
 *   3. the human topic — slugified, case- and separator-insensitive
 *      ("Harness Engineering" finds `harness-engineering`)
 *   4. a unique folder-name prefix ("harness" finds `harness-engineering`;
 *      ambiguous prefixes error listing the candidates)
 *
 * Zero matches → error listing every project under `projects/`.
 */
export function resolveProjectDir(arg: string, cwd?: string): ResolvedProject {
  const base = path.resolve(cwd ?? ".");
  const trimmed = arg.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "project argument is empty" };
  }

  const direct = path.resolve(base, trimmed);
  if (isProjectRoot(direct)) {
    return { ok: true, root: direct };
  }

  const projectsDir = path.join(base, "projects");
  const exact = path.join(projectsDir, trimmed);
  if (isProjectRoot(exact)) {
    return { ok: true, root: exact };
  }

  if (existsSync(projectsDir)) {
    const dirs = readdirSync(projectsDir)
      .filter((entry) => isProjectRoot(path.join(projectsDir, entry)))
      .sort();
    const target = normalizeForMatch(trimmed);
    // A topic longer than 40 characters was scaffolded under its
    // TRUNCATED slug, so the topic itself never equals the folder name.
    // The slug is the second key: "古人长什么样 Reconstructing what
    // historical figures looked like" must find the directory
    // "古人长什么样-reconstructing-what-historical-fi".
    const slug = slugifyProjectName(trimmed);
    if (target.length > 0) {
      const normalized = dirs.find(
        (d) => normalizeForMatch(d) === target || d === slug,
      );
      if (normalized !== undefined) {
        return { ok: true, root: path.join(projectsDir, normalized) };
      }
      const prefixed = dirs.filter(
        (d) =>
          normalizeForMatch(d).startsWith(target) ||
          (slug !== "" && d.startsWith(slug)),
      );
      if (prefixed.length === 1) {
        return { ok: true, root: path.join(projectsDir, prefixed[0] ?? "") };
      }
      if (prefixed.length > 1) {
        return {
          ok: false,
          message: `ambiguous project "${trimmed}": matches ${prefixed.join(", ")} — pass the full folder name`,
        };
      }
    }
    if (dirs.length > 0) {
      return {
        ok: false,
        message: `no project matching "${trimmed}" under ${projectsDir} — available: ${dirs.join(", ")}`,
      };
    }
  }
  return {
    ok: false,
    message: `no project matching "${trimmed}" under ${projectsDir} — run \`video new <topic>\` first`,
  };
}

/**
 * Resolve which project directory a cwd-style verb should operate on.
 *
 * Resolution order:
 *   1. `cwd` itself, when it is a project root (has storyboard/ or state.yaml)
 *   2. auto-discovery: exactly one project under `${cwd}/projects/` → use it
 *   3. multiple matches → error listing them; zero → error with next-step hint
 *
 * This lets `video preview` / `video final` / `video status` / workflow verbs run from
 * the repo root without passing `--cwd projects/<slug>` every time.
 */
export function resolveProjectRoot(cwd?: string): ResolvedProject {
  const base = path.resolve(cwd ?? ".");
  if (isProjectRoot(base)) {
    return { ok: true, root: base };
  }
  const projectsDir = path.join(base, "projects");
  if (existsSync(projectsDir)) {
    const found = readdirSync(projectsDir)
      .filter((entry) => isProjectRoot(path.join(projectsDir, entry)))
      .sort();
    if (found.length === 1) {
      return { ok: true, root: path.join(projectsDir, found[0] ?? "") };
    }
    if (found.length > 1) {
      return {
        ok: false,
        message: `multiple projects found: ${found.join(", ")} — pass --cwd projects/<name> to pick one`,
      };
    }
  }
  return {
    ok: false,
    message: `no project at ${base} (expected storyboard/storyboard.yaml or state.yaml) — pass --cwd projects/<name>, or run \`video new <topic>\` first`,
  };
}
