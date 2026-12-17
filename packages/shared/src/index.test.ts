import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { clampRound, chunk, sha256Hex } from "./index.js";

describe("sha256Hex", () => {
  it("matches node:crypto digest for strings and bytes", () => {
    const expected = createHash("sha256").update("hello").digest("hex");
    expect(sha256Hex("hello")).toBe(expected);
    expect(sha256Hex(new TextEncoder().encode("hello"))).toBe(expected);
  });

  it("prepends the prefix without duplicating the hex", () => {
    const hex = sha256Hex("hello");
    expect(sha256Hex("hello", "sha256:")).toBe(`sha256:${hex}`);
    expect(sha256Hex("hello", "sha256:").startsWith("sha256:")).toBe(true);
  });
});

describe("clampRound", () => {
  it("rounds to nearest and clamps into range", () => {
    expect(clampRound(4.6, 0, 5)).toBe(5);
    expect(clampRound(4.4, 0, 5)).toBe(4);
    expect(clampRound(11, 0, 10)).toBe(10);
    expect(clampRound(-3, 0, 10)).toBe(0);
    expect(clampRound(7, 0, 10)).toBe(7);
  });
});

describe("chunk", () => {
  it("splits into consecutive batches of at most size", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([1, 2], 2)).toEqual([[1, 2]]);
    expect(chunk([], 3)).toEqual([]);
    expect(chunk([1, 2, 3], 1)).toEqual([[1], [2], [3]]);
  });
});
