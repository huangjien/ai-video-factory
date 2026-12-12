import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { parseSrt } = await import(
  pathToFileURL(resolve("packages/qa/dist/checks.js")).href
);

const timing = "00:00:00,000 --> 00:00:01,000";
const cue = (text, index = 1) => ({ index, startSec: 0, endSec: 1, text });
const first = `7\n${timing}\n你好`;
const second = `20\n${timing}\nWorld`;
const cases = {
  standard: [`${first}\n\n${second}`, [cue("你好"), cue("World", 2)]],
  numeric: [`1\n${timing}\n1984`, [cue("1984")]],
  mixed: [`1\n${timing}\nRoom\n101\n42`, [cue("Room 101 42")]],
  separator: [`${first}\n \t \n${second}`, [cue("你好"), cue("World", 2)]],
  crlfBom: [
    `\uFEFF${first}\n\n${second}`.replaceAll("\n", "\r\n"),
    [cue("你好"), cue("World", 2)],
  ],
  legacy: [`${timing}\nHello`, [cue("Hello")]],
  malformed: [`1\nnope --> nope\nSkip\n\n${second}`, [cue("World")]],
};

const results = Object.fromEntries(
  Object.entries(cases).map(([name, [input, expected]]) => {
    try {
      return [name, isDeepStrictEqual(parseSrt(input), expected)];
    } catch {
      return [name, false];
    }
  }),
);
console.log(JSON.stringify(results));
