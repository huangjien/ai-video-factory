import * as fc from "fast-check";
import { expect, it } from "vitest";
import { normalizeUrl } from "./schemas.js";

// b98d165, cd8a408: normalize LLM URL formatting without losing path content.
it("repairs generated source URL formatting and preserves the resource path", () => {
  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-z]{2,12}$/),
      fc.array(fc.constantFrom("文档", "article", "a b", "版本 2", "photo"), {
        minLength: 1,
        maxLength: 8,
      }),
      fc.constantFrom("", " （来源）", " (source)", "「引用」"),
      fc.boolean(),
      (host, segments, note, explicitScheme) => {
        const origin = `${host}.example.com`;
        const resource = `/${segments.join("/")}`;
        const url = normalizeUrl(
          `  ${explicitScheme ? "https://" : ""}${origin}${resource}${note}  `,
        );
        const parsed = new URL(url);
        expect(parsed.hostname).toBe(origin);
        expect(parsed.protocol).toBe("https:");
        expect(decodeURIComponent(parsed.pathname)).toBe(resource);
        expect(normalizeUrl(url)).toBe(url);
      },
    ),
    { seed: 18192, numRuns: 120 },
  );
});
