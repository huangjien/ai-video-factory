import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { applyVisualIdentity, runThumbnail } from "./thumbnail-command.js";

// v0.10.3: `video thumbnail` folds the video's visual identity into the
// prompt in code, so the contract rides along even when
// youtube/thumbnail-prompt.txt was written by an older agent or hand-edited —
// the same guarantee `expandScenePrompt` gives the scene briefs.
describe("applyVisualIdentity", () => {
  const PROMPT =
    "Young commander · grim resolve · palace gate at dawn · medium shot · warm low sun · amber and ink palette";

  it("appends the verbatim style contract for the article's preset", () => {
    const out = applyVisualIdentity(PROMPT, { image_style: "editorial" });
    expect(out.startsWith(PROMPT)).toBe(true);
    expect(out).toContain("editorial illustration");
    // The suffix is the same contract the scene briefs carry.
    expect(out).toMatch(/no text, no letters/);
  });

  it("appends the setting line and keeps the prompt first", () => {
    const out = applyVisualIdentity(PROMPT, {
      setting: "Tang-dynasty China, 626-630 CE",
    });
    expect(out.startsWith(PROMPT)).toBe(true);
    expect(out).toContain(
      "Setting (the whole video is set here — era, region and culture; the image must stay inside it): Tang-dynasty China, 626-630 CE",
    );
  });

  it("carries both when both are declared", () => {
    const out = applyVisualIdentity(PROMPT, {
      image_style: "editorial",
      setting: "Tang-dynasty China",
    });
    expect(out).toContain("editorial illustration");
    expect(out).toContain("Tang-dynasty China");
    // Style contract before the setting line, matching the scene-brief order.
    expect(out.indexOf("editorial illustration")).toBeLessThan(
      out.indexOf("Setting ("),
    );
  });

  it("a typo'd preset coerces to the default instead of throwing", () => {
    // article.md is human-edited; a bad style name must not kill the
    // thumbnail. resolveImageStyle falls back the way `video make` does.
    expect(() =>
      applyVisualIdentity(PROMPT, { image_style: "cinema-35mm-nope" }),
    ).not.toThrow();
  });

  it("whitespace-only setting is treated as absent", () => {
    const out = applyVisualIdentity(PROMPT, { setting: "   " });
    expect(out).toBe(PROMPT);
  });

  it("no article at all is a no-op (legacy projects)", () => {
    expect(applyVisualIdentity(PROMPT, null)).toBe(PROMPT);
  });

  it("an article with neither key is a no-op", () => {
    expect(applyVisualIdentity(PROMPT, {})).toBe(PROMPT);
  });
});

const REPO = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

/** Branding is Pillow work; without it the step is skipped by design. */
const PILLOW = (() => {
  try {
    execFileSync("python3", ["-c", "import PIL, yaml"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Width/height of a JPEG, from its SOF marker (no decoder needed). */
function jpegSize(file: string): { width: number; height: number } {
  const buf = readFileSync(file);
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1]!;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      return {
        height: buf.readUInt16BE(i + 5),
        width: buf.readUInt16BE(i + 7),
      };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  throw new Error(`no SOF marker in ${file}`);
}

// `video thumbnail` brands the generated cover through
// generateThumbnailImage. A second branding pass in runThumbnail took the
// ALREADY branded jpg as its base: the canvas grew by two borders and the
// mascot badge was stamped twice (1376x816 for a 1280x720 cover).
describe("video thumbnail brands the cover once", () => {
  it.skipIf(!PILLOW)("expands the canvas by one border", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "thumbnail-brand-"));
    try {
      // The brand script finds its files by walking up from the project.
      for (const rel of [
        "brand.yaml",
        "scripts/thumbnail-brand.py",
        "assets/brand/icon.png",
      ]) {
        const to = path.join(workspace, rel);
        mkdirSync(path.dirname(to), { recursive: true });
        copyFileSync(path.join(REPO, rel), to);
      }
      const project = path.join(workspace, "projects", "cover");
      mkdirSync(path.join(project, "youtube"), { recursive: true });
      writeFileSync(path.join(project, "state.yaml"), "status: DRAFT\n");
      writeFileSync(
        path.join(project, "youtube", "thumbnail-prompt.txt"),
        "a gate at dawn",
      );

      const code = await runThumbnail({
        project: "cover",
        cwd: workspace,
        providerName: "mock",
      });
      expect(code).toBe(0);

      const brand = parseYaml(
        readFileSync(path.join(workspace, "brand.yaml"), "utf8"),
      ) as { brand: { thumbnail: { border_width: number } } };
      const border = brand.brand.thumbnail.border_width;
      // The mock image is 1280x720; one branding adds the border once.
      expect(jpegSize(path.join(project, "youtube", "thumbnail.jpg"))).toEqual({
        width: 1280 + 2 * border,
        height: 720 + 2 * border,
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
