import { useCurrentFrame } from "remotion";
import type { RenderPlan, RenderPlanScene } from "@video/vdsl";
import {
  REGISTRY,
  Background,
  BrandIntro,
  BrandSignature,
  BrandWatermark,
  CaptionsOverlay,
  SceneBackground,
  SIGNATURE_DURATION_SEC,
  TextOverlay,
  defaultSealGlyph,
  resolveTheme,
} from "@video/video-components";

export interface RootProps {
  renderPlan: RenderPlan;
}

/** Transition window in seconds (plan §10 transitions). fps-aware: the
 * frame count scales with the composition so draft (15fps) and final
 * (30fps) renders fade for the same wall-clock time. */
const TRANSITION_SECONDS = 0.6;

/**
 * Does the caption track draw text for this scene?
 *
 * Caption precedence. Two layers can draw a caption for one scene: the
 * `CaptionsOverlay` track, and `ImageBackground`'s own `caption` prop (which
 * `video make` fills by copying the scene's text into it). Both draw at the
 * bottom of the frame, so when both fire the frame shows two different lines
 * printed on top of each other — unreadable, on every generated-image scene.
 *
 * The NARRATION TRACK wins. It is the one the channel spec asks for
 * (CONTEXT.md 旁白字幕: captions carry the full narration, synced with
 * speech, and never repeat the scene title), and it is byte-identical to
 * the exported SRT because both are compiled by the same `buildCaptionCues`.
 * The component's own caption is the scene's short label — a few static
 * words that sit on screen for the whole scene; on an image scene the
 * narration subtitle is the caption that belongs on the bottom line, so
 * the label loses.
 *
 * The component caption survives only as a FALLBACK for scenes with no
 * caption cues at all (e.g. mock-image renders with no narration) — the
 * prop was designed to keep a placeholder image scene informative.
 */
export type CaptionOwner = "component" | "track" | "none";

export interface CaptionWiring {
  owner: CaptionOwner;
  /**
   * Props merged over `scene.props` before the component renders. Empty when
   * the component owns the caption; strips `caption` otherwise.
   *
   * This override has to exist because `scene.props` is spread into
   * `baseProps` first, so the decision must actively UNSET the prop. In
   *verting it is invisible to `sceneCaptionOwner`'s own tests — the
   * component silently loses its caption while the track stays gated off,
   * and the scene renders with no text at all. Returned here, next to
   * `renderTrack`, so the two sides cannot disagree.
   */
  componentPropOverride: Record<string, unknown>;
  /** Whether the `CaptionsOverlay` track renders this scene. */
  renderTrack: boolean;
}

/** `ImageBackground` is the only registered component with a `caption` prop. */
const COMPONENT_CAPTION_COMPONENTS = new Set(["ImageBackground"]);

export function sceneCaptionOwner(
  component: string,
  props: Record<string, unknown> | undefined,
  captions: RenderPlanScene["captions"],
): CaptionOwner {
  if ((captions?.cues?.length ?? 0) > 0) return "track";
  if (COMPONENT_CAPTION_COMPONENTS.has(component)) {
    const text = props?.["caption"];
    if (typeof text === "string" && text.trim() !== "") return "component";
  }
  return "none";
}

/** Both halves of the decision, so they cannot drift apart. */
export function captionWiring(
  component: string,
  props: Record<string, unknown> | undefined,
  captions: RenderPlanScene["captions"],
): CaptionWiring {
  const owner = sceneCaptionOwner(component, props, captions);
  return {
    owner,
    componentPropOverride: owner === "component" ? {} : { caption: undefined },
    renderTrack: owner === "track",
  };
}

function transitionFramesFor(fps: number): number {
  return Math.max(1, Math.round(TRANSITION_SECONDS * fps));
}

/**
 * How many tail frames (the closing hold + fade) THIS scene draws.
 *
 * The tail belongs only to the scene that ends the film. Whether a
 * scene does is judged on its ABSOLUTE end — its composition-local end
 * plus the slice's rebase offset — against the pre-tail film length.
 * Comparing the composition-local end against the film total (what the
 * first cut did) reads the whole film remainder as one scene's tail in
 * a per-scene sliced composition: drawEnd went ~-8200, the scene drew
 * at opacity 0, and every frame of the film was the bare theme fill
 * (the blank 克什米尔 film, 2026-12-17).
 */
