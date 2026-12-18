import * as fc from "fast-check";
import { expect, it } from "vitest";
import { entrance } from "./animations.js";

it("approaches the settled entrance monotonically on either axis", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 240 }),
      fc.nat(300),
      fc.nat(300),
      fc.constantFrom("left", "right", "up", "down"),
      (duration, a, b, direction) => {
        const earlier = entrance(Math.min(a, b), duration, direction);
        const later = entrance(Math.max(a, b), duration, direction);
        expect(entrance(-1, duration, direction)).toEqual({
          opacity: 0,
          translate: direction === "left" || direction === "up" ? -40 : 40,
          scale: 0.92,
        });
        expect(earlier.opacity).toBeLessThanOrEqual(later.opacity);
        expect(earlier.scale).toBeLessThanOrEqual(later.scale);
        expect(Math.abs(earlier.translate)).toBeGreaterThanOrEqual(
          Math.abs(later.translate),
        );
        expect(entrance(duration + a, duration, direction)).toEqual({
          opacity: 1,
          translate: 0,
          scale: 1,
        });
      },
    ),
  );
});
