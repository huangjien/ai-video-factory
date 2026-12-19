import { projectReferences } from "./project-references.js";
/**
 * The image plan — what the run WILL do to the scene pictures, computed
 * offline from the inputs on disk.
 *
 * ONE definition, two callers:
 *  - the dry-run impact table (what the run will spend), and
 *  - the visuals approval gate (an APPROVED picture must not be
 *    replaced behind the gate's back — PR 05).
 *
 * Both judge the same scenes the same way: the same key inputs, the
 * same sidecar comparison, the same verdicts. The execution's
 * generation step uses the same judgment (judgeImageSceneCache) with
 * the source digest it resolved; this plan resolves the source digest
 * from the recorded source sidecar, offline.
 */

import path from "node:path";
import { bakeDigestFor, loadBakeManifestSync } from "@video/media-generators";
import { readSceneSource } from "@video/image-sources";
import { resolveImageStyle, type ParsedArticle } from "@video/draft";
import { loadLessonStore, promptRules, rulesDigest } from "@video/learn";
import {
  judgeImageSceneCache,
  requestedImageSize,
  selfRenderedSceneNumbers,
  type ImageCacheVerdict,
} from "./visual-cache.js";
import { resolveSceneCast } from "./scene-cast.js";
import { workspaceRootFor, type ImageProviderName } from "./image-provider.js";

export interface ImagePlanEntry {
  sceneNumber: number;
  verdict: ImageCacheVerdict;
  cacheKey: string;
  reason?: string | undefined;
}

/**
 * Plan the scene pictures: one verdict per scene, offline.
 *
 * `provider: "none"` plans nothing — the run generates no pictures, so
 * no picture can change.
 */
export function planImageScenes(opts: {
  projectRoot: string;
  article: ParsedArticle;
  provider: ImageProviderName;
}): ImagePlanEntry[] {
  const provider = opts.provider;
  if (provider === "none") return [];
  const projectRoot = opts.projectRoot;
  const imageDir = path.join(projectRoot, "assets", "images");
  const selfRendered = selfRenderedSceneNumbers(projectRoot);
  const reqSize = requestedImageSize(provider, opts.article.frontmatter.format);
  const imageStyle = resolveImageStyle(opts.article.frontmatter.image_style);
  const wsRoot = workspaceRootFor(projectRoot);
  const learnedDigest = rulesDigest(
    wsRoot === null
      ? ""
      : promptRules(loadLessonStore(wsRoot), "image-prompt"),
  );
  const bakeManifest = loadBakeManifestSync(imageDir);
  const refs = projectReferences(projectRoot);
  const entries: ImagePlanEntry[] = [];
  opts.article.scenes.forEach((scene, i) => {
    const n = i + 1;
    const visual = scene.visual ?? "";
    if (!visual.trim() || selfRendered.has(n)) return;
    const cast = resolveSceneCast(projectRoot, opts.article, i);
    // A borrowed historical picture is an image input, so the plan reads
    // the digest the LAST run recorded — offline, from the source
    // sidecar, without re-running the retrieval.
    const sourceDigest =
      cast === null ? (readSceneSource(imageDir, n)?.digest ?? "") : "";
    const judgment = judgeImageSceneCache({
      sceneNumber: n,
      visual,
      imageStyle,
      provider,
      learnedDigest,
      bakeDigest: bakeDigestFor(n, bakeManifest),
      sourceDigest,
      ...(refs.key(cast?.digest) ? { castDigest: refs.key(cast?.digest) } : {}),
      width: reqSize.width,
      height: reqSize.height,
      imageDir,
    });
    entries.push({
      sceneNumber: n,
      verdict: judgment.verdict,
      cacheKey: judgment.cacheKey,
      ...(judgment.reason === undefined ? {} : { reason: judgment.reason }),
    });
  });
  return entries;
}

/** The scene numbers whose picture the run will REPLACE — an existing
 *  picture that the approval receipt vouches for. */
export function replacedSceneNumbers(
  entries: readonly ImagePlanEntry[],
): number[] {
  return entries
    .filter((e) => e.verdict === "regenerate")
    .map((e) => e.sceneNumber);
}
