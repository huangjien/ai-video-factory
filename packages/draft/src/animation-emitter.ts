/**
 * v0.4.1 — Animation emitter for `scene.animations[]`.
 *
 * Given a component name and the props the visual builder produced,
 * emit a list of timeline animations (`{id, target, type, start, duration, easing}`)
 * that drives per-element choreography inside the scene. The shape
 * matches `vdsl.timelineAnimationSchema` (`packages/vdsl/src/schema.ts:413-431`).
 *
 * Today only `DoodleScene` reads these, but the schema is component-agnostic,
 * so the same emitted list is the contract the renderers honour.
 *
 * Deterministic (no LLM), idempotent, free. Runs at YAML-build time.
 */

export interface TimelineAnimation {
  id: string;
  target: string;
  type: "draw" | "write" | "fade" | "move" | "scale" | "rotate" | "highlight";
  /** Scene-relative seconds. */
  start: number;
  duration: number;
  easing: "linear" | "easeIn" | "easeOut" | "easeInOut";
}

export interface EmitContext {
  /** Scene duration in seconds — animation timing must fit within this. */
  sceneDurationSec: number;
}

const EASING: TimelineAnimation["easing"] = "easeOut";

/** Public dispatch: (component, props, ctx) → TimelineAnimation[] */
export function emitSceneAnimations(
  component: string,
  props: Record<string, unknown>,
  ctx: EmitContext,
): TimelineAnimation[] {
  switch (component) {
    case "Title":
      return emitTitleAnimations(props, ctx);
    default:
      return [];
  }
}

function emitTitleAnimations(
  _props: Record<string, unknown>,
  ctx: EmitContext,
): TimelineAnimation[] {
  return [
    {
      id: "title-entrance",
      target: "__title__",
      type: "highlight",
      start: 0,
      duration: round2(Math.min(ctx.sceneDurationSec, 1.0)),
      easing: EASING,
    },
  ];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

