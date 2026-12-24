import { declaredCompat, type ChatProvider } from "./config.js";
import type { Provider } from "./provider.js";
import { GLMProvider } from "./glm.js";
import { MiniMaxProvider } from "./minimax.js";
import { OpenAIProvider } from "./openai.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAICompatProvider } from "./openai-compat.js";

/**
 * The single name → client dispatch for chat providers — but only for
 * providers that need CODE. Every dispatch site (roles, chains, judge
 * panel seats) resolves through `chatProviderFor`; a provider declared
 * under llm.yaml `openai_compat` needs no entry here at all, so adding
 * one is a config edit, never a source edit (ADR: registry +
 * openai_compat; the pre-registry layout duplicated if-chains across
 * ~11 files and a missed one failed only at runtime).
 *
 * `satisfies` pins the builtin table to the `ChatProvider` union
 * (providers with dedicated classes). `ChatProvider` names exactly
 * those — declared compat providers flow through as plain strings.
 *
 * Specialized classes stay where they carry real behavior (MiniMax's
 * protocol, GLM's thinking-retry, Gemini's own API shape).
 */
export interface ChatRegistryEntry {
  /** The env var this provider authenticates with. The generator pool's
   *  key lookup derives from this — one source for the name → key fact. */
  readonly keyEnv: string;
  /** Fresh client per call. Providers are stateless; the factory keeps
   *  call sites uniform and lets an entry close over options. */
  readonly create: () => Provider;
}

export const CHAT_REGISTRY = {
  minimax: { keyEnv: "MINIMAX_API_KEY", create: () => new MiniMaxProvider() },
  glm: { keyEnv: "GLM_API_KEY", create: () => new GLMProvider() },
  openai: { keyEnv: "OPENAI_API_KEY", create: () => new OpenAIProvider() },
  gemini: { keyEnv: "GEMINI_API_KEY", create: () => new GeminiProvider() },
} satisfies Record<ChatProvider, ChatRegistryEntry>;

/** Resolve a provider name (a role primary/fallback, a chain member, a
 *  panel seat) to a client: builtin registry first, then an
 *  `openai_compat` declaration, else throw with the known set. */
export function chatProviderFor(name: string): Provider {
  const builtin = CHAT_REGISTRY[name as ChatProvider];
  if (builtin !== undefined) return builtin.create();
  const compat = declaredCompat(name);
  if (compat !== undefined) return new OpenAICompatProvider(compat);
  throw new Error(
    `Unsupported chat provider: ${name} — known builtins: ${Object.keys(CHAT_REGISTRY).join(", ")}, plus any llm.yaml openai_compat entry`,
  );
}

/** The env var a provider authenticates with, or undefined when the
 *  name is not resolvable. */
export function chatKeyEnv(name: string): string | undefined {
  return (
    CHAT_REGISTRY[name as ChatProvider]?.keyEnv ?? declaredCompat(name)?.keyEnv
  );
}
