export interface VideoRequest {
  prompt: string;
  width: number;
  height: number;
  durationSec: number;
  /**
   * First frame for image-to-video providers (e.g. MiniMax Hailuo).
   * Either a public URL or a `data:image/...;base64,...` Data URL.
   * Providers that don't need a first frame can ignore this field.
   *
   * 2026-12-03 EXPERIMENT (projects/欧-亨利-女巫的面包, 15 probes) — the
   * model decides, and even then the TEXT decides, not the image:
   *   - /v1/video_generation `MiniMax-Hailuo-2.3`: IGNORES
   *     `first_frame_image` for data: AND public https URLs (a watercolor
   *     still came back photoreal; Homer's painting came back photoreal).
   *   - /v2 `MiniMax-H3-Lite`: weak conditioning AND weak style adherence
   *     (invented cartoon worlds, 1/6 clips matched).
   *   - /v2 `MiniMax-H3` (flagship): strong TEXT adherence — the scene
   *     brief alone (no image) produced a faithful watercolor clip;
   *     `first_frame_image` added nothing measurable. This is what the
   *     纪念品/by-courier clips used (scene-ai-video/1 sidecars, provider
   *     `minimax-h3-video`): their target style was live-action, aligned
   *     with the model's video prior, which is why they stayed clean.
   * Working recipe (verified): `MiniMaxH3LiteVideoProvider` with
   * `defaultModel: "MiniMax-H3"`, prompt = the 6-line scene brief
   * VERBATIM (its Subject/Style lines are the identity/style contract) +
   * one beat motion per clip, ≤9s segments (long segments decay toward
   * photoreal), one keyframe-anchored beat per scene segment for
   * continuity. Known limit: cross-clip character identity is
   * text-described, so faces vary somewhat between generations.
   */
  firstFrameImageUrl?: string | undefined;
  /** Optional endpoint image for providers with native last-frame control. */
  lastFrameImageUrl?: string | undefined;
  /**
   * Character/set reference for H3's `reference_image` content role —
   * the model's designed character-consistency mechanism. 2026-12-03:
   * with the scene keyframe as reference, the H3 flagship transferred
   * the keyframe's character designs (faces, costumes, props) into the
   * clip — which `firstFrameImageUrl` never did on any MiniMax endpoint.
   * Pair with an identity lock in the prompt ("Keep the exact characters
   * from the reference image: …"). H3 only; the ratio must be concrete
   * when there is no first frame.
   */
  referenceImageUrl?: string | undefined;
}

export interface VideoResult {
  bytes: Uint8Array;
  contentType: "video/mp4";
}

export interface VideoProvider {
  readonly name: string;
  generate(req: VideoRequest): Promise<VideoResult>;

  /** Whether this provider honors inline `data:` reference images. The
   *  Cloudflare muse route only fetches https URLs (a data: URI fails
   *  with "could not be persisted"), so a motion clip generated there is
   *  prompt-only — the QA palette comparison against the scene still has
   *  no premise and is skipped for such providers. Default: honored. */
  readonly acceptsInlineReferences?: boolean;
}

/**
 * Mock VideoProvider — doc §60 (Advanced Media). Real AI video providers
 * (e.g. image-to-video services) are a v0.3 hook. v0.2 phase 8 ships only
 * the mock so the Shorts flow can be tested end-to-end without a real
 * video API. The mock returns a small text-only payload labelled
 * "placeholder" so downstream consumers can detect it.
 */
export class MockVideoProvider implements VideoProvider {
  readonly name = "mock";

  async generate(req: VideoRequest): Promise<VideoResult> {
    const payload = `placeholder-video-bytes — generated for prompt="${req.prompt}" ${req.width}x${req.height}@${req.durationSec}s`;
    return {
      bytes: new TextEncoder().encode(payload),
      contentType: "video/mp4",
    };
  }
}
