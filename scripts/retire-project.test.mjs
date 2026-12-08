import { describe, expect, it } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { keptFiles, retireProject } from "./retire-project.mjs";

/** A stand-in for the data API: an in-memory file store that speaks the
 *  index GET and the per-file PUT, with server-attested hashes. */
function fakeApi() {
  const files = new Map();
  return {
    files,
    /** The sync the guard calls: uploads the policy-kept files, like the
     *  real `pnpm data:sync project <id>`. */
    sync(slug, repoRoot) {
      const projectDir = path.join(repoRoot, "projects", slug);
      for (const [rel, meta] of keptFiles(projectDir)) {
        files.set(rel, meta.sha256);
      }
    },
    fetch: async (url) => {
      const items = [...files.entries()].map(([p, sha256]) => ({
        path: p,
        sha256,
      }));
      return {
        ok: true,
        status: 200,
        json: async () => ({ items, next: null }),
      };
    },
  };
}

function makeFactory() {
  const root = mkdtempSync(path.join(tmpdir(), "vf-retire-"));
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
  const proj = path.join(root, "projects", "selftest");
  mkdirSync(path.join(proj, "storyboard"), { recursive: true });
  mkdirSync(path.join(proj, "output"), { recursive: true });
  mkdirSync(path.join(proj, "runs"), { recursive: true });
  writeFileSync(path.join(proj, "article.md"), "# 自测片\n");
  writeFileSync(
    path.join(proj, "storyboard", "storyboard.yaml"),
    "scenes: []\n",
  );
  writeFileSync(path.join(proj, "captions.srt"), "1\nSRT\n");
  writeFileSync(path.join(proj, "output", "final-mixed.mp4"), "video bytes");
  writeFileSync(path.join(proj, "runs", "make.yaml"), "stage: make\n");
  return root;
}

describe("retire-project guard", () => {
  it("verifies the text sources, then deletes", async () => {
    const root = makeFactory();
    const proj = path.join(root, "projects", "selftest");
    const api = fakeApi();

    const dry = await retireProject({
      slug: "selftest",
      repoRoot: root,
      fetchImpl: api.fetch,
      sync: api.sync,
      markClosed: false,
    });
    expect(dry).toBe(0);
    expect(existsSync(path.join(proj, "article.md"))).toBe(true);

    // The policy kept exactly: article.md, storyboard, captions, the closed
    // marker — runs/, the mp4 and the sidecars are skipped by the same
    // rules the data API's sync applies.
    expect([...api.files.keys()].sort()).toEqual([
      "article.md",
      "captions.srt",
      "storyboard/storyboard.yaml",
    ]);

    const full = await retireProject({
      slug: "selftest",
      repoRoot: root,
      yes: true,
      fetchImpl: api.fetch,
      sync: api.sync,
      markClosed: false,
    });
    expect(full).toBe(0);
    expect(existsSync(proj)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses to delete a project the policy cannot back up", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "vf-retire-media-"));
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
    const proj = path.join(root, "projects", "media-only");
    mkdirSync(path.join(proj, "output"), { recursive: true });
    writeFileSync(path.join(proj, "output", "final.mp4"), "video bytes");
    const api = fakeApi();

    const code = await retireProject({
      slug: "media-only",
      repoRoot: root,
      yes: true,
      fetchImpl: api.fetch,
      sync: api.sync,
      markClosed: false,
    });
    expect(code).not.toBe(0);
    // The tree survives — nothing was backed up.
    expect(existsSync(proj)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses when a kept file is missing on the remote", async () => {
    const root = makeFactory();
    const proj = path.join(root, "projects", "selftest");
    const api = fakeApi();
    // A sync that lands only half of the files — the failure the guard
    // exists for.
    const partialSync = (slug, repoRoot) => {
      const projectDir = path.join(repoRoot, "projects", slug);
      for (const [rel, meta] of keptFiles(projectDir)) {
        if (rel === "article.md") continue;
        api.files.set(rel, meta.sha256);
      }
    };

    const code = await retireProject({
      slug: "selftest",
      repoRoot: root,
      yes: true,
      fetchImpl: api.fetch,
      sync: partialSync,
      markClosed: false,
    });
    expect(code).not.toBe(0);
    expect(existsSync(proj)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses when the remote copy is empty", async () => {
    const root = makeFactory();
    const proj = path.join(root, "projects", "selftest");
    const code = await retireProject({
      slug: "selftest",
      repoRoot: root,
      yes: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ items: [], next: null }),
      }),
      sync: () => {},
      markClosed: false,
    });
    expect(code).not.toBe(0);
    expect(existsSync(proj)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses when the remote holds a different version of a kept file", async () => {
    const root = makeFactory();
    const proj = path.join(root, "projects", "selftest");
    const api = fakeApi();
    const code = await retireProject({
      slug: "selftest",
      repoRoot: root,
      yes: true,
      fetchImpl: api.fetch,
      sync: (slug, repoRoot) => {
        api.sync(slug, repoRoot);
        // The server holds an older copy of one file.
        api.files.set(
          "article.md",
          createHash("sha256").update("older").digest("hex"),
        );
      },
      markClosed: false,
    });
    expect(code).not.toBe(0);
    expect(existsSync(proj)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});
