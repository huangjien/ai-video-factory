import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { expect, it } from "vitest";

const cleanupScript = fileURLToPath(
  new URL("./agent-text-audit/render-report.py", import.meta.url),
);
const python = [
  "import json, runpy, sys",
  "from pathlib import Path",
  'cleanup = runpy.run_path(sys.argv[1])["cleanup_trial_files"]',
  "base, out = map(Path, sys.argv[2:4])",
  'cleanup(base, out, [{"cell": key} for key in json.loads(sys.argv[4])])',
].join("\n");

it("cleans generated trial caches without removing evidence or following symlinks", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.integer({ min: 0, max: 0xffffffff }), {
        minLength: 1,
        maxLength: 4,
      }),
      async (values) => {
        const temp = await mkdtemp(path.join(tmpdir(), "video-audit-cleanup-"));
        const base = realpathSync(temp);
        try {
          const cells = values.map((value) =>
            value.toString(16).padStart(8, "0"),
          );
          const work = cells.map((key) => path.join(base, "runs", key));
          const outside = path.join(base, "outside");
          await mkdir(outside);
          for (const cell of work) {
            for (const relative of [
              "repo",
              "bundle-cache",
              "agent-home/plugins/cache",
              "evidence",
            ]) {
              await mkdir(path.join(cell, relative), { recursive: true });
            }
            await symlink(outside, path.join(cell, "temp"));
            await writeFile(
              path.join(cell, "evidence", "transcript.json"),
              "{}",
            );
          }
          const out = path.join(work[0], "repo", "report");
          await mkdir(out);
          await writeFile(path.join(base, "baseline.tar"), "replica");
          execFileSync("python3", [
            "-c",
            python,
            cleanupScript,
            base,
            out,
            JSON.stringify(cells),
          ]);
          for (const cell of work) {
            expect(existsSync(path.join(cell, "bundle-cache"))).toBe(false);
            expect(
              existsSync(path.join(cell, "agent-home/plugins/cache")),
            ).toBe(false);
            expect(existsSync(path.join(cell, "temp"))).toBe(true);
            expect(
              existsSync(path.join(cell, "evidence", "transcript.json")),
            ).toBe(true);
            expect(existsSync(path.join(cell, "repo"))).toBe(cell === work[0]);
          }
          expect(existsSync(outside)).toBe(true);
          expect(existsSync(out)).toBe(true);
          expect(existsSync(path.join(base, "baseline.tar"))).toBe(false);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 16 },
  );
});
