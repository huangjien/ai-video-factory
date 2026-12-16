import { describe, expect, it } from "vitest";
import type { ChatRequest, ChatResponse, Provider } from "@video/llm";
import {
  ARTICLE_REVIEW_SYSTEM_PROMPT,
  ArticleScoreRawSchema,
  buildArticleReviewMessages,
  DEFAULT_MIN_SCORE,
  defectLoad,
  IMPROVEMENT_MARGIN,
  MAX_POSSIBLE_SCORE,
  mergeScores,
  PROFILE,
  PROFILE_ID,
  computeScore,
  dropHallucinatedQuotes,
  gradeFor,
  renderArticleReviewYaml,
  runScoredDraft,
  scoreArticle,
  scoreTotal,
} from "./article-review.js";
import type { ResearchNote } from "./revise.js";
import type { ArticleScore, ArticleScoreRaw } from "./article-review.js";

/** Fake provider: pops one canned response per chat() call, in order.
 *  Call sequence in the loop is draft, judge, draft, judge, … */
class FakeProvider implements Provider {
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

const GOOD_ARTICLE = JSON.stringify({
  title: "t",
  hook: "h",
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

/** Build a minimum-valid raw payload with two indicators per dimension
 *  at score 4 (a passing draft). Shortcuts review-test boilerplate. */
function buildPassingRaw(score = 4): string {
  const dimensions = PROFILE.map((d) => ({
    id: d.id,
    indicators: d.indicators.map((i) => ({
      id: i.id,
      score,
      reason: "ok",
    })),
  }));
  return JSON.stringify({
    dimension_scores: dimensions,
    findings: [],
    risk_flags: [],
    limitations: [],
    summary: {
      strengths: [],
      main_weaknesses: [],
      conclusion: "",
      confidence: 0.5,
    },
    comment: "looks good",
    suggestions: [],
  });
}

/** A raw payload where ONE indicator has a given score and the rest are
 *  4 — for testing the averaging of the judge's samples. */
function buildRawWithIndicator(indicatorId: string, score: number): string {
  const dimensions = PROFILE.map((d) => ({
    id: d.id,
    indicators: d.indicators.map((i) => ({
      id: i.id,
      score: i.id === indicatorId ? score : 4,
      reason: "ok",
    })),
  }));
  return JSON.stringify({
    dimension_scores: dimensions,
    findings: [],
    risk_flags: [],
    limitations: [],
    summary: {
      strengths: [],
      main_weaknesses: [],
      conclusion: "",
      confidence: 0.5,
    },
    comment: "looks good",
    suggestions: [],
  });
}

/** Same shape but a finding is attached so the loop has something to
 *  pass into the next draft. The quote must appear in GOOD_ARTICLE
 *  to survive the evidence pass. */ function buildRawWithFinding(
  severity: "Critical" | "Major" | "Moderate" | "Minor" = "Major",
): string {
  const dimensions = PROFILE.map((d) => ({
    id: d.id,
    indicators: d.indicators.map((i) => ({
      id: i.id,
      score: severity === "Critical" ? 2 : 3,
      reason: "ok",
    })),
  }));
  return JSON.stringify({
    dimension_scores: dimensions,
    findings: [
      {
        id: "F-001",
        code: "LOGIC_GAP",
        severity,
        dimension_ids: ["B"],
        indicator_ids: ["B1"],
        location: { quote: "narration line" },
        description: "needs more support",
        impact: "central claim weak",
        recommendation: "add a number",
        confidence: 0.9,
        verification_status: "verified_in_text",
      },
    ],
    risk_flags:
      severity === "Critical" || severity === "Major"
        ? [
            {
              code:
                severity === "Critical"
                  ? "CRITICAL_BLOCKER"
                  : "MAJOR_REVISION_NEEDED",
              severity,
              finding_ids: ["F-001"],
            },
          ]
        : [],
    limitations: [],
    summary: {
      strengths: [],
      main_weaknesses: ["logic gap"],
      conclusion: "revise",
      confidence: 0.8,
    },
    comment: "the single biggest weakness",
    suggestions: [
      "scene_1 — add a concrete number",
      "section 1 — name the year before the figure",
    ],
  });
}

const INPUT = {
  topic: "demo",
  audience: "developers",
  language: "zh-CN" as const,
  duration: 60,
};

// ---------------------------------------------------------------------------
// Schema & engine.
// ---------------------------------------------------------------------------

describe("PROFILE", () => {
  it("ships the canonical 8 dimensions × 24 indicators", () => {
    expect(PROFILE).toHaveLength(8);
    const totals = PROFILE.map((d) =>
      d.indicators.reduce((sum, i) => sum + i.weight, 0),
    );
    expect(totals).toEqual([15, 15, 12, 15, 12, 10, 13, 8]);
    expect(MAX_POSSIBLE_SCORE).toBe(100);
  });

  it("uses general_article_v1 as the profile id", () => {
    expect(PROFILE_ID).toBe("general_article_v1");
  });
});

describe("ArticleScoreRawSchema", () => {
  it("accepts a minimal valid payload", () => {
    const r = ArticleScoreRawSchema.safeParse(JSON.parse(buildPassingRaw()));
    expect(r.success).toBe(true);
  });

  it("rejects a payload missing dimension_scores", () => {
    const r = ArticleScoreRawSchema.safeParse({ comment: "x" });
    expect(r.success).toBe(false);
  });

  it("coerces / clamps indicator scores into 0-5 integers", () => {
    const r = ArticleScoreRawSchema.safeParse(JSON.parse(buildPassingRaw(7)));
    expect(r.success).toBe(true);
    if (!r.success) return;
    const a3 = r.data.dimension_scores
      .find((d) => d.id === "A")!
      .indicators.find((i) => i.id === "A1")!.score;
    expect(a3).toBe(5);
  });

  it("rejects an unknown dimension id", () => {
    const bad = JSON.parse(buildPassingRaw());
    bad.dimension_scores.push({
      id: "Z",
      indicators: [{ id: "Z1", score: 3, reason: "" }],
    });
    const r = ArticleScoreRawSchema.safeParse(bad);
    expect(r.success).toBe(false);
  });
});

describe("computeScore", () => {
  it("an all-4 draft hits 80/100 (B grade)", () => {
    const parsed = ArticleScoreRawSchema.parse(JSON.parse(buildPassingRaw(4)));
    const c = computeScore(parsed);
    expect(c.overall_score).toBe(80);
    expect(c.grade).toBe("B");
    expect(c.coverage).toBe(100);
  });

  it("an all-3 draft hits 60/100 (D grade)", () => {
    const parsed = ArticleScoreRawSchema.parse(JSON.parse(buildPassingRaw(3)));
    const c = computeScore(parsed);
    expect(c.overall_score).toBe(60);
    expect(c.grade).toBe("D");
  });

  it("an all-5 draft hits 100/100 (A grade)", () => {
    const parsed = ArticleScoreRawSchema.parse(JSON.parse(buildPassingRaw(5)));
    const c = computeScore(parsed);
    expect(c.overall_score).toBe(100);
    expect(c.grade).toBe("A");
  });

  it("weights the dimensions proportionally", () => {
    // All 4 except A is 0 → A loses its 15 share, others stay at 4.
    const parsed = ArticleScoreRawSchema.parse(JSON.parse(buildPassingRaw(4)));
    for (const d of parsed.dimension_scores) {
      if (d.id === "A") {
        for (const i of d.indicators) i.score = 0;
      }
    }
    const c = computeScore(parsed);
    // (100 - 15) of weight at 4/5 = 85 * 4/5 = 68
    expect(c.overall_score).toBe(68);
    expect(c.grade).toBe("D");
  });

  it("reports each dimension's weighted score", () => {
    const parsed = ArticleScoreRawSchema.parse(JSON.parse(buildPassingRaw(4)));
    const c = computeScore(parsed);
    const a = c.dimension_scores.find((d) => d.id === "A")!;
    expect(a.weight).toBe(15);
    expect(a.weighted_score).toBe(12); // 15 * (4/5)
  });
});

describe("gradeFor", () => {
  it("maps the framework's bands", () => {
    expect(gradeFor(95)).toBe("A");
    expect(gradeFor(89)).toBe("B");
    expect(gradeFor(80)).toBe("B");
    expect(gradeFor(70)).toBe("C");
    expect(gradeFor(60)).toBe("D");
    expect(gradeFor(59)).toBe("F");
  });
});

describe("DEFAULT_MIN_SCORE", () => {
  it("sets the acceptance bar at grade A (90/100)", () => {
    expect(DEFAULT_MIN_SCORE).toBe(90);
  });
});

describe("dropHallucinatedQuotes", () => {
  it("keeps findings whose quote appears in the article", () => {
    const parsed = ArticleScoreRawSchema.parse(
      JSON.parse(buildRawWithFinding()),
    );
    const { kept, dropped } = dropHallucinatedQuotes(
      parsed.findings,
      GOOD_ARTICLE,
    );
    expect(kept).toHaveLength(1);
    expect(dropped).toEqual([]);
  });

  it("drops findings whose quote does NOT appear", () => {
    const raw = JSON.parse(buildRawWithFinding());
    raw.findings[0].location.quote = "this string is not in the article";
    const parsed = ArticleScoreRawSchema.parse(raw);
    const { kept, dropped } = dropHallucinatedQuotes(
      parsed.findings,
      GOOD_ARTICLE,
    );
    expect(kept).toHaveLength(0);
    expect(dropped).toEqual(["F-001"]);
  });

  it("marks very short quotes for external check, does not drop them", () => {
    const raw = JSON.parse(buildRawWithFinding());
    raw.findings[0].location.quote = "ok";
    const parsed = ArticleScoreRawSchema.parse(raw);
    const { kept, dropped } = dropHallucinatedQuotes(
      parsed.findings,
      GOOD_ARTICLE,
    );
    expect(kept).toHaveLength(1);
    expect(kept[0]!.verification_status).toBe("needs_external_check");
    expect(dropped).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// scoreArticle (full pipeline).
// ---------------------------------------------------------------------------

describe("scoreArticle", () => {
  it("computes overall_score 80 for an all-4 raw payload", async () => {
    const p = new FakeProvider([buildPassingRaw(4)]);
    const s = await scoreArticle(GOOD_ARTICLE, p);
    expect(s.computed.overall_score).toBe(80);
    expect(s.computed.grade).toBe("B");
    expect(s.total).toBe(80);
    expect(s.profile_id).toBe(PROFILE_ID);
  });

  it("passes an all-4 draft (≥ 70) with no findings", async () => {
    const p = new FakeProvider([buildPassingRaw(4)]);
    const s = await scoreArticle(GOOD_ARTICLE, p);
    expect(s.passing).toBe(true);
    expect(s.comment).toBe("looks good");
  });

  it("an all-3 draft has no Critical blocker (bar check is the loop's job)", async () => {
    const p = new FakeProvider([buildPassingRaw(3)]);
    const s = await scoreArticle(GOOD_ARTICLE, p);
    // ArticleScore.passing only reflects the Critical-blocker check;
    // the numeric bar (minScore) lives on the loop side.
    expect(s.passing).toBe(true);
    expect(s.computed.overall_score).toBe(60);
  });

  it("drops findings whose quote is not in the article", async () => {
    const raw = JSON.parse(buildRawWithFinding());
    raw.findings[0].location.quote = "imagined string";
    const p = new FakeProvider([JSON.stringify(raw)]);
    const s = await scoreArticle(GOOD_ARTICLE, p);
    expect(s.raw.findings).toHaveLength(0);
  });

  it("drops orphaned risk_flags whose finding was dropped", async () => {
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].location.quote = "imagined string";
    const p = new FakeProvider([JSON.stringify(raw)]);
    const s = await scoreArticle(GOOD_ARTICLE, p);
    expect(s.raw.risk_flags).toHaveLength(0);
  });

  it("extracts JSON from fenced / prose-wrapped responses", async () => {
    const p = new FakeProvider([
      `Here is my evaluation:\n\`\`\`json\n${buildPassingRaw(4)}\n\`\`\`\nthanks`,
    ]);
    const s = await scoreArticle(GOOD_ARTICLE, p);
    expect(s.computed.overall_score).toBe(80);
  });

  it("throws ArticleReviewError when no JSON is present", async () => {
    const p = new FakeProvider(["no scores here, sorry"]);
    await expect(scoreArticle(GOOD_ARTICLE, p)).rejects.toThrow(
      /no JSON object/,
    );
  });
});

describe("scoreTotal", () => {
  it("is a passthrough of the computed total (legacy API)", () => {
    expect(scoreTotal({ total: 78 })).toBe(78);
  });
});

// ---------------------------------------------------------------------------
// runScoredDraft loop.
// ---------------------------------------------------------------------------

describe("runScoredDraft", () => {
  it("uses the preferred generator for the first round only", async () => {
    const initial = new FakeProvider([GOOD_ARTICLE], "first-round");
    const regular = new FakeProvider([GOOD_ARTICLE], "regular");
    const judge = new FakeProvider([buildPassingRaw(2), buildPassingRaw(4)]);
    const result = await runScoredDraft(INPUT, regular, null, {
      candidates: 1,
      minScore: 70,
      maxAttempts: 2,
      firstRound: { provider: initial, fallback: regular },
      judgeProvider: judge,
    });
    expect(result.attempts.map(({ providerName }) => providerName)).toEqual([
      "first-round",
      "regular",
    ]);
    expect(result.attempts.map(({ passing }) => passing)).toEqual([
      false,
      true,
    ]);
  });

  it("records what each attempt's calls did on the wire", async () => {
    // A provider that reports its wire-level cost — the numbers the run
    // record needs to tell a slow model from a doomed request.
    class TelemetryProvider extends FakeProvider {
      override async chat(req: ChatRequest): Promise<ChatResponse> {
        const r = await super.chat(req);
        return {
          ...r,
          telemetry: {
            requests: 1,
            streams: 0,
            headersTimeoutRetries: 0,
            reasoningTokens: 0,
            durationMs: 1234,
          },
        };
      }
    }
    const p = new TelemetryProvider([GOOD_ARTICLE, buildPassingRaw(4)]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    const attempt = r.attempts[0]!;
    expect(attempt.providerName).toBe("fake");
    expect(attempt.telemetry?.requests).toBe(1);
    expect(attempt.telemetry?.durationMs).toBe(1234);
    // The judge call is a separate call — it carries its own numbers.
    expect(attempt.score?.judge?.telemetry?.requests).toBe(1);
    expect(attempt.score?.judge?.telemetry?.durationMs).toBe(1234);
  });

  it("names the provider that served each attempt (a failover changes it)", async () => {
    const gen = new FakeProvider([GOOD_ARTICLE], "fake-gen");
    const judge = new FakeProvider([buildPassingRaw(4)], "fake-judge");
    const r = await runScoredDraft(INPUT, gen, null, {
      minScore: 70,
      judgeProvider: judge,
      judgeFallback: null,
    });
    expect(r.attempts[0]?.providerName).toBe("fake-gen");
    expect(r.attempts[0]?.score?.judge?.providerName).toBe("fake-judge");
  });

  it("asks the judge for no hidden reasoning", async () => {
    // The judge's reasoning was 91% of its output (measured) — the
    // scorecard itself is a tenth of the answer.
    const p = new FakeProvider([GOOD_ARTICLE, buildPassingRaw(4)]);
    await runScoredDraft(INPUT, p, null, { minScore: 70 });
    const judgeReq = p.requests[1]!;
    expect(judgeReq.thinking).toBe("disabled");
  });

  it("accepts the first draft when it meets the bar (1 draft + 1 judge call)", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, buildPassingRaw(4)]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(true);
    expect(r.regenerated).toBe(false);
    expect(r.attempts).toHaveLength(1);
    expect(r.markdown).toContain("# t");
    expect(p.requests).toHaveLength(2);
  });

  it("judges with a DIFFERENT provider when judgeProvider is passed (cross-model design)", async () => {
    const gen = new FakeProvider([GOOD_ARTICLE], "fake-gen");
    const judge = new FakeProvider([buildPassingRaw(4)], "fake-judge");
    const r = await runScoredDraft(INPUT, gen, null, {
      minScore: 70,
      judgeProvider: judge,
      judgeFallback: null,
    });
    expect(r.passing).toBe(true);
    // The judge provider received the scoring call, not the generator.
    expect(judge.requests).toHaveLength(1);
    expect(gen.requests).toHaveLength(1);
    expect(r.judgeProviderName).toBe("fake-judge");
    expect(r.providerName).toBe("fake-gen");
    // Judge token spend is now tracked (previously dropped).
    expect(r.judgeUsage).toEqual({ input: 10, output: 20 });
    expect(r.usage).toEqual({ input: 10, output: 20 }); // draft-only, unchanged
  });

  it("defaults to self-judge (generator provider) when judgeProvider is absent — library back-compat", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, buildPassingRaw(4)]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.judgeProviderName).toBe("fake");
    expect(r.judgeUsage).toEqual({ input: 10, output: 20 });
  });

  it("retries the judge once on a parse breakdown instead of aborting the loop", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE, // attempt 1 draft
      "not json at all {{{", // attempt 1 judge — parse breakdown
      buildPassingRaw(4), // judge retry — valid
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(true);
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]!.score).not.toBeNull();
    expect(r.attempts[0]!.scoreError).toBeUndefined();
    expect(p.requests).toHaveLength(3); // 1 draft + 2 judge calls
  });

