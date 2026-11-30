import path from "node:path";
import { probeVideoMetaOrNull } from "@video/media";
import { sceneClipPath } from "./scene-cache.js";

export async function inspectFootage(
  root: string,
  scenes: readonly { id: string; duration?: number }[],
): Promise<{ clips: string[]; lines: string[]; errors: string[] }> {
  const clips: string[] = [];
  const lines: string[] = [];
  const errors: string[] = [];
  for (const [index, scene] of scenes.entries()) {
    const clip = sceneClipPath(root, scene.id, index);
    if (clip === null) {
      errors.push(
        `${scene.id}: missing clip in assets/video or assets/ai-video`,
      );
      continue;
    }
    const label = `${scene.id}: ${path.relative(root, clip)}`;
    const meta = await probeVideoMetaOrNull(clip, {
      videoStreamDuration: true,
    });
    if (meta === null || meta.durationSec <= 0) {
      errors.push(`${label} is not a readable video`);
    } else if (
      scene.duration !== undefined &&
      meta.durationSec + 0.001 < scene.duration
    ) {
      errors.push(
        `${label} is too short (${meta.durationSec.toFixed(3)}s for a ${scene.duration.toFixed(3)}s scene)`,
      );
    } else {
      clips.push(clip);
      lines.push(`${label} (${meta.durationSec.toFixed(3)}s)`);
    }
  }
  return { clips, lines, errors };
}
