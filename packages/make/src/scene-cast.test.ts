import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticle } from "@video/draft";
import { mediaRouting, providerChain } from "@video/llm";
import { expect, it, vi } from "vitest";
import { createImageChain, generateWithChain } from "./index.js";
import { resolveSceneCast } from "./scene-cast.js";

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

it("falls back through Cloudflare H3-Image before OpenAI for a text-only request", async () => {
  vi.stubEnv("MINIMAX_API_KEY", "minimax");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "cloudflare-account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "cloudflare");
  vi.stubEnv("OPENAI_API_KEY", "openai");
  vi.stubEnv("MINIMAX_API_HOST", "https://api.minimax.io");
  vi.stubEnv("OPENAI_API_BASE_URL", "https://api.openai.com/v1");
  const calls: string[] = [];
  let cloudflareAvailable = true;
  const jpeg = Buffer.from([255, 216, 255, 217]);
  const jpegBytes = new Uint8Array(jpeg);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.includes("cloudflare.com")) {
      calls.push("cloudflare-minimax-h3");
      expect(url).toContain("/ai/run");
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "minimax/h3-image",
        input: {
          prompt: "Park in May",
          size: "1920x1080",
          n: 1,
          output_format: "jpeg",
          disable_prompt_enhanced: true,
        },
      });
      return cloudflareAvailable
        ? Response.json({
            state: "Completed",
            result: { image: "https://cdn.minimax.io/h3/abc.jpg" },
          })
        : new Response("quota", { status: 429 });
    }
    if (url.includes("cdn.minimax.io")) {
      return new Response(jpeg, {
        headers: { "Content-Type": "image/jpeg" },
      });
    }
    if (url.includes("openai.com")) {
      calls.push("openai");
      return Response.json({ data: [{ b64_json: jpeg.toString("base64") }] });
    }
    calls.push("minimax");
    return new Response("quota", { status: 429 });
  });
  const request = { prompt: "Park in May", width: 1920, height: 1080 };
  try {
    const chain = createImageChain(providerChain(mediaRouting("scene_image")));
    const cfServed = await generateWithChain(chain, request);
    expect(cfServed.servedBy).toBe("cloudflare-minimax-h3");
    expect(cfServed.bytes).toEqual(jpegBytes);
    expect(calls.splice(0)).toEqual(["minimax", "cloudflare-minimax-h3"]);
    cloudflareAvailable = false;
    const openaiServed = await generateWithChain(chain, request);
    expect(openaiServed.servedBy).toBe("openai");
    expect(calls.splice(0)).toEqual([
      "minimax",
      "cloudflare-minimax-h3",
      "openai",
    ]);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined);
    expect(
      createImageChain(providerChain(mediaRouting("scene_image"))).map(
        ({ name }) => name,
      ),
    ).toEqual(["minimax", "openai"]);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