  it("two consecutive judge breakdowns still break the loop after exactly one retry", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE, // attempt 1 draft
      "bad one", // judge fails
      "bad two", // retry fails → bounded, accept unreviewed
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(false);
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]!.score).toBeNull();
    expect(r.attempts[0]!.scoreError).toBeDefined();
    expect(p.requests).toHaveLength(3); // bounded at one retry
  });

  const REVISED_ARTICLE = JSON.stringify({
    title: "t",
    hook: "h",
    sections: [{ heading: "s", body: "b" }],
    scenes: [
      {
        id: "scene_1",
        duration: 8,
        caption: "c",
        visual: "v",
        narration: "narration line with a concrete number",
      },
    ],
  });

  it("revises surgically below the bar instead of regenerating (stage 1)", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"), // 60 → reject, quotable finding
      REVISED_ARTICLE, // surgical revision (targeted scene_1 narration)
      buildPassingRaw(4), // 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(true);
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts[1]!.mode).toBe("revise");
    expect(r.markdown).toContain("with a concrete number");
    expect(p.requests).toHaveLength(4);
    const revisePrompt = p.requests[2]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(revisePrompt).toContain("Findings to fix");
    expect(revisePrompt).toContain("LOGIC_GAP");
    expect(revisePrompt).toContain("add a number");
    // The regeneration feedback block is NOT used on the revision path.
    expect(revisePrompt).not.toContain("acceptance bar of 70");
  });

  it("falls back to regeneration with judge feedback when the revision does not improve (stage 2)", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"), // 60 → revise
      REVISED_ARTICLE,
      buildPassingRaw(3), // 60 — no improvement → regenerate
      GOOD_ARTICLE, // regeneration with feedback
      buildPassingRaw(4), // 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(true);
    expect(r.attempts).toHaveLength(3);
    expect(r.attempts.map((a) => a.mode)).toStrictEqual([
      "draft",
      "revise",
      "regenerate",
    ]);
    const regenPrompt = p.requests[4]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(regenPrompt).toContain("quality judge");
    expect(regenPrompt).toContain("[Major] LOGIC_GAP");
  });

  it("a no-op revision falls back to regeneration WITHOUT spending an attempt", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"), // 60 → revise
      GOOD_ARTICLE, // revision output identical to base → unusable
      GOOD_ARTICLE, // regeneration with feedback
      buildPassingRaw(4), // 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(true);
    expect(r.attempts).toHaveLength(2);
    // No attempt number gap: 1 (draft), 2 (regenerate).
    expect(r.attempts.map((a) => a.attempt)).toStrictEqual([1, 2]);
    expect(r.attempts[1]!.mode).toBe("regenerate");
  });

  it("regenerates directly when findings are structure-only (nothing to grip)", async () => {
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].code = "STRUCTURE_REPETITION";
    const p = new FakeProvider([
      GOOD_ARTICLE,
      JSON.stringify(raw), // 60, structure-only finding
      GOOD_ARTICLE, // regeneration with feedback (no revise call first)
      buildPassingRaw(4), // 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.passing).toBe(true);
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts[1]!.mode).toBe("regenerate");
    // The second call is a draft-with-feedback, NOT a revise call.
    const second = p.requests[2]!.messages.map((m) => m.content).join("\n");
    expect(second).toContain("quality judge");
    expect(second).not.toContain("Findings to fix");
  });

  it("starts from a seed: it is judged, and the first revision applies the seed's findings", async () => {
    // The seed path (video draft --from-review): no draft is generated.
    // The seed article is judged, and the revision applies the findings
    // that came from OUTSIDE the judge (a video review report).
    const p = new FakeProvider([
      buildRawWithFinding("Major"), // the seed's score — 60, rejected
      REVISED_ARTICLE, // the surgical revision
      buildPassingRaw(4), // the revision's score — 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      seed: {
        markdown: GOOD_ARTICLE,
        raw: JSON.parse(GOOD_ARTICLE),
        findings: [
          {
            id: "R-1",
            code: "REVIEW_CONTRADICTIONS",
            severity: "Major",
            quote: "narration line",
            description: "from the review report",
            recommendation: "fix what the review reported",
          },
        ],
      },
    });
    expect(r.passing).toBe(true);
    expect(r.attempts[0]!.mode).toBe("seed");
    expect(r.attempts[1]!.mode).toBe("revise");
    // The revision prompt carries the SEED's finding, not the judge's.
    const revisePrompt = p.requests[1]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(revisePrompt).toContain("R-1");
    expect(revisePrompt).toContain("from the review report");
    expect(revisePrompt).not.toContain("LOGIC_GAP");
    // No draft was generated — the seed took its place.
    expect(p.requests).toHaveLength(3);
  });

  it("never regenerates a seeded article — it keeps the best revision", async () => {
    // The draft loop's escape hatch is a full rewrite. A seeded revision
    // must not take it: the article on disk is the human's.
    const p = new FakeProvider([
      buildRawWithFinding("Major"), // the seed — 60
      REVISED_ARTICLE, // the revision
      buildRawWithFinding("Major"), // the revision did NOT improve — 60
      GOOD_ARTICLE, // a regeneration would come here — must not be called
      buildPassingRaw(4),
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      noRegenerate: true,
      seed: {
        markdown: GOOD_ARTICLE,
        raw: JSON.parse(GOOD_ARTICLE),
        findings: [
          {
            id: "R-1",
            code: "REVIEW_CONTRADICTIONS",
            severity: "Major",
            quote: "narration line",
            description: "from the review report",
            recommendation: "fix it",
          },
        ],
      },
    });
    expect(r.attempts.map((a) => a.mode)).toStrictEqual(["seed", "revise"]);
    // No draft was generated — only the seed's judge call and the
    // revision's two calls.
    expect(p.requests).toHaveLength(3);
  });

  it("keeps the revision even when it scores below the seed", async () => {
    // The review's findings were asked for. The score is reported, not
    // obeyed — a lower score must not discard the fix.
    const p = new FakeProvider([
      buildRawWithFinding("Minor"), // the seed — 60, below the 70 bar
      REVISED_ARTICLE,
      buildRawWithFinding("Critical"), // the revision — 40, below the seed
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      noRegenerate: true,
      seed: {
        markdown: GOOD_ARTICLE,
        raw: JSON.parse(GOOD_ARTICLE),
        findings: [
          {
            id: "R-1",
            code: "REVIEW_CONTRADICTIONS",
            severity: "Major",
            quote: "narration line",
            description: "from the review report",
            recommendation: "fix it",
          },
        ],
      },
    });
    expect(r.attempts.map((a) => a.mode)).toStrictEqual(["seed", "revise"]);
    // The revision is the winner even though the seed scored higher.
    expect(r.markdown).toContain("with a concrete number");
  });

  it("a seed that already clears the bar is accepted without a revision", async () => {
    const p = new FakeProvider([buildPassingRaw(4)]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      seed: {
        markdown: GOOD_ARTICLE,
        raw: JSON.parse(GOOD_ARTICLE),
        findings: [],
      },
    });
    expect(r.passing).toBe(true);
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]!.mode).toBe("seed");
    expect(p.requests).toHaveLength(1); // the judge call, nothing else
  });

  it("states the no-source rule on a FACT finding the research could NOT verify", async () => {
    // The research failing must not leave the reviser free to invent a
    // citation — the first real run of `video revise` turned
    // "余世存说过：…" into "余世存在《时间之书》里写过：…".
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].code = "FACT_UNSUPPORTED";
    const p = new FakeProvider([
      GOOD_ARTICLE,
      JSON.stringify(raw),
      REVISED_ARTICLE,
      buildPassingRaw(4),
    ]);
    const research = async (): Promise<ResearchNote[]> => {
      throw new Error("research is down");
    };
    await runScoredDraft(INPUT, p, null, { minScore: 70, research });
    const revisePrompt = p.requests[2]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(revisePrompt).toContain("OVERRIDE");
    expect(revisePrompt).toContain("DISREGARD that part");
  });

  it("does not state the no-source rule when the research verified the claim", async () => {
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].code = "FACT_UNSUPPORTED";
    const p = new FakeProvider([
      GOOD_ARTICLE,
      JSON.stringify(raw),
      REVISED_ARTICLE,
      buildPassingRaw(4),
    ]);
    const research = async (): Promise<ResearchNote[]> => [
      { claim: "narration line", verdict: "supported", notes: "confirmed" },
    ];
    await runScoredDraft(INPUT, p, null, { minScore: 70, research });
    const revisePrompt = p.requests[2]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(revisePrompt).not.toContain("No verified source was found");
  });

  it("targets the prose copy too — the same claim lives in two places", async () => {
    // The article states the claim in the section body AND in the scene
    // narration. Fixing only the copy the judge quoted leaves the
    // article contradicting itself.
    const dupArticle = JSON.stringify({
      title: "t",
      hook: "h",
      sections: [
        { heading: "s", body: "增长率为 37%，这个数字来自二手的报道。" },
      ],
      scenes: [
        {
          id: "scene_1",
          duration: 8,
          caption: "c",
          visual: "v",
          narration: "增长率为 37%，这个数字来自二手报道。",
        },
      ],
    });
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].location.quote = "增长率为 37%，这个数字来自二手报道。";
    const p = new FakeProvider([
      dupArticle,
      JSON.stringify(raw),
      dupArticle,
      buildPassingRaw(4),
    ]);
    await runScoredDraft(INPUT, p, null, { minScore: 70 });
    const revisePrompt = p.requests[2]!.messages.map((m) => m.content).join(
      "\n",
    );
    // Both copies are quoted for repair.
    expect(revisePrompt).toContain("增长率为 37%，这个数字来自二手报道。");
    expect(revisePrompt).toContain("增长率为 37%，这个数字来自二手的报道。");
  });

  it("routes FACT_* findings through the research callback (once per claim) and feeds notes to the reviser", async () => {
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].code = "FACT_UNSUPPORTED";
    const researchCalls: string[][] = [];
    const research = async (claims: string[]): Promise<ResearchNote[]> => {
      researchCalls.push(claims);
      return [
        {
          claim: "narration line",
          verdict: "unsupported",
          notes: "查无出处 — soften or remove the attribution",
        },
      ];
    };
    const p = new FakeProvider([
      GOOD_ARTICLE,
      JSON.stringify(raw), // 60 → revise, FACT_ finding routed
      REVISED_ARTICLE,
      buildPassingRaw(4), // 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      research,
    });
    expect(r.passing).toBe(true);
    expect(r.attempts[1]!.mode).toBe("revise");
    // The claim was researched exactly once, keyed by its quote.
    expect(researchCalls).toStrictEqual([["narration line"]]);
    const revisePrompt = p.requests[2]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(revisePrompt).toContain("Fact-check research");
    expect(revisePrompt).toContain("查无出处");
  });

  it("a research failure degrades to revision without notes", async () => {
    const raw = JSON.parse(buildRawWithFinding("Major"));
    raw.findings[0].code = "FACT_UNSUPPORTED";
    const research = async (): Promise<ResearchNote[]> => {
      throw new Error("search backend down");
    };
    const p = new FakeProvider([
      GOOD_ARTICLE,
      JSON.stringify(raw),
      REVISED_ARTICLE,
      buildPassingRaw(4),
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      research,
    });
    expect(r.passing).toBe(true);
    const revisePrompt = p.requests[2]!.messages.map((m) => m.content).join(
      "\n",
    );
    expect(revisePrompt).not.toContain("Fact-check research");
  });

  it("a Critical finding blocks passing even when overall_score is high", async () => {
    // Critical finding ⇒ risk_flags present. The LLM put scores at 4
    // (overall 80) but the engine must mark ArticleScore.passing false.
    const raw = JSON.parse(buildRawWithFinding("Critical"));
    const p = new FakeProvider([GOOD_ARTICLE, JSON.stringify(raw)]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.attempts[0]!.score!.passing).toBe(false);
    expect(r.attempts[0]!.passing).toBe(false);
  });

  it("keeps the best candidate when all attempts stay below the bar", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"), // 60 → revise
      REVISED_ARTICLE,
      buildPassingRaw(4), // 80 — improved, best, still below 100
      GOOD_ARTICLE, // regeneration (no quotable findings left)
      buildPassingRaw(2), // 40
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 100,
      maxAttempts: 3,
    });
    expect(r.passing).toBe(false);
    expect(r.attempts).toHaveLength(3);
    expect(r.score?.computed.overall_score).toBe(80);
    expect(r.attempts.map((a) => a.mode)).toStrictEqual([
      "draft",
      "revise",
      "regenerate",
    ]);
  });

  it("stops iterating and accepts the draft when the judge fails", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, "the judge has no opinion"]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.attempts).toHaveLength(1);
    expect(r.score).toBeNull();
    expect(r.passing).toBe(false);
    expect(r.markdown).toContain("# t");
  });

  it("honors maxAttempts=1 (draft once, never regenerate)", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, buildPassingRaw(3)]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      maxAttempts: 1,
    });
    expect(r.attempts).toHaveLength(1);
    expect(p.requests).toHaveLength(2);
  });

  // Parallel best-of-N (2026-10-25): each round launches N generate+judge
  // pipelines; the judge raws are article-independent, so FIFO pairing
  // races between siblings never change the OUTCOME — only which sibling
  // got which score. Assertions below are therefore pairing-proof.
  it("runs two candidates in parallel and keeps the passing one", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      GOOD_ARTICLE,
      buildPassingRaw(3), // 60 — below bar
      buildPassingRaw(4), // 80 — above bar
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      candidates: 2,
    });
    expect(r.attempts).toHaveLength(2);
    expect(p.requests).toHaveLength(4); // 2 drafts + 2 judges
    expect(r.passing).toBe(true);
    expect(r.markdown).toContain("# t");
    // Siblings are not regenerations — the shipped draft is a round-1 pick.
    expect(r.regenerated).toBe(false);
  });

  it("defaults to 2 parallel candidates for films of 240 s or longer", async () => {
    const long: typeof INPUT = { ...INPUT, duration: 300 };
    const p = new FakeProvider([
      GOOD_ARTICLE,
      GOOD_ARTICLE,
      buildPassingRaw(3), // 60
      buildPassingRaw(4), // 80 - best
    ]);
    const r = await runScoredDraft(long, p, null, { minScore: 70 });
    // no explicit candidates → duration >= 240 auto-enables best-of-2
    expect(r.attempts).toHaveLength(2);
    expect(r.passing).toBe(true);
    expect(r.regenerated).toBe(false);
  });

  it("shrinks the round to the remaining attempt budget", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      GOOD_ARTICLE,
      buildPassingRaw(4),
      buildPassingRaw(5),
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      maxAttempts: 2,
      candidates: 3,
    });
    // 3 candidates requested, budget of 2 → exactly 2 pipelines launched.
    expect(r.attempts).toHaveLength(2);
    expect(p.requests).toHaveLength(4);
    expect(r.passing).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// renderArticleReviewYaml.
