/**
 * Central prompt registry — every LLM prompt lives as a file under
 * `packages/prompts/prompts/` and is loaded through here. Source files keep
 * exporting the same `SYSTEM_PROMPT` constants they always did; only the
 * storage moved (inline TS template literal → managed file).
 *
 * Layout: one file per prompt, kebab-case stem (e.g. `storyboard.md`,
 * `image-styles.yaml`, `music.json`). `.md` files hold a single prompt body;
 * the loader strips exactly one trailing newline so file content stays
 * byte-identical to the historical template literals (prompt_hash lineage
 * depends on that).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { promptsDir, stripTrailingNewline } from "./prompt-loader.js";

export {
  fillPrompt,
  listPromptFiles,
  loadedPromptNames,
  loadPrompt,
  promptFilePath,
  promptsDir,
  readPromptFile,
  stripTrailingNewline,
} from "./prompt-loader.js";

export interface ImageStylePreset {
  /** Extra system rules for the prompt-expanding LLM. */
  systemBlock: string;
  /** Style contract appended verbatim to the final image prompt. */
  promptSuffix: string;
}

const structuredCache = new Map<string, unknown>();

/** `image-styles.yaml` — style → preset map. Each string value is
 * newline-normalized like `loadPrompt`. */
export function loadImageStylePresets(): Record<string, ImageStylePreset> {
  return loadStructured("image-styles.yaml", (text) => {
    const parsed = parseYaml(text) as Record<string, ImageStylePreset>;
    for (const preset of Object.values(parsed)) {
      for (const key of Object.keys(preset) as (keyof ImageStylePreset)[]) {
        preset[key] = stripTrailingNewline(preset[key]);
      }
    }
    return parsed;
  });
}

/** One entry of the curated BGM library (`assets/bgm/<tag>.<ext>`).
 *
 *  The measurements are real: `duration_sec` from ffprobe, `loudness_lufs_i`
 *  and `dynamic_range_lu` from `ffmpeg -af ebur128`. They are here because
 *  two of them change the choice, and a filename does not tell you either:
 *
 *  - `loudness_lufs_i` spans ~8 dB across the library while the mixer
 *    applies ONE fixed bed attenuation (-18 dB by default), so a quiet
 *    master lands several dB under the narration and a loud one swamps it.
 *  - `dynamic_range_lu` above ~8 means the track breathes, so the bed
 *    swells in the gaps between narration.
 *  - `needs_loop_under_300s` marks tracks shorter than a typical runtime,
 *    which loop with an audible seam unless the track ends cleanly.
 */
export interface BgmCatalogueEntry {
  track: string;
  artist: string;
  /** File name inside `assets/bgm/`. */
  file: string;
  duration_sec: number;
  loudness_lufs_i: number;
  dynamic_range_lu: number;
  /** Scenario guidance for the audio planner. */
  use_when: string;
  avoid_when: string;
  needs_loop_under_300s: boolean;
  quiet_master: boolean;
  wide_dynamics: boolean;
  note?: string;
  /** Third-party rights data. Present exactly for tracks captured from
   *  outside sources (the 28 entries with a `Source:` URL in
   *  `assets/bgm/<tag>.license.txt`); absent for in-house synthesized
   *  tracks, which need no credit. `checkBgmLicenseDrift` keeps the two
   *  sources from drifting. */
  license?: {
    /** Verbatim `LICENSE:` line from the license file. */
    type: string;
    /** Canonical source page. */
    source_url: string;
  };
}

export type BgmCatalogue = Record<string, BgmCatalogueEntry>;

/** `music.json` — the curated BGM library index: tag → entry. Replaces the
 *  old tag → generation-prompt map, which only existed to feed the
 *  (now removed) music-generation API. The optional `dirOverride`
 *  exists for tests that need to exercise the integrity check against
 *  a sandbox copy of the catalogue. */
export function loadBgmCatalogue(dirOverride?: string): BgmCatalogue {
  return loadStructured(
    "music.json",
    (text) => JSON.parse(text) as BgmCatalogue,
    dirOverride,
  );
}

/** Audio extensions the curated library accepts. Mirrors
 *  `FileBasedAudioAssetProvider` in @video/audio-assets — keep both
 *  lists in sync, otherwise `provider` and `catalogue` will disagree
 *  on what counts as a real track. */
export const BGM_TRACK_EXTENSIONS = [".wav", ".mp3", ".m4a"] as const;

/** Path resolution for the curated BGM library on disk. The library
 *  lives at `<repoRoot>/assets/bgm/`. Caller should pass the repo
 *  root explicitly; if omitted we walk up from the prompts package
 *  looking for the first directory that has a `package.json` with
 *  `{ workspaces: [...] }` — that is the monorepo root and the
 *  conventional location of the curated library. */