export function tailFramesForScene(
  plan: {
    frameOffsetFrames?: number;
    filmTailFrames?: number;
    filmTotalFrames?: number;
    totalFrames: number;
  },
  sceneEnd: number,
): number {
  const filmTotal = plan.filmTotalFrames ?? plan.totalFrames;
  const tail = plan.filmTailFrames ?? 0;
  if (tail <= 0) return 0;
  const absoluteEnd = (plan.frameOffsetFrames ?? 0) + sceneEnd;
  return absoluteEnd >= filmTotal - tail ? tail : 0;
}

/**
 * Spec-driven scene transitions. A scene fades in over its first window
 * when its transition.in is "fade" (or unspecified — 0.1 storyboards never
 * declared transitions and always faded) and fades out over its last
 * window when transition.out is "fade". An explicit "cut" renders at full
 * opacity from the first frame — a hard switch, no animation.
 *
 * Exactly ONE scene is rendered per frame: the fade happens through the
 * theme background, which keeps timelines deterministic (the next scene's
 * local frame is never consumed early) and avoids rendering a second full
 * scene tree at opacity 0.
 */
function sceneOpacityAtFrame(
  scene: RenderPlanScene,
  localFrame: number,
  fps: number,
): number {
  const w = transitionFramesFor(fps);
  let opacity = 1;
  const inKind = scene.transition?.in ?? "fade";
  if (inKind === "fade" && localFrame < w) {
    opacity = Math.min(opacity, (localFrame + 1) / w);
  }
  const outKind = scene.transition?.out ?? "fade";
  const exitStart = scene.durationInFrames - w;
  if (outKind === "fade" && localFrame >= exitStart) {
    const fade = Math.max(0, 1 - (localFrame - exitStart) / w);
    opacity = Math.min(opacity, fade);
  }
  return Math.max(0, Math.min(1, opacity));
}

/**
 * The film's head and tail fade through black.
 *
 * A video whose first frame is a bare lit canvas reads as a mistake, not
 * as a cut — the eye has nothing to land on and the voice arrives before
 * the picture does. Fading in from black (and out to it) gives the
 * opening a frame to arrive on, and closes the film the same way.
 *
 * Pure function so the shape can be asserted without rendering: the head
 * starts fully black and lifts over `fadeFrames`; the tail darkens over
 * the last `fadeFrames` and ends fully black.
 */
export function edgeFadeOpacity(
  absoluteStartFrame: number,
  absoluteEndFrame: number,
  localFrame: number,
  sceneDurationInFrames: number,
  filmTotalFrames: number,
  fadeFrames: number,
): number {
  if (fadeFrames <= 0) return 0;
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  // The fade belongs to the FILM's edges, not to every scene: a scene
  // that opens the film fades in from black, the one that closes it
  // fades out — and nothing in between does.
  const head =
    absoluteStartFrame === 0 ? clamp(1 - localFrame / fadeFrames) : 0;
  // A one-frame tail makes only the last frame black. Keep a denominator
  // of one so even the lowest supported frame rate has a finite opacity.
  const tailFrames = Math.max(2, fadeFrames);
  const tail =
    absoluteEndFrame >= filmTotalFrames && sceneDurationInFrames > 1
      ? clamp(
          (localFrame - (sceneDurationInFrames - tailFrames)) /
            (tailFrames - 1),
        )
      : 0;
  return clamp(Math.max(head, tail));
}

/** How long the film's edge fade runs, in seconds. */
export const EDGE_FADE_SEC = 0.8;

/**
 * Which signature act (if any) the ABSOLUTE film frame shows. Head frames
 * run over the first SIGNATURE_DURATION_SEC (progress 0→1, full cover →
 * clear); tail frames over the last SIGNATURE_DURATION_SEC (progress 0→1,
 * clear → full cover). Pure so the schedule is testable without rendering.
 */