// ---------------------------------------------------------------------------

describe("renderArticleReviewYaml", () => {
  it("emits per-attempt scores, findings, dimensions and a final verdict", async () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"),
      JSON.stringify({
        title: "t",
        hook: "h",
        sections: [{ heading: "s", body: "b" }],
        scenes: [
          {
            id: "scene_1",
            duration: 8,
            caption: "c",
            visual: "v",
            narration: "narration line with a concrete number",
          },
        ],
      }),
      buildPassingRaw(4),
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    const yaml = renderArticleReviewYaml(r, {
      project: "demo",
      threshold: 70,
      language: "zh-CN",
    });
    expect(yaml).toContain("profile: general_article_v1");
    expect(yaml).toContain("judge_model: fake");
    expect(yaml).toContain("threshold: 70");
    expect(yaml).toContain("passing: true");
    expect(yaml).toContain("attempts_used: 2");
    expect(yaml).toMatch(/final_overall: \d/);
    expect(yaml).toMatch(/final_grade: [A-F]/);
    expect(yaml).toContain("LOGIC_GAP");
    expect(yaml).toContain("scene_1 — add a concrete number");
    expect(yaml).toContain("dimensions:");
  });

  it("records judge failures without inventing a score", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, "nope"]);
    const r = await runScoredDraft(INPUT, p, null, {});
    const yaml = renderArticleReviewYaml(r, {
      project: "demo",
      threshold: 70,
      language: "zh-CN",
    });
    expect(yaml).toContain("score: null");
    expect(yaml).toContain("passing: false");
    expect(yaml).toContain("final_overall: null");
  });
});

