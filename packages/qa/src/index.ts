import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { RenderPlan } from "@video/vdsl";
import {
  checkCaptions,
  checkSceneAudioSync,
  checkSceneBoundaries,
  checkStaleSceneRenders,
  detectSceneCuts,
} from "./checks.js";
export {
  SEVERITY_AGREEMENT_TOLERANCE,
  SEVERITY_ERROR_THRESHOLD,
  SEVERITY_PROMOTE_THRESHOLD,
  buildSeverityState,
  isGradedFinding,
  levelForScore,
  severityFactsFrom,
  severityScaleFor,
  type SeverityFacts,
} from "./severity.js";

const execFileAsync = promisify(execFile);

/**
 * QA groundwork (plan §28 / T3.3): after every render, probe the artifact
 * and write qa/render-report.json + qa/contact-sheet.png. Deterministic,
 * ffmpeg/ffprobe-based; the export gate itself lands in T6.2 — for now
 * callers surface the report but previews do not hard-fail on findings.
 */

export interface VideoStreamInfo {
  width: number;
  height: number;
  fps: number;
  duration: number;
  hasAudio: boolean;
}

export async function probeVideo(file: string): Promise<VideoStreamInfo> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=width,height,r_frame_rate,codec_type",
    "-show_entries",
    "format=duration",
    "-of",
    "json",
    file,
  ]);
  const parsed = JSON.parse(stdout) as {
    streams: {
      width?: number;
      height?: number;
      r_frame_rate?: string;
      codec_type?: string;
    }[];
    format?: { duration?: string };
  };
  const video = parsed.streams.find((s) => s.codec_type === "video");
  if (!video?.width || !video.height || !video.r_frame_rate) {
    throw new Error(`probeVideo: no video stream in ${file}`);
  }
  const [num, den] = video.r_frame_rate.split("/").map(Number);
  const fps = den ? (num ?? 0) / den : 0;
  return {
    width: video.width,
    height: video.height,
    fps: Math.round(fps * 1000) / 1000,
    duration: Number.parseFloat(parsed.format?.duration ?? "0"),
    hasAudio: parsed.streams.some((s) => s.codec_type === "audio"),
  };
}

export interface BlackSegment {
  start: number;
  end: number;
  duration: number;
}

/**
 * Detect fully-black segments via ffmpeg blackdetect. pix_th=0.05 keeps
 * the pixel-black threshold BELOW the dark-tech theme background
 * (~7% luma / #0a0e14): at the previous 0.10, background pixels counted
 * as black, so sparse diagram scenes (thin strokes on the dark theme)
 * tripped the ≥98%-black-pixels frame rule. True black (luma ~0 —
 * injected gaps, dead renders) still detects; the theme never does.
 */
export async function detectBlackFrames(
  file: string,
  opts: { minDurationSec?: number } = {},
): Promise<BlackSegment[]> {
  const d = opts.minDurationSec ?? 0.5;
  const { stderr } = await execFileAsync("ffmpeg", [
    "-nostats",
    "-i",
    file,
    "-vf",
    `blackdetect=d=${d}:pix_th=0.05`,
    "-an",
    "-sn",
    "-dn",
    "-f",
    "null",
    "-",
  ]);
  const segments: BlackSegment[] = [];
  for (const m of stderr.matchAll(
    /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g,
  )) {
    segments.push({
      start: Number.parseFloat(m[1]!),
      end: Number.parseFloat(m[2]!),
      duration: Number.parseFloat(m[3]!),
    });
  }
  return segments;
}

/** Tile N evenly-spaced frames into one PNG (plan §28 contact sheet).
 * `caption` (v0.6) is drawn as a bottom overlay when a system font is
 * available; no font → no caption, sheet unchanged. */
export async function makeContactSheet(
  file: string,
  outPath: string,
  opts: { frames?: number; thumbWidth?: number; caption?: string } = {},
): Promise<void> {
  const info = await probeVideo(file);
  await writeContactSheet(file, outPath, info, opts);
}

