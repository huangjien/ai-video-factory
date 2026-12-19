/**
 * Vitest globalSetup (2026-10-16): scrub live agent-harness markers from
 * process.env so the whole suite is hermetic regardless of where
 * `pnpm test` runs.
 *
 * Why: `video draft`'s agent-ask gate (v0.7, video-ask/1) detects the
 * enclosing harness from env markers. When vitest runs INSIDE a harness
 * (e.g. opencode exports OPENCODE_PID to every child), draft tests
 * started exiting 2 — "questions pending" — instead of proceeding. Tests
 * that want an agent env stub markers explicitly (agent-ask.test.ts);
 * the suite default must be "no harness".
 *
 * Deletes every detector marker plus VIDEO_ASK/VIDEO_ASK_ENV overrides.
 * Runs once per vitest invocation, before any test file.
 */

const HARNESS_MARKERS = [
  "ZCODE_APP_VERSION",
  "CLAUDECODE",
  "OPENCODE_PID",
  "OMO_CODING_AGENT_DIR",
  "OMP_CODING_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "VIDEO_ASK",
  "VIDEO_ASK_ENV",
] as const;

export default function setup(): void {
  for (const name of HARNESS_MARKERS) {
    delete process.env[name];
  }
  // Provider tests supply their own fixture keys. Never route tests through
  // a real account inherited from the developer shell.
  for (const key of [
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GLM_API_KEY",
    "MINIMAX_API_KEY",
    "MINIMAX_VIDEO_API_KEY",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
  ]) {
    delete process.env[key];
  }
  // The decision layer (v0.11) defaults to `on` in production, which
  // makes `video draft` consult the decision provider. Tests must stay
  // hermetic — no networked calls — so the suite pins the mode off.
  // A test that exercises the decision layer sets DECISION_MODE itself.
  process.env["DECISION_MODE"] = "off";
  // 2026-12-19: the credits display points (`video draft`'s provider line,
  // the quota-failure hint) probe the provider balance APIs. Off by
  // default so no test touches the network for a credits line; the credits
  // unit tests call the collector directly with an injected fetch.
  process.env["VIDEO_CREDITS"] = "off";
}
