import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createImageChain, generateWithChain } = vi.hoisted(() => ({
  createImageChain: vi.fn(),
  generateWithChain: vi.fn(),
}));

vi.mock("@video/make", () => ({ createImageChain, generateWithChain }));

import { generateThumbnailImage } from "./thumbnail-command.js";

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

  it("keeps image-01 first with an H3 fallback when a scene frame exists", async () => {
    const frame = path.join(project, "assets", "images", "scene_1.jpg");
    mkdirSync(path.dirname(frame), { recursive: true });
    writeFileSync(frame, "frame-bytes");
    await generateThumbnailImage({
      projectRoot: project,
      projectLabel: "demo",
    });
    expect(createImageChain.mock.calls[0]![0]).toEqual([
      "minimax",
      "cloudflare-minimax-h3",
      "cloudflare-muse",
    ]);
    const req = generateWithChain.mock.calls[0]![1] as {
      prompt: string;
      referenceImages?: unknown;
    };
    expect(req.prompt).toContain("a calm kitchen at dawn");
    expect(req.referenceImages).toBeUndefined();
  });
});
