import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
  coerceAnimationEntrance,
  coerceCaptionsSource,
  coerceTransition,
} from "./schema.js";

// 8dd1e95: normalize the spelling variants LLMs actually emit.
it("normalizes separators and casing in supported VDSL enum aliases", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(" ", "-", "_", "  "),
      fc.constantFrom("left", "right", "top", "bottom"),
      fc.boolean(),
      (separator, direction, uppercase) => {
        const spell = (...parts: string[]) => {
          const label = parts.join(separator);
          return ` \t${uppercase ? label.toUpperCase() : label} `;
        };
        expect(coerceAnimationEntrance(spell("slide", "from", direction))).toBe(
          "slide",
        );
        expect(coerceCaptionsSource(spell("no", "captions"))).toBe("none");
        expect(coerceTransition(spell("cross", "fade"))).toBe("fade");
        expect(() =>
          coerceAnimationEntrance(spell("slide", "unsupported")),
        ).toThrow();
      },
    ),
    { seed: 81195, numRuns: 100 },
  );
});
