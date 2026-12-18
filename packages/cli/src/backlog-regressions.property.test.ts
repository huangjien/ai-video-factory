import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { minimaxIdleMinutes } from "./backlog-auto.js";
import { parseJudgeRanking } from "./backlog-score.js";

// 2541aba: the judge can rank by position without reproducing the slug.
it("maps generated position rankings back to the exact original project IDs", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.stringMatching(/^[a-z]{32,40}$/), {
        minLength: 2,
        maxLength: 15,
      }),
      fc.integer({ min: 0, max: 30 }),
      fc.boolean(),
      (ids, shift, quoted) => {
        const positions = ids.map((_, i) => ((i + shift) % ids.length) + 1);
        const reason = "Evidence: clear scope";
        const yaml =
          "ranking:\n" +
          positions
            .map(
              (n, i) =>
                `  - n: ${quoted ? `'${n}'` : n}\n    rank: ${i + 1}\n    reason: ${reason}`,
            )
            .join("\n");
        expect(parseJudgeRanking(yaml, ids)).toEqual(
          positions.map((n, i) => ({ id: ids[n - 1], rank: i + 1, reason })),
        );
      },
    ),
    { seed: 254141, numRuns: 100 },
  );
});

// e300f0f: scheduler bookkeeping cannot reset the paid-provider idle timer.
it("ignores every generated skip record when finding latest MiniMax usage", () => {
  const root = mkdtempSync(join(tmpdir(), "video-idle-property-"));
  const runs = join(root, "runs");
  mkdirSync(runs);
  const now = 1_800_000_000_000;
  function record(name: string, age: number, content: string) {
    const file = join(runs, name);
    writeFileSync(file, content);
    const time = (now - age * 60_000) / 1000;
    utimesSync(file, time, time);
  }
  try {
    fc.assert(
      fc.property(
        fc.integer({ min: 60, max: 1400 }),
        fc.array(fc.integer({ min: 0, max: 59 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (realAge, skipAges) => {
          skipAges.forEach((age, i) =>
            record(
              `skip-${i}.yaml`,
              age,
              "stage: backlog-auto\nprovider: minimax+glm\n",
            ),
          );
          expect(minimaxIdleMinutes(root, now)).toBe(Number.POSITIVE_INFINITY);
          record("real.yaml", realAge, "stage: draft\nprovider: minimax\n");
          expect(minimaxIdleMinutes(root, now)).toBe(realAge);
          rmSync(join(runs, "real.yaml"));
        },
      ),
      { seed: 300505, numRuns: 80 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
