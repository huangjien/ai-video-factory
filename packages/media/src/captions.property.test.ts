import * as fc from "fast-check";
import { expect, it } from "vitest";
import { buildCaptionCues } from "./captions.js";

const word = fc.stringMatching(/^[a-z]{3,18}$/);
const withoutSpacing = (text: string) => text.replace(/\s/gu, "");

// c1e45cb: extra wrapped rows used to be clipped and lost.
it("packs all narration into bounded, contiguous caption cues", () => {
  fc.assert(
    fc.property(
      fc.array(fc.oneof(word, fc.constantFrom("旁白", "静止", "画面")), {
        minLength: 1,
        maxLength: 45,
      }),
      fc.constantFrom(" ", "，", "。", ". "),
      fc.integer({ min: 1, max: 180 }),
      fc.integer({ min: 8, max: 24 }),
      fc.integer({ min: 1, max: 3 }),
      (words, separator, durationSec, maxUnits, maxLines) => {
        const text = words.join(separator);
        const cues = buildCaptionCues(text, durationSec, {
          maxUnits,
          maxLines,
        });
        expect(withoutSpacing(cues.flatMap((cue) => cue.lines).join(""))).toBe(
          withoutSpacing(text),
        );
        let previousEnd = 0;
        for (const cue of cues) {
          expect(cue.lines.length).toBeGreaterThan(0);
          expect(cue.lines.length).toBeLessThanOrEqual(maxLines);
          expect(cue.startSec).toBeCloseTo(previousEnd, 9);
          expect(cue.endSec).toBeGreaterThan(cue.startSec);
          previousEnd = cue.endSec;
        }
        expect(previousEnd).toBeCloseTo(durationSec, 9);
      },
    ),
    { seed: 14509, numRuns: 160 },
  );
});
