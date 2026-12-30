import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { bgmLicenseCredits, loadBgmCatalogue } from "@video/prompts";

/**
 * Attribution block for packaged video descriptions.
 *
 * The BGM library's third-party tracks (the 28 catalogue entries with a
 * `license` field in music.json) require a credit line in the video
 * description — CC BY requires it by license, the YouTube Free and
 * artist-release blocks demand it verbatim, and a prior Content ID claim
 * (2026-11-14) proved keeping the credit visible is also what keeps
 * disputes resolvable. The licence evidence lives in
 * `assets/bgm/<tag>.license.txt`; `checkBgmLicenseDrift` in @video/prompts
 * keeps catalogue and evidence from drifting.
 *
 * `appendBgmAttribution` reads the project's audio-config.yaml (the `bgm`
 * tag plus any `bgm_tracks` windows), maps them through the catalogue,
 * and appends one canonical credit line per distinct track. A missing or
 * unparseable audio-config, an unknown tag, an in-house synth track (no
 * `license` field), and project-relative file tracks all contribute
 * nothing — packaging never blocks on attribution.
 */

/** The slice of audio-config.yaml schema this module reads. */
interface AudioConfigBgm {
  bgm?: string | null;
  bgm_tracks?: { track?: string }[];
}

/** Path separators and media extensions mark a project-relative file
 *  track (audio-config's `bgm_tracks[].track` allows both), not a
 *  catalogue tag — those have no catalogue license to surface. */
const TRACK_PATH_RE = /[/\\]|\.(wav|mp3|m4a)$/i;

export function collectBgmTags(config: AudioConfigBgm | undefined): string[] {
  if (config === undefined) return [];
  const tags: string[] = [];
  if (typeof config.bgm === "string" && config.bgm.length > 0) {
    tags.push(config.bgm);
  }
  for (const window of config.bgm_tracks ?? []) {
    if (typeof window.track === "string" && window.track.length > 0) {
      tags.push(window.track);
    }
  }
  return tags.filter((tag) => !TRACK_PATH_RE.test(tag));
}

/** Append the attribution block to `description`. `maxChars` (when the
 *  platform caps description length) truncates the description itself,
 *  never the credits: the block is the obligation, the prose is not. */
export function appendBgmAttribution(
  description: string,
  projectRoot: string,
  maxChars?: number,
): string {
  const configPath = path.join(projectRoot, "audio-config.yaml");
  if (!existsSync(configPath)) return description;
  let config: AudioConfigBgm | undefined;
  try {
    config = parseYaml(readFileSync(configPath, "utf8")) as AudioConfigBgm;
  } catch {
    // a broken audio-config must not block packaging (same policy as the
    // youtube-cover reuse in the bilibili command)
    return description;
  }
  const lines = bgmLicenseCredits(collectBgmTags(config), loadBgmCatalogue());
  if (lines.length === 0) return description;
  const block = `\n\nMusic credits:\n${lines.join("\n")}`;
  if (maxChars !== undefined && description.length + block.length > maxChars) {
    const keep = Math.max(0, maxChars - block.length);
    return description.slice(0, keep).trimEnd() + block;
  }
  return description + block;
}
