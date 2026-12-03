import { defaultModel } from "@video/llm";
import {
  MiniMaxH3LiteVideoProvider,
  type MiniMaxH3LiteVideoProviderOptions,
} from "./minimax-h3-lite-video.js";

/**
 * MiniMax-H3 video generation — the flagship /v2 model.
 *
 * 2026-12-03 scene-clip experiment (projects/欧-亨利-女巫的面包, 15
 * probes; full matrix on `VideoRequest.firstFrameImageUrl`): the flagship
 * is the only MiniMax video model whose clips held the film's watercolor
 * style — text adherence is strong enough that the scene brief alone
 * drives faithful clips. The working 纪念品/by-courier clips used this
 * model through a session script (provider `minimax-h3-video` in their
 * scene-ai-video/1 sidecars); that script was never committed and had to
 * be reverse-engineered — this class is the durable form of it.
 *
 * Shares the H3-Lite flow verbatim (POST /v2/video_generation → poll
 * /v2/query/video_generation/{id} → download the signed content.url) and
 * its MINIMAX_VIDEO_API_KEY balance guard. The flagship costs more per
 * clip than H3-Lite, so the balance-only credential matters even more
 * here: this provider must never touch the M Plan key.
 *
 * Segment discipline (the same experiment): keep clips ≤9s — longer
 * generations drift toward photoreal; chain or beat-segment longer scenes
 * instead.
 */
export class MiniMaxH3VideoProvider extends MiniMaxH3LiteVideoProvider {
  override readonly name = "minimax-h3-video";
  protected override readonly label = "MiniMax H3";

  constructor(opts: MiniMaxH3LiteVideoProviderOptions = {}) {
    super({
      ...opts,
      defaultModel: opts.defaultModel ?? defaultModel("video", "minimax-h3"),
    });
  }
}
