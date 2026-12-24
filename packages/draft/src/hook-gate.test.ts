import { describe, expect, it } from "vitest";
import type { ChatRequest, ChatResponse } from "@video/llm";
import type { Provider } from "@video/llm";
import { hookGateProblem, PROFILE, runScoredDraft } from "./article-review.js";
import type { DraftInput } from "./prompt.js";

/** The hook hard gate: a draft without a usable "> **Hook** (≤20s): …"
 *  line is rejected before the judge is ever called. */

class ScriptedProvider implements Provider {
  public requests: ChatRequest[] = [];
  constructor(
    private responses: string[],
    public readonly name: string = "fake",
  ) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(req);
    const content =
      this.responses.length > 1
        ? (this.responses.shift() as string)
        : (this.responses[0] ?? "");
    return { content, usage: { input: 10, output: 20 } };
  }
}

const INPUT: DraftInput = {
  topic: "t",
  audience: "a",
  language: "zh-CN",
  duration: 100,
};

/** A drafter payload whose hook line is broken in the chosen way, with
 *  otherwise valid sections/scenes. */
function hooklessArticle(hook: string): string {
  return JSON.stringify({
    title: "t",
    ...(hook.length > 0 ? { hook } : {}),
    sections: [{ heading: "s", body: "b" }],
    scenes: [
      {
        id: "scene_1",
        duration: 8,
        caption: "c",
        visual: "v",
        narration: "narration line",
      },
    ],
  });
}

function goodArticle(): string {
  return hooklessArticle("一个留有问题的开场钩子");
}

/** Judge payload: every indicator at 5 → the draft passes the bar. */
function passingJudge(): string {
  return JSON.stringify({
    dimension_scores: PROFILE.map((d) => ({
      id: d.id,
      indicators: d.indicators.map((i) => ({
        id: i.id,
        score: 5,
        reason: "ok",
      })),
    })),
    findings: [],
    risk_flags: [],
    limitations: [],
    summary: {
      strengths: [],
      main_weaknesses: [],
      conclusion: "",
      confidence: 0.5,
    },
    comment: "ok",
  });
}

/** Which role does this request serve? The drafter and the judge have
 *  recognizably different system prompts. */
function isJudgeRequest(req: ChatRequest): boolean {
  return req.messages.some((m) => m.content.includes("dimension_scores"));
}

describe("hook hard gate in runScoredDraft", () => {
  it("rejects a placeholder-hook draft before the judge and regenerates", async () => {
    const drafter = new ScriptedProvider([
      hooklessArticle("(待编辑：在这一行写一句话开场)"),
      goodArticle(),
    ]);
    const judge = new ScriptedProvider([passingJudge()]);
    const result = await runScoredDraft(INPUT, drafter, null, {
      minScore: 90,
      maxAttempts: 3,
      judgeSamples: 1,
      judgeProvider: judge,
      candidates: 1,
    });
    const gated = result.attempts.find((a) => a.hookGate !== undefined);
    expect(gated?.hookGate).toBe("placeholder");
    expect(gated?.score).toBeNull();
    const judgeCalls = judge.requests.filter(isJudgeRequest);
    expect(judgeCalls).toHaveLength(1);
    expect(result.markdown).toMatch(/^>\s*\*\*Hook\*\*.*[:：]/m);
    expect(result.markdown).not.toContain("待编辑");
    expect(
      drafter.requests.some((r) =>
        r.messages.some((m) => m.content.includes("Hook 行")),
      ),
    ).toBe(true);
  });

  it("classifies hook problems on the rendered markdown", () => {
    expect(hookGateProblem("没有任何 Hook 行的文档。")).toBe("missing");
    expect(hookGateProblem("> **Hook** (≤20s): \n正文")).toBe("missing");
    expect(hookGateProblem("> **Hook** (≤20s): 待编辑：写一句话开场")).toBe(
      "placeholder",
    );
    expect(
      hookGateProblem("> **Hook** (≤20s): 一个留有问题的开场钩子"),
    ).toBeNull();
  });

  it("rejects a placeholder-hook draft before the judge and regenerates (empty field variant)", async () => {
    const drafter = new ScriptedProvider([hooklessArticle(""), goodArticle()]);
    const judge = new ScriptedProvider([passingJudge()]);
    const result = await runScoredDraft(INPUT, drafter, null, {
      minScore: 90,
      maxAttempts: 3,
      judgeSamples: 1,
      judgeProvider: judge,
      candidates: 1,
    });
    expect(result.attempts[0]?.hookGate).toBe("placeholder");
    expect(result.attempts[0]?.score).toBeNull();
    expect(result.markdown).toMatch(/^>\s*\*\*Hook\*\*.*[:：]/m);
    expect(result.markdown).not.toContain("待编辑");
  });

  it("never ships a hookless article — all-gate-failed throws", async () => {
    const drafter = new ScriptedProvider([
      hooklessArticle(""),
      hooklessArticle("(待编辑：在这一行写一句话开场)"),
    ]);
    const judge = new ScriptedProvider([passingJudge()]);
    await expect(
      runScoredDraft(INPUT, drafter, null, {
        minScore: 90,
        maxAttempts: 2,
        judgeSamples: 1,
        judgeProvider: judge,
        candidates: 1,
      }),
    ).rejects.toThrow(/hook gate rejected every candidate/);
    expect(judge.requests.filter(isJudgeRequest)).toHaveLength(0);
  });
});
