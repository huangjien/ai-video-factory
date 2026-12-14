#!/usr/bin/env node
/**
 * Migration verification runner (video-build-migration plan PR 01).
 *
 * Drives the REAL CLI (`bin/video` → packages/cli/dist/index.js) against
 * disposable fixture projects. Every scenario runs with sanitized env: API
 * credentials stripped, all provider endpoints redirected to a local counter
 * server that blocks and counts requests. Production external-call cap is 0.
 *
 * Usage:
 *   node scripts/migration/verify.mjs all [--repo <path>] [--keep]
 *   node scripts/migration/verify.mjs <scenario>   (one of SCENARIOS names)
 *   node scripts/migration/verify.mjs perf [--runs 5] [--compare <perf.json>]
 *
 * Exit 0 when every executed check passes; 1 otherwise. Per-scenario evidence
 * lands in <runRoot>/evidence/<scenario>.json (plus summary.json for `all`).
 */
import { spawn, spawnSync, execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  copyFile,
  chmod,
  truncate,
  readdir,
} from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(SCRIPT_DIR, "fixtures", "sample");

/** Any env var matching these patterns is stripped before the CLI runs. */
const CRED_PATTERN =
  /(API_KEY|API_TOKEN|_TOKEN$|_SECRET|ACCESS_KEY|SESSION_COOKIE)/i;
/** Any env var matching these patterns is redirected to the counter server. */
const ENDPOINT_PATTERN = /(^VOICEBOX_URL$|BASE_URL$|API_HOST$)/i;
/** External-call cap for every scenario: the runner must be fully offline. */
export const EXTERNAL_CALL_CAP = 0;

/**
 * Build a sanitized child env. Credentials gone (API keys come from env,
 * not the tracked config/llm.yaml), provider endpoints pointed at
 * `counterUrl` (any request is intercepted and answered with an error).
 */
export function sanitizeEnv(counterUrl) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (CRED_PATTERN.test(k) || ENDPOINT_PATTERN.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(
    counterUrl
      ? {
          VOICEBOX_URL: counterUrl,
          NO_PROXY: "127.0.0.1,localhost",
          VIDEO_HEADLESS: "1",
        }
      : { VIDEO_HEADLESS: "1" },
  )) {
    env[k] = v;
  }
  if (counterUrl) {
    // Redirect every provider that follows the *_BASE_URL / *_API_HOST
    // convention (GLM_BASE_URL, OPENAI_BASE_URL, GEMINI_BASE_URL,
    // MINIMAX_API_HOST, ...) without hardcoding an allowlist.
    env["GLM_BASE_URL"] = counterUrl;
    env["OPENAI_BASE_URL"] = counterUrl;
    env["GEMINI_BASE_URL"] = counterUrl;
    env["MINIMAX_API_HOST"] = counterUrl;
  }
  return env;
}

/**
 * Start the call counter. Every HTTP request is counted and answered with a
 * 500 so a leaked external call fails the CLI instead of silently passing.
 * Returns { url, count, reset, close }.
 */
export function startCallCounter() {
  let count = 0;
  const server = createServer((req, res) => {
    count += 1;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ error: "migration-verify: external call blocked" }),
    );
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        count: () => count,
        reset: () => {
          count = 0;
        },
        close: () => new Promise((r) => server.close(r)),
      });
    });
    server.on("error", reject);
  });
}

/**
 * Spawn the real CLI. Resolves { code, durationMs, stdout, stderr }.
 * Uses bin/video (the wrapper a human uses), not a direct dist import.
 */