async function writeContactSheet(
  file: string,
  outPath: string,
  info: VideoStreamInfo,
  opts: { frames?: number; thumbWidth?: number; caption?: string } = {},
): Promise<void> {
  const frames = Math.min(
    opts.frames ?? 12,
    Math.max(1, Math.floor(info.duration)),
  );
  const cols = Math.ceil(Math.sqrt(frames));
  const rows = Math.ceil(frames / cols);
  const thumbWidth = opts.thumbWidth ?? 320;
  const vf = contactSheetFilter(
    frames / info.duration,
    thumbWidth,
    cols,
    rows,
    opts.caption,
  );
  await mkdir(path.dirname(outPath), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-y",
    "-i",
    file,
    "-vf",
    vf,
    "-frames:v",
    "1",
    outPath,
  ]);
}

/** Pure filter-string builder (unit-testable without ffmpeg). */
export function contactSheetFilter(
  fps: number,
  thumbWidth: number,
  cols: number,
  rows: number,
  caption?: string,
): string {
  const base = `fps=${fps},scale=${thumbWidth}:-1,tile=${cols}x${rows}`;
  const font = caption ? firstSystemFont() : null;
  if (!caption || !font) return base;
  const escaped = caption
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/:/g, "\\:");
  return (
    base +
    `,drawtext=fontfile='${font}':text='${escaped}':x=8:y=h-th-8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6`
  );
}

const FONT_CANDIDATES = [
  "/System/Library/Fonts/Helvetica.ttc", // macOS
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", // Linux
];

function firstSystemFont(): string | null {
  for (const f of FONT_CANDIDATES) {
    if (existsSync(f)) return f;
  }
  return null;
}

export interface QaFinding {
  level: "error" | "warn";
  check: string;
  message: string;
  /** Concrete remediation — every T6.1 finding carries one. */
  fix?: string;
}

export interface RenderReport {
  video: string;
  generatedAt: string;
  ok: boolean;
  findings: QaFinding[];
  checks: {
    duration: { expectedSec: number; actualSec: number; ok: boolean };
    fps: { expected: number; actual: number; ok: boolean };
    resolution: { expected: string; actual: string; ok: boolean };
    audio: { hasAudio: boolean; expectedAudio: boolean; ok: boolean };
    blackFrames: BlackSegment[];
    assets: { missing: string[]; ok: boolean };
    sceneAudioSync: {
      rows: import("./checks.js").SceneSyncRow[];
      ok: boolean;
    };
    captions: import("./checks.js").CaptionChecks;
    sceneBoundaries: import("./checks.js").BoundaryChecks;
    staleRenders: import("./checks.js").StaleRenderChecks;
  };
}

interface VideoAnalysis {
  info: VideoStreamInfo;
  blackFrames: BlackSegment[];
  detectedCuts: number[] | Error;
}

interface QaCache extends VideoAnalysis {
  detectedCuts: number[];
  version: number;
  videoKey: string;
  sheetKey: string;
}

export interface RenderReportOptions {
  /** Duration tolerance in seconds (frame rounding at 30fps ≈ 0.03s/scene). */
  durationToleranceSec?: number;
  /** Root for resolving project-relative asset/audio paths. Defaults to
   * the standard layout's project root: the parent of the video's dir. */
  projectRoot?: string;
}

/** Build the render report for a rendered video against its RenderPlan. */
export async function buildRenderReport(
  plan: RenderPlan,
  videoPath: string,
  opts: RenderReportOptions = {},
): Promise<RenderReport> {
  return reportForVideo(plan, videoPath, opts);
}

