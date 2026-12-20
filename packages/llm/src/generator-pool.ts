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

import { loadDraftGeneratorPool, type GeneratorName } from "./config.js";
export { GENERATOR_POOL, type GeneratorName } from "./config.js";

/** The env var that says a generator is usable. */
const KEY_BY_NAME: Record<GeneratorName, string> = {
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  glm: "GLM_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
};

/** The env var for any chat provider — the cost-ordered chains name
 *  MiniMax too, which is not a pool member (it is the judge). */
const KEY_BY_CHAT: Record<string, string> = {
  ...KEY_BY_NAME,
  minimax: "MINIMAX_API_KEY",
};

/** Does this chat provider hold a key right now? */
export function chatProviderHasKey(
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const keyVar = KEY_BY_CHAT[name];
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
  pool: readonly GeneratorName[] = loadDraftGeneratorPool(),
): GeneratorName[] {
  return pool.filter((name) => {
    const key = env[KEY_BY_NAME[name]];
    return key !== undefined && key.trim() !== "";
  });
}

/** Pick one generator uniformly at random. Null when the pool is empty.
 *  `rng` is injectable so the choice is testable. */
export function pickGenerator(
  pool: GeneratorName[],
  rng: () => number = Math.random,
): GeneratorName | null {
  if (pool.length === 0) return null;
  const index = Math.min(pool.length - 1, Math.floor(rng() * pool.length));
  return pool[index] ?? null;
}
