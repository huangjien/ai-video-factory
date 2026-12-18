import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
  RENDERER_REVISION,
  sceneCacheIsFresh,
  sceneCacheUsable,
} from "./scene-cache.js";

// Render cache incidents: unchanged storyboard fragments can hide changes
// in project geometry, renderer code, captions, stills, overlays or clips.
it("invalidates a cache hit when any recorded visual input changes or is missing", () => {
  const visual = fc.record({
    sceneHash: fc.string(),
    projectHash: fc.string(),
    rendererRevision: fc.string(),
    captionsHash: fc.string(),
    imageHash: fc.string(),
    overlayHash: fc.string(),
    clipHash: fc.string(),
  });
  fc.assert(
    fc.property(visual, (terms) => {
      const meta = { ...terms, renderedAt: "2026-01-01T00:00:00Z" };
      expect(sceneCacheIsFresh(meta, terms)).toBe(true);
      for (const key of Object.keys(terms) as (keyof typeof terms)[]) {
        expect(
          sceneCacheIsFresh(meta, { ...terms, [key]: terms[key] + "x" }),
        ).toBe(false);
        const legacy = { ...meta };
        if (key !== "sceneHash") {
          delete legacy[key as keyof Omit<typeof terms, "sceneHash">];
          expect(sceneCacheIsFresh(legacy, terms)).toBe(false);
        }
      }
    }),
    { seed: 15195, numRuns: 120 },
  );
});

// c480c2d: a valid sidecar cannot turn a deleted MP4 into a cache hit.
it("requires the actual artifact even when every sidecar hash matches", () => {
  const root = mkdtempSync(join(tmpdir(), "video-cache-property-"));
  const file = join(root, "scene.mp4");
  try {
    fc.assert(
      fc.property(fc.string(), (sceneHash) => {
        const terms = { sceneHash, rendererRevision: RENDERER_REVISION };
        const meta = { ...terms, renderedAt: "2026-01-01T00:00:00Z" };
        writeFileSync(file, "fixture");
        expect(sceneCacheUsable(file, meta, terms)).toBe(true);
        rmSync(file);
        expect(sceneCacheUsable(file, meta, terms)).toBe(false);
      }),
      { seed: 48042, numRuns: 80 },
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