// ---------------------------------------------------------------------------
// Dimension H plumbing — the judge must see the commission, not just the
// article. Without it H always scored 0, capping the bar at 92/100 and
// making `passing: true` unreachable for every project.
// ---------------------------------------------------------------------------

describe("buildArticleReviewMessages — dimension H needs the task", () => {
  const ARTICLE = "# Title\n\nBody.";

  it("includes the commissioned task so H is assessable", () => {
    const user = buildArticleReviewMessages(ARTICLE, undefined, {
      topic: "prompt engineering to agentic engineering",
      audience: "developers",
      language: "en-US",
      durationSec: 900,
    }).find((m) => m.role === "user")!.content;
    expect(user).toContain("## Commissioned task");
    expect(user).toContain("prompt engineering to agentic engineering");
    expect(user).toContain("developers");
    expect(user).toContain("en-US");
    expect(user).toContain("900");
    expect(user).toContain("Score dimension H against THIS task");
  });

  it("tells the judge to mark H not-assessed when no task was given", () => {
    const user = buildArticleReviewMessages(ARTICLE).find(
      (m) => m.role === "user",
    )!.content;
    expect(user).toContain("not_assessed");
    expect(user).toContain("unknown");
  });

  it("runScoredDraft forwards the task to the judge on every attempt", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, GOOD_ARTICLE]);
    await runScoredDraft(INPUT, p, null, { maxAttempts: 2 });
    const judges = p.requests.filter((r) =>
      r.messages.some(
        (m) => m.role === "user" && m.content.includes("Article to judge"),
      ),
    );
    expect(judges.length).toBeGreaterThan(0);
    for (const j of judges) {
      expect(j.messages.some((m) => m.content.includes("demo"))).toBe(true);
    }
  });
});