export function runCli(repoRoot, args, env) {
  const bin = path.join(repoRoot, "bin", "video");
  const started = performance.now();
  return new Promise((resolve) => {
    execFile(
      "/bin/bash",
      [bin, ...args],
      { env, cwd: repoRoot, maxBuffer: 16 << 20 },
      (err, stdout, stderr) => {
        resolve({
          // The wrapper exits 1 with "not built" when dist is missing; err.code
          // is null on signal kills, so map signals to a negative sentinel.
          code: err ? (err.code ?? (err.signal ? -1 : 1)) : 0,
          durationMs: Math.round(performance.now() - started),
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

/** ffprobe a media file; returns parsed JSON or null when ffprobe fails. */
export function ffprobeJson(file) {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
    { maxBuffer: 4 << 20 },
  );
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

function gitSha(repoRoot) {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
  return r.status === 0 ? String(r.stdout).trim() : "unknown";
}

/**
 * Materialize a fresh fixture project at <runRoot>/projects/sample.
 * states: base | approvals-complete | approvals-missing | backlog-corrupted
 * Returns the project root.
 */
export async function materializeProject(
  repoRoot,
  runRoot,
  state = "approvals-missing",
  opts = {},
) {
  const env = sanitizeEnv(null);
  const id = opts.id ?? "sample";
  const project = path.join(runRoot, "projects", id);
  await mkdir(path.join(runRoot, "projects"), { recursive: true });

  const newArgs = ["new", id, "--cwd", runRoot];
  if (opts.format === "vertical") newArgs.push("--format", "vertical");
  const r = await runCli(repoRoot, newArgs, env);
  if (r.code !== 0)
    throw new Error(`video new failed (${r.code}): ${r.stderr}`);

  const article = (
    await readFile(path.join(FIXTURE_DIR, "article.md"), "utf8")
  ).replace("project: sample", `project: ${id}`);
  await writeFile(path.join(project, "article.md"), article, "utf8");
  await copyFile(
    path.join(FIXTURE_DIR, "audio-config.yaml"),
    path.join(project, "audio-config.yaml"),
  );
  await mkdir(path.join(project, "assets", "images"), { recursive: true });
  await copyFile(
    path.join(FIXTURE_DIR, "scene.jpg"),
    path.join(project, "assets", "images", "scene_1.jpg"),
  );
  await copyFile(
    path.join(FIXTURE_DIR, "scene.jpg"),
    path.join(project, "assets", "images", "scene_2.jpg"),
  );

  if (state === "backlog-corrupted") {
    // make resolves its repo root from --cwd (no pnpm-workspace.yaml above a
    // temp dir), so the store it fail-closes on is <runRoot>/backlog.yaml.
    await writeFile(
      path.join(runRoot, "backlog.yaml"),
      ":\n  - [unclosed\n",
      "utf8",
    );
    const a = await runCli(
      repoRoot,
      ["approve", "storyboard", id, "--cwd", runRoot],
      env,
    );
    if (a.code !== 0)
      throw new Error(`approve failed (${a.code}): ${a.stdout} ${a.stderr}`);
  } else if (state === "approvals-complete") {
    const a = await runCli(
      repoRoot,
      ["approve", "storyboard", id, "--cwd", runRoot],
      env,
    );
    if (a.code !== 0)
      throw new Error(`approve failed (${a.code}): ${a.stdout} ${a.stderr}`);
  }
  return project;
}

/**
 * Spawn `cmd` (default: the repo's bin/video wrapper) with SIGINT once
 * `trigger()` fires (polled every 200 ms) or after `timeoutMs`. Resolves
 * like runCli plus `killed`.
 */
export function runCliUntil(
  repoRoot,
  args,
  env,
  trigger,
  timeoutMs = 60_000,
  cmd = null,
) {
  const bin = cmd ?? path.join(repoRoot, "bin", "video");
  const started = performance.now();
  return new Promise((resolve) => {
    const child = cmd
      ? spawn(cmd, args, { env, cwd: repoRoot })
      : spawn("/bin/bash", [bin, ...args], { env, cwd: repoRoot });
    let out = "",
      errOut = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      errOut += d;
    });
    const poll = setInterval(async () => {
      let fire;
      try {
        fire = await trigger();
      } catch {
        fire = false;
      }
      if (fire) {
        clearInterval(poll);
        child.kill("SIGINT");
      }
    }, 200);
    const timer = setTimeout(() => {
      clearInterval(poll);
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("exit", (code, signal) => {
      clearInterval(poll);
      clearTimeout(timer);
      // Node's default SIGINT handler exits 130; when the signal lands
      // outside that handler the process reports the signal instead. Both
      // are the same interrupt — normalize to the shell convention.
      const sigCode =
        signal === "SIGINT" ? 130 : signal === "SIGKILL" ? 137 : null;
      const killed = sigCode !== null || code === 130 || code === 137;
      resolve({
        code: killed ? (sigCode ?? code) : signal ? -1 : (code ?? 1),
        killed,
        durationMs: Math.round(performance.now() - started),
        stdout: out,
        stderr: errOut,
      });
    });
  });
}

const OFFLINE_PLAN_FLAGS = [
  "--fake",
  "--image-provider",
  "none",
  "--image-sources",
  "off",
  "--voice-cast",
  "off",
];

const makeArgv = (repoRoot, runRoot) => [
  "make",
  "sample",
  "--cwd",
  runRoot,
  ...OFFLINE_PLAN_FLAGS,
];

const resumeArgv = (repoRoot, runRoot) => [
  "make",
  "sample",
  "--cwd",
  runRoot,
  "--resume",
  ...OFFLINE_PLAN_FLAGS,
];

function check(name, pass, detail) {
  return { what: name, pass, detail };
}

/**
 * The override entry of a storyboard scene.
 *
 * The overrides document is keyed by the ARTICLE's scene id (PR 08) —
 * the id that travels with the scene's content when the author reorders
 * scenes. The document's own map says which article scene a storyboard
 * scene is; documents written before PR 08 are keyed by the storyboard's
 * own id.
 */
export function overrideForScene(overrides, storyboardSceneId) {
  const scenes = overrides?.scenes;
  if (scenes === null || typeof scenes !== "object") return undefined;
  const articleId = overrides?.sceneIds?.[storyboardSceneId];
  return scenes[articleId ?? storyboardSceneId] ?? scenes[storyboardSceneId];
}

/**
 * Scenario definitions. Each is a function (repoRoot, runRoot, counter, env)
 * → { checks, ffprobe?, argv? }. Expectations encode OBSERVED baseline
 * behavior captured in PR 01 (see evidence/); later PRs red-test semantics
 * they intentionally change.
 */
export const SCENARIOS = {
  "dry-run-fresh": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-missing",
    );
    const argv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--dry-run",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const r = await runCli(repoRoot, argv, env);
    const filesAfter = await readdir(project, { recursive: true });
    const checks = [
      check("dry-run exits 0", r.code === 0, `exit=${r.code}`),
      check(
        "no pipeline outputs materialized",
        !filesAfter.some((f) => /\.(mp4|wav|srt)$/.test(f)),
        filesAfter.filter((f) => /\.(mp4|wav|srt)$/.test(f)).join(","),
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "make-complete": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const argv = ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS];
    const r = await runCli(repoRoot, argv, env);
    const final = path.join(project, "output", "final-mixed.mp4");
    const probe = existsSync(final) ? ffprobeJson(final) : null;
    const streams = probe?.streams ?? [];
    const checks = [
      check(
        "make exits 0",
        r.code === 0,
        `exit=${r.code}\n${r.stdout.slice(-400)}`,
      ),
      check("final-mixed.mp4 exists", existsSync(final), final),
      check(
        "ffprobe: h264 1920x1080",
        streams.some(
          (s) =>
            s.codec_type === "video" &&
            s.codec_name === "h264" &&
            s.width === 1920 &&
            s.height === 1080,
        ),
        JSON.stringify(
          streams.map(
            (s) => `${s.codec_name} ${s.width ?? ""}${s.height ?? ""}`,
          ),
        ),
      ),
      check(
        "ffprobe: aac audio stream",
        streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac"),
        "",
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return {
      checks,
      argv,
      ffprobe: probe && {
        duration: probe.format?.duration,
        streams: streams.map((s) => ({
          type: s.codec_type,
          codec: s.codec_name,
          w: s.width,
          h: s.height,
        })),
      },
    };
  },

  "missing-approval": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-missing",
    );
    const argv = ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS];
    const r = await runCli(repoRoot, argv, env);
    const mp4s = await readdir(project, { recursive: true }).then((f) =>
      f.filter((x) => x.endsWith(".mp4")),
    );
    const checks = [
      check(
        "make exits non-zero when storyboard unapproved",
        r.code !== 0,
        `exit=${r.code}`,
      ),
      check(
        "unapproved message present",
        /not approved yet/.test(r.stdout + r.stderr),
        "",
      ),
      check("no mp4 produced", mp4s.length === 0, mp4s.join(",")),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "corrupt-backlog": async (repoRoot, runRoot, counter, env) => {
    await materializeProject(repoRoot, runRoot, "backlog-corrupted");
    const argv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--dry-run",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const r = await runCli(repoRoot, argv, env);
    const checks = [
      check(
        "malformed backlog fails closed with exit 2",
        r.code === 2,
        `exit=${r.code}`,
      ),
      check(
        "fail-closed message present",
        /backlog.yaml 无法解析|unreadable/.test(r.stdout + r.stderr),
        "",
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "missing-asset": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const first = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
    );
    if (first.code !== 0)
      return {
        checks: [check("warm-up make exits 0", false, `exit=${first.code}`)],
      };
    await truncate(path.join(project, "assets", "audio", "scene_1.wav"), 0);
    const argv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--resume",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const r = await runCli(repoRoot, argv, env);
    const final = path.join(project, "output", "final-mixed.mp4");
    const probe = existsSync(final) ? ffprobeJson(final) : null;
    const streams = probe?.streams ?? [];
    // PR 03 contract: the journal no longer skips the tts step. The
    // truncated WAV fails the size-trust check (sidecar bytes ≠ file
    // size), so scene_1 re-synthesizes and the build completes instead
    // of mixing dead audio. (PR 01 baseline: journal skip, mix failed.)
    const checks = [
      check(
        "resume with truncated WAV exits 0 (WAV re-synthesized)",
        r.code === 0,
        `exit=${r.code}\n${(r.stdout + r.stderr).slice(-400)}`,
      ),
      check(
        "scene_1 re-synthesized (1 cached, 1 synthesized)",
        /1 cached, 1 synthesized/.test(r.stdout + r.stderr),
        "",
      ),
      check(
        "final-mixed.mp4 valid after repair",
        streams.some(
          (s) =>
            s.codec_type === "video" &&
            s.codec_name === "h264" &&
            s.width === 1920,
        ),
        JSON.stringify(
          streams.map(
            (s) => `${s.codec_name} ${s.width ?? ""}${s.height ?? ""}`,
          ),
        ),
      ),
      check(
        "external calls = 0 (fake synthesis stays offline)",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return {
      checks,
      argv,
      ffprobe: probe && { duration: probe.format?.duration },
    };
  },

  "resume-interrupt": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const runsDir = path.join(project, "runs");
    // Kill mid-render: the render-preview journal entry appears when the step starts.
    const first = await runCliUntil(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
      async () =>
        (await readdir(runsDir).catch(() => [])).some((f) =>
          f.startsWith("make-render-preview-"),
        ),
    );
    const argv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--resume",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const r = await runCli(repoRoot, argv, env);
    const final = path.join(project, "output", "final-mixed.mp4");
    const probe = existsSync(final) ? ffprobeJson(final) : null;
    const streams = probe?.streams ?? [];
    const runsList = await readdir(runsDir).catch(() => []);
    const checks = [
      check(
        "interrupted by SIGINT (exit 130)",
        first.code === 130,
        `exit=${first.code} firstRunMs=${first.durationMs}\n${(first.stdout + first.stderr).slice(-300)}`,
      ),
      check(
        "trigger fired: render-preview step started",
        runsList.some((f) => f.startsWith("make-render-preview-")),
        runsList.join(","),
      ),
      check(
        "resume exits 0",
        r.code === 0,
        `exit=${r.code}\n${r.stdout.slice(-300)}`,
      ),
      check(
        "resumed final-mixed.mp4 valid (h264 1920x1080)",
        streams.some(
          (s) =>
            s.codec_type === "video" &&
            s.codec_name === "h264" &&
            s.width === 1920 &&
            s.height === 1080,
        ),
        JSON.stringify(
          streams.map(
            (s) => `${s.codec_name} ${s.width ?? ""}${s.height ?? ""}`,
          ),
        ),
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return {
      checks,
      argv,
      ffprobe: probe && { duration: probe.format?.duration },
    };
  },

  "resume-standalone-blocked": async (repoRoot, runRoot, counter, env) => {
    await materializeProject(repoRoot, runRoot, "approvals-complete");
    // PR 02: standalone `resume` of an article project clears the same
    // production gates as `make`. The store lives at the run root (the
    // repo root make/resume resolve from --cwd).
    await writeFile(
      path.join(runRoot, "backlog.yaml"),
      ":\n  - [unclosed\n",
      "utf8",
    );
    const argv = ["resume", "sample", "--cwd", runRoot];
    const r = await runCli(repoRoot, argv, env);
    const project = path.join(runRoot, "projects", "sample");
    const journal = await readdir(path.join(project, "runs")).catch(() => []);
    const outputs = await readdir(path.join(project, "output")).catch(() => []);
    const checks = [
      check(
        "resume blocked with exit 2 on corrupt backlog",
        r.code === 2,
        `exit=${r.code}\n${(r.stdout + r.stderr).slice(-300)}`,
      ),
      check(
        "fail-closed message present",
        /backlog.yaml 无法解析/.test(r.stdout + r.stderr),
        "",
      ),
      check(
        "pipeline never started (no journal entries, no outputs)",
        !journal.some((f) => f.startsWith("make-")) &&
          !outputs.some((f) => f.endsWith(".mp4")),
        `journal=${journal.join(",")} output=${outputs.join(",")}`,
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "localized-approval": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const edition = path.join(project, "l10n", "en-US");
    await mkdir(edition, { recursive: true });
    for (const file of ["article.md", "audio-config.yaml", "state.yaml"]) {
      await copyFile(path.join(project, file), path.join(edition, file));
    }
    const entry = {
      id: "sample-novel",
      topic: "示例小说",
      kind: "novel",
      status: "drafting",
      source: "manual",
      created: "2026-12-13",
      project: "sample",
    };
    const store = { schema: "backlog/1", ideas: [entry] };
    const backlog = path.join(runRoot, "backlog.yaml");
    await writeFile(backlog, stringifyYaml(store), "utf8");
    const canonical = [
      "make",
      "sample",
      "--lang",
      "en-US",
      "--cwd",
      runRoot,
      "--dry-run",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const direct = [
      "make",
      edition,
      "--cwd",
      runRoot,
      "--dry-run",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const resume = ["resume", edition, "--cwd", runRoot];
    const checks = [];
    for (const [label, args] of [
      ["--lang", canonical],
      ["edition path", direct],
      ["edition resume", resume],
    ]) {
      const result = await runCli(repoRoot, args, env);
      checks.push(
        check(
          label + " blocked by novel approvals",
          result.code === 2 && result.stderr.includes("小说改编未过审批门"),
          "exit=" + result.code,
        ),
      );
    }
    entry.progress = Object.fromEntries(
      ["script-review", "characters", "storyboard-frames"].map((stage) => [
        stage,
        "2026-12-13T00:00:00Z",
      ]),
    );
    await writeFile(backlog, stringifyYaml(store), "utf8");
    const cleared = await runCli(repoRoot, direct, env);
    checks.push(
      check(
        "approved edition can plan",
        cleared.code === 0 &&
          cleared.stdout.includes("impact (nothing executed)"),
        "exit=" + cleared.code,
      ),
      check(
        "external calls = 0",
        counter.count() === 0,
        "calls=" + counter.count(),
      ),
    );
    return { checks, argv: direct };
  },

  "resume-standalone-warm-blocked": async (repoRoot, runRoot, counter, env) => {
    await materializeProject(repoRoot, runRoot, "approvals-complete");
    const warm = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
    );
    if (warm.code !== 0)
      return {
        checks: [check("warm-up make exits 0", false, `exit=${warm.code}`)],
      };
    // Warm cache must NOT skip the approval entry (plan PR 02 real-CLI box).
    await writeFile(
      path.join(runRoot, "backlog.yaml"),
      ":\n  - [unclosed\n",
      "utf8",
    );
    const argv = ["resume", "sample", "--cwd", runRoot];
    const r = await runCli(repoRoot, argv, env);
    const checks = [
      check(
        "warm-cache resume still gated (exit 2)",
        r.code === 2,
        `exit=${r.code}`,
      ),
      check(
        "fail-closed message present",
        /backlog.yaml 无法解析/.test(r.stdout + r.stderr),
        "",
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "resume-standalone-ok": async (repoRoot, runRoot, counter, env) => {
    await materializeProject(repoRoot, runRoot, "approvals-complete");
    const warm = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
    );
    if (warm.code !== 0)
      return {
        checks: [check("warm-up make exits 0", false, `exit=${warm.code}`)],
      };
    const argv = ["resume", "sample", "--cwd", runRoot];
    const r = await runCli(repoRoot, argv, env);
    const final = path.join(
      runRoot,
      "projects",
      "sample",
      "output",
      "final-mixed.mp4",
    );
    const checks = [
      // Observed baseline (PR 02): a clean store lets standalone resume
      // enter the idempotent pipeline; the warm project completes offline.
      check(
        "resume with clean store enters the pipeline (exit 0)",
        r.code === 0,
        `exit=${r.code}\n${(r.stdout + r.stderr).slice(-300)}`,
      ),
      check("final still present", existsSync(final), final),
      check(
        "external calls = 0 (idempotent, nothing re-spent)",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "vertical-reuse": async (repoRoot, runRoot, counter, env) => {
    // PR 04 real-CLI box: the vertical variant reuses narration identically
    // (the TTS path is format-independent). English/ fed-video fixtures
    // need `video translate` (a live model) and land with PR 07/08.
    await materializeProject(repoRoot, runRoot, "approvals-complete", {
      id: "sample-v",
      format: "vertical",
    });
    const argv = [
      "make",
      "sample-v",
      "--cwd",
      runRoot,
      "--resume",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const warm = await runCli(
      repoRoot,
      ["make", "sample-v", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
    );
    if (warm.code !== 0)
      return {
        checks: [
          check(
            "warm-up vertical make exits 0",
            false,
            `exit=${warm.code}\n${(warm.stdout + warm.stderr).slice(-300)}`,
          ),
        ],
      };
    const r = await runCli(repoRoot, argv, env);
    const checks = [
      check(
        "vertical make completes (1080x1920)",
        warm.code === 0,
        `exit=${warm.code}`,
      ),
      check(
        "resume reuses all narration (2 cached, 0 synthesized)",
        /tts: 2 cached, 0 synthesized/.test(r.stdout + r.stderr),
        `exit=${r.code}`,
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },

  "dry-run-prediction": async (repoRoot, runRoot, counter, env) => {
    // PR 04: the impact table and the execution consume the same judgment,
    // so the dry-run prediction must match what the build then does.
    const ttsPrediction = (output) => {
      const all = /tts: all (\d+) cached/.exec(output);
      if (all) return { spend: 0, cached: Number(all[1]) };
      const m =
        /tts: (\d+) synthesize, (\d+) re-synth, (\d+) cached(?:, (\d+) undetermined)?/.exec(
          output,
        );
      if (!m) return null;
      return {
        spend: Number(m[1]) + Number(m[2]) + Number(m[4] ?? 0),
        cached: Number(m[3]),
      };
    };
    const ttsSpend = (output) => {
      const m = /tts: (\d+) cached, (\d+) synthesized/.exec(output);
      return m ? { cached: Number(m[1]), synthesized: Number(m[2]) } : null;
    };
    await materializeProject(repoRoot, runRoot, "approvals-complete");
    const predictArgv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--dry-run",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const predicted = ttsPrediction(
      await runCli(repoRoot, predictArgv, env).then((r) => r.stdout + r.stderr),
    );
    if (!predicted)
      return {
        checks: [
          check("dry-run prints a tts prediction", false, "no tts line"),
        ],
      };

    const made = ttsSpend(
      await runCli(repoRoot, makeArgv(repoRoot, runRoot), env).then(
        (r) => r.stdout + r.stderr,
      ),
    );
    if (!made)
      return {
        checks: [check("make prints tts spend counts", false, "no tts line")],
      };

    // Warm state: the table must predict the resume's spend too.
    const warmPredicted = ttsPrediction(
      await runCli(repoRoot, predictArgv, env).then((r) => r.stdout + r.stderr),
    );
    const resumed = ttsSpend(
      await runCli(repoRoot, resumeArgv(repoRoot, runRoot), env).then(
        (r) => r.stdout + r.stderr,
      ),
    );
    const checks = [
      check(
        "cold prediction matches build (spend == synthesized)",
        predicted.spend === made.synthesized &&
          predicted.cached === 0 &&
          made.cached === 0,
        `predicted spend=${predicted.spend} cached=${predicted.cached}; built cached=${made.cached} synthesized=${made.synthesized}`,
      ),
      check(
        "warm prediction matches resume",
        warmPredicted &&
          resumed &&
          warmPredicted.cached === resumed.cached &&
          warmPredicted.spend === resumed.synthesized,
        `predicted=${JSON.stringify(warmPredicted)}; resumed=${JSON.stringify(resumed)}`,
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv: predictArgv };
  },

  "image-prediction": async (repoRoot, runRoot, counter, env) => {
    // PR 05 real-CLI box: the image table predicts what the mock run does.
    // Mock is offline (tiny rasters), so the full cold → warm cycle runs
    // under interception.
    await materializeProject(repoRoot, runRoot, "approvals-complete");
    const predictFlags = [
      "--fake",
      "--image-provider",
      "mock",
      "--image-sources",
      "off",
      "--voice-cast",
      "off",
    ];
    const imagesLine = (output) => {
      const all = /images: all (\d+) cached/.exec(output);
      if (all) return { spend: 0, cached: Number(all[1]) };
      const m =
        /images: (\d+) generate, (\d+) regenerate \(stale\), (\d+) adopt \(legacy\), (\d+) cached/.exec(
          output,
        );
      if (!m) return null;
      return {
        generate: Number(m[1]),
        regenerate: Number(m[2]),
        adopt: Number(m[3]),
        cached: Number(m[4]),
      };
    };
    const predictArgv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--dry-run",
      ...predictFlags,
    ];
    const coldPredicted = imagesLine(
      await runCli(repoRoot, predictArgv, env).then((r) => r.stdout + r.stderr),
    );
    if (!coldPredicted)
      return {
        checks: [
          check("dry-run prints an images prediction", false, "no images line"),
        ],
      };
    const made = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...predictFlags],
      env,
    );
    const warmPredicted = imagesLine(
      await runCli(repoRoot, predictArgv, env).then((r) => r.stdout + r.stderr),
    );
    const resumed = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, "--resume", ...predictFlags],
      env,
    );
    const checks = [
      check(
        "cold table predicts adopt for both shipped legacy jpgs (no spend)",
        coldPredicted.generate === 0 &&
          coldPredicted.regenerate === 0 &&
          coldPredicted.adopt === 2,
        JSON.stringify(coldPredicted),
      ),
      check("cold mock build exits 0", made.code === 0, `exit=${made.code}`),
      check(
        "warm table predicts all cached, resume regenerates nothing",
        warmPredicted &&
          warmPredicted.spend === 0 &&
          warmPredicted.cached === 2 &&
          resumed.code === 0 &&
          !/stale image|regenerating/.test(resumed.stdout + resumed.stderr),
        `predicted=${JSON.stringify(warmPredicted)}; resume exit=${resumed.code}`,
      ),
      check(
        "external calls = 0 (mock stays offline)",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv: predictArgv };
  },

  "render-prediction": async (repoRoot, runRoot, counter, env) => {
    // PR 06: the render and mix predictions come from the same specs the
    // steps consume. A storyboard CONTENT edit must flip both predictions,
    // and the resume must actually re-render and re-mix.
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const predictFlags = [
      "--fake",
      "--image-provider",
      "none",
      "--image-sources",
      "off",
      "--voice-cast",
      "off",
    ];
    const predictArgv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--dry-run",
      ...predictFlags,
    ];
    const made = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...predictFlags],
      env,
    );
    const mixKeyFromMake =
      /\[mixkey\] ([a-f0-9]+)/.exec(made.stderr)?.[1] ?? "none";
    const afterMake = await runCli(repoRoot, predictArgv, env);
    const afterMakeOut = afterMake.stdout + afterMake.stderr;
    const allCached = /render: all (\d+) scenes cached/.exec(afterMakeOut);
    const mixCached = /mix: cached/.exec(afterMakeOut);
    // Back-to-back second dry-run: no state change between the two reads.
    const afterMake2 = await runCli(repoRoot, predictArgv, env);
    const afterMake2Out = afterMake2.stdout + afterMake2.stderr;
    const mixCached2 = /mix: (cached|will re-mix)/.exec(afterMake2Out);
    const impactMixLine =
      /\[impactmix\] [^\n]*/.exec(afterMakeOut)?.[0] ?? "none";
    // Capture the mix cache state AT THIS MOMENT — the sidecar and the
    // anchor stamp the table just judged.
    const mixSidecarPath = path.join(
      runRoot,
      "projects",
      "sample",
      "output",
      "final-mixed.mp4.cache.json",
    );
    const mixAnchorStat = statSync(
      path.join(runRoot, "projects", "sample", "output", "final-mixed.mp4"),
    );
    const mixProjectDir = path.join(runRoot, "projects", "sample");
    // spawnSync has no callback form — use the return value (a callback
    // argument is silently ignored and the await would hang forever).
    const liveProbeRun = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import("@video/make").then(async (m) => {
          const spec = m.mixTailCacheSpec(${JSON.stringify(mixProjectDir)});
          const key = await m.tailCacheKey(await spec.inputs());
          const hit = await m.tailCacheHit(spec.anchor, spec.requires, key);
          console.log("LIVEKEY " + key);
          console.log("HIT " + hit);
        })`,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 60_000 },
    );
    const liveProbe = liveProbeRun.stdout + liveProbeRun.stderr;
    const mixSidecarRaw = existsSync(mixSidecarPath)
      ? readFileSync(mixSidecarPath, "utf8")
      : "ABSENT";
    // Per-contribution snapshot at this instant: content hashes + stamps.
    const contributionLines = [
      ["content audio-config", path.join(mixProjectDir, "audio-config.yaml")],
      [
        "content storyboard",
        path.join(mixProjectDir, "storyboard", "storyboard.yaml"),
      ],
      ["content preview", path.join(mixProjectDir, "output", "preview.mp4")],
      [
        "stamp scene_1.wav",
        path.join(mixProjectDir, "assets", "audio", "scene_1.wav"),
      ],
      [
        "stamp scene_2.wav",
        path.join(mixProjectDir, "assets", "audio", "scene_2.wav"),
      ],
      [
        "stamp bgm-placeholder",
        path.join(
          mixProjectDir,
          "assets",
          "audio-assets",
          "bgm",
          "_unresolved-calm.silent.wav",
        ),
      ],
    ].map(([label, f]) => {
      try {
        const st = statSync(f);
        const h = createHash("sha256")
          .update(readFileSync(f))
          .digest("hex")
          .slice(0, 12);
        return `${label} ${h} ${st.size}:${st.mtimeMs}`;
      } catch {
        return `${label} ABSENT`;
      }
    });

    // Perturb a content term both judgments read: the storyboard.
    const sbPath = path.join(project, "storyboard", "storyboard.yaml");
    const sb = await readFile(sbPath, "utf8");
    await writeFile(
      sbPath,
      `${sb}\n# perturbed for render-prediction\n`,
      "utf8",
    );
    const perturbedPredicted = await runCli(repoRoot, predictArgv, env);
    const perturbedOut = perturbedPredicted.stdout + perturbedPredicted.stderr;
    const perturbedRender = /render: (\d+) scene\(s\) will render/.exec(
      perturbedOut,
    );
    const perturbedMix = /mix: will re-mix/.exec(perturbedOut);
    const perturbedAllCached = /render: all (\d+) scenes cached/.exec(
      perturbedOut,
    );
    const resumed = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, "--resume", ...predictFlags],
      env,
    );
    const repaired = await runCli(repoRoot, predictArgv, env);
    const repairedOut = repaired.stdout + repaired.stderr;
    const repairedCached = /render: all (\d+) scenes cached/.exec(repairedOut);
    const repairedMix = /mix: cached/.exec(repairedOut);

    const checks = [
      check(
        "cold build exits 0",
        made.code === 0,
        `exit=${made.code}\n${(made.stdout + made.stderr).slice(-300)}`,
      ),
      check(
        "warm table: all scenes cached and mix cached",
        allCached && mixCached,
        `render=${allCached ? allCached[0] : "none"} mix=${mixCached ? "cached" : "none"} run2=${mixCached2 ? mixCached2[1] : "none"} makeKey=${mixKeyFromMake} impactLine=${impactMixLine}\n--- impact block ---\n${afterMakeOut.slice(afterMakeOut.indexOf("impact"), afterMakeOut.indexOf("impact") + 500)}\n--- sidecar ---\n${mixSidecarRaw}\n--- anchor stamp ---\n${mixAnchorStat.size}:${mixAnchorStat.mtimeMs}\n--- live probe ---\n${liveProbe}\n--- contributions ---\n${contributionLines.join("\n")}`,
      ),
      check(
        "storyboard content edit flips the mix prediction (scene fragments unaffected by a trailing comment)",
        perturbedAllCached && perturbedMix,
        `render=${perturbedAllCached ? perturbedAllCached[0] : perturbedRender ? `${perturbedRender[1]} will render` : "none"} mix=${perturbedMix ? "will re-mix" : "cached"}`,
      ),
      check(
        "resume re-renders and re-mixes, table returns to all cached",
        resumed.code === 0 && repairedCached && repairedMix,
        `resume exit=${resumed.code}; render=${repairedCached ? repairedCached[0] : "none"} mix=${repairedMix ? "cached" : "none"}`,
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv: predictArgv };
  },

  "voice-cast-order": async (repoRoot, runRoot, counter, env) => {
    // PR 07: the voice-cast stage runs BEFORE the storyboard sync and
    // BEFORE synthesis — exactly one tts step, and the resume never
    // re-synthesizes rewritten text.
    await materializeProject(repoRoot, runRoot, "approvals-complete");
    const made = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
    );
    const madeOut = made.stdout + made.stderr;
    const vcIdx = madeOut.indexOf("voice-cast");
    const ttsFirst = madeOut.indexOf("▷ tts");
    const ttsCount = (madeOut.match(/▷ tts/g) ?? []).length;
    const resume = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, "--resume", ...OFFLINE_PLAN_FLAGS],
      env,
    );
    const resumeOut = resume.stdout + resume.stderr;
    const resumeTts = /tts: (\d+) cached, (\d+) synthesized/.exec(resumeOut);
    const checks = [
      check(
        "voice-cast step runs before tts",
        made.code === 0 && vcIdx !== -1 && ttsFirst !== -1 && vcIdx < ttsFirst,
        `exit=${made.code} voice-cast@${vcIdx} first-tts@${ttsFirst}`,
      ),
      check(
        "exactly one tts step (no rewrite re-synthesis loop)",
        ttsCount === 1,
        `tts step count=${ttsCount}`,
      ),
      check(
        "resume reuses all narration (2 cached, 0 synthesized)",
        resume.code === 0 &&
          resumeTts &&
          Number(resumeTts[1]) === 2 &&
          Number(resumeTts[2]) === 0,
        `exit=${resume.code} ${resumeTts ? resumeTts[0] : "none"}`,
      ),
      check(
        "external calls = 0",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv: makeArgv(repoRoot, runRoot) };
  },

  "voice-cast-approval": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const articlePath = path.join(project, "article.md");
    const other = "头顶那张说：“老杰克要大闹一场。”";
    const indirect = "老杰克把它揭下来，递给她，说这是一张脏钞。";
    const quote = "老杰克把它揭下来，递给她：“这是一张脏钞。”";
    const original = (await readFile(articlePath, "utf8"))
      .replace(
        "narration: 第一场的旁白内容。",
        "narration: " + JSON.stringify(other),
      )
      .replace(
        "narration: 第二场的旁白稍微长一点。",
        "narration: " + JSON.stringify(indirect),
      );
    await writeFile(articlePath, original, "utf8");
    await chmod(articlePath, 0o600);
    let adviserCalls = 0;
    const adviser = createServer(async (req, res) => {
      adviserCalls++;
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const { messages } = JSON.parse(body);
        const content = messages.at(-1).content.includes("Reported speech by")
          ? quote
          : JSON.stringify({
              roles: [
                { id: "twenty", name: "二十元券", gender: "male" },
                { id: "jack", name: "老杰克", gender: "male" },
              ],
              quotes: [{ scene: "scene_1", index: 0, role: "twenty" }],
              reported: [
                { scene: "scene_2", role: "jack", quote: "这是一张脏钞。" },
              ],
            });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      } catch {
        res.writeHead(400).end();
      }
    });
    await new Promise((resolve, reject) => {
      adviser.once("error", reject);
      adviser.listen(0, "127.0.0.1", resolve);
    });
    try {
      const argv = ["voice-cast", "sample", "--cwd", runRoot];
      const proposed = await runCli(repoRoot, argv, {
        ...env,
        MINIMAX_API_KEY: "local-fixture",
        MINIMAX_API_HOST: "http://127.0.0.1:" + adviser.address().port,
      });
      const unchanged = (await readFile(articlePath, "utf8")) === original;
      const proposalCalls = adviserCalls;
      const newer = original + "\n人工补记。\n";
      await writeFile(articlePath, newer, "utf8");
      const stale = await runCli(repoRoot, [...argv, "--apply"], env);
      const stalePreserved = (await readFile(articlePath, "utf8")) === newer;
      await writeFile(articlePath, original, "utf8");
      const applied = await runCli(repoRoot, [...argv, "--apply"], env);
      const approved = await readFile(articlePath, "utf8");
      const built = await runCli(
        repoRoot,
        ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
        env,
      );
      const saved = await readFile(articlePath, "utf8");
      const backup = await readFile(articlePath + ".bak", "utf8").catch(
        () => "",
      );
      const privateArticle = (statSync(articlePath).mode & 0o777) === 0o600;
      const privateBackup =
        backup !== "" &&
        (statSync(articlePath + ".bak").mode & 0o777) === 0o600;
      return {
        argv,
        checks: [
          check(
            "proposal shows old and new narration without editing article",
            proposed.code === 0 &&
              unchanged &&
              proposed.stdout.includes(indirect) &&
              proposed.stdout.includes(quote),
            proposed.stdout + proposed.stderr,
          ),
          check(
            "stale proposal fails without editing newer article",
            stale.code === 1 &&
              stalePreserved &&
              stale.stderr.includes("article.md changed"),
            "exit=" + stale.code,
          ),
          check(
            "explicit approval edits only the reviewed narration",
            applied.code === 0 &&
              approved.includes(quote) &&
              approved.includes(other) &&
              !approved.includes(indirect) &&
              backup === original,
            "exit=" + applied.code,
          ),
          check(
            "build preserves approved article",
            built.code === 0 && saved === approved,
            "exit=" + built.code,
          ),
          check(
            "approval preserves article and backup permissions",
            privateArticle && privateBackup,
            "",
          ),
          check(
            "only preparation used the local adviser",
            proposalCalls === 2 && adviserCalls === 2 && counter.count() === 0,
            "local adviser=" +
              adviserCalls +
              ", intercepted=" +
              counter.count(),
          ),
        ],
      };
    } finally {
      await new Promise((resolve) => adviser.close(resolve));
    }
  },

  "overrides-survive": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const storyboardDir = path.join(project, "storyboard");
    const storyboardPath = path.join(storyboardDir, "storyboard.yaml");
    const argv = ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS];
    const warm = await runCli(repoRoot, argv, env);
    if (warm.code !== 0) {
      return {
        checks: [check("warm-up make exits 0", false, warm.stderr)],
        argv,
      };
    }

    const finalPath = path.join(project, "output", "final-mixed.mp4");
    const warmVideoDuration = Number(ffprobeJson(finalPath)?.format?.duration);
    const storyboard = parseYaml(await readFile(storyboardPath, "utf8"));
    const scene = storyboard.scenes[0];
    const addedSeconds = 4;
    const requestedDuration = scene.duration + addedSeconds;
    scene.duration = requestedDuration;
    const animation = {
      id: "operator-fade",
      target: "background",
      type: "fade",
      start: 0,
      duration: 1,
    };
    scene.animations = [animation];
    await writeFile(storyboardPath, stringifyYaml(storyboard), "utf8");
    const articlePath = path.join(project, "article.md");
    const article = await readFile(articlePath, "utf8");
    await writeFile(
      articlePath,
      article.replace("第一场的旁白内容。", "第一场的旁白改写。"),
      "utf8",
    );

    const resumed = await runCli(repoRoot, [...argv, "--resume"], env);
    const overrides = parseYaml(
      await readFile(path.join(storyboardDir, "overrides.yaml"), "utf8").catch(
        () => "",
      ),
    );
    const actual = parseYaml(await readFile(storyboardPath, "utf8")).scenes[0];
    // The overrides document is keyed by the ARTICLE's scene id (PR 08) —
    // the id that travels with the scene's content. The document's own
    // map says which article scene the storyboard scene is.
    const requested = overrideForScene(overrides, scene.id);
    const media = ffprobeJson(finalPath);
    const captions = await readFile(
      path.join(project, "captions", "zh-CN.srt"),
      "utf8",
    ).catch(() => "");
    const secondCaption = captions
      .split("\n\n")
      .find((cue) => /\n(?:二\n?$|第二场)/.test(cue));
    const captionTime = secondCaption?.match(
      /(\d\d):(\d\d):(\d\d),(\d{3}) -->/,
    );
    const seconds = captionTime
      ? Number(captionTime[1]) * 3600 +
        Number(captionTime[2]) * 60 +
        Number(captionTime[3]) +
        Number(captionTime[4]) / 1000
      : NaN;
    const finalDuration = Number(media?.format?.duration);
    return {
      argv: [...argv, "--resume"],
      ffprobe: media,
      checks: [
        check(
          "resume with hand-edited storyboard exits 0",
          resumed.code === 0,
          resumed.stderr,
        ),
        check(
          "requested duration survives as an override and in the timeline",
          requested?.duration === requestedDuration &&
            actual.duration === requestedDuration,
          JSON.stringify({
            requestedDuration,
            override: requested?.duration,
            timeline: actual.duration,
          }),
        ),
        check(
          "authored animation survives the build",
          requested?.animations?.some(({ id }) => id === animation.id) &&
            actual.animations?.some(({ id }) => id === animation.id),
          JSON.stringify(actual.animations),
        ),
        check(
          "backup written",
          existsSync(path.join(storyboardDir, "storyboard.yaml.bak")),
          "",
        ),
        check(
          "second scene captions begin at the updated boundary",
          Math.abs(seconds - requestedDuration) <= 0.05,
          JSON.stringify({ seconds, requestedDuration }),
        ),
        check(
          "final MP4 length increases with the hold",
          Math.abs(finalDuration - warmVideoDuration - addedSeconds) <= 0.25,
          JSON.stringify({ warmVideoDuration, finalDuration }),
        ),
        check(
          "external calls = 0",
          counter.count() === 0,
          "calls=" + counter.count(),
        ),
      ],
    };
  },

  "resume-noop": async (repoRoot, runRoot, counter, env) => {
    const project = await materializeProject(
      repoRoot,
      runRoot,
      "approvals-complete",
    );
    const warm = await runCli(
      repoRoot,
      ["make", "sample", "--cwd", runRoot, ...OFFLINE_PLAN_FLAGS],
      env,
    );
    if (warm.code !== 0)
      return {
        checks: [check("warm-up make exits 0", false, `exit=${warm.code}`)],
      };
    counter.reset();
    const argv = [
      "make",
      "sample",
      "--cwd",
      runRoot,
      "--resume",
      ...OFFLINE_PLAN_FLAGS,
    ];
    const r = await runCli(repoRoot, argv, env);
    const final = path.join(project, "output", "final-mixed.mp4");
    const checks = [
      check("no-op resume exits 0", r.code === 0, `exit=${r.code}`),
      check("final still present", existsSync(final), final),
      check(
        "paid generation calls = 0 (plan first acceptance)",
        counter.count() === EXTERNAL_CALL_CAP,
        `calls=${counter.count()}`,
      ),
    ];
    return { checks, argv };
  },
};

async function runOneScenario(repoRoot, name) {
  const counter = await startCallCounter();
  const runRoot = await mkdtemp(path.join(tmpdir(), "vf-migration-"));
  const env = sanitizeEnv(counter.url);
  let evidence;
  try {
    const fn = SCENARIOS[name];
    if (!fn) throw new Error(`unknown scenario: ${name}`);
    const t0 = performance.now();
    const { checks, argv, ffprobe } = await fn(repoRoot, runRoot, counter, env);
    evidence = {
      name,
      ts: new Date().toISOString(),
      gitSha: gitSha(repoRoot),
      argv,
      durationMs: Math.round(performance.now() - t0),
      externalCalls: counter.count(),
      externalCallCap: EXTERNAL_CALL_CAP,
      checks,
      ffprobe: ffprobe ?? null,
      pass: checks.every((c) => c.pass),
    };
  } catch (e) {
    evidence = {
      name,
      ts: new Date().toISOString(),
      gitSha: gitSha(repoRoot),
      pass: false,
      error: String(e),
    };
  } finally {
    await counter.close();
  }
  const evDir = path.join(runRoot, "evidence");
  await mkdir(evDir, { recursive: true });
  await writeFile(
    path.join(evDir, `${name}.json`),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  if (!process.argv.includes("--keep"))
    await rm(runRoot, { recursive: true, force: true }).catch(() => {});
  return { evidence, runRoot };
}

/** Perf probe: median of N direct dry-run invocations (no counter hop). */
export async function perf(repoRoot, { runs = 5, compare } = {}) {
  const env = sanitizeEnv(null);
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "vf-perf-"));
  const times = [];
  try {
    await materializeProject(repoRoot, fixtureRoot, "approvals-missing");
    const argv = [
      "make",
      "sample",
      "--cwd",
      fixtureRoot,
      "--dry-run",
      ...OFFLINE_PLAN_FLAGS,
    ];
    for (let i = 0; i < runs; i++) {
      const r = await runCli(repoRoot, argv, env);
      if (r.code !== 0) throw new Error(`perf dry-run failed: exit=${r.code}`);
      times.push(r.durationMs);
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const result = {
    ts: new Date().toISOString(),
    gitSha: gitSha(repoRoot),
    runs,
    times,
    medianMs: median,
  };
  if (compare) {
    const base = JSON.parse(readFileSync(compare, "utf8"));
    const budget = Math.max(100, base.medianMs * 0.15);
    result.compare = {
      baselineMs: base.medianMs,
      baselineSha: base.gitSha ?? "unknown",
      budgetMs: Math.round(budget),
      deltaMs: median - base.medianMs,
      withinBudget: median - base.medianMs <= budget,
    };
  }
  return result;
}

function parseArgs(argv) {
  const opts = {
    _: [],
    repo: process.cwd(),
    keep: false,
    runs: 5,
    compare: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") opts.repo = argv[++i];
    else if (a === "--keep") opts.keep = true;
    else if (a === "--runs") opts.runs = Number(argv[++i]);
    else if (a === "--compare") opts.compare = argv[++i];
    else opts._.push(a);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(opts.repo);
  const [cmd] = opts._;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(
      `usage: node scripts/migration/verify.mjs <all|${Object.keys(SCENARIOS).join("|")}|perf> [--repo <path>] [--keep] [--runs N] [--compare perf.json]`,
    );
    process.exit(cmd ? 0 : 1);
  }

  if (cmd === "perf") {
    const result = await perf(repoRoot, {
      runs: opts.runs,
      compare: opts.compare,
    });
    const out = path.resolve("migration-perf.json");
    await writeFile(out, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
    console.log(`saved: ${out}`);
    process.exit(result.compare && !result.compare.withinBudget ? 1 : 0);
  }

  const names = cmd === "all" ? Object.keys(SCENARIOS) : opts._;
  const results = [];
  for (const name of names) {
    process.stdout.write(`scenario ${name} ... `);
    const { evidence, runRoot } = await runOneScenario(repoRoot, name);
    console.log(evidence.pass ? "PASS" : "FAIL");
    for (const c of evidence.checks ?? []) {
      if (!c.pass)
        console.log(`  ✗ ${c.what}\n    ${String(c.detail).slice(0, 400)}`);
    }
    if (process.argv.includes("--keep"))
      console.log(`  run root kept: ${runRoot}`);
    results.push(evidence);
  }
  const summary = {
    ts: new Date().toISOString(),
    gitSha: gitSha(repoRoot),
    pass: results.every((r) => r.pass),
    scenarios: results.map((r) => ({
      name: r.name,
      pass: r.pass,
      externalCalls: r.externalCalls,
      durationMs: r.durationMs,
    })),
  };
  console.log(
    `\nsummary: ${summary.pass ? "ALL PASS" : "FAILURES PRESENT"} (${results.filter((r) => r.pass).length}/${results.length})`,
  );
  await writeFile(
    "migration-summary.json",
    JSON.stringify({ ...summary, detail: results }, null, 2) + "\n",
  );
  process.exit(summary.pass ? 0 : 1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

// Registered via SCENARIOS below — see the assignment at the end.