async function reportForVideo(
  plan: RenderPlan,
  videoPath: string,
  opts: RenderReportOptions,
  analysis?: VideoAnalysis,
): Promise<RenderReport> {
  const tolerance = opts.durationToleranceSec ?? 0.5;
  const projectRoot = opts.projectRoot ?? path.dirname(path.dirname(videoPath));
  const findings: QaFinding[] = [];
  const info = analysis?.info ?? (await probeVideo(videoPath));

  const expectedDuration = plan.totalFrames / plan.project.fps;
  const durationOk = Math.abs(info.duration - expectedDuration) <= tolerance;
  if (!durationOk) {
    findings.push({
      level: "error",
      check: "duration",
      message: `video is ${info.duration.toFixed(2)}s but the plan says ${expectedDuration.toFixed(2)}s (tolerance ${tolerance}s)`,
      fix: "Re-render (`video preview` / `video final`) or check the storyboard for duration drift.",
    });
  }

  const fpsOk = Math.abs(info.fps - plan.project.fps) < 0.01;
  if (!fpsOk) {
    findings.push({
      level: "error",
      check: "fps",
      message: `video is ${info.fps}fps but the plan says ${plan.project.fps}fps`,
      fix: "Re-render without --draft, or align the plan fps with the composition.",
    });
  }

  const expectedRes = `${plan.project.width}x${plan.project.height}`;
  const actualRes = `${info.width}x${info.height}`;
  const resOk = actualRes === expectedRes;
  if (!resOk) {
    findings.push({
      level: "error",
      check: "resolution",
      message: `video is ${actualRes} but the plan says ${expectedRes}`,
      fix: "Draft renders are 960x540@15 — this report must come from a full-resolution render.",
    });
  }

  const expectedAudio = plan.scenes.some((s) => s.audio !== null);
  const audioOk = info.hasAudio === expectedAudio;
  if (!audioOk) {
    findings.push({
      level: "warn",
      check: "audio",
      message: info.hasAudio
        ? "video has an audio track but no scene declares narration audio"
        : "scenes declare narration audio but the video has no audio track",
    });
  }

  const blackFrames =
    analysis?.blackFrames ?? (await detectBlackFrames(videoPath));
  for (const seg of blackFrames) {
    findings.push({
      level: "warn",
      check: "blackFrames",
      message: `black segment ${seg.start.toFixed(2)}s–${seg.end.toFixed(2)}s (${seg.duration.toFixed(2)}s) — intentional fade-to-black or a dead scene?`,
    });
  }

  const missing: string[] = [];
  for (const asset of plan.assets ?? []) {
    const abs = path.isAbsolute(asset.path)
      ? asset.path
      : path.join(projectRoot, asset.path);
    if (asset.path && !existsSync(abs)) missing.push(asset.path);
  }
  for (const scene of plan.scenes) {
    if (scene.audio && !existsSync(path.join(projectRoot, scene.audio))) {
      missing.push(scene.audio);
    }
  }
  if (missing.length > 0) {
    findings.push({
      level: "error",
      check: "assets",
      message: `missing files: ${missing.join(", ")}`,
      fix: "Regenerate with `video make`, or remove the dangling reference from the storyboard.",
    });
  }

  // T6.1 extended checks: per-scene narration sync, caption sync + fit,
  // scene-boundary detection. All findings carry fix suggestions.
  const sceneSync = await checkSceneAudioSync(plan, projectRoot);
  findings.push(...sceneSync.findings);
  const captions = await checkCaptions(plan, projectRoot, info.duration);
  findings.push(...captions.findings);
  const boundaries = await checkSceneBoundaries(
    plan,
    videoPath,
    analysis?.detectedCuts,
  );
  findings.push(...boundaries.findings);
  const staleRenders = await checkStaleSceneRenders(plan, projectRoot);
  findings.push(...staleRenders.findings);

  return {
    video: videoPath,
    generatedAt: new Date().toISOString(),
    ok: !findings.some((f) => f.level === "error"),
    findings,
    checks: {
      duration: {
        expectedSec: Math.round(expectedDuration * 100) / 100,
        actualSec: Math.round(info.duration * 100) / 100,
        ok: durationOk,
      },
      fps: { expected: plan.project.fps, actual: info.fps, ok: fpsOk },
      resolution: { expected: expectedRes, actual: actualRes, ok: resOk },
      audio: {
        hasAudio: info.hasAudio,
        expectedAudio,
        ok: audioOk,
      },
      blackFrames,
      assets: { missing, ok: missing.length === 0 },
      sceneAudioSync: {
        rows: sceneSync.rows,
        ok: sceneSync.findings.length === 0,
      },
      captions: captions.checks,
      sceneBoundaries: boundaries.checks,
      staleRenders: staleRenders.checks,
    },
  };
}

/** Write qa/render-report.json + qa/contact-sheet.png under projectRoot.
 * Returns the report; throws on ffmpeg failure (callers decide loudly). */
