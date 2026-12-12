import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findRepoRoot } from "./repo-root.js";

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe("findRepoRoot", () => {
  it("finds the workspace from a nested directory", () => {
    root = mkdtempSync(path.join(tmpdir(), "video-repo-root-"));
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
    const nested = path.join(root, "projects", "demo");
    mkdirSync(nested, { recursive: true });
    expect(findRepoRoot(nested)).toBe(root);
  });

  it("falls back to the supplied directory outside a workspace", () => {
    root = mkdtempSync(path.join(tmpdir(), "video-repo-root-"));
    expect(findRepoRoot(root)).toBe(root);
  });
});
