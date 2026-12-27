import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { paperLightTheme } from "../theme.js";
import {
  BrandSignature,
  SIGNATURE_CINNABAR,
  SIGNATURE_DURATION_SEC,
  defaultSealGlyph,
  easeSignature,
  inkAbsorbHoleRadius,
  inkRevealRadius,
  pageFoldAngle,
  shadeHex,
  sweepBandPath,
  sweepEdgeX,
  sweepHolePath,
} from "./BrandSignature.js";

const W = 1920;
const H = 1080;
const render = (props: Partial<Parameters<typeof BrandSignature>[0]>) =>
  renderToStaticMarkup(
    <BrandSignature
      kind="ink-seal"
      phase="head"
      progress={0.5}
      width={W}
      height={H}
      theme={paperLightTheme}
      {...props}
    />,
  );

describe("signature timing helpers", () => {
  it("eases 0→1 monotonically with flat ends", () => {
    expect(easeSignature(-1)).toBe(0);
    expect(easeSignature(0)).toBe(0);
    expect(easeSignature(0.5)).toBe(0.5);
    expect(easeSignature(1)).toBe(1);
    expect(easeSignature(2)).toBe(1);
    expect(easeSignature(0.25)).toBeLessThan(easeSignature(0.75));
    expect(SIGNATURE_DURATION_SEC).toBeGreaterThan(1);
  });
});

describe("ink-seal", () => {
  it("reveal radius grows from 0 to clear the farthest corner", () => {
    expect(inkRevealRadius(0, W, H)).toBe(0);
    const far = Math.hypot(W * 0.62, H * 0.58);
    expect(inkRevealRadius(1, W, H)).toBeGreaterThan(far);
  });

  it("absorb hole shrinks from covering the frame to 0", () => {
    expect(inkAbsorbHoleRadius(0, W, H)).toBeGreaterThan(
      Math.hypot(W * 0.62, H * 0.58),
    );
    expect(inkAbsorbHoleRadius(1, W, H)).toBe(0);
  });

  it("opener is absent at progress 1 and covers at 0", () => {
    expect(render({ phase: "head", progress: 1 })).toBe("");
    const markup = render({ phase: "head", progress: 0.3 });
    expect(markup).toContain('data-signature="ink-open"');
    expect(markup).toContain("feTurbulence");
    expect(markup).toContain("feDisplacementMap");
  });

  it("defaults the seal glyph to the first CJK character of the name", () => {
    expect(defaultSealGlyph("AI 视频工厂")).toBe("视");
    expect(defaultSealGlyph("Story Lab")).toBe("S");
    expect(defaultSealGlyph("  ")).toBe("志");
    expect(defaultSealGlyph(undefined)).toBe("志");
  });

  it("stamps the brand icon silhouette when sealIconSrc is given", () => {
    const markup = render({
      phase: "tail",
      progress: 1,
      sealGlyph: "视",
      sealIconSrc: "data:image/png;base64,AAAA",
    });
    expect(markup).toContain('data-seal="icon"');
    expect(markup).toContain('mask-image:url(&quot;data:image/png;base64,AAAA&quot;)');
    expect(markup).not.toContain('data-seal="glyph"');
  });

  it("closer stamps the seal, then ends on the paper colour", () => {
    expect(render({ phase: "tail", progress: 0 })).toBe("");
    const mid = render({ phase: "tail", progress: 0.5, sealGlyph: "说" });
    expect(mid).toContain('data-signature="ink-seal-close"');
    expect(mid).toContain(SIGNATURE_CINNABAR);
    expect(mid).toContain(">说<");
    const end = render({ phase: "tail", progress: 1 });
    expect(end).toContain(paperLightTheme.colors.background);
    expect(end).not.toContain('stroke="rgba(120,96,70');
  });
});

describe("page-fold", () => {
  it("opens from flat to swung-away, closes back to flat", () => {
    expect(pageFoldAngle("head", 0)).toBe(-0);
    expect(pageFoldAngle("head", 1)).toBeCloseTo(-118, 5);
    expect(pageFoldAngle("tail", 0)).toBeCloseTo(-118, 5);
    expect(pageFoldAngle("tail", 1)).toBe(-0);
  });

  it("renders the rotating leaf with the right phase window", () => {
    expect(render({ kind: "page-fold", phase: "head", progress: 1 })).toBe("");
    const head = render({ kind: "page-fold", phase: "head", progress: 0 });
    expect(head).toContain("rotateY(0.00deg)");
    expect(head).toContain("backface-visibility:hidden");
    expect(render({ kind: "page-fold", phase: "tail", progress: 0 })).toBe("");
    const tail = render({ kind: "page-fold", phase: "tail", progress: 0.5 });
    expect(tail).toContain('data-signature="page-fold-tail"');
  });

  it("shades hex colours conservatively", () => {
    expect(shadeHex("#808080", 0)).toBe("#808080");
    expect(shadeHex("#000000", 0.5)).toBe("#808080");
    expect(shadeHex("#ffffff", -0.5)).toBe("#808080");
    expect(shadeHex("not-a-colour", 0.2)).toBe("not-a-colour");
  });
});

describe("cinnabar-sweep", () => {
  it("head edge travels left→right past the frame; tail the reverse", () => {
    expect(sweepEdgeX(0, H / 2, W, H, "head")).toBeLessThan(0);
    expect(sweepEdgeX(1, H / 2, W, H, "head")).toBeGreaterThan(W);
    expect(sweepEdgeX(0, H / 2, W, H, "tail")).toBeGreaterThan(W);
    expect(sweepEdgeX(1, H / 2, W, H, "tail")).toBeLessThan(0);
  });

  it("builds closed brush polygons", () => {
    for (const phase of ["head", "tail"] as const) {
      const hole = sweepHolePath(0.5, W, H, phase);
      expect(hole.startsWith("M 0 0")).toBe(true);
      expect(hole.endsWith("Z")).toBe(true);
      expect(sweepBandPath(0.5, W, H, phase)).toContain("L");
    }
  });

  it("renders the wash, and the closer ends on paper with corner brackets", () => {
    expect(
      render({ kind: "cinnabar-sweep", phase: "head", progress: 1 }),
    ).toBe("");
    const head = render({ kind: "cinnabar-sweep", phase: "head", progress: 0 });
    expect(head).toContain('data-signature="cinnabar-head"');
    expect(head).toContain(SIGNATURE_CINNABAR);
    expect(render({ kind: "cinnabar-sweep", phase: "tail", progress: 0 })).toBe(
      "",
    );
    const end = render({
      kind: "cinnabar-sweep",
      phase: "tail",
      progress: 1,
    });
    expect(end).toContain('data-signature="cinnabar-tail"');
    expect(end).toContain(paperLightTheme.colors.background);
    // four cinnabar L brackets at the corners
    expect(end.match(/stroke-linecap="square"/g)?.length).toBe(4);
  });
});
