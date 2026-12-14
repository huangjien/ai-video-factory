import { describe, expect, it } from "vitest";
import { emitSceneAnimations } from "./animation-emitter.js";

const ctx = { sceneDurationSec: 8 };

describe("emitSceneAnimations (T17)", () => {
  it("returns empty list for components that don't have a known mapping", () => {
    expect(
      emitSceneAnimations(
        "AnimatedIllustration",
        { text: "x", visual: "y" },
        ctx,
      ),
    ).toEqual([]);
  });

  it("all emitted animations have non-negative start + duration", () => {
    const out = emitSceneAnimations(
      "FlowChart",
      { nodes: ["a", "b", "c", "d"] },
      ctx,
    );
    for (const a of out) {
      expect(a.start).toBeGreaterThanOrEqual(0);
      expect(a.duration).toBeGreaterThan(0);
      expect(a.easing).toMatch(/linear|easeIn|easeOut|easeInOut/);
    }
  });

  it("respects scene duration so animations fit inside the scene", () => {
    const out = emitSceneAnimations(
      "Title",
      { text: "opening" },
      { sceneDurationSec: 3 },
    );
    const lastAnim = out.at(-1);
    expect(lastAnim).toBeDefined();
    if (!lastAnim) return;
    expect(lastAnim.start + lastAnim.duration).toBeLessThanOrEqual(3.1);
  });

  it("caps the title highlight at 1s even for long scenes", () => {
    const out = emitSceneAnimations(
      "Title",
      { text: "opening" },
      { sceneDurationSec: 30 },
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.duration).toBe(1);
    expect(out[0]!.start).toBe(0);
    expect(out[0]!.target).toBe("__title__");
    expect(out[0]!.type).toBe("highlight");
    expect(out[0]!.easing).toBe("easeOut");
  });

  it("shortens the highlight to match very short scenes", () => {
    const out = emitSceneAnimations(
      "Title",
      { text: "hook" },
      { sceneDurationSec: 0.5 },
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.duration).toBe(0.5);
    expect(out[0]!.start + out[0]!.duration).toBeLessThanOrEqual(0.5);
  });

  it("is idempotent — same inputs always produce the same animations", () => {
    const a = emitSceneAnimations("Title", { text: "x" }, ctx);
    const b = emitSceneAnimations("Title", { text: "x" }, ctx);
    expect(a).toEqual(b);
  });

  it("ignores props entirely (even missing/garbage ones)", () => {
    expect(emitSceneAnimations("Title", {}, ctx)).toEqual(
      emitSceneAnimations("Title", { text: 42, weird: null }, ctx),
    );
  });
});
