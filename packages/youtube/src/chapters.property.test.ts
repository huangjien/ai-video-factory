import * as fc from "fast-check";
import { expect, it } from "vitest";
import { chaptersToVtt } from "./agent.js";

const twoDigits = (n: number) => String(n).padStart(2, "0");
const fromTimestamp = (ts: string) =>
  ts.split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0);

it("chains generated chapter intervals and closes the last chapter at the film end", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          length: fc.integer({ min: 1, max: 7200 }),
          hours: fc.boolean(),
        }),
        { minLength: 1, maxLength: 12 },
      ),
      fc.boolean(),
      (segments, includeFilmEnd) => {
        let total = 0;
        const starts: number[] = [];
        const chapters = segments.map(({ length, hours }, index) => {
          const start = total;
          starts.push(start);
          total += length;
          const seconds = twoDigits(start % 60);
          const timestamp = hours
            ? [
                twoDigits(Math.floor(start / 3600)),
                twoDigits(Math.floor(start / 60) % 60),
                seconds,
              ].join(":")
            : [twoDigits(Math.floor(start / 60)), seconds].join(":");
          return { scene: index + 1, title: "Chapter " + index, timestamp };
        });
        const result = chaptersToVtt(
          chapters,
          includeFilmEnd ? total : undefined,
        );
        const intervals = result
          .split("\n")
          .filter((line) => line.includes(" --> "))
          .map((line) => line.split(" --> ").map(fromTimestamp));
        expect(intervals).toEqual(
          starts.map((start, index) => [
            start,
            starts[index + 1] ?? (includeFilmEnd ? total : start + 1),
          ]),
        );
      },
    ),
  );
});
