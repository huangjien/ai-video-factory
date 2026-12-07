import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createImageChain, generateWithChain } = vi.hoisted(() => ({
  createImageChain: vi.fn(),
  generateWithChain: vi.fn(),
}));

// Isolated from the real providers so the reference wiring (frame →
// minimax-h3 chain → edit brief) is observable without network spend.
// thumbnail-command.test.ts covers the unmocked text-only path.
vi.mock("@video/make", () => ({ createImageChain, generateWithChain }));

import {
  generateThumbnailImage,
  resolveThumbnailReference,
  THUMBNAIL_REFERENCE_BRIEF,
} from "./thumbnail-command.js";

const ARTICLE =
  "---\nproject: demo\nlanguage: zh-CN\nduration_target_sec: 30\nvoice: narrator-zh\nimage_style: editorial\n---\n\n# Demo\n\n## Scenes\n\n```yaml\nscenes: []\n```\n";

describe("thumbnail style reference (2026-12-07)", () => {
  let project: string;

  beforeEach(() => {
    project = path.join(mkdtempSync(path.join(tmpdir(), "vf-thumb-ref-")), "p");
    mkdirSync(path.join(project, "youtube"), { recursive: true });
    writeFileSync(
      path.join(project, "youtube", "thumbnail-prompt.txt"),
      "a calm kitchen at dawn\n",
      "utf8",
    );
    writeFileSync(path.join(project, "article.md"), ARTICLE, "utf8");
    // Mirror the real contracts: the chain is the named providers, and
    // the first entry wins.
    createImageChain.mockImplementation((names: string[]) =>
      names.map((name) => ({ name, provider: { name } })),
    );
    generateWithChain.mockImplementation(async (chain: { name: string }[]) => ({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "image/png",
      servedBy: chain[0]!.name,
    }));
  });

  afterEach(() => {
    rmSync(path.dirname(project), { recursive: true, force: true });
  });

  it("resolveThumbnailReference: explicit wins, auto needs the flag + file", () => {
    expect(
      resolveThumbnailReference({
        projectRoot: project,
        referencePath: "custom.jpg",
        autoReference: false,
        providerExplicit: true,
      }),
    ).toEqual({ path: "custom.jpg", auto: false });
    expect(
      resolveThumbnailReference({ projectRoot: project, autoReference: true }),
    ).toBeNull();
    const frame = path.join(project, "assets", "images", "scene_1.jpg");
    mkdirSync(path.dirname(frame), { recursive: true });
    writeFileSync(frame, "frame-bytes");
    expect(
      resolveThumbnailReference({ projectRoot: project, autoReference: true }),
    ).toEqual({ path: frame, auto: true });
    expect(
      resolveThumbnailReference({
        projectRoot: project,
        autoReference: true,
        providerExplicit: true,
      }),
    ).toBeNull();
    expect(resolveThumbnailReference({ projectRoot: project })).toBeNull();
  });

  it("auto-picks scene_1.jpg and rides the minimax-h3 reference chain", async () => {
    const frame = path.join(project, "assets", "images", "scene_1.jpg");
    mkdirSync(path.dirname(frame), { recursive: true });
    writeFileSync(frame, "frame-bytes");
    const out = await generateThumbnailImage({
      projectRoot: project,
      projectLabel: "demo",
      autoReference: true,
    });
    expect(out).toBe(path.join(project, "youtube", "thumbnail.png"));
    expect(createImageChain.mock.calls[0]![0]).toEqual([
      "minimax-h3",
      "cloudflare-minimax-h3",
    ]);
    const req = generateWithChain.mock.calls[0]![1] as {
      prompt: string;
      referenceImages: { base64: string; contentType: string }[];
    };
    expect(req.prompt.startsWith(THUMBNAIL_REFERENCE_BRIEF + "\n")).toBe(true);
    expect(req.prompt).toContain("a calm kitchen at dawn");
    expect(req.referenceImages).toEqual([
      {
        base64: Buffer.from("frame-bytes").toString("base64"),
        contentType: "image/jpeg",
      },
    ]);
  });

  it("an explicit --provider stands the auto-pick down (text-only chain)", async () => {
    const frame = path.join(project, "assets", "images", "scene_1.jpg");
    mkdirSync(path.dirname(frame), { recursive: true });
    writeFileSync(frame, "frame-bytes");
    await generateThumbnailImage({
      projectRoot: project,
      projectLabel: "demo",
      providerName: "minimax",
      providerExplicit: true,
      autoReference: true,
    });
    expect(createImageChain.mock.calls[0]![0]).toEqual([
      "minimax",
      "cloudflare-minimax-h3",
      "openai",
    ]);
    const req = generateWithChain.mock.calls[0]![1] as {
      prompt: string;
      referenceImages?: unknown;
    };
    expect(req.prompt.startsWith(THUMBNAIL_REFERENCE_BRIEF)).toBe(false);
    expect(req.referenceImages).toBeUndefined();
  });

  it("an explicit --provider that cannot read a frame drops it loudly", async () => {
    const frame = path.join(project, "assets", "images", "scene_1.jpg");
    mkdirSync(path.dirname(frame), { recursive: true });
    writeFileSync(frame, "frame-bytes");
    await generateThumbnailImage({
      projectRoot: project,
      projectLabel: "demo",
      providerName: "minimax",
      providerExplicit: true,
      referencePath: frame,
    });
    expect(createImageChain.mock.calls[0]![0]).toEqual([
      "minimax",
      "cloudflare-minimax-h3",
      "openai",
    ]);
    const req = generateWithChain.mock.calls[0]![1] as {
      referenceImages?: unknown;
    };
    expect(req.referenceImages).toBeUndefined();
  });
});
