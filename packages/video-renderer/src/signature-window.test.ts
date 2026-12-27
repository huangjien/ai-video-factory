import { describe, expect, it } from "vitest";
import { signatureAtFrame } from "./Root.js";

describe("signatureAtFrame", () => {
  it("opens over the first 1.4s and closes over the last 1.4s at 30fps", () => {
    const total = 300; // 10s film
    const frames = Math.round(1.4 * 30); // 42
    expect(signatureAtFrame(0, total, 30)).toEqual({
      phase: "head",
      progress: 0,
    });
    expect(signatureAtFrame(frames - 1, total, 30)).toEqual({
      phase: "head",
      progress: 1,
    });
    expect(signatureAtFrame(frames, total, 30)).toBeNull();
    expect(signatureAtFrame(total - frames, total, 30)).toEqual({
      phase: "tail",
      progress: 0,
    });
    expect(signatureAtFrame(total - 1, total, 30)).toEqual({
      phase: "tail",
      progress: 1,
    });
    expect(signatureAtFrame(total - frames - 1, total, 30)).toBeNull();
  });

  it("scales the window with fps so the wall-clock length stays 1.4s", () => {
    const total = 150; // 10s at 15fps
    const frames = Math.round(1.4 * 15);
    expect(signatureAtFrame(frames - 1, total, 15)?.progress).toBe(1);
    expect(signatureAtFrame(frames, total, 15)).toBeNull();
  });

  it("clamps progress into 0..1 and handles degnerate totals", () => {
    expect(signatureAtFrame(-5, 100, 30)?.progress).toBe(0);
    expect(signatureAtFrame(999, 100, 30)?.progress).toBe(1);
    expect(signatureAtFrame(0, 1, 30)).toEqual({ phase: "head", progress: 0 });
  });
});
