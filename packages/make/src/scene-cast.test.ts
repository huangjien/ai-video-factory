import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticle } from "@video/draft";
import { clearAllCooldowns, mediaRouting, providerChain } from "@video/llm";
import { expect, it, vi } from "vitest";
import { createImageChain, generateWithChain } from "./index.js";
import { resolveSceneCast } from "./scene-cast.js";

// The cooldown registry persists across processes (state file in tmp);
// a real 429 from an earlier run on the "minimax" chain name must not
// route these tests to a different provider.
process.env["LLM_COOLDOWN_FILE"] =
  `/tmp/llm-cooldown-scene-cast-${Date.now()}.json`;
clearAllCooldowns();

it("resolves story-local names to the same pinned image and hashes changes", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "scene-cast-"));
  try {
    const asset = path.join(workspace, "assets/characters/young_woman_01");
    mkdirSync(path.join(asset, "refs/manga"), { recursive: true });
    writeFileSync(
      path.join(asset, "character.yaml"),
      [
        "schema: character-profile/1",
        "id: young_woman_01",
        "name: Library model",
        "identity: { era_region: New York }",
        "anchors: { hair: { value: Dark braid, basis: inferred } }",
        "references:",
        "  - { style: manga, version: v1, status: superseded, file: refs/manga/v1.png }",
        "  - { style: manga, version: v2, status: candidate, file: refs/manga/v2.png }",
      ].join("\n"),
    );
    const image = path.join(asset, "refs/manga/v1.png");
    writeFileSync(image, "first version");
    const article = (role: string) =>
      parseArticle(
        [
          "---",
          "project: Cast check",
          "language: en-US",
          "duration_target_sec: 8",
          "voice: test",
          `cast: { ${role}: { name: ${role}, asset: young_woman_01, reference: manga/v1 } }`,
          "---",
          "# Cast check",
          "",
          "## Scenes",
          "",
          "```yaml",
          "scenes:",
          `  - { id: scene_1, duration: 8, caption: Window, visual: Ink drawing, narration: She looks out, characters: [{ id: ${role} }] }`,
          "```",
        ].join("\n"),
      );
    const johnsy = resolveSceneCast(
      path.join(workspace, "projects/film"),
      article("Johnsy"),
      0,
    )!;
    const emma = resolveSceneCast(
      path.join(workspace, "projects/other/l10n/en-US"),
      article("Emma"),
      0,
    )!;
    expect(johnsy.references).toEqual(emma.references);
    expect(emma.identities[0]?.name).toBe("Emma");
    expect(emma.digest).not.toBe(johnsy.digest);
    writeFileSync(image, "changed bytes");
    expect(
      resolveSceneCast(
        path.join(workspace, "projects/film"),
        article("Johnsy"),
        0,
      )?.digest,
    ).not.toBe(johnsy.digest);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("routes one or multiple cast references without dropping any", async () => {
  const picture = {
    bytes: new Uint8Array([1]),
    contentType: "image/jpeg" as const,
  };
  const plain = vi.fn().mockResolvedValue(picture);
  const single = vi.fn().mockResolvedValue(picture);
  const multiple = vi.fn().mockResolvedValue(picture);
  const chain = [
    { name: "plain", provider: { name: "plain", generate: plain } },
    {
      name: "minimax",
      provider: {
        name: "minimax",
        supportsReferences: true,
        maxReferenceImages: 1,
        generate: single,
      },
    },
    {
      name: "minimax-h3",
      provider: {
        name: "minimax-h3",
        supportsReferences: true,
        generate: multiple,
      },
    },
  ];
  const refs = ["YQ==", "Yg=="].map((base64) => ({
    base64,
    contentType: "image/jpeg",
  }));
  const input = { prompt: "Cast scene", width: 1920, height: 1080 };
  const solo = { ...input, referenceImages: refs.slice(0, 1) };
  const group = { ...input, referenceImages: refs };

  await expect(generateWithChain(chain, solo)).resolves.toMatchObject({
    servedBy: "minimax",
  });
  await expect(generateWithChain(chain, group)).resolves.toMatchObject({
    servedBy: "minimax-h3",
  });
  expect(single).toHaveBeenCalledExactlyOnceWith(solo);
  expect(multiple).toHaveBeenCalledExactlyOnceWith(group);
  expect(plain).not.toHaveBeenCalled();
});

it("falls back to the same model on Cloudflare when the primary quota fails", async () => {
  vi.stubEnv("MINIMAX_API_KEY", "minimax");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response("quota", { status: 429 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    const chain = createImageChain(providerChain(mediaRouting("scene_image")));
    // All THREE chain entries fail on the stubbed 429 (image-01, the
    // Cloudflare twin, then the 2026-12-28 muse tail); the aggregate
    // error names each.
    await expect(
      generateWithChain(chain, {
        prompt: "Park in May",
        width: 1920,
        height: 1080,
      }),
    ).rejects.toThrow(/minimax.*cloudflare-minimax-h3.*cloudflare-muse/s);
    // Exactly one call per chain entry: image-01, h3-image, muse.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls[0]).toContain("api.minimax.io");
    expect(urls[1]).toContain("cloudflare.com");
    expect(urls[2]).toContain("cloudflare.com");
    for (const name of ["gemini"]) {
      expect(() => createImageChain([name as never])).toThrow(
        /Disabled image provider/,
      );
    }
    // 2026-12-13: openai is a wired scene provider, not a disabled one.
    expect(createImageChain(["openai" as never])).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