export async function writeQaArtifacts(
  projectRoot: string,
  plan: RenderPlan,
  videoPath: string,
): Promise<RenderReport> {
  const qaDir = path.join(projectRoot, "qa");
  const reportPath = path.join(qaDir, "render-report.json");
  const sheetPath = path.join(qaDir, "contact-sheet.png");
  const cachePath = path.join(qaDir, "media-analysis.json");
  const videoKey = await fileKey(videoPath, true);
  const cached = await readQaCache(cachePath, videoKey, sheetPath);
  const options = { projectRoot };

  if (cached) {
    // Re-check the current plan, captions, audio and assets on every call.
    const report = await reportForVideo(plan, videoPath, options, cached);
    if (videoKey !== (await fileKey(videoPath, true))) {
      throw new Error(`QA input changed during analysis: ${videoPath}`);
    }
    await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
    return report;
  }

  const info = await probeVideo(videoPath);
  const blackFrames = await detectBlackFrames(videoPath);
  // A cut-detection failure is an advisory warning. Preserve the existing
  // report behavior and leave this scan uncached so the next run retries it.
  const detectedCuts = await detectSceneCuts(videoPath).catch(
    (error: Error) => error,
  );
  const analysis = { info, blackFrames, detectedCuts };
  const report = await reportForVideo(plan, videoPath, options, analysis);

  await mkdir(qaDir, { recursive: true });
  const tempDir = await mkdtemp(path.join(qaDir, ".media-analysis-"));
  try {
    const tempSheet = path.join(tempDir, "contact-sheet.png");
    await writeContactSheet(videoPath, tempSheet, info);
    const sheetKey = await fileKey(tempSheet);
    if (videoKey !== (await fileKey(videoPath, true))) {
      throw new Error(`QA input changed during analysis: ${videoPath}`);
    }

    await rename(tempSheet, sheetPath);
    await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
    if (Array.isArray(detectedCuts)) {
      const cache: QaCache = {
        ...analysis,
        detectedCuts,
        version: 1,
        videoKey,
        sheetKey,
      };
      const tempCache = path.join(tempDir, "media-analysis.json");
      await writeFile(tempCache, JSON.stringify(cache), "utf8");
      await rename(tempCache, cachePath);
    }
    return report;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function fileKey(
  file: string,
  includeChangeTime = false,
): Promise<string> {
  const stats = await stat(file, { bigint: true });
  return [
    includeChangeTime ? path.resolve(file) : "",
    stats.dev,
    stats.ino,
    stats.size,
    stats.mtimeNs,
    includeChangeTime ? stats.ctimeNs : "",
  ].join("|");
}

async function readQaCache(
  cachePath: string,
  videoKey: string,
  sheetPath: string,
): Promise<QaCache | undefined> {
  try {
    const cached = JSON.parse(await readFile(cachePath, "utf8")) as QaCache;
    if (
      cached.version === 1 &&
      cached.videoKey === videoKey &&
      cached.sheetKey === (await fileKey(sheetPath)) &&
      [
        cached.info?.width,
        cached.info?.height,
        cached.info?.fps,
        cached.info?.duration,
      ].every(Number.isFinite) &&
      typeof cached.info.hasAudio === "boolean" &&
      Array.isArray(cached.blackFrames) &&
      cached.blackFrames.every((segment) =>
        [segment.start, segment.end, segment.duration].every(Number.isFinite),
      ) &&
      Array.isArray(cached.detectedCuts) &&
      cached.detectedCuts.every(Number.isFinite)
    ) {
      return cached;
    }
  } catch {
    // Missing or unreadable cache: analyze the current preview normally.
  }
}

// Re-exports from the extended-checks module (T6.1) so consumers import
// everything QA-related from "@video/qa".
export {
  checkCaptions,
  checkSceneAudioSync,
  checkSceneBoundaries,
  checkStaleSceneRenders,
  findCaptionFile,
  parseSrt,
  type BoundaryChecks,
  type CaptionChecks,
  type QaFixableFinding,
  type SceneSyncRow,
  type StaleRenderChecks,
  type SrtCue,
} from "./checks.js";