describe("the judge must see the WHOLE article", () => {
  const user = (
    md: string,
    task?: Parameters<typeof buildArticleReviewMessages>[2],
  ) =>
    buildArticleReviewMessages(md, undefined, task).find(
      (m) => m.role === "user",
    )!.content;

  it("passes a 36k-char article through intact", () => {
    // The rewrite that triggered this: 36,658 chars. The old 12,000 slice
    // cut it mid-word and the judge called that a Critical content gap.
    const md = "x".repeat(36658);
    const content = user(md);
    expect(content).toContain(md);
    expect(content).not.toContain("truncated for length");
  });

  it("flags the cut instead of letting the judge blame the writer", () => {
    const content = user("y".repeat(200_000));
    expect(content).toContain("truncated for length");
    expect(content).toContain("Do NOT report the cut as a structural defect");
  });
});

describe("a stray severity label must not discard the whole judgement", () => {
  it("normalizes 'Informational' onto the four-step scale", () => {
    const raw = {
      dimension_scores: [
        {
          id: "A",
          indicators: [{ id: "A1", score: 4, reason: "ok" }],
        },
      ],
      findings: [],
      risk_flags: [
        { code: "SOMETHING", severity: "Informational", finding_ids: [] },
      ],
      limitations: [],
    };
    const parsed = ArticleScoreRawSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.risk_flags[0]!.severity).toBe("Minor");
  });
});

