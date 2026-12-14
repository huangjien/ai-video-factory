// Vitest setup (runs once per test FILE — see pool: "forks").
//
// The rate-limit cooldown registry (packages/llm/src/cooldown.ts)
// persists to a JSON state file so real `video make` runs remember a
// 429 across processes. In tests that is cross-contamination: one
// file's mocked 402 would silently reroute another file's provider
// chain (observed 2026-12-13: scene-cast's quota test cooled down
// "glm", so visual-cache's expansion went straight to minimax).
// Each test file gets its own state file; tests that exercise the
// persistence itself (cooldown.test.ts) set their own env anyway.
import { env } from "node:process";

env["LLM_COOLDOWN_FILE"] =
  `/tmp/llm-cooldown-test-${process.pid}-${Date.now()}.json`;