export function resolveBgmDirectory(repoRoot?: string): string {
  const root = repoRoot ?? findRepoRoot();
  return path.join(root, "assets", "bgm");
}

/** Walk up from the prompts package looking for the monorepo root.
 *  The pnpm convention is a `pnpm-workspace.yaml` next to the root
 *  `package.json` — that marker names the repo unambiguously. Returns
 *  undefined leaves the caller with `assets/bgm/` read against the CWD
 *  (the right answer for tools run from the repo root). */
function findRepoRoot(): string {
  let dir = path.resolve(promptsDir(), "..", "..", "..");
  for (let i = 0; i < 6; i++) {
    const workspaceYaml = path.join(dir, "pnpm-workspace.yaml");
    const pkg = path.join(dir, "package.json");
    if (existsSync(workspaceYaml) && existsSync(pkg)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fall back: the directory two levels above the prompts prompt files
  // — the conventional `packages/<this>` install layout when the
  // package is consumed outside the monorepo.
  return path.resolve(promptsDir(), "..", "..", "..");
}

/** Drift report from `validateBgmCatalogue`. Pure data — no console
 *  output, no fs writes. The CLI composes a human-readable warning from
 *  these buckets at startup so a missing track doesn't surface mid-mix. */
export interface BgmDriftReport {
  /** Tags in music.json with no matching file on disk. These will
   *  resolve to "tag not found" at mix time. */
  catalogueOrphans: string[];
  /** Files in assets/bgm/ with no entry in music.json. These never
   *  reach the LLM planner because the catalogue drives its prompt. */
  filesystemOrphans: string[];
}

/** Cross-check `music.json` against `assets/bgm/`. Returns the catalogue
 *  plus a drift report. Pure — no logging, no side effects — so the
 *  caller can decide whether to warn, fail, or keep going.
 *
 *  Use this at startup (CLI entry) or before audio-plan fills its
 *  prompt, NOT inside a hot path. Reads fs twice (catalogue JSON and
 *  library directory). `catalogueDirOverride` lets tests inject a
 *  sandbox copy of `music.json`. */
export function loadAndValidateBgmCatalogue(
  repoRoot?: string,
  catalogueDirOverride?: string,
): { catalogue: BgmCatalogue; drift: BgmDriftReport } {
  const catalogue = loadBgmCatalogue(catalogueDirOverride);
  const libDir = resolveBgmDirectory(repoRoot);
  const filesOnDisk = new Set<string>();
  if (existsSync(libDir)) {
    for (const entry of readdirSync(libDir)) {
      const ext = path.extname(entry).toLowerCase();
      if ((BGM_TRACK_EXTENSIONS as readonly string[]).includes(ext)) {
        filesOnDisk.add(entry.slice(0, -ext.length));
      }
    }
  }
  const catalogueKeys = new Set(Object.keys(catalogue));
  const catalogueOrphans = [...catalogueKeys].filter(
    (tag) => !filesOnDisk.has(tag),
  );
  const filesystemOrphans = [...filesOnDisk].filter(
    (tag) => !catalogueKeys.has(tag),
  );
  return {
    catalogue,
    drift: {
      catalogueOrphans: catalogueOrphans.sort(),
      filesystemOrphans: filesystemOrphans.sort(),
    },
  };
}

/** Format one attribution line for a video description. CC attribution
 *  wants author + title + link + license name; the YouTube Free and
 *  artist-release blocks the library relies on demand the same shape, so
 *  one canonical line serves every license family:
 *  `Artist - Track · license type · source url`. */
export function formatBgmCredit(entry: BgmCatalogueEntry): string {
  return `${entry.artist} - ${entry.track} · ${entry.license?.type ?? ""} · ${entry.license?.source_url ?? ""}`;
}

/** Attribution lines for the BGM tracks a project actually uses. Unknown
 *  tags, in-house synth tracks (no `license` field), and file-path
 *  tracks are skipped — the caller passes the union of `bgm` and
 *  `bgm_tracks[].track` from audio-config.yaml and gets back only the
 *  lines the licenses require, deduplicated in first-seen order. */
export function bgmLicenseCredits(
  tags: Iterable<string>,
  catalogue?: BgmCatalogue,
): string[] {
  const cat = catalogue ?? loadBgmCatalogue();
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const tag of tags) {
    const entry = cat[tag];
    if (entry?.license === undefined) continue;
    const line = formatBgmCredit(entry);
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}

/** Cross-check the catalogue's `license` fields against the evidence
 *  files in `assets/bgm/<tag>.license.txt`. The catalogue drives what
 *  gets published in descriptions; the license files hold the verbatim
 *  evidence. The two must agree: every catalogue license needs its file
 *  (with the same source URL), and every file that states an ATTRIBUTION
 *  obligation needs a catalogue entry — otherwise a description ships
 *  without the credit its license demands. Pure — returns drift buckets,
 *  no logging. */
export function checkBgmLicenseDrift(
  repoRoot?: string,
  catalogueDirOverride?: string,
): {
  missingLicenseFiles: string[];
  licenseFilesWithoutEntry: string[];
  urlMismatches: string[];
} {
  const catalogue = loadBgmCatalogue(catalogueDirOverride);
  const libDir = resolveBgmDirectory(repoRoot);
  const filesWithAttribution = new Set<string>();
  if (existsSync(libDir)) {
    for (const name of readdirSync(libDir)) {
      if (!name.endsWith(".license.txt")) continue;
      const text = readFileSync(path.join(libDir, name), "utf8");
      if (/^ATTRIBUTION:/m.test(text)) {
        filesWithAttribution.add(name.slice(0, -".license.txt".length));
      }
    }
  }
  const catalogueLicensed = new Set(
    Object.entries(catalogue)
      .filter(([, entry]) => entry.license !== undefined)
      .map(([tag]) => tag),
  );
  const missingLicenseFiles = [...catalogueLicensed].filter(
    (tag) => !existsSync(path.join(libDir, `${tag}.license.txt`)),
  );
  const licenseFilesWithoutEntry = [...filesWithAttribution].filter(
    (tag) => !catalogueLicensed.has(tag),
  );
  const urlMismatches: string[] = [];
  for (const tag of catalogueLicensed) {
    const file = path.join(libDir, `${tag}.license.txt`);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const url = catalogue[tag]?.license?.source_url ?? "";
    if (url !== "" && !text.includes(url)) urlMismatches.push(tag);
  }
  return {
    missingLicenseFiles,
    licenseFilesWithoutEntry,
    urlMismatches,
  };
}

/** Default BGM tag — the one the audio-plan agent picks when nothing in
 *  the article specifically suggests another mood. Lives here (not in
 *  `music.json` or in any agent) so it stays a single source of truth:
 *  the audio-plan prompt fills it in, the CLI's agent-ask falls back to
 *  it, and the runtime resolver confirms the file exists. If this is
 *  `null` or an unregistered tag, both fallbacks will pick the first
 *  track alphabetically from the validated catalogue. */
export const BGM_DEFAULT_TAG = "light-gravity";

/** Render the catalogue as the compact table the audio planner reads.
 *
 *  Deliberately one line per track: the planner needs the scenario, the
 *  two measurements that change the choice, and nothing else. Duration and
 *  loudness are inlined because "does this loop?" and "will this be
 *  audible under the narration?" are the questions a track title cannot
 *  answer.
 */
export function renderBgmCatalogue(catalogue?: BgmCatalogue): string {
  const cat = catalogue ?? loadBgmCatalogue();
  return Object.entries(cat)
    .map(([tag, e]) => {
      const flags = [
        e.needs_loop_under_300s ? "loops under 300s" : null,
        e.quiet_master ? "QUIET master" : null,
        e.wide_dynamics ? "wide dynamics" : null,
      ]
        .filter((f): f is string => f !== null)
        .join(", ");
      const tail = flags.length > 0 ? ` [${flags}]` : "";
      return (
        `- ${tag} — "${e.track}" (${e.artist}), ${e.duration_sec}s, ` +
        `${e.loudness_lufs_i} LUFS, ${e.dynamic_range_lu} LU${tail}\n` +
        `    use when: ${e.use_when}\n` +
        `    avoid when: ${e.avoid_when}` +
        (e.note !== undefined ? `\n    note: ${e.note}` : "")
      );
    })
    .join("\n");
}

function loadStructured<T>(
  file: string,
  parse: (text: string) => T,
  /** Override the directory `file` is read from. Tests pass a sandbox
   *  root here so the `loadAndValidateBgmCatalogue` integrity check
   *  can be exercised with a hand-crafted catalogue without touching
   *  the real `packages/prompts/prompts/music.json` on disk. */
  dirOverride?: string,
): T {
  const cachedKey = dirOverride ? `${dirOverride}::${file}` : file;
  const hit = structuredCache.get(cachedKey) as T | undefined;
  if (hit !== undefined) {
    return hit;
  }
  const dir = dirOverride ?? promptsDir();
  const value = parse(readFileSync(path.join(dir, file), "utf8"));
  structuredCache.set(cachedKey, value);
  return value;
}

export {
  applyRecorded,
  blockLayout,
  buildEnvelope,
  evalSnapshotPath,
  evalsDir,
  listEvalAgents,
  listEvalCases,
  listEvalFiles,
  listSnapshotIds,
  loadEnvelope,
  loadEvalFixture,
  parseEvalFixture,
  renderEnvelopeYaml,
  renderYaml,
  sha256,
  sha256OfMessages,
  type CaseEnvelope,
  type EvalCaseRef,
  type EvalExpectation,
  type EvalFixture,
  type MessageEnvelope,
} from "./evals.js";
