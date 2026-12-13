import { describe, expect, it } from "vitest";

import { attachedCastReferences, buildCastBlock, IMAGE_PROMPT_BUDGET } from "./index.js";
import type { SceneIdentity } from "@video/draft";

const identity = (id: string, name: string): SceneIdentity => ({
  id,
  variant: "",
  name,
  anchorLines: [
    "face_shape: 宽而方的一张脸，颧骨高，眼窝深，肤色晒成深褐",
    "silhouette: 三十出头，身形壮实，肩厚腰粗",
    "hair: 黑发在脑后收拢成一小束，两鬓剃短",
    "costume: 深土黄色粗布长衫，袖口卷起两折",
    "props: 手里一支双发的旧左轮，枪口朝下",
  ],
});

describe("buildCastBlock", () => {
  it("binds each reference image to a role and says one person per role", () => {
    const block = buildCastBlock(
      [
        identity("roads_dodson", "多德森（Shark Dodson）"),
        identity("roads_tidball", "鲍勃·蒂德尔（Bob Tidball）"),
      ],
      IMAGE_PROMPT_BUDGET,
    );
    expect(block).toContain(
      "Reference image 1 is 多德森（Shark Dodson） (roads_dodson)",
    );
    expect(block).toContain(
      "Reference image 2 is 鲍勃·蒂德尔（Bob Tidball） (roads_tidball)",
    );
    expect(block).toContain("one person per role");
  });

  it("never repeats the full anchors — the brief already carries them", () => {
    // image-prompt.ts is explicit that anchors must not be duplicated, and
    // the duplication is what overflowed MiniMax's 1500-character cap.
    const block = buildCastBlock(
      [identity("roads_dodson", "多德森")],
      IMAGE_PROMPT_BUDGET,
    );
    expect(block).not.toContain("手里一支双发的旧左轮");
    expect(block).not.toContain("深土黄色粗布长衫");
  });

  it("stays inside the budget with three characters", () => {
    const identities = [
      identity("roads_dodson", "多德森"),
      identity("roads_tidball", "鲍勃"),
      identity("roads_bolivar", "玻利瓦尔"),
    ];
    const budget = 500;
    const block = buildCastBlock(identities, budget);
    expect(block.length).toBeLessThanOrEqual(budget);
    // the binding always survives, even when the budget is tiny
    expect(block).toContain("Reference image 1 is 多德森");
    expect(block).toContain("Reference image 3 is 玻利瓦尔");
  });

  it("keeps the binding even when there is no room for a digest", () => {
    const block = buildCastBlock([identity("roads_dodson", "多德森")], 10);
    expect(block).toContain("Reference image 1 is 多德森 (roads_dodson)");
    expect(block).not.toContain("face_shape:");
  });
});

describe("attachedCastReferences", () => {
  // 2026-12-12: sceneJob passed every cast reference to the chain and let
  // generateWithChain's cap filter silently drop the only provider — every
  // 2+-character scene failed with "no reference-capable image provider
  // available" (39 of 64 scenes on the Madison Square film). The cap must
  // be applied by the caller: attach the scene's first listed characters,
  // let the rest ride on the anchors already in the brief.
  it("caps at the provider's max reference count", () => {
    expect(
      attachedCastReferences([
        { provider: { supportsReferences: true, maxReferenceImages: 1 } },
      ]),
    ).toBe(1);
  });

  it("counts only reference-capable providers", () => {
    expect(
      attachedCastReferences([
        { provider: { supportsReferences: false } },
      ]),
    ).toBe(0);
  });

  it("a provider without a cap takes every reference", () => {
    expect(
      attachedCastReferences([
        { provider: { supportsReferences: true } },
      ]),
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it("an empty chain attaches nothing", () => {
    expect(attachedCastReferences([])).toBe(0);
  });
});
