import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { mediaRouting, defaultModel, type Provider } from "@video/llm";
import {
  beatCountFor,
  planSceneBeats,
  resolveImageStyle,
  stylePromptSuffix,
  type ParsedArticle,
} from "@video/draft";
import {
  probeVideoMetaOrNull,
  readSceneTimings,
  type StoryboardSceneTiming,
} from "@video/media";
import type { VideoProvider } from "@video/media-generators";

/**
 * Multi-beat scene clip generation — the batch form of the recipe
 * validated on 欧-亨利-女巫的面包 scene 2 (2026-12-03, see
 * `VideoRequest.referenceImageUrl` in @video/media-generators).
 *
 * Per visual-bearing scene: plan 3-8 beat motions from the scene brief,
 * generate one ~6s clip per beat with the H3 flagship (the keyframe as
 * the character reference), concat to `assets/ai-video/scene_N.mp4`,
 * write a scene-ai-video/1 provenance sidecar. Idempotent: a scene with
 * a clip on disk (AI or supplied footage) is skipped.
 *
 * Model discipline: the H3 flagship is the only MiniMax model whose
 * clips held the film style (probe matrix in VideoRequest) — pass
 * `MiniMaxH3VideoProvider`, never the Hailuo-2.3 or H3-Lite providers.
 * Segments stay ≤6s: longer generations drift toward photoreal.
 */

const GENERIC_IDENTITY_LOCK =
  "Keep the exact characters, faces, costumes and set from the reference image.";
const CLIP_WIDTH = 1920;
const CLIP_HEIGHT = 1080;
const CLIP_SEGMENT_SEC = 6;

export interface SceneClipsOptions {
  videoModel?: string;
  projectRoot: string;
  article: ParsedArticle;
  /** Text LLM that plans the beats (the chat role). */
  beatProvider: Provider;
  /** Clip generator — pass `MiniMaxH3VideoProvider`. */
  videoProvider: VideoProvider;
  /** Restrict to these 1-based scene numbers (key-scene trials). */
  onlyScenes?: number[] | undefined;
  imageStyle?: string | undefined;
  onLog?: ((line: string) => void) | undefined;
}

function sceneDuration(
  timings: StoryboardSceneTiming[],
  id: string | undefined,
  sceneNumber: number,
): number {
  const normalize = (s: string) => parseInt(s.replace(/^scene[-_]?/i, ""), 10);
  const hit = timings.find(
    (t) =>
      (id !== undefined && normalize(t.id) === normalize(id)) ||
      normalize(t.id) === sceneNumber,
  );
  return hit?.duration ?? 0;
}

function concatClips(segments: string[], out: string): Promise<void> {
  const list = out.replace(/\.mp4$/, ".list.txt");
  writeFileSync(list, segments.map((s) => `file '${s}'`).join("\n") + "\n");
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        "-c",
        "copy",
        out,
      ],
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

