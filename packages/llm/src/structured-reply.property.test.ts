import * as fc from "fast-check";
import { expect, it } from "vitest";
import { extractFencedYaml, extractJsonObject } from "./structured-agent.js";

const skeleton = fc.integer().map((attempt) => "draft: " + attempt);
const fence = "```";

it("extracts generated YAML answers even when the reasoning has its own fence", () => {
  fc.assert(
    fc.property(
      skeleton,
      fc.integer(),
      fc.constantFrom("bare", "plain", "yaml"),
      (draft, value, wrapper) => {
        const answer = "answer: " + value;
        const wrapped =
          wrapper === "bare"
            ? answer
            : [fence + (wrapper === "yaml" ? "yaml" : ""), answer, fence].join(
                "\n",
              );
        expect(
          extractFencedYaml(
            ["<think>", fence + "yaml", draft, fence, "</think>", wrapped].join(
              "\n",
            ),
          ),
        ).toBe(answer);
      },
    ),
  );
});

it("extracts generated JSON answers without using the reasoning sketch", () => {
  fc.assert(
    fc.property(fc.jsonValue(), fc.boolean(), (data, fenced) => {
      const answer = JSON.stringify({ answer: data });
      const output = fenced
        ? [fence + "json", answer, fence].join("\n")
        : answer;
      expect(
        extractJsonObject('<think>{"draft":true}</think>\n' + output),
      ).toBe(answer);
    }),
  );
});
