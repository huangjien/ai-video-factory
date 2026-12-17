import { describe, expect, it } from "vitest";
import { tailFramesForScene } from "./Root.js";

/** The film this bug shipped on: 18 scenes, 9405 frames incl. a 54-frame
 *  tail (compile: FILM_END_HOLD_SEC + the 0.8s fade @30fps). */
const FILM = {
  totalFrames: 9405,
  filmTotalFrames: 9405,
  filmTailFrames: 54,
};

describe("tailFramesForScene — the closing hold belongs to one scene", () => {
  it("is 0 for an interior scene in the whole-film composition", () => {
    // The whole film: an interior scene ends at frame 600, nowhere near
    // the film's end. Rev 21 gave it 54 (the closer's tail) and froze
    // every interior scene 1.8s before its narration ended.
    expect(tailFramesForScene(FILM, 600)).toBe(0);
  });

  it("is the tail for the closing scene in the whole-film composition", () => {
    // The closer ends at 9351; the 54-frame hold+fade follows it.
    expect(tailFramesForScene(FILM, 9351)).toBe(54);
  });

  it("is 0 for an interior scene in its sliced composition", () => {
    // THE BLANK FILM. The final render slices one scene per composition:
    // the scene's end in the composition is 600, but the slice carries
    // frameOffsetFrames = its film position (600), so its ABSOLUTE end
    // is 1200 — still nowhere near 9351. Rev 21 compared the film total
    // against the composition-local end instead, got 8805 tail frames,
    // and every scene rendered blank.
    expect(
      tailFramesForScene({ ...FILM, frameOffsetFrames: 600 }, 600),
    ).toBe(0);
  });

  it("is the tail for the closing scene in its sliced composition", () => {
    // slicePlanScene folds the tail INTO the closer's duration, so the
    // sliced closer's absolute end reaches the film total.
    expect(
      tailFramesForScene({ ...FILM, frameOffsetFrames: 9351 }, 654),
    ).toBe(54);
  });

  it("is 0 when the plan carries no tail", () => {
    expect(tailFramesForScene({ totalFrames: 600 }, 600)).toBe(0);
    expect(
      tailFramesForScene({ totalFrames: 600, filmTailFrames: 0 }, 600),
    ).toBe(0);
  });

  it("falls back to totalFrames when the plan predates film fields", () => {
    // A legacy plan (no filmTotalFrames): the film is the composition.
    expect(tailFramesForScene({ totalFrames: 774, filmTailFrames: 54 }, 720)).toBe(
      54,
    );
    expect(tailFramesForScene({ totalFrames: 774, filmTailFrames: 54 }, 600)).toBe(
      0,
    );
  });
});