// ---------------------------------------------------------------------------
// The judge's noise, and the ladder that follows the defects instead of it.
// ---------------------------------------------------------------------------

describe("mergeScores — averaging the judge's noise", () => {
  /** Two judgments of the same draft that disagree about one indicator. */
  const samples = (): ArticleScore[] => {
    const raw = (a1: number): ArticleScoreRaw => ({
      dimension_scores: PROFILE.map((d) => ({
        id: d.id,
        indicators: d.indicators.map((i) => ({
          id: i.id,
          score: i.id === "A1" ? a1 : 4,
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
      comment: "c",
      suggestions: [],
    });
    const one = (a1: number): ArticleScore => {
      const r = raw(a1);
      return {
        profile_id: PROFILE_ID,
        raw: r,
        computed: computeScore(r),
        passing: false,
        comment: r.comment,
        suggestions: [],
        total: computeScore(r).overall_score,
      };
    };
    return [one(2), one(4)];
  };

  it("averages the per-indicator scores", () => {
    const merged = mergeScores(samples());
    const a1 = merged.raw.dimension_scores
      .find((d) => d.id === "A")!
      .indicators.find((i) => i.id === "A1")!;
    expect(a1.score).toBe(3);
  });

  it("lands between the two judgments' scores", () => {
    const s = samples();
    const merged = mergeScores(s);
    const low = s[0]!.computed.overall_score;
    const high = s[1]!.computed.overall_score;
    expect(merged.computed.overall_score).toBeGreaterThan(low);
    expect(merged.computed.overall_score).toBeLessThan(high);
  });

  it("is a passthrough for a single sample", () => {
    const s = samples();
    expect(mergeScores([s[0]!])).toBe(s[0]);
  });

  it("sums the token spend of every sample", () => {
    const s = samples();
    s[0]!.judge = {
      providerName: "fake",
      usage: { input: 10, output: 20 },
    };
    s[1]!.judge = {
      providerName: "fake",
      usage: { input: 10, output: 20 },
    };
    const merged = mergeScores(s);
    expect(merged.judge?.usage).toEqual({ input: 20, output: 40 });
  });
});

describe("defectLoad — the signal the ladder follows", () => {
  it("counts Critical heavier than Major, and Minor as a whisper", () => {
    const raw = ArticleScoreRawSchema.parse({
      dimension_scores: [
        { id: "A", indicators: [{ id: "A1", score: 3, reason: "" }] },
      ],
      findings: [],
      risk_flags: [],
      limitations: [],
    });
    const base = {
      profile_id: PROFILE_ID,
      raw,
      computed: computeScore(raw),
      passing: false,
      comment: "",
      suggestions: [],
      total: 0,
    };
    const withFinding = (
      severity: "Critical" | "Major" | "Moderate" | "Minor",
    ) => ({
      ...base,
      raw: {
        ...raw,
        findings: [
          {
            id: "F-001",
            code: "LOGIC_GAP",
            severity,
            dimension_ids: ["B"],
            indicator_ids: ["B1"],
            location: { quote: "q" },
            description: "d",
            impact: "",
            recommendation: "",
            confidence: 0.5,
            verification_status: "verified_in_text" as const,
          },
        ],
      },
    });
    expect(defectLoad(withFinding("Critical"))).toBeGreaterThan(
      defectLoad(withFinding("Major")),
    );
    expect(defectLoad(withFinding("Major"))).toBeGreaterThan(
      defectLoad(withFinding("Moderate")),
    );
    expect(defectLoad(withFinding("Moderate"))).toBeGreaterThan(
      defectLoad(withFinding("Minor")),
    );
    expect(defectLoad(withFinding("Minor"))).toBeGreaterThan(0);
    expect(defectLoad(null)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("runScoredDraft — averaging the judge", () => {
  it("judges the draft twice when asked, and reports the mean", async () => {
    // The judge rolls 2 and then 4 on A1; the average is 3 — a score
    // neither roll produced on its own.
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithIndicator("A1", 2),
      buildRawWithIndicator("A1", 4),
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      judgeSamples: 2,
    });
    // 1 draft + 2 judge calls.
    expect(p.requests).toHaveLength(3);
    expect(r.attempts[0]?.score?.judge?.usage.output).toBe(40);
  });

  it("judges once when the caller asks for one sample", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, buildPassingRaw(4)]);
    await runScoredDraft(INPUT, p, null, { minScore: 70, judgeSamples: 1 });
    expect(p.requests).toHaveLength(2);
  });
});

describe("runScoredDraft — the ladder follows the defects, not the dice", () => {
  const REVISED = JSON.stringify({
    title: "t",
    hook: "h",
    sections: [{ heading: "s", body: "b" }],
    scenes: [
      {
        id: "scene_1",
        duration: 8,
        caption: "c",
        visual: "v",
        narration: "narration line with a concrete number",
      },
    ],
  });
  const REVISED_AGAIN = JSON.stringify({
    title: "t",
    hook: "h",
    sections: [{ heading: "s", body: "b" }],
    scenes: [
      {
        id: "scene_1",
        duration: 8,
        caption: "c",
        visual: "v",
        narration: "narration line with two concrete numbers",
      },
    ],
  });

  it("keeps revising when the defects shrank but the score did not move", async () => {
    // Attempt 1 scores 60 with a Major finding; the revision downgrades
    // it to a Minor but the score stays at 60 (the judge's noise). The
    // old rule read the flat score as a regression and threw the draft
    // away for a blind rewrite; the new rule sees the defects shrink
    // and keeps the surgical line alive.
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"), // 60, one Major finding
      REVISED,
      buildRawWithFinding("Minor"), // 60, one Minor finding — less bad
      REVISED_AGAIN, // the next revision (a real change, not a no-op)
      buildPassingRaw(3),
    ]);
    const r = await runScoredDraft(INPUT, p, null, {
      minScore: 70,
      maxAttempts: 3,
    });
    // It kept revising instead of regenerating on the flat score.
    expect(r.attempts.map((a) => a.mode)).toStrictEqual([
      "draft",
      "revise",
      "revise",
    ]);
  });

  it("still regenerates when neither the defects nor the score improved", async () => {
    // The revision keeps the same Major finding and the same score.
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithFinding("Major"), // 60, one Major finding
      REVISED,
      buildRawWithFinding("Major"), // 60, same finding — no progress
      GOOD_ARTICLE, // regeneration with feedback
      buildPassingRaw(4), // 80, passes
    ]);
    const r = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    expect(r.attempts.map((a) => a.mode)).toStrictEqual([
      "draft",
      "revise",
      "regenerate",
    ]);
  });

  it("the improvement margin is wider than the judge's noise floor", () => {
    // A gain of 1 point is inside the ±2.5 noise band — it must not
    // count as progress on its own.
    expect(IMPROVEMENT_MARGIN).toBeLessThan(2.5);
  });
});

describe("the judge's prompt knows the writer's contract", () => {
  it("states the scene-duration tolerance (±10%) so a small deviation is not a defect", () => {
    // The drafter is told to land within ±10%; the judge was filing
    // FORMAT_VIOLATION for a 0.6% miss (477 s against 480 s).
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toContain("±10%");
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/not a defect|NOT a defect/i);
  });

  it("treats the YAML frontmatter as metadata, not content", () => {
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/frontmatter/i);
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/metadata/i);
  });

  it("judges a visual line as an art-direction line, not prose", () => {
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/ART-DIRECTION/i);
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/not prose/i);
  });

  it("knows the writer must supply a runnable example and a checkable source", () => {
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/runnable example/i);
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/locator/i);
  });

  it("uses one rule for when a finding is written (below 4), not two", () => {
    // The procedure said "non-zero / non-five" while the findings
    // section said "below 4" — two different rules in one prompt.
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).toMatch(/BELOW 4/);
    expect(ARTICLE_REVIEW_SYSTEM_PROMPT).not.toMatch(/non-zero \/ non-five/);
  });
});

describe("the report shows the judge's spread", () => {
  it("writes the sample scores when the score is an average", () => {
    const p = new FakeProvider([
      GOOD_ARTICLE,
      buildRawWithIndicator("A1", 2),
      buildRawWithIndicator("A1", 4),
    ]);
    const r = runScoredDraft(INPUT, p, null, {
      minScore: 70,
      judgeSamples: 2,
    });
    return r.then((res) => {
      const yaml = renderArticleReviewYaml(res, {
        project: "demo",
        threshold: 70,
        language: "zh-CN",
      });
      expect(yaml).toContain("judge_samples: 2");
      expect(yaml).toMatch(/judge_sample_scores: \[/);
    });
  });

  it("writes no sample line for a single judgment", async () => {
    const p = new FakeProvider([GOOD_ARTICLE, buildPassingRaw(4)]);
    const res = await runScoredDraft(INPUT, p, null, { minScore: 70 });
    const yaml = renderArticleReviewYaml(res, {
      project: "demo",
      threshold: 70,
      language: "zh-CN",
    });
    expect(yaml).not.toContain("judge_samples:");
  });
});
