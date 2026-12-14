import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { overridesPath } from "@video/media";

/**
 * Content-keyed cache for the render tail — `render-preview` and `mix`.
 *
 * The front of the pipeline already caches itself: images carry a sha
 * sidecar, narration carries a content key, the storyboard carries a
 * derived hash. The tail cached nothing, so an interrupted render meant
 * re-rendering from scratch — the most expensive minutes in the run.
 *
 * The rule here is deliberately plain: hash the files whose CONTENT
 * decides the output (yaml, srt, config), stamp the files whose
 * mtime+size decides it (images, wavs, bakes), and remember that key
 * next to the output. Same key + output still present → the work is
 * already done.
 *
 * `REVISION` invalidates every cached render when the recipe changes.
 */

const REVISION = "tail-cache/1";

export interface TailCacheInputs {
  /** Files whose CONTENT decides the output. */
  content: string[];
  /** Files whose size+mtime decides the output (big media). */
  stamps: string[];
}

/** What a step tells the cache: which file anchors the entry, which
 *  outputs must exist for the cached work to count as done, and how the
 *  inputs are read (at check time — a previous step may have changed
 *  them since the run started). */
export interface TailCacheSpec {
  anchor: string;
  requires: string[];
  inputs: () => Promise<TailCacheInputs>;
}

async function hashContent(file: string): Promise<string> {
  try {
    const bytes = await readFile(file);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    // A missing input contributes nothing — the step itself will fail
    // on it, and the key must not depend on the failure mode.
    return "absent";
  }
}

async function hashStamp(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return "absent";
  }
}

/** The key for a tail step: revision + content hashes + stamps. */
export async function tailCacheKey(inputs: TailCacheInputs): Promise<string> {
  const hash = createHash("sha256").update(REVISION);
  for (const file of [...inputs.content].sort()) {
    hash.update(`\u0000content\u0000${file}\u0000${await hashContent(file)}`);
  }
  for (const file of [...inputs.stamps].sort()) {
    hash.update(`\u0000stamp\u0000${file}\u0000${await hashStamp(file)}`);
  }
  if (process.env["TAIL_KEY_TRACE"] === "1") {
    for (const file of [...inputs.content].sort()) {
      console.error(`[tailtrace] content ${file} ${await hashContent(file)}`);
    }
    for (const file of [...inputs.stamps].sort()) {
      console.error(`[tailtrace] stamp ${file} ${await hashStamp(file)}`);
    }
  }
  return hash.digest("hex");
}

/** The sidecar path for an output — `<output>.cache.json`, the same
 *  neighbour convention as the image cache's `scene_N.cache.json`. */
export function sidecarPath(output: string): string {
  return `${output}.cache.json`;
}

export async function readTailCache(
  output: string,
): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(sidecarPath(output), "utf8")) as {
      key?: string;
    };
    return typeof raw.key === "string" ? raw.key : undefined;
  } catch {
    return undefined;
  }
}

/** The anchor's size+mtime when the cache was written. A later
 *  overwrite of the output (another command re-rendering it) changes
 *  the stamp and invalidates the entry. */
async function readTailCacheStamp(anchor: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(sidecarPath(anchor), "utf8")) as {
      output?: string;
    };
    return typeof raw.output === "string" ? raw.output : undefined;
  } catch {
    return undefined;
  }
}

async function stampOf(file: string): Promise<string | undefined> {
  try {
    const s = await stat(file);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** True when the outputs exist, the key matches, and the anchor was not
 *  overwritten since the cache was written. */
export async function tailCacheHit(
  anchor: string,
  requires: string[],
  key: string,
): Promise<boolean> {
  for (const file of [anchor, ...requires]) {
    if ((await stampOf(file)) === undefined) return false;
  }
  if ((await readTailCache(anchor)) !== key) return false;
  return (await readTailCacheStamp(anchor)) === (await stampOf(anchor));
}

export async function writeTailCache(
  anchor: string,
  key: string,
): Promise<void> {
  const stamp = await stampOf(anchor);
  // No output, no entry — a sidecar for a file that does not exist would
  // only confuse the next run.
  if (stamp === undefined) return;
  await mkdir(path.dirname(anchor), { recursive: true });
  await writeFile(
    sidecarPath(anchor),
    `${JSON.stringify({ key, revision: REVISION, output: stamp }, null, 2)}\n`,
    "utf8",
  );
}

/** Every file under a directory (recursively), for the stamp list.
 *  A missing directory yields an empty list — nothing to depend on. */
export async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(full);
    }
  }
  await walk(dir);
  return out.sort();
}

/** The render-preview step's tail-cache spec: what the preview depends
 *  on and which outputs must exist. ONE definition — the make step and
 *  the dry-run impact table judge the same inputs from it. */
export function renderTailCacheSpec(projectRoot: string): TailCacheSpec {
  return {
    anchor: path.join(projectRoot, "output", "preview.mp4"),
    requires: [path.join(projectRoot, "output", "preview-faststart.mp4")],
    inputs: async () => ({
      content: [
        path.join(projectRoot, "storyboard", "storyboard.yaml"),
        ...(await listFiles(path.join(projectRoot, "captions"))),
      ],
      stamps: [
        ...(await listFiles(path.join(projectRoot, "assets", "images"))),
        ...(await listFiles(path.join(projectRoot, "assets", "frames"))),
        // Footage clips are scene inputs too (VideoBackground): a
        // replaced clip must invalidate the preview even though the
        // storyboard and captions are unchanged.
        ...(await listFiles(path.join(projectRoot, "assets", "video"))),
        ...(await listFiles(path.join(projectRoot, "assets", "ai-video"))),
        // Footage clips are scene inputs too (VideoBackground): a
        // replaced clip must invalidate the preview even though the
        // storyboard and captions are unchanged.
      ],
    }),
  };
}

/** The mix step's tail-cache spec: narration + BGM + SFX + the rendered
 *  preview, against the final mix. ONE definition for step and table. */
export function mixTailCacheSpec(projectRoot: string): TailCacheSpec {
  const overrides = overridesPath(projectRoot);
  return {
    anchor: path.join(projectRoot, "output", "final-mixed.mp4"),
    requires: [],
    inputs: async () => ({
      content: [
        path.join(projectRoot, "audio-config.yaml"),
        path.join(projectRoot, "storyboard", "storyboard.yaml"),
        // Existing mixes may precede the per-scene holds used by the mixer.
        ...(existsSync(overrides) ? [overrides] : []),
        // The mix takes the rendered preview as its video source. Content
        // identity, not a stamp: the concat rewrites the file on every
        // render step run (same bytes, new mtime), and a stamp here made
        // the mix re-run forever (PR 06).
        path.join(projectRoot, "output", "preview.mp4"),
      ],
      stamps: [
        ...(await listFiles(path.join(projectRoot, "assets", "audio"))),
        ...(await listFiles(path.join(projectRoot, "assets", "audio-assets"))),
      ],
    }),
  };
}
