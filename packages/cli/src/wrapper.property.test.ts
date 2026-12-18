import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import { brandBannerLine } from "./ui.js";
import { VERSION } from "./version.js";
import { ensureProject } from "./ensure-project.js";

it("resolves absolute and relative wrapper symlinks and forwards argv without word splitting", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "video-wrapper-"));
  try {
    const dir = await realpath(temp);
    const install = path.join(dir, "installation with spaces");
    const bin = path.join(install, "bin");
    const dist = path.join(install, "packages", "cli", "dist");
    await mkdir(bin, { recursive: true });
    await mkdir(dist, { recursive: true });
    const launcher = path.join(bin, "video");
    await copyFile(path.resolve("bin/video"), launcher);
    await writeFile(
      path.join(dist, "index.js"),
      "console.log(JSON.stringify(process.argv.slice(2)));",
    );
    const absolute = path.join(dir, "absolute");
    const relative = path.join(dir, "relative");
    await symlink(launcher, absolute);
    await symlink(path.relative(dir, launcher), relative);
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 7 }), (args) => {
        for (const link of [relative, absolute]) {
          const output = execFileSync("bash", [link, ...args], {
            cwd: dir,
            encoding: "utf8",
          });
          expect(JSON.parse(output)).toEqual(args);
        }
      }),
      { numRuns: 25 },
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("scaffolds generated projects into projects/<slug> and preserves subsequent edits", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "video-scaffold-"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await fc.assert(
      fc.asyncProperty(fc.nat(), async (id) => {
        const slug = "sample-" + id;
        const project = path.join(cwd, "projects", slug);
        expect(await ensureProject(cwd, slug, project)).toBe(0);
        const projectFile = path.join(project, "storyboard", "storyboard.yaml");
        expect(await readFile(projectFile, "utf8")).toBeTruthy();
        await writeFile(projectFile, "user edited this file");
        expect(await ensureProject(cwd, slug, project)).toBe(0);
        expect(await readFile(projectFile, "utf8")).toBe(
          "user edited this file",
        );
        await rm(project, { recursive: true, force: true });
      }),
      { numRuns: 25 },
    );
  } finally {
    log.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});

it("shows the CLI version in the brand banner", () => {
  expect(brandBannerLine()).toMatch("v" + VERSION);
});
