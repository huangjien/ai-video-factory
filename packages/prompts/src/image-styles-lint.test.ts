import { describe, expect, it } from "vitest";
import { loadImageStylePresets } from "./index.js";

/** Style-contract lint — the 2026-12-30 style-discrimination incident.
 *
 *  Gongbi and ukiyo-e produced near-identical frames: their definitions
 *  differed only in palette hex, and the six-part brief template buried
 *  the style line where the 1500-character clamp cut it first. This test
 *  pins the minimum quality bar for EVERY style definition so a weak or
 *  copy-paste definition fails CI instead of shipping look-alike films.
 */

const presets = loadImageStylePresets();

/** Styles whose medium is drawn, printed or painted — they must carry
 *  explicit anti-photo negatives, because the image model's photographic
 *  prior flattens every illustration style into the same cinematic look
 *  (worst on night/rain/fog scenes). */
const DRAWN_STYLES = [
  "flat-vector",
  "watercolor",
  "ink-wash",
  "paper-cut",
  "manga",
  "genki-anime",
  "medieval",
  "editorial",
  "whiteboard",
  "gongbi",
  "ghibli",
  "woodcut",
  "sketch",
  "sketch-dark",
  "ukiyo-e",
  "rinpa",
  "mughal-miniature",
  "bauhaus",
  "de-stijl",
  "pop-art",
  "op-art",
  "memphis",
  "psychedelic",
  "art-nouveau",
  "art-deco",
  "islamic-geometric",
  "impressionism",
  "expressionism",
  "cubism",
  "futurism",
  "dada",
  "afrofuturism",
  "solarpunk",
  "isometric",
  // surrealism is deliberately excluded: its medium IS old-master
  // realistic glaze rendering, so an anti-photo negative contradicts it.
];

const ANTI_PHOTO = [
  "not a photograph",
  "photorealism",
  "photorealistic",
  "no photographic",
  "photographic lighting",
  "no 3d render",
  "no 3d rendering",
  "never photographic",
  "lens blur",
  "no photoreal",
];

const PHYSICS = [
  "silk",
  "paper",
  "grain",
  "carved",
  "stamped",
  "woodblock",
  "brush",
  "ink",
  "wash",
  "gouache",
  "canvas",
  "chisel",
  "print",
  "lithograph",
  "silkscreen",
  "poster",
  "pencil",
  "charcoal",
  "hatch",
  "painterly",
  "scroll",
  "clay",
  "linework",
  "outline",
  "flat",
  "halftone",
  "cel",
  "impasto",
  "canvas weave",
  "tile",
  "gold-leaf",
  "glaze",
  "bokashi",
  "screen print",
  "lens",
  "film",
  "stock",
  "grout",
  "marquetry",
  "weave",
  "mineral pigment",
  "flicker",
  "scan-line",
  "ascii",
  "phosphor",
  "matte",
  "loom",
  "fibre",
  "fiber",
  "edge",
  "geometric",
  "silhouette",
  "negative space",
  "solid fill",
  "axonometric",
  "contact shadow",
  "illustrated",
  "photorealistic cinematic still",
  "lens depth of field",
  "directional light",
  "illuminated",
  "miniature",
  "flattened",
  "anodised",
  "product photograph",
  "powder-coated",
  "seam",
  "oil painting",
  "pigment",
  "scored",
  "facet",
  "anamorphic",
  "neon",
  "reflection",
  "cinematic",
  "palette",
  "composition",
  "render",
  "shading",
  "texture",
];

describe("image style contract lint", () => {
  it("every style carries a locked palette of at least four hex colours", () => {
    // photoreal: palette is "natural subject and skin tones" by design.
    // editorial: two main colours plus one accent is the stated contract.
    // op-art: three tones is the stated contract.
    const PALETTE_EXCEPTIONS = ["photoreal", "editorial", "op-art"];
    const weak = Object.entries(presets)
      .filter(([name]) => !PALETTE_EXCEPTIONS.includes(name))
      .filter(
        ([, p]) => (p.systemBlock.match(/#[0-9A-Fa-f]{6}/g) ?? []).length < 4,
      )
      .map(([name]) => name);
    expect(weak).toEqual([]);
  });

  it("every promptSuffix carries enough style signal (≥ 300 characters)", () => {
    // The suffix rides at the end of a ≤1500-character image prompt.
    // Suffixes under ~300 chars are palette lists — no medium physics —
    // which is exactly how gongbi and ukiyo-e converged.
    const weak = Object.entries(presets)
      .filter(([, p]) => p.promptSuffix.length < 300)
      .map(([name, p]) => `${name}: ${p.promptSuffix.length}`);
    expect(weak).toEqual([]);
  });

  it("every promptSuffix names at least two medium-physics anchors", () => {
    const weak = Object.entries(presets)
      .filter(([, p]) => {
        const blob = p.promptSuffix.toLowerCase();
        return PHYSICS.filter((k) => blob.includes(k)).length < 2;
      })
      .map(([name]) => name);
    expect(weak).toEqual([]);
  });

  it("drawn and printed styles carry at least one anti-photo negative", () => {
    const weak = Object.entries(presets)
      .filter(([name]) => DRAWN_STYLES.includes(name))
      .filter(([, p]) => {
        const blob = (p.systemBlock + " " + p.promptSuffix).toLowerCase();
        return !ANTI_PHOTO.some((k) => blob.includes(k));
      })
      .map(([name]) => name);
    expect(weak).toEqual([]);
  });

  it("mutually confusable styles exclude each other's core medium", () => {
    // Each pair converges into the same frame when one definition's
    // negative list forgets the other's medium. Checked against the
    // whole definition (systemBlock + suffix): the expander LLM sees
    // both, and the exclusion belongs wherever there is room.
    const pairs: [string, string, string][] = [
      ["gongbi", "ukiyo-e", "woodblock"],
      ["ukiyo-e", "gongbi", "brush painting"],
      ["ink-wash", "ukiyo-e", "woodblock"],
      ["bauhaus", "de-stijl", "orthogonal"],
      ["de-stijl", "bauhaus", "no diagonals"],
      ["woodcut", "sketch", "no pencil"],
      ["sketch", "woodcut", "no color fills"],
      ["impressionism", "photoreal", "no photorealism"],
    ];
    const misses: string[] = [];
    for (const [source, neighbor, negative] of pairs) {
      const p = presets[source];
      if (!p) throw new Error(`unknown style in pairs list: ${source}`);
      const blob = (p.systemBlock + " " + p.promptSuffix).toLowerCase();
      if (!blob.includes(negative.toLowerCase()))
        misses.push(`${source} lacks "${negative}" (vs ${neighbor})`);
    }
    expect(misses).toEqual([]);
  });
});
