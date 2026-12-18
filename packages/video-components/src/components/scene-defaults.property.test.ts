import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { CtxLike } from "./doodleLogic.js";
import { DoodleScene, type DoodleSceneProps } from "./DoodleScene.js";

const { coordinates, ink } = vi.hoisted(() => ({
  coordinates: [] as number[][],
  ink: [] as string[],
}));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  const context = {
    clearRect() {},
    fillRect() {},
    beginPath() {},
    moveTo(...point: number[]) {
      coordinates.push(point);
    },
    lineTo(...point: number[]) {
      coordinates.push(point);
    },
    stroke() {},
    fillText() {},
    fillStyle: "",
    lineWidth: 0,
    lineCap: "",
    lineJoin: "",
    globalAlpha: 1,
    font: "",
    set strokeStyle(value: string) {
      ink.push(value);
    },
  } satisfies CtxLike;
  return {
    ...react,
    useLayoutEffect: (draw: () => void) => draw(),
    useRef: () => ({ current: { getContext: () => context } }),
  };
});

it("draws finite, visible doodle strokes with omitted raw seed and wobble", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("circle", "star", "zigzag", "spiral"),
      fc.integer({ min: 100, max: 1800 }),
      fc.integer({ min: 100, max: 980 }),
      fc.integer({ min: 10, max: 90 }),
      (shape, x, y, size) => {
        const props = {
          background: "paper",
          frame: 120,
          durationInFrames: 150,
          strokes: [{ id: "shape", shape, x, y, size }],
        } as const;
        const draw = (options: Record<string, number>) => {
          coordinates.length = 0;
          ink.length = 0;
          DoodleScene({
            ...props,
            strokes: [...props.strokes],
            ...options,
          } as DoodleSceneProps);
          return { points: [...coordinates], ink: [...ink] };
        };
        const implicit = draw({});
        expect(implicit.points.length).toBeGreaterThan(2);
        expect(implicit.points.flat().every(Number.isFinite)).toBe(true);
        expect(implicit.ink).toContain("#1F1D1A");
        expect(implicit).toEqual(draw({ seed: 1, wobble: 2.5 }));
      },
    ),
  );
});
