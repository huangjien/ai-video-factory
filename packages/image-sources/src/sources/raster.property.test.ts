import * as fc from "fast-check";
import { expect, it } from "vitest";
import { rasterUrl } from "./raster.js";

it("selects only a usable original or a trusted rasterized thumbnail", () => {
  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-z0-9]{1,16}$/),
      fc.constantFrom(".svg", ".SVGZ", ".tif", ".TIFF"),
      fc.constantFrom(".jpg", ".PNG", ".webp"),
      fc.constantFrom("", "?size=320&path=other.svg#image", "#.svg"),
      fc.boolean(),
      (stem, vector, bitmap, suffix, trustThumbnail) => {
        const original = `https://archive.example/${stem}${vector}${suffix}`;
        const thumb = `https://thumb.example/${stem}${bitmap}${suffix}`;
        expect(rasterUrl(original, thumb, { trustThumbnail })).toBe(
          trustThumbnail ? thumb : null,
        );
        expect(rasterUrl(thumb, original, { trustThumbnail })).toBe(thumb);
        expect(rasterUrl(original, original, { trustThumbnail })).toBeNull();
        expect(rasterUrl(undefined, thumb, { trustThumbnail })).toBe(
          trustThumbnail ? thumb : null,
        );
      },
    ),
    { seed: 58052 },
  );
});
