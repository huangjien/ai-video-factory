import * as fc from "fast-check";
import { expect, it } from "vitest";
import { topEligibleScored, type BacklogEntry } from "./backlog-store.js";
import {
  audienceForLane,
  isLane,
  LANE_NAMES,
} from "./channel-analytics-analysis.js";
import { applyVisualIdentity } from "./thumbnail-command.js";

it("returns the best eligible open score regardless of higher ineligible scores", () => {
  const idea = fc.record({
    status: fc.constantFrom("idea", "proposed", "dropped", "drafted"),
    eligible: fc.boolean(),
    score: fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
  });
  fc.assert(
    fc.property(fc.array(idea, { maxLength: 25 }), (inputs) => {
      const ideas: BacklogEntry[] = inputs.map(
        ({ score, status, eligible }, index) => ({
          id: String(index).padStart(3, "0"),
          topic: "topic",
          created: "2026-01-01",
          source: "manual",
          status,
          ...(score === undefined
            ? {}
            : {
                judge: {
                  score,
                  eligible,
                  rank: index + 1,
                  judged_at: "2026-01-02",
                },
              }),
        }),
      );
      let bestIndex = -1;
      let bestScore = -Infinity;
      for (const [index, row] of inputs.entries()) {
        if (
          row.eligible &&
          row.score !== undefined &&
          row.score > bestScore &&
          ["idea", "proposed"].includes(row.status)
        ) {
          bestIndex = index;
          bestScore = row.score;
        }
      }
      expect(
        topEligibleScored({ schema: "backlog/1", ideas: [...ideas].reverse() }),
      ).toBe(ideas[bestIndex]);
    }),
  );
});

it("resolves every catalogue lane while leaving unknown names unmatched", () => {
  for (const name of LANE_NAMES) {
    expect(isLane(name)).toBe(true);
    if (isLane(name)) expect(audienceForLane(name)?.trim()).toBeTruthy();
  }
  fc.assert(
    fc.property(fc.string(), (value) => {
      const unknown = "unknown-lane:" + value;
      expect(isLane(unknown)).toBe(false);
      expect(audienceForLane(undefined)).toBeNull();
    }),
  );
});

it("preserves the thumbnail brief and carries the generated setting through", () => {
  fc.assert(
    fc.property(fc.string(), fc.nat(), (brief, era) => {
      const setting = "era " + era;
      expect(applyVisualIdentity(brief, null)).toBe(brief);
      const composed = applyVisualIdentity(brief, {
        image_style: "editorial-illustration",
        setting: "  " + setting + "  ",
      });
      expect(composed.startsWith(brief + "\n")).toBe(true);
      expect(composed.endsWith(": " + setting)).toBe(true);
      expect(
        composed.slice(brief.length).split("\n").filter(Boolean),
      ).toHaveLength(2);
    }),
  );
});
