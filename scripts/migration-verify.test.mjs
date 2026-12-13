/**
 * Unit tests for the migration verification runner (plan PR 01).
 * Covers: fixture root, output paths, call counting, fault injection, and
 * the CLI starting from its normal entry (bin/video → dist).
 * The render-heavy scenarios run via the runner CLI itself, not vitest:
 *   node scripts/migration/verify.mjs all
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  sanitizeEnv,
  startCallCounter,
  materializeProject,
  runCli,
  runCliUntil,
  SCENARIOS,
} from "./migration/verify.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const DIST = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const hasDist = existsSync(DIST);

const tmpRoots = [];
async function tmpRoot() {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mig-test-"));
  tmpRoots.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(
    tmpRoots.map((d) =>
      rm(d, { recursive: true, force: true }).catch(() => {}),
    ),
  );
});

describe("fixtures", () => {
  it("fixture root has article, audio config and a real JPEG scene image", () => {
    const fx = path.join(
      REPO_ROOT,
      "scripts",
      "migration",
      "fixtures",
      "sample",
    );
    expect(existsSync(path.join(fx, "article.md"))).toBe(true);
    expect(existsSync(path.join(fx, "audio-config.yaml"))).toBe(true);
    const jpg = readFileSync(path.join(fx, "scene.jpg"));
    // JPEG magic: FF D8
    expect(jpg[0]).toBe(0xff);
    expect(jpg[1]).toBe(0xd8);
  });
});

describe("sanitizeEnv", () => {
  it("strips credential-shaped vars and keeps neutral ones", () => {
    process.env.MIG_TEST_API_KEY = "secret";
    process.env.MIG_TEST_SECRET = "secret";
    process.env.SOME_BASE_URL = "https://real.example";
    const env = sanitizeEnv(null);
    expect(env["MIG_TEST_API_KEY"]).toBeUndefined();
    expect(env["MIG_TEST_SECRET"]).toBeUndefined();
    expect(env["SOME_BASE_URL"]).toBeUndefined();
    expect(env["PATH"]).toBeTruthy();
    delete process.env.MIG_TEST_API_KEY;
    delete process.env.MIG_TEST_SECRET;
    delete process.env.SOME_BASE_URL;
  });

  it("redirects provider endpoints to the counter URL", () => {
    const env = sanitizeEnv("http://127.0.0.1:9");
    expect(env["GLM_BASE_URL"]).toBe("http://127.0.0.1:9");
    expect(env["OPENAI_BASE_URL"]).toBe("http://127.0.0.1:9");
    expect(env["GEMINI_BASE_URL"]).toBe("http://127.0.0.1:9");
    expect(env["MINIMAX_API_HOST"]).toBe("http://127.0.0.1:9");
  });
});

describe("startCallCounter", () => {
  it("counts intercepted requests and answers with an error", async () => {
    const counter = await startCallCounter();
    try {
      const r = await fetch(`${counter.url}/v1/models`);
      expect(r.status).toBe(500);
      await fetch(`${counter.url}/v1/chat/completions`);
      expect(counter.count()).toBe(2);
      counter.reset();
      expect(counter.count()).toBe(0);
    } finally {
      await counter.close();
    }
  });
});

describe("materializeProject — output paths", () => {
  it("scaffolds article, config, state.yaml and scene images", async () => {
    if (!hasDist) return console.warn("skip: packages/cli/dist not built");
    const runRoot = await tmpRoot();
    const project = await materializeProject(
      REPO_ROOT,
      runRoot,
      "approvals-missing",
    );
    expect(project).toBe(path.join(runRoot, "projects", "sample"));
    expect(existsSync(path.join(project, "article.md"))).toBe(true);
    expect(existsSync(path.join(project, "audio-config.yaml"))).toBe(true);
    expect(existsSync(path.join(project, "state.yaml"))).toBe(true);
    expect(
      existsSync(path.join(project, "assets", "images", "scene_1.jpg")),
    ).toBe(true);
    expect(
      existsSync(path.join(project, "assets", "images", "scene_2.jpg")),
    ).toBe(true);
    const state = await readFile(path.join(project, "state.yaml"), "utf8");
    expect(state).not.toMatch(/approved/);
  }, 30_000);

  it("approvals-complete records an approved storyboard checkpoint", async () => {
    if (!hasDist) return console.warn("skip: packages/cli/dist not built");
    const runRoot = await tmpRoot();
    await materializeProject(REPO_ROOT, runRoot, "approvals-complete");
    const state = await readFile(
      path.join(runRoot, "projects", "sample", "state.yaml"),
      "utf8",
    );
    expect(state).toMatch(/APPROVED/i);
  }, 30_000);

  it("backlog-corrupted writes an unparseable backlog.yaml at the run root", async () => {
    if (!hasDist) return console.warn("skip: packages/cli/dist not built");
    const runRoot = await tmpRoot();
    await materializeProject(REPO_ROOT, runRoot, "backlog-corrupted");
    const backlog = await readFile(path.join(runRoot, "backlog.yaml"), "utf8");
    expect(backlog).toContain("[unclosed");
  }, 30_000);
});

describe("CLI entry", () => {
  it("starts from the normal entry (bin/video --help exits 0)", async () => {
    if (!hasDist) return console.warn("skip: packages/cli/dist not built");
    const env = sanitizeEnv(null);
    const r = await runCli(REPO_ROOT, ["--help"], env);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/video|usage/i);
  }, 30_000);
});

describe("fault injection", () => {
  it("kills the child with SIGINT when the trigger fires", async () => {
    const flagFile = path.join(await tmpRoot(), "go");
    const env = sanitizeEnv(null);
    const res = await runCliUntil(
      REPO_ROOT,
      ["-e", `setTimeout(()=>{},60000)`],
      env,
      async () => {
        await writeFile(flagFile, "1");
        return true;
      },
      15_000,
      "node",
    );
    expect(res.killed).toBe(true);
    expect(res.code).not.toBe(0);
    expect(res.durationMs).toBeLessThan(10_000);
  }, 20_000);
});

describe("scenario registry", () => {
  it("registers every scenario", () => {
    for (const name of [
      "dry-run-fresh",
      "make-complete",
      "missing-approval",
      "corrupt-backlog",
      "missing-asset",
      "resume-interrupt",
      "resume-noop",
      "resume-standalone-blocked",
      "resume-standalone-warm-blocked",
      "resume-standalone-ok",
      "vertical-reuse",
      "dry-run-prediction",
      "image-prediction",
      "render-prediction",
      "voice-cast-order",
      "overrides-survive",
    ]) {
      expect(typeof SCENARIOS[name]).toBe("function");
    }
  });
});
