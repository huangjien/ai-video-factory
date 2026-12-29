import { describe, expect, it } from "vitest";
import {
  resolveGeneratorName,
  resolveJudgePick,
  resolvePoolPick,
  selectDraftProviders,
} from "./draft-command.js";
import type { ProviderConfig } from "@video/llm";

const cfg: ProviderConfig = {
  research: { primary: "minimax", fallback: "glm" },
  review: { primary: "minimax", fallback: "glm" },
} as unknown as ProviderConfig;

describe("resolvePoolPick — the generator pool", () => {
  const pool = ["openai", "gemini", "glm"] as const;

  it("draws from the pool when --model is absent", () => {
    expect(resolvePoolPick(undefined, [...pool], () => 0)).toBe("openai");
  });

  it("draws from the pool for an explicit --model auto", () => {
    expect(resolvePoolPick("auto", [...pool], () => 0.5)).toBe("gemini");
  });

  it("honours a named provider verbatim", () => {
    expect(resolvePoolPick("glm", [...pool], () => 0)).toBeNull();
    expect(resolvePoolPick("minimax", [...pool], () => 0)).toBeNull();
  });

  it("is null when the pool is empty (no keys set)", () => {
    expect(resolvePoolPick(undefined, [], () => 0)).toBeNull();
  });
});

describe("resolveGeneratorName — which provider writes the article", () => {
  it("uses the pool pick when there is one", () => {
    expect(resolveGeneratorName(undefined, "gemini", cfg)).toBe("gemini");
  });

  it("uses the named provider when the caller named it", () => {
    expect(resolveGeneratorName("glm", null, cfg)).toBe("glm");
  });

  it("falls back to the research role when nothing was named", () => {
    expect(resolveGeneratorName(undefined, null, cfg)).toBe("minimax");
  });
});

describe("resolveJudgePick — minimax drained seats glm (2026-12-28)", () => {
  // The production review role: glm judges, minimax backs it up.
  const glmReview: ProviderConfig = {
    research: { primary: "minimax", fallback: "glm" },
    review: { primary: "glm", fallback: "minimax" },
  } as unknown as ProviderConfig;

  it("generator deepseek + drained → glm judges, minimax dropped from the fallback", () => {
    const pick = resolveJudgePick({
      generator: "deepseek",
      cfg: glmReview,
      minimaxCanJudge: true,
      minimaxDrained: true,
    });
    expect(pick.name).toBe("glm");
    expect(pick.fallback).toBeUndefined();
  });

  it("generator glm + drained → glm stays (self-judge warning fires loudly), never minimax", () => {
    const pick = resolveJudgePick({
      generator: "glm",
      cfg: glmReview,
      minimaxCanJudge: true,
      minimaxDrained: true,
    });
    expect(pick.name).toBe("glm");
    expect(pick.fallback).toBeUndefined();
  });

  it("quota holding → minimax judges as before", () => {
    const pick = resolveJudgePick({
      generator: "deepseek",
      cfg: glmReview,
      minimaxCanJudge: true,
      minimaxDrained: false,
    });
    expect(pick.name).toBe("minimax");
    expect(pick.fallback).toBeUndefined();
  });

  it("an explicit --judge-model wins even when drained", () => {
    const pick = resolveJudgePick({
      judgeModel: "minimax",
      generator: "deepseek",
      cfg: glmReview,
      minimaxCanJudge: true,
      minimaxDrained: true,
    });
    expect(pick.name).toBe("minimax");
  });
});

describe("resolveJudgePick — MiniMax judges, generators rotate", () => {
  it("judges with minimax when its key is set", () => {
    const pick = resolveJudgePick({
      generator: "openai",
      cfg,
      minimaxCanJudge: true,
    });
    expect(pick.name).toBe("minimax");
  });

  it("an explicit --judge-model wins", () => {
    const pick = resolveJudgePick({
      judgeModel: "glm",
      generator: "openai",
      cfg,
      minimaxCanJudge: true,
    });
    expect(pick.name).toBe("glm");
  });

  it("falls back to the review role when minimax has no key", () => {
    const pick = resolveJudgePick({
      generator: "openai",
      cfg,
      minimaxCanJudge: false,
    });
    expect(pick.name).toBe("minimax");
    expect(pick.flipped).toBe(false);
  });

  it("never lets the judge be the generator", () => {
    const pick = resolveJudgePick({
      generator: "minimax",
      cfg,
      minimaxCanJudge: true,
    });
    expect(pick.name).not.toBe("minimax");
  });
});