export function signatureAtFrame(
  absoluteFrame: number,
  filmTotalFrames: number,
  fps: number,
): { phase: "head" | "tail"; progress: number } | null {
  const frames = Math.max(1, Math.round(SIGNATURE_DURATION_SEC * fps));
  const denominator = Math.max(1, frames - 1);
  if (absoluteFrame < frames) {
    return {
      phase: "head",
      progress: Math.max(0, Math.min(1, absoluteFrame / denominator)),
    };
  }
  const tailStart = filmTotalFrames - frames;
  if (absoluteFrame >= tailStart) {
    return {
      phase: "tail",
      progress: Math.max(
        0,
        Math.min(1, (absoluteFrame - tailStart) / denominator),
      ),
    };
  }
  return null;
}

export const Root = ({ renderPlan }: RootProps) => {
  const frame = useCurrentFrame();
  // The storyboard's style.theme picks the palette (plan §25/v0.2 themes);
  // unknown names fall back to dark-tech so a typo never crashes a render.
  const theme = resolveTheme(renderPlan.style.theme);
  // The film tail (compile appends FILM_END_HOLD_SEC + the fade length
  // after the last scene): the closing frame FREEZES there, then the
  // edge fade takes it to black. Frames in that window draw the last
  // scene at its final local frame.
  const filmTotalFrames = renderPlan.filmTotalFrames ?? renderPlan.totalFrames;
  const tailFrames = renderPlan.filmTailFrames ?? 0;
  const closer = renderPlan.scenes[renderPlan.scenes.length - 1] ?? null;
  if (!closer) return null;
  const lastEnd = closer.startFrame + closer.durationInFrames;
  const sceneIdx = renderPlan.scenes.findIndex(
    (s) => frame >= s.startFrame && frame < s.startFrame + s.durationInFrames,
  );
  const inTail =
    sceneIdx === -1 &&
    tailFrames > 0 &&
    frame >= lastEnd &&
    frame < filmTotalFrames;
  if (sceneIdx === -1 && !inTail) return null;
  const scene =
    renderPlan.scenes[inTail ? renderPlan.scenes.length - 1 : sceneIdx];
  if (!scene) return null;

  const entry = REGISTRY[scene.component];
  if (!entry) return null;
  const SceneComponent = entry.component;
  // `tailOfScene` > 0 only on the closing scene: the compile-appended
  // hold+fade frames that live after the scene's own narration length.
  // Drawing clamps to the scene's last real frame (the frozen ending);
  // the fade runs over the FULL window so it darkens only inside the
  // appended tail, never while the scene is still playing.
  const tailOfScene = tailFramesForScene(
    renderPlan,
    scene.startFrame + scene.durationInFrames,
  );
  const drawEnd = inTail
    ? scene.durationInFrames
    : scene.durationInFrames - tailOfScene;
  const localFrame = Math.min(frame - scene.startFrame, drawEnd - 1);
  const drawScene = { ...scene, durationInFrames: drawEnd };

  const opacity = sceneOpacityAtFrame(
    drawScene,
    localFrame,
    renderPlan.project.fps,
  );

  // The film's head and tail fade through black (see edgeFadeOpacity).
  // The positions are ABSOLUTE: in a per-scene render the plan is
  // rebased to frame 0, so `frameOffsetFrames` carries where the scene
  // really sits in the film.
  const absoluteStartFrame = renderPlan.frameOffsetFrames ?? scene.startFrame;
  const brand = renderPlan.style.brand;
  const signatureKind = brand?.signature;
  // A brand signature replaces the plain black edge fade: it runs the
  // film's head and tail itself (and is the only place it ever draws).
  const edgeFade = signatureKind
    ? 0
    : edgeFadeOpacity(
        absoluteStartFrame,
        absoluteStartFrame + drawEnd + tailOfScene,
        frame - scene.startFrame,
        drawEnd + tailOfScene,
        filmTotalFrames,
        Math.round(EDGE_FADE_SEC * renderPlan.project.fps),
      );
  const signature = signatureKind
    ? signatureAtFrame(
        frame + (renderPlan.frameOffsetFrames ?? 0),
        filmTotalFrames,
        renderPlan.project.fps,
      )
    : null;

  // Which layer draws this scene's caption — exactly one of them does, and
  // both halves of that decision come from one call.
  const caption = captionWiring(scene.component, scene.props, scene.captions);

  // A bound background image replaces the theme fill: the wrapper goes
  // transparent and the component's own `theme.colors.background` fill
  // (every REGISTRY component paints one) is neutralised below, so the
  // photo shows through instead of being covered by flat colour.
  const hasBackground = typeof scene.backgroundSrc === "string";
  const sceneTheme = hasBackground
    ? { ...theme, colors: { ...theme.colors, background: "transparent" } }
    : theme;

  const wrapStyle: React.CSSProperties = {
    position: "absolute",
    inset: 0,
    backgroundColor: sceneTheme.colors.background,
  };

  const baseProps = {
    ...drawScene.props,
    startFrame: drawScene.startFrame,
    durationInFrames: drawScene.durationInFrames,
    frame: localFrame,
    // T4.3: timeline animations + fps for renderer-aware components
    // (DoodleScene consumes both; passthrough props ignore them).
    animations: drawScene.animations,
    fps: renderPlan.project.fps,
    theme: sceneTheme,
    // Frame height so components that draw their own text can scale it
    // instead of hardcoding pixels.
    height: renderPlan.project.height,
    ...caption.componentPropOverride,
  } as unknown as Record<string, unknown> & React.JSX.IntrinsicElements["div"];

  return (
    <div style={wrapStyle}>
      {hasBackground ? (
        <SceneBackground
          src={drawScene.backgroundSrc as string}
          scrim={drawScene.backgroundScrim !== false}
          theme={theme}
          startFrame={drawScene.startFrame}
          durationInFrames={drawScene.durationInFrames}
          frame={localFrame}
        />
      ) : (
        <Background frame={frame} theme={theme} />
      )}
      <div style={{ position: "absolute", inset: 0, opacity }}>
        <SceneComponent {...baseProps} />
      </div>
      {scene.captions && caption.renderTrack ? (
        <CaptionsOverlay
          cues={scene.captions.cues}
          localFrame={localFrame}
          fps={renderPlan.project.fps}
          width={renderPlan.project.width}
          height={renderPlan.project.height}
          theme={theme}
        />
      ) : null}
      {/* CS-06: the title / chapter text layer, composited OVER the
          scene's own picture. It never replaces the image and never
          becomes a scene of its own. */}
      {scene.overlay ? (
        <TextOverlay
          title={scene.overlay.title}
          chapter={scene.overlay.chapter}
          position={scene.overlay.position}
          startSec={scene.overlay.startSec}
          endSec={scene.overlay.endSec}
          sceneSec={localFrame / renderPlan.project.fps}
          width={renderPlan.project.width}
          height={renderPlan.project.height}
          theme={theme}
        />
      ) : null}
      {/* Branding (2026-10-05): fixed opening chrome inside the intro
          window, then the corner watermark on every frame of every scene.
          BrandIntro gates on ABSOLUTE video time — in per-scene sliced
          compositions useCurrentFrame() is scene-relative, so add the
          plan's rebase offset (0/undefined in whole-plan renders). */}
      {renderPlan.style.brand ? (
        <BrandIntro
          brand={renderPlan.style.brand}
          frame={frame + (renderPlan.frameOffsetFrames ?? 0)}
          fps={renderPlan.project.fps}
          width={renderPlan.project.width}
        />
      ) : null}
      {renderPlan.style.brand ? (
        <BrandWatermark
          brand={renderPlan.style.brand}
          width={renderPlan.project.width}
          height={renderPlan.project.height}
        />
      ) : null}
      {/* Brand signature: topmost layer, covers picture, captions and
          chrome alike. Draws only in the head/tail windows. */}
      {signatureKind && signature ? (
        <BrandSignature
          kind={signatureKind}
          phase={signature.phase}
          progress={signature.progress}
          width={renderPlan.project.width}
          height={renderPlan.project.height}
          theme={theme}
          sealGlyph={
            brand?.signature_glyph ?? defaultSealGlyph(brand?.name)
          }
          sealIconSrc={
            brand?.signature_seal === "icon" ? brand.icon : undefined
          }
        />
      ) : null}
      {/* The film's head/tail fade through black — the topmost layer, so
          it covers picture, captions and chrome alike (above the
          branding's z-index 40). */}
      {edgeFade > 0 ? (
        <div
          style={{
            position: "absolute",
            inset: 0,
            backgroundColor: "#000000",
            opacity: edgeFade,
            zIndex: 50,
          }}
        />
      ) : null}
    </div>
  );
};
