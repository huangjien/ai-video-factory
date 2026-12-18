import * as fc from "fast-check";
import { expect, it } from "vitest";
import { edgeFadeOpacity } from "./Root.js";

// The fade belongs to the whole film, even when each scene renders separately.
it("keeps every interior scene unfaded and the closing frame black", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 2, max: 60 }),
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 1, max: 60 }),
      (duration, start, fade) => {
        const end = start + duration;
        for (let frame = 0; frame < duration; frame++) {
          expect(
            edgeFadeOpacity(start, end, frame, duration, end + 1, fade),
          ).toBe(0);
          const tail = edgeFadeOpacity(start, end, frame, duration, end, fade);
          expect(tail).toBeGreaterThanOrEqual(0);
          expect(tail).toBeLessThanOrEqual(1);
        }
        expect(
          edgeFadeOpacity(start, end, duration - 1, duration, end, fade),
        ).toBe(1);
      },
    ),
    { seed: 45631, numRuns: 120 },
  );
});
