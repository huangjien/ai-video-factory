/**
 * The draft generator pool.
 *
 * The article (and the storyboard derived from it) used to come from
 * one fixed provider. The pool is configured under draft.generator_pool
 * in config/llm.yaml. MiniMax stays available as the independent judge.
 *
 * The pool is about DIVERSITY, not about capability: a different
 * generator per film means a different failure mode per film, and the
 * cross-model judge scores what it did not write.
 */

import {
  GENERATOR_POOL,
  loadDraftGeneratorPool,
  type GeneratorName,
} from "./config.js";
import { chatKeyEnv } from "./registry.js";
export { GENERATOR_POOL, type GeneratorName } from "./config.js";

/** Does this chat provider hold a key right now? Key facts live in the
 *  registry (builtins) and llm.yaml openai_compat (declared) — looked up
 *  dynamically, never cached at module load. */
export function chatProviderHasKey(
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const keyVar = chatKeyEnv(name);
  if (keyVar === undefined) return false;
  const key = env[keyVar];
  return key !== undefined && key.trim() !== "";
}

/** The pool members that hold an API key right now. The pool defaults
 *  to the configured one (config/llm.yaml → draft.generator_pool) and
 *  can be passed in, so a caller (or a test) does not have to depend on
 *  the repo's config to ask this question. */
export function availableGenerators(
  env: Record<string, string | undefined> = process.env,
  pool: readonly string[] = loadDraftGeneratorPool(),
): string[] {
  return pool.filter((name) => chatProviderHasKey(name, env));
}

/** Pick one generator uniformly at random. Null when the pool is empty.
 *  `rng` is injectable so the choice is testable. */
export function pickGenerator(
  pool: readonly string[],
  rng: () => number = Math.random,
): string | null {
  if (pool.length === 0) return null;
  const index = Math.min(pool.length - 1, Math.floor(rng() * pool.length));
  return pool[index] ?? null;
}
