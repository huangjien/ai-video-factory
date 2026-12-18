import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
  buildBgmFadeChain,
  buildBgmSegments,
  buildMixFilterGraph,
  dbToLinear,
} from "./mix.js";

it("keeps the narration gain stable and sidechain outputs single-use across generated gains", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: -60, max: -1 }),
      fc.integer({ min: -60, max: 0 }),
      (gateDb, bgmDb) => {
        const duckerThreshold = dbToLinear(gateDb);
        const bgmLinear = dbToLinear(bgmDb);
        const graph = buildMixFilterGraph({ bgmLinear, duckerThreshold });
        expect(20 * Math.log10(Number(duckerThreshold))).toBeCloseTo(
          gateDb,
          10,
        );
        expect(graph).toContain(`volume=${bgmLinear}`);
        expect(graph).toContain(
          `sidechaincompress=threshold=${duckerThreshold}:`,
        );
        expect(graph.split(";").at(-1)).toMatch(
          /^\[0:a\]\[bgm\]amix=.*:normalize=0\[out\]$/,
        );
        expect(graph.match(/\[nar\]/g)).toHaveLength(2);
      },
    ),
    { seed: 56356 },
  );
});

it("pads the music to narration length and anchors the fade window to the narration end", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 900 }),
      fc.integer({ min: 0, max: 8 }),
      fc.integer({ min: 1, max: 30 }),
      (narrationDurationSec, fadeInSec, fadeOutSec) => {
        const [input] = buildBgmSegments({
          narrationDurationSec,
          bgmLinear: "0.2",
          duckerThreshold: "0.05",
        });
        expect(input).toContain(`apad=whole_dur=${narrationDurationSec}`);
        const { segments, outputLabel } = buildBgmFadeChain({
          narrationDurationSec,
          fadeInSec,
          fadeOutSec,
        });
        const start = Math.max(0, narrationDurationSec - fadeOutSec);
        expect(segments).toHaveLength(fadeInSec > 0 ? 2 : 1);
        expect(segments.at(-1)).toBe(
          `[${fadeInSec > 0 ? "bgm_fi" : "bgm"}]afade=out:st=${start}:d=${fadeOutSec}[${outputLabel}]`,
        );
      },
    ),
    { seed: 56357 },
  );
});
