import type { FC } from "react";
import { AbsoluteFill } from "remotion";
import { darkTechTheme, type Theme } from "../theme.js";
import {
  captionContainerStyle,
  captionFontSize,
  captionLineStyle,
  captionTextStyle,
} from "../captionStyle.js";

export const DEFAULT_KEN_BURNS_SCALE = 0.12;

export interface ImageBackgroundProps {
  theme?: Theme;
  /** Image source — data URL (`data:image/jpeg;base64,...`) or any
   * URL the headless browser can resolve. File paths must be converted
   * to data URLs upstream (see renderPlanToVideo). */
  src?: string | undefined;
  /** Fit mode — cover fills the frame (may crop); contain fits
   * without cropping. Defaults to contain to preserve the full image. */
  fit?: "cover" | "contain";
  /** Ken-Burns motion: slow zoom + pan throughout the scene so the
   * background reads as alive rather than static. Set to 0 to disable.
   * Defaults to a 12% push. */
  kenBurnsScale?: number;
  /** Optional caption overlaid at the bottom — keeps the scene
   *  informative even when the background image is a placeholder
   *  (e.g. mock provider or failed real-provider generation).
   *  Drawn with the same type size and legibility treatment as
   *  `CaptionsOverlay` (see `captionStyle.ts`) so the two never
   *  disagree when both fire on the same scene. */
  caption?: string | undefined;
  /** Optional, transparent PNG layered ABOVE the background image
   *  and BELOW the bottom captions strip. Used by the
   *  `pillow-text-overlay.py` pass to plant a large key-info title
   *  on the scene (canvas size matches the underlying image). The
   *  renderer resolves a relative `textOverlaySrc` against the
   *  project root the same way `src` is resolved. */
  textOverlaySrc?: string | undefined;
  /** Frame height, used to scale the caption. Defaults to the 1080p
   *  target; the renderer passes the real composition height. */
  height?: number | undefined;
  /** Frame width, used to scale the caption's max-width. The renderer
   *  passes the real composition width. */
  width?: number | undefined;
  startFrame: number;
  durationInFrames: number;
  frame: number;
}

const easeInOut = (t: number): number =>
  t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;

/** Percentage of frame height left untouched by the caption veil. */
const SCRIM_CLEAN_UNTIL = 55;
/** Peak veil alpha, reached only at the bottom edge. */
const SCRIM_BOTTOM = 0.5;

/**
 * Scene background from an AI-generated image with subtle Ken-Burns
 * motion (slow zoom + pan). Accepts data URLs — file paths must be
 * resolved to data URLs by the caller because Remotion's bundler
 * serves the entry over HTTP, blocking file:// access.
 */
export const ImageBackground: FC<ImageBackgroundProps> = ({
  theme = darkTechTheme,
  src,
  fit = "contain",
  kenBurnsScale = DEFAULT_KEN_BURNS_SCALE,
  caption,
  textOverlaySrc,
  width = 1920,
  height = 1080,
  startFrame,
  durationInFrames,
  frame,
}) => {
  const t = durationInFrames > 0 ? frame / durationInFrames : 0;
  const eased = easeInOut(t);
  // `eased` is a function of `frame`, so motion must be gated on `still`
  // too — otherwise a `kenBurnsScale: 0` frame keeps fading in.
  const still = kenBurnsScale === 0;
  // Ken Burns, readable at arm's length: the frame both TIGHTENS and
  // TRAVELS. The old expression scaled the image but moved it by
  // `-k*60` px — 0.9 px at the documented k=0.015, which no one can
  // see, so a "slow push" read as a still frame.
  //
  // The travel is now a share of the FRAME, so it scales with the
  // resolution instead of being a fixed pixel count, and it stays
  // proportional to `kenBurnsScale` — a still with k=0 must not drift
  // at all. 0.25 of the frame width at k=1 puts the drift at 3% of the
  // frame at k=0.12, which is what reads as "the camera moved" rather
  // than "the picture got bigger".
  //
  // Transform order: CSS applies a transform list right-to-left, so
  // `scale(S) translate(T)` TRANSLATES the image and THEN scales it
  // about its centre — the subject stays put and the frame tightens
  // around it, which is what a camera push looks like. The other order
  // scales first and then shifts, so the subject drifts out of frame.
  const scale = 1 + kenBurnsScale * eased;
  // Rounded to 2 dp: the raw product carries float noise
  // (-57.599999999999994px) that would leak into the rendered markup
  // and into any assertion about it.
  const tx = -Math.round(width * 0.25 * kenBurnsScale * eased * 100) / 100;
  const ty = -Math.round(height * 0.25 * kenBurnsScale * eased * 100) / 100;
  return (
    <AbsoluteFill
      style={{
        overflow: "hidden",
        backgroundColor: theme.colors.background,
      }}
    >
      {src ? (
        <img
          src={src}
          alt=""
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: fit,
            // A still emits no transform at all: the browser then
            // composites the picture at its native position, with no
            // sub-pixel rounding of its own.
            ...(still
              ? {}
              : { transform: `scale(${scale}) translate(${tx}px, ${ty}px)` }),
          }}
        />
      ) : null}
      {/* Optional transparent PNG key-info title (Pillow pass). Layered
          above the background image so the outline is readable on any
          colour, but BELOW the bottom captions strip — the captions
          track still owns the lower-third typography. */}
      {textOverlaySrc !== undefined && textOverlaySrc.length > 0 ? (
        <img
          src={textOverlaySrc}
          alt=""
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "fill",
            pointerEvents: "none",
          }}
        />
      ) : null}
      {/* Bottom-weighted, not a full-frame wash: captionStyle.ts already gives
          every glyph a 0.92-alpha outline, so only the caption band needs
          contrast. A full wash cost a paper-white ground half its luma. */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0) ${SCRIM_CLEAN_UNTIL}%, rgba(0,0,0,${SCRIM_BOTTOM}) 100%)`,
        }}
      />
      {caption !== undefined && caption.length > 0 ? (
        <div
          style={{
            ...captionContainerStyle(height),
            // Fade-in only — geometry and type come from the shared
            // captionStyle.ts so this band can never drift from the
            // CaptionsOverlay track.
            opacity: still ? 1 : 0.6 + 0.4 * eased,
          }}
        >
          <p
            style={{
              ...captionLineStyle(width, height),
              ...captionTextStyle(theme, captionFontSize(height)),
              margin: 0,
            }}
          >
            {caption}
          </p>
        </div>
      ) : null}
    </AbsoluteFill>
  );
};
