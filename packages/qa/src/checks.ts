import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { probeAudioDuration } from "@video/media";
import type { RenderPlan } from "@video/vdsl";

const execFileAsync = promisify(execFile);

/**
 * Extended QA checks (plan T6.1, §13 QA Agent / §28): per-scene narration
 * sync, caption sync + caption fit (out-of-bounds proxy), and scene-boundary
 * detection — layered on top of the T3.3 duration/fps/resolution/audio/
 * black-frame/asset checks. Every finding carries a `fix` suggestion.
 */

const SCENE_SYNC_TOLERANCE_S = 0.15;
const CAPTION_MAX_LINES = 3;
const CAPTION_MAX_UNITS = 24;
const CAPTION_TAIL_TOLERANCE_S = 1;

export interface QaFixableFinding {
  level: "error" | "warn";
  check: string;
  message: string;
  fix?: string;
}

// ---------------------------------------------------------------------------
// SRT parsing
// ---------------------------------------------------------------------------

export interface SrtCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
}

function parseSrtTime(stamp: string): number {
  const m = stamp.trim().match(/^(\d{2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return Number.NaN;
  return (
    Number(m[1]) * 3600 +
    Number(m[2]) * 60 +
    Number(m[3]) +
    Number(m[4]!.padEnd(3, "0")) / 1000
  );
}

export function parseSrt(text: string): SrtCue[] {
  const cues: SrtCue[] = [];
  for (const block of text.split(/\r?\n[ \t]*\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim() !== "");
    if (lines.length < 2) continue;
    const timingIndex = lines.findIndex((l) => l.includes("-->"));
    const timing = lines[timingIndex];
    if (!timing) continue;
    const [from, to] = timing.split("-->");
    const startSec = parseSrtTime(from ?? "");
    const endSec = parseSrtTime(to ?? "");
    if (Number.isNaN(startSec) || Number.isNaN(endSec)) continue;
    const body = lines
      .slice(timingIndex + 1)
      .join(" ")
      .trim();
    cues.push({ index: cues.length + 1, startSec, endSec, text: body });
  }
  return cues;
}

export async function findCaptionFile(
  projectRoot: string,
): Promise<string | null> {
  const dir = path.join(projectRoot, "captions");
  if (!existsSync(dir)) return null;
  const files = (await readdir(dir)).filter((f) => f.endsWith(".srt")).sort();
  const first = files[0];
  return first ? path.join(dir, first) : null;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export interface SceneSyncRow {
  scene: string;
  audioSec: number;
  sceneSec: number;
  ok: boolean;
}

/** Narration vs scene duration, per scene (audio/caption sync §28): the
 * pipeline pads/normalizes WAVs to the synced storyboard duration, so any
 * drift beyond the tolerance means audio and storyboard disagree. */
export async function checkSceneAudioSync(
  plan: RenderPlan,
  projectRoot: string,
): Promise<{ rows: SceneSyncRow[]; findings: QaFixableFinding[] }> {
  const rows: SceneSyncRow[] = [];
  const findings: QaFixableFinding[] = [];
  for (const scene of plan.scenes) {
    if (!scene.audio) continue;
    const abs = path.isAbsolute(scene.audio)
      ? scene.audio
      : path.join(projectRoot, scene.audio);
    if (!existsSync(abs)) continue; // already an assets error
    let audioSec = 0;
    try {
      audioSec = await probeAudioDuration(abs);
    } catch {
      findings.push({
        level: "warn",
        check: "sceneAudioSync",
        message: `scene ${scene.id}: narration audio unreadable (${scene.audio})`,
        fix: "Re-run `video make` to regenerate it.",
      });
      continue;
    }
    const sceneSec = scene.durationInFrames / plan.project.fps;
    const ok = Math.abs(audioSec - sceneSec) <= SCENE_SYNC_TOLERANCE_S;
    rows.push({
      scene: scene.id,
      audioSec: Math.round(audioSec * 100) / 100,
      sceneSec: Math.round(sceneSec * 100) / 100,
      ok,
    });
    if (!ok) {
      findings.push({
        level: "error",
        check: "sceneAudioSync",
        message: `scene ${scene.id}: narration is ${audioSec.toFixed(2)}s but the scene is ${sceneSec.toFixed(2)}s`,
        fix: "Re-run `video make` (its sync-durations step rewrites the storyboard to measured audio).",
      });
    }
  }
  return { rows, findings };
}

export interface CaptionChecks {
  file: string | null;
  cues: number;
  ok: boolean;
}

/** Caption sync + fit (§28): the SRT must exist when scenes want captions,
 * stay monotonic, end inside the video, and fit the caption safe area.
 * Caption fit is plan-only and always runs — it must not depend on an SRT
 * existing. */
export async function checkCaptions(
  plan: RenderPlan,
  projectRoot: string,
  videoDurationSec: number,
): Promise<{ checks: CaptionChecks; findings: QaFixableFinding[] }> {
  const findings: QaFixableFinding[] = [];

  // Caption fit (out-of-bounds proxy, §28 "out-of-bounds elements"): the
  // plan's caption cues are already CJK-wrapped by the compiler, so the
  // check is per CUE — the safe area fits at most 3 lines at any instant,
  // which is what matters now that a scene holds several timed cues.
  for (const scene of plan.scenes) {
    for (const cue of scene.captions?.cues ?? []) {
      if (cue.lines.length > CAPTION_MAX_LINES) {
        findings.push({
          level: "error",
          check: "captionFit",
          message: `scene ${scene.id}: a caption cue wraps to ${cue.lines.length} lines (safe area fits ${CAPTION_MAX_LINES} × ${CAPTION_MAX_UNITS} units)`,
          fix: "Shorten the caption text or split the scene.",
        });
      }
    }
  }

  const wantsCaptions = plan.scenes.some(
    (s) => s.captions !== null && s.captions !== undefined,
  );
  const file = await findCaptionFile(projectRoot);

  if (wantsCaptions && file === null) {
    findings.push({
      level: "warn",
      check: "captions",
      message: "scenes declare captions but no captions/*.srt exists",
      fix: "Run `video make` to write captions from the synced storyboard.",
    });
    return {
      checks: {
        file: null,
        cues: 0,
        ok: !findings.some((f) => f.level === "error"),
      },
      findings,
    };
  }

  if (file === null) {
    return { checks: { file: null, cues: 0, ok: true }, findings };
  }

  const cues = parseSrt(await readFile(file, "utf8"));
  if (cues.length === 0) {
    findings.push({
      level: "warn",
      check: "captions",
      message: `${path.basename(file)} parsed to zero cues`,
      fix: "Regenerate captions (`video make` rewrites them from the storyboard).",
    });
    return { checks: { file, cues: 0, ok: false }, findings };
  }

  for (let i = 1; i < cues.length; i++) {
    if (cues[i]!.startSec < cues[i - 1]!.startSec) {
      findings.push({
        level: "error",
        check: "captions",
        message: `cue ${i + 1} starts before cue ${i} (non-monotonic captions)`,
        fix: "Regenerate captions — `video make` rewrites them from the synced storyboard.",
      });
      break;
    }
  }

  const last = cues[cues.length - 1]!;
  if (last.endSec > videoDurationSec + CAPTION_TAIL_TOLERANCE_S) {
    findings.push({
      level: "warn",
      check: "captions",
      message: `last caption ends at ${last.endSec.toFixed(2)}s but the video is ${videoDurationSec.toFixed(2)}s — cue times likely came from LLM estimates, not measured audio`,
      fix: "Re-run `video make` — its captions step times cues from the synced storyboard durations.",
    });
  }

  return {
    checks: {
      file,
      cues: cues.length,
      ok: !findings.some((f) => f.level === "error"),
    },
    findings,
  };
}

export interface BoundaryChecks {
  expectedStartsSec: number[];
  detectedCutsSec: number[];
  ok: boolean;
}

/** Scene-boundary detection (§28): cuts are detected from pixel scene
 * scores and compared to the plan's expected boundaries. Fades blur the
 * exact timestamp, so this is tolerance- and warn-level — the contact
 * sheet remains the visual ground truth. */
export interface StaleRenderChecks {
  checked: number;
  stale: string[];
  ok: boolean;
}

/**
 * Stale scene-render detection (learned 2026-10-24,
 * ai-era-software-engineering-11-shifts-en): the per-scene mp4 cache keys
 * do NOT include the scene image's content, so a regenerated scene_N.jpg
 * does not invalidate scenes/NN-scene-XX.mp4 — the render replays the OLD
 * picture and the video becomes a patchwork of eras. Compare mtimes: an
 * mp4 older than its scene image means the shipped frame is stale.
 */
export async function checkStaleSceneRenders(
  plan: RenderPlan,
  projectRoot: string,
): Promise<{ findings: QaFixableFinding[]; checks: StaleRenderChecks }> {
  const findings: QaFixableFinding[] = [];
  const stale: string[] = [];
  let checked = 0;
  const scenesDir = path.join(projectRoot, "scenes");
  if (!existsSync(scenesDir)) {
    return { findings, checks: { checked: 0, stale: [], ok: true } };
  }
  const files = await readdir(scenesDir);
  for (const scene of plan.scenes) {
    if (scene.component !== "ImageBackground") continue;
    const src =
      typeof (scene.props as { src?: unknown } | undefined)?.src === "string"
        ? (scene.props as { src: string }).src
        : undefined;
    if (!src || !existsSync(src)) continue;
    const idNum = scene.id?.match(/scene[-_]?(\d+)/)?.[1];
    if (idNum === undefined) continue;
    const n = parseInt(idNum, 10);
    const mp4File = files.find((f) => {
      const fm = f.match(/scene[-_]?(\d+)\.mp4$/);
      return fm !== null && fm[1] !== undefined && parseInt(fm[1], 10) === n;
    });
    if (mp4File === undefined) continue; // no render at all — not this check's job
    const [imgStat, mp4Stat] = await Promise.all([
      stat(src),
      stat(path.join(scenesDir, mp4File)),
    ]);
    checked += 1;
    if (mp4Stat.mtimeMs < imgStat.mtimeMs) {
      stale.push(scene.id ?? `scene-${n}`);
      findings.push({
        level: "warn",
        check: "stale-render",
        message: `scene ${n}'s mp4 predates its regenerated scene image — the video may show a stale picture`,
        fix: "rm scenes/*.mp4 scenes/*.json and re-run `video make` to re-render the affected scenes.",
      });
    }
  }
  return { findings, checks: { checked, stale, ok: stale.length === 0 } };
}

export async function detectSceneCuts(videoPath: string): Promise<number[]> {
  const res = await execFileAsync("ffmpeg", [
    "-nostats",
    "-i",
    videoPath,
    "-vf",
    // 0.02, not the camera-footage 0.4: illustration-to-illustration cuts
    // share most pixels between consecutive scenes and score ~0.01-0.02
    // (measured on carlo-pizza 2026-10-24 — 0.4 detected 0/45 hard cuts,
    // 0.02 detected 24 at pts exactly on expected starts).
    "select='gte(scene,0.02)',showinfo",
    "-an",
    "-sn",
    "-dn",
    "-f",
    "null",
    "-",
  ]);
  return [...res.stderr.matchAll(/pts_time:([\d.]+)/g)].map(
    (m) => Math.round(Number.parseFloat(m[1]!) * 100) / 100,
  );
}

export async function checkSceneBoundaries(
  plan: RenderPlan,
  videoPath: string,
  detectedCuts?: number[] | Error,
): Promise<{ checks: BoundaryChecks; findings: QaFixableFinding[] }> {
  const fps = plan.project.fps;
  const expectedStartsSec = plan.scenes
    .slice(1) // scene 0 always starts at 0 — not a "cut"
    .map((s) => Math.round((s.startFrame / fps) * 100) / 100);

  let detected: number[];
  try {
    if (detectedCuts instanceof Error) throw detectedCuts;
    detected = detectedCuts ?? (await detectSceneCuts(videoPath));
  } catch (err) {
    return {
      checks: {
        expectedStartsSec,
        detectedCutsSec: [],
        ok: false,
      },
      findings: [
        {
          level: "warn",
          check: "sceneBoundaries",
          message: `cut detection failed: ${(err as Error).message.split("\n")[0]}`,
          fix: "Inspect qa/contact-sheet.png manually.",
        },
      ],
    };
  }

  // Count how many expected boundaries have a detected cut nearby (±0.5s
  // — fade transitions shift the score peak off the exact boundary).
  const matched = expectedStartsSec.filter((e) =>
    detected.some((d) => Math.abs(d - e) <= 0.5),
  ).length;
  const ok =
    expectedStartsSec.length === 0 ||
    matched >= Math.ceil(expectedStartsSec.length * 0.5);
  const findings: QaFixableFinding[] = ok
    ? []
    : [
        {
          level: "warn",
          check: "sceneBoundaries",
          message: `only ${matched}/${expectedStartsSec.length} expected scene cuts detected (transitions and slow scenes blur pixel deltas)`,
          fix: "Check qa/contact-sheet.png; if scenes truly ran together, verify per-scene durations in the storyboard.",
        },
      ];
  return {
    checks: { expectedStartsSec, detectedCutsSec: detected, ok },
    findings,
  };
}
