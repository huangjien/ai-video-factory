import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";


/** `<p>/l10n/<lang>/vertical` → the sibling base `<p>/vertical`. Null for
 *  anything else — a plain project, the base vertical itself, deeper
 *  nests. Null ⇒ the caller must not touch anything (zero behavior
 *  change outside the l10n-vertical context). */
export function baseVerticalRootFor(projectRoot: string): string | null {
  if (path.basename(projectRoot) !== "vertical") return null;
  const langDir = path.dirname(projectRoot);
  const l10nDir = path.dirname(langDir);
  if (langDir === l10nDir || path.basename(l10nDir) !== "l10n") return null;
  return path.join(path.dirname(l10nDir), "vertical");
}

export interface BaseVerticalReuseOptions {
  /** Scenes in the l10n vertical's article — the copy candidates. */
  sceneCount: number;
  /** Scenes that must regenerate (checkpoint `status: rejected`): the
   *  `--reject` contract promises a fresh image, not the base one. */
  skipScenes?: ReadonlySet<number>;
}

export interface BaseVerticalReuseResult {
  /** The base vertical root when `projectRoot` is an l10n vertical, else
   *  null — the no-l10n-context case where nothing was read or written. */
  baseRoot: string | null;
  /** Scene numbers whose frame (+ sidecars) were copied. */
  reusedScenes: number[];
  /** Report lines, one per copied artifact group. */
  lines: string[];
}

/** Scene numbers a visuals checkpoint marks rejected — those scenes are
 *  waiting for a regeneration and must not inherit the base frame. */
export function rejectedSceneNumbers(
  checkpoint: {
    scenes: Readonly<Record<string, { status?: string; reason?: unknown }>>;
  } | null,
): Set<number> {
  const out = new Set<number>();
  if (checkpoint === null) return out;
  for (const [key, entry] of Object.entries(checkpoint.scenes)) {
    if (entry.status !== "rejected") continue;
    const n = Number.parseInt(key.slice("scene_".length), 10);
    if (Number.isInteger(n)) out.add(n);
  }
  return out;
}

/** Copy the base vertical's frames + cache sidecars into an l10n
 *  vertical's assets/images. Frames already on disk are never clobbered
 *  — the ordinary cache judgment governs them. */
export function reuseBaseVerticalFrames(
  projectRoot: string,
  opts: BaseVerticalReuseOptions,
): BaseVerticalReuseResult {
  const baseRoot = baseVerticalRootFor(projectRoot);
  if (baseRoot === null || opts.sceneCount <= 0) {
    return { baseRoot, reusedScenes: [], lines: [] };
  }
  const baseImages = path.join(baseRoot, "assets", "images");
  if (!existsSync(baseImages)) {
    return { baseRoot, reusedScenes: [], lines: [] };
  }
  const imageDir = path.join(projectRoot, "assets", "images");

  const copyable: number[] = [];
  for (let n = 1; n <= opts.sceneCount; n++) {
    if (opts.skipScenes?.has(n) === true) continue;
    if (existsSync(path.join(imageDir, `scene_${n}.jpg`))) continue;
    if (!existsSync(path.join(baseImages, `scene_${n}.jpg`))) continue;
    copyable.push(n);
  }

  const reusedScenes: number[] = [];
  const lines: string[] = [];
  if (copyable.length === 0) {
    return { baseRoot, reusedScenes, lines };
  }

  const baseBake = path.join(baseImages, "bake.json");
  const targetBake = path.join(imageDir, "bake.json");
  if (existsSync(baseBake) && !existsSync(targetBake)) {
    try {
      mkdirSync(imageDir, { recursive: true });
      copyFileSync(baseBake, targetBake);
      lines.push("assets/images/bake.json (reused from base vertical)");
    } catch {
    }
  }

  for (const n of copyable) {
    const targetJpg = path.join(imageDir, `scene_${n}.jpg`);
    try {
      mkdirSync(imageDir, { recursive: true });
      copyFileSync(path.join(baseImages, `scene_${n}.jpg`), targetJpg);
      for (const suffix of [".cache.json", ".source.json"]) {
        const sidecar = path.join(baseImages, `scene_${n}${suffix}`);
        if (existsSync(sidecar)) {
          copyFileSync(sidecar, path.join(imageDir, `scene_${n}${suffix}`));
        }
      }
    } catch {
      try {
        rmSync(targetJpg, { force: true });
      } catch {
      }
      continue;
    }
    reusedScenes.push(n);
    lines.push(`scene_${n}.jpg (reused from base vertical)`);
  }
  return { baseRoot, reusedScenes, lines };
}
