import { describe, expect, it } from "vitest";
import { BUILTIN_CHAT_PROVIDERS, declaredCompat } from "./config.js";
import { CHAT_REGISTRY, chatKeyEnv, chatProviderFor } from "./registry.js";
import { GLMProvider } from "./glm.js";
import { OpenAICompatProvider } from "./openai-compat.js";

describe("CHAT_REGISTRY — builtins + llm.yaml openai_compat dispatch", () => {
  it("the builtin registry covers the builtin union exactly", () => {
    expect(Object.keys(CHAT_REGISTRY).sort()).toEqual(
      [...BUILTIN_CHAT_PROVIDERS].sort(),
    );
  });

  it("every builtin resolves a key env from the registry", () => {
    for (const name of BUILTIN_CHAT_PROVIDERS) {
      expect(chatKeyEnv(name)).toMatch(/_API_KEY$/);
    }
  });

  it("chatProviderFor returns a live client per call", () => {
    const a = chatProviderFor("glm");
    const b = chatProviderFor("glm");
    expect(a).toBeInstanceOf(GLMProvider);
    expect(b).toBeInstanceOf(GLMProvider);
    expect(a).not.toBe(b); // factory, not a shared instance
  });

  it("a declared compat provider (deepseek) resolves without any code", () => {
    // Declared under openai_compat in the repo's llm.yaml.
    expect(CHAT_REGISTRY).not.toHaveProperty("deepseek");
    const p = chatProviderFor("deepseek");
    expect(p).toBeInstanceOf(OpenAICompatProvider);
    expect(p.name).toBe("deepseek");
    expect(chatKeyEnv("deepseek")).toBe("DEEPSEEK_API_KEY");
    expect(declaredCompat("deepseek")?.model).toBe("deepseek-flash");
  });

  it("unknown names throw with the known set, naming the culprit", () => {
    expect(() => chatProviderFor("anthropic")).toThrow(
      /Unsupported chat provider: anthropic/,
    );
  });

  it("every builtin registry entry's key env is a non-empty string", () => {
    for (const name of BUILTIN_CHAT_PROVIDERS) {
      expect(CHAT_REGISTRY[name].keyEnv.length).toBeGreaterThan(0);
    }
  });
});