export async function generateSceneClips(
  opts: SceneClipsOptions,
): Promise<string[]> {
  const lines: string[] = [];
  const log = opts.onLog ?? (() => {});
  const timings = await readSceneTimings(opts.projectRoot).catch(() => []);
  const aiDir = path.join(opts.projectRoot, "assets", "ai-video");
  const footageDir = path.join(opts.projectRoot, "assets", "video");
  const imageDir = path.join(opts.projectRoot, "assets", "images");
  const only = opts.onlyScenes ? new Set(opts.onlyScenes) : null;
  mkdirSync(aiDir, { recursive: true });
  const model =
    opts.videoModel ??
    defaultModel("video", mediaRouting("clip_beats").default);

  for (let i = 0; i < opts.article.scenes.length; i++) {
    const n = i + 1;
    if (only && !only.has(n)) continue;
    const scene = opts.article.scenes[i]!;
    const sceneDur = sceneDuration(timings, scene.id, n);
    const existing = path.join(aiDir, `scene_${n}.mp4`);
    if (existsSync(existing)) {
      // Duration-aware skip: a clip that under-covers its scene (a 402
      // interruption can concat a single beat into a 6s file) must NOT
      // block regeneration — delete it and fall through.
      const meta = await probeVideoMetaOrNull(existing, {
        videoStreamDuration: true,
      });
      const covers =
        meta !== null &&
        meta.durationSec > 0 &&
        (sceneDur <= 0 || meta.durationSec + 0.001 >= sceneDur);
      if (covers || meta === null) {
        lines.push(
          `scene_${n}: clip already on disk${meta ? ` (${meta.durationSec.toFixed(1)}s)` : ""} — skipped`,
        );
        continue;
      }
      lines.push(
        `scene_${n}: existing clip too short (${meta.durationSec.toFixed(1)}s for a ${sceneDur}s scene) — regenerating`,
      );
      rmSync(existing, { force: true });
    }
    if (existsSync(path.join(footageDir, `scene_${n}.mp4`))) {
      lines.push(
        `scene_${n}: supplied footage on disk — clip generation skipped`,
      );
      continue;
    }
    const visual = scene.visual ?? "";
    if (!visual.trim()) continue;
    const keyframe = path.join(imageDir, `scene_${n}.jpg`);
    if (!existsSync(keyframe)) {
      lines.push(`scene_${n}: no keyframe — clip generation skipped`);
      continue;
    }

    const durationSec = sceneDuration(timings, scene.id, n);
    const segmentCount = beatCountFor(durationSec || 24);
    const briefPath = path.join(imageDir, `scene_${n}.prompt.txt`);
    const brief = existsSync(briefPath)
      ? readFileSync(briefPath, "utf8").trim()
      : `${visual}\n${stylePromptSuffix(resolveImageStyle(opts.imageStyle))}`;

    let beats: string[];
    try {
      beats = (
        await planSceneBeats(
          {
            brief,
            durationSec: durationSec || segmentCount * 6,
            narration: scene.narration,
          },
          opts.beatProvider,
          opts.projectRoot,
        )
      ).beats;
    } catch (err) {
      beats = Array.from(
        { length: segmentCount },
        () =>
          "Animate ONLY: the scene's primary motion plays out as the brief describes; everything else stays still.",
      );
      lines.push(
        `scene_${n}: beat planning failed — ${(err as Error).message.slice(0, 60)}; using the generic beat`,
      );
    }

    const work = path.join(opts.projectRoot, ".clip-work", `scene_${n}`);
    mkdirSync(work, { recursive: true });
    const reference =
      "data:image/jpeg;base64," + readFileSync(keyframe).toString("base64");
    const segments: string[] = [];
    let failed = 0;
    for (let b = 0; b < beats.length; b++) {
      const segPath = path.join(work, `beat_${b + 1}.mp4`);
      try {
        const r = await opts.videoProvider.generate({
          prompt: `${GENERIC_IDENTITY_LOCK}\n\n${brief}\nAnimate ONLY: ${beats[b]}`,
          width: CLIP_WIDTH,
          height: CLIP_HEIGHT,
          durationSec: CLIP_SEGMENT_SEC,
          referenceImageUrl: reference,
        });
        writeFileSync(segPath, r.bytes);
        segments.push(segPath);
        log(`scene_${n} beat ${b + 1}/${beats.length} generated`);
      } catch (err) {
        failed++;
        lines.push(
          `scene_${n} beat ${b + 1}: generation failed — ${(err as Error).message.slice(0, 80)}`,
        );
      }
    }
    if (segments.length === 0) {
      lines.push(`scene_${n}: no segment generated — clip skipped`);
      continue;
    }

    const out = path.join(aiDir, `scene_${n}.mp4`);
    await concatClips(segments, out);
    const sha256 = createHash("sha256").update(readFileSync(out)).digest("hex");
    writeFileSync(
      path.join(aiDir, `scene_${n}.source.json`),
      JSON.stringify(
        {
          schema: "scene-ai-video/1",
          model,
          provider: opts.videoProvider.name,
          sha256,
          prompt: `${GENERIC_IDENTITY_LOCK}\n\n${brief}\n${beats.join("\n")}`,
          beats: segments.length,
          failed_beats: failed,
          segment_sec: CLIP_SEGMENT_SEC,
          reference_image: path.relative(opts.projectRoot, keyframe),
          generated_at: new Date().toISOString(),
          layout: "landscape",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    rmSync(work, { recursive: true, force: true });
    lines.push(
      `assets/ai-video/scene_${n}.mp4 (${segments.length} beats${failed ? `, ${failed} failed` : ""})`,
    );
  }
  rmSync(path.join(opts.projectRoot, ".clip-work"), {
    recursive: true,
    force: true,
  });
  return lines;
}
