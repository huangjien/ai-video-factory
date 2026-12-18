import * as fc from "fast-check";
import { expect, it } from "vitest";
import { parseSrt } from "./checks.js";

const dialogue = fc.array(fc.nat().map(String), { minLength: 1, maxLength: 6 });

it("preserves numeric dialogue and reindexes cues across SRT separator formats", () => {
  fc.assert(
    fc.property(
      fc.array(dialogue, { minLength: 1, maxLength: 12 }),
      fc.constantFrom("\n", "\r\n"),
      fc.constantFrom("", " ", "\t", " \t "),
      fc.boolean(),
      fc.boolean(),
      (cues, newline, separator, bom, indexed) => {
        const srt = cues
          .map((lines, index) =>
            [
              ...(indexed ? [String(700 + index * 3)] : []),
              `00:00:${String(index).padStart(2, "0")},125 --> 00:00:${String(index).padStart(2, "0")}.750`,
              ...lines,
            ].join(newline),
          )
          .join(newline + separator + newline);
        expect(parseSrt((bom ? "\uFEFF" : "") + srt)).toEqual(
          cues.map((lines, index) => ({
            index: index + 1,
            startSec: index + 0.125,
            endSec: index + 0.75,
            text: lines.join(" "),
          })),
        );
      },
    ),
    { seed: 13679, numRuns: 160 },
  );
});