// ---------------------------------------------------------------------------
// Plan A+B: the cost-ordered provider selection.
// ---------------------------------------------------------------------------

const KEYS = {
  openai: true,
  gemini: true,
  glm: true,
  minimax: true,
};

describe("selectDraftProviders — cost-ordered author, judge and fallback", () => {
  const chains = {
    authorChain: ["minimax", "glm", "openai", "gemini"],
    judgeChain: ["minimax", "glm", "openai", "gemini"],
  };

  it("keeps the pool pick as the author and seats another family as judge", () => {
    const pick = selectDraftProviders({
      pool: ["glm"],
      poolPick: "glm",
      allowPaid: false,
      hasKey: (name) => KEYS[name as keyof typeof KEYS] === true,
      ...chains,
    });
    expect(pick.author).toBe("glm");
    expect(pick.judge).toBe("minimax");
    expect(pick.blocked).toBeNull();
  });

  it("never lets the author's fallback land on the judge", () => {
    const pick = selectDraftProviders({
      pool: ["glm"],
      poolPick: "glm",
      allowPaid: false,
      hasKey: (name) => KEYS[name as keyof typeof KEYS] === true,
      ...chains,
    });
    expect(pick.fallback).not.toBe(pick.judge);
    expect(pick.fallback).not.toBe(pick.author);
  });

  it("skips a pay-as-you-go provider while the paid gate is shut", () => {
    const pick = selectDraftProviders({
      pool: ["openai"],
      poolPick: "openai",
      allowPaid: false,
      hasKey: (name) => KEYS[name as keyof typeof KEYS] === true,
      ...chains,
    });
    // openai is the pool pick but it is paid → the author walks the chain
    expect(pick.author).toBe("minimax");
    expect(pick.judge).toBe("glm");
    expect(pick.fallback).toBeNull();
  });

  it("uses a paid provider when the gate is open", () => {
    const pick = selectDraftProviders({
      pool: ["openai"],
      poolPick: "openai",
      allowPaid: true,
      hasKey: (name) => KEYS[name as keyof typeof KEYS] === true,
      ...chains,
    });
    expect(pick.author).toBe("openai");
    expect(pick.judge).toBe("minimax");
  });

  it("honours an explicitly named provider even when it is paid", () => {
    const pick = selectDraftProviders({
      pool: ["glm"],
      poolPick: null,
      pinned: "openai",
      allowPaid: false,
      hasKey: (name) => KEYS[name as keyof typeof KEYS] === true,
      ...chains,
    });
    expect(pick.author).toBe("openai");
  });

  it("never lets the judge be the author", () => {
    const pick = selectDraftProviders({
      pool: ["minimax"],
      poolPick: "minimax",
      allowPaid: false,
      hasKey: (name) => name === "minimax",
      authorChain: ["minimax"],
      judgeChain: ["minimax"],
    });
    expect(pick.judge).toBeNull();
    expect(pick.blocked).toMatch(/self-judged/);
  });

  it("keeps a provider without a key rather than blocking the run", () => {
    // No key anywhere: the run starts and the provider's own auth error
    // says what is wrong — a vague "nothing available" would not.
    const pick = selectDraftProviders({
      pool: [],
      poolPick: null,
      allowPaid: false,
      hasKey: () => false,
      ...chains,
    });
    expect(pick.author).toBe("minimax");
    expect(pick.judge).toBe("glm");
    expect(pick.blocked).toBeNull();
  });

  it("blocks the run when no author is available at all", () => {
    const pick = selectDraftProviders({
      pool: [],
      poolPick: null,
      allowPaid: false,
      hasKey: () => false,
      authorChain: [],
      judgeChain: [],
    });
    expect(pick.author).toBeNull();
    expect(pick.blocked).toMatch(/no draft provider/);
  });
});
