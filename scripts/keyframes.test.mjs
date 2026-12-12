import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { providerChain } from "@video/llm";

it("orders the generated reference route before the final OpenAI fallback", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "video-keyframes-"));
  const populate = async (relative, content) => {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  try {
    await mkdir(path.join(root, "scripts"));
    await copyFile(
      new URL("./keyframes.mjs", import.meta.url),
      path.join(root, "scripts/keyframes.mjs"),
    );
    await populate("package.json", '{"type":"module"}');
    await populate(
      "packages/draft/dist/index.js",
      "export const parseArticle = () => ({frontmatter: {}}), resolveImageStyle = () => null;",
    );
    await populate(
      "packages/make/dist/index.js",
      "export const createImageChain = (chain) => console.log(JSON.stringify(chain));",
    );
    await populate(
      "packages/make/dist/scene-cast.js",
      "export const resolveSceneCast = () => null;",
    );
    await populate(
      "packages/llm/dist/index.js",
      [
        'import { readFileSync } from "node:fs";',
        "export class MiniMaxProvider {}",
        'export const loadProviderConfig = () => ({visual: {primary: "minimax"}});',
        'export const mediaRouting = () => JSON.parse(readFileSync("route.json", "utf8"));',
        "export const providerChain = " + providerChain.toString() + ";",
      ].join("\n"),
    );
    await populate("project/article.md", "");
    await populate("project/production/shots.json", '{"shots":[]}');
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom("minimax-h3", "minimax", "workers-ai", "gemini"),
          { maxLength: 8 },
        ),
        async (references) => {
          await populate(
            "route.json",
            JSON.stringify({
              default: "gemini",
              fallback: { gemini: ["openai"], "minimax-h3": ["openai"] },
              reference_fallback: { "minimax-h3": references },
            }),
          );
          const output = execFileSync(
            process.execPath,
            ["scripts/keyframes.mjs", "--project", "project"],
            { cwd: root, encoding: "utf8" },
          );
          const [plain, reference] = output
            .split("\n")
            .slice(0, 2)
            .map((line) => JSON.parse(line));
          expect(plain).toEqual(["gemini", "openai"]);
          expect(reference).toEqual([
            "minimax-h3",
            ...new Set(references.filter((name) => name !== "minimax-h3")),
            "openai",
          ]);
        },
      ),
      { numRuns: 20 },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
