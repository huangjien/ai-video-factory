import { z } from "zod/v3";
import type { Provider, ProviderTelemetry } from "@video/llm";
import {
  addTelemetry,
  chatWithFallback,
  emptyTelemetry,
  stripReasoning,
} from "@video/llm";
import { loadPrompt } from "@video/prompts";
import { callDraft, extractBalancedJson, type RawArticle } from "./agent.js";
import { callRevise, type ResearchNote, type ReviseFinding } from "./revise.js";
import {
  guardUnverifiedFact,
  withDuplicateCopies,
  NO_SOURCE_RULE,
} from "./review-feedback.js";
import { withChannelBlock } from "./channel-profile.js";
import type { DraftInput } from "./prompt.js";

/**
 * Article quality gate (2026-10-03, refined 2026-11 against the
 * `general_article_v1` profile). The judge scores the candidate
 * article across 8 dimensions × 24 indicators (0-5 each); the engine
 * applies fixed weights, derives `overall_score` / `grade` /
 * `coverage`, and the loop regenerates drafts with the judge's
 * `comment` + `suggestions` until `overall_score ≥ minScore` AND no
 * `Critical` finding sits in `risk_flags`. The best candidate wins.
 *
 * Profile weights are documented in `draft-article-review.md` and
 * mirrored in `PROFILE` below. The same dim/indicator id is what the
 * prompt asks the LLM to emit — schema and prompt live in lock-step.
 */

// ---------------------------------------------------------------------------
// 1. Profile — weights & grading bands (hardcoded for v1).
// ---------------------------------------------------------------------------

export interface DimensionDef {
  id: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H";
  name: string;
  weight: number;
  indicators: { id: string; weight: number }[];
}

export const PROFILE: DimensionDef[] = [
  {
    id: "A",
    name: "Content Quality",
    weight: 15,
    indicators: [
      { id: "A1", weight: 5 },
      { id: "A2", weight: 5 },
      { id: "A3", weight: 5 },
    ],
  },
  {
    id: "B",
    name: "Logic & Coherence",
    weight: 15,
    indicators: [
      { id: "B1", weight: 6 },
      { id: "B2", weight: 5 },
      { id: "B3", weight: 4 },
    ],
  },
  {
    id: "C",
    name: "Structure & Organization",
    weight: 12,
    indicators: [
      { id: "C1", weight: 4 },
      { id: "C2", weight: 4 },
      { id: "C3", weight: 4 },
    ],
  },
  {
    id: "D",
    name: "Language & Expression",
    weight: 15,
    indicators: [
      { id: "D1", weight: 6 },
      { id: "D2", weight: 5 },
      { id: "D3", weight: 4 },
    ],
  },
  {
    id: "E",
    name: "Readability & Reader Experience",
    weight: 12,
    indicators: [
      { id: "E1", weight: 4 },
      { id: "E2", weight: 4 },
      { id: "E3", weight: 4 },
    ],
  },
  {
    id: "F",
    name: "Originality & Information Delta",
    weight: 10,
    indicators: [
      { id: "F1", weight: 4 },
      { id: "F2", weight: 3 },
      { id: "F3", weight: 3 },
    ],
  },
  {
    id: "G",
    name: "Facts & Internal Consistency",
    weight: 13,
    indicators: [
      { id: "G1", weight: 6 },
      { id: "G2", weight: 4 },
      { id: "G3", weight: 3 },
    ],
  },
  {
    id: "H",
    name: "Instruction Compliance",
    weight: 8,
    indicators: [
      { id: "H1", weight: 3 },
      { id: "H2", weight: 3 },
      { id: "H3", weight: 2 },
    ],
  },
];

const DIM_BY_ID: Record<string, DimensionDef> = Object.fromEntries(
  PROFILE.map((d) => [d.id, d]),
);

export const PROFILE_ID = "general_article_v1" as const;

/** Acceptance bar: 90/100 = A (2026-10-18 — user directive: only A-grade
 *  articles auto-pass; everything else iterates to the attempt cap and the
 *  top-scoring candidate wins regardless of passing). History: 70 = C
 *  ("基本可用") before that, 25/30 ≈ 83% before v0.9. */
export const DEFAULT_MIN_SCORE = 90;

/** Total possible — sum of dimension weights, used by the engine only
 *  for the percentage form. */
export const MAX_POSSIBLE_SCORE = PROFILE.reduce((sum, d) => sum + d.weight, 0); // 100

// ---------------------------------------------------------------------------
// 2. Severity / grading helpers — pure functions, no LLM.
// ---------------------------------------------------------------------------

export const SEVERITIES = ["Critical", "Major", "Moderate", "Minor"] as const;
export type Severity = (typeof SEVERITIES)[number];

const zSeverity = z.enum(["Critical", "Major", "Moderate", "Minor"]);

/** The model occasionally labels a severity outside the documented four
 *  ("Informational" seen 2026-10-21). Strict rejection there threw away
 *  the WHOLE judgement — every dimension, every finding — because of one
 *  invented word on one flag. Accept the wider vocabulary the models
 *  actually produce and normalize it onto the scale the gate reads:
 *  anything below Moderate is informational, which is exactly what the
 *  gate should do with it (it blocks on Critical, nothing else). */
const SEVERITY_ALIASES: Record<string, Severity> = {
  informational: "Minor",
  info: "Minor",
  negligible: "Minor",
  low: "Minor",
  medium: "Moderate",
  moderate: "Moderate",
  high: "Major",
  blocker: "Critical",
  critical: "Critical",
  major: "Major",
  minor: "Minor",
};

const zSeverityInput = z
  .string()
  .transform((s) => SEVERITY_ALIASES[s.trim().toLowerCase()] ?? "Moderate");

const zVerification = z.enum([
  "verified_in_text",
  "needs_external_check",
  "removed_for_weakness",
]);

/** Map a 0-100 score to a letter grade. Bands are the framework's
 *  initial cut and stay fixed until a labelled set is collected. */
export function gradeFor(score: number): "A" | "B" | "C" | "D" | "F" {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

// ---------------------------------------------------------------------------
// 3. LLM-output schema — what the judge is asked to emit. Weight math
//    is intentionally NOT trusted from the model: the engine recomputes
//    it, so the LLM cannot inflate its own score.
// ---------------------------------------------------------------------------

const zIndicator = z.object({
  id: z.string(),
  /** 0-5 integer. The model may emit floats; we round. Clamp on out-of-range. */
  score: z.coerce
    .number()
    .transform((n) => Math.min(5, Math.max(0, Math.round(n)))),
  reason: z.string().default(""),
});

const zDimension = z.object({
  id: z.enum(["A", "B", "C", "D", "E", "F", "G", "H"]),
  indicators: z.array(zIndicator).min(1),
});

const zLocation = z
  .object({
    quote: z.string(),
    start_char: z.coerce.number().optional(),
    end_char: z.coerce.number().optional(),
  })
  .strict();

const zFinding = z
  .object({
    id: z.string(),
    code: z.string().min(2),
    severity: zSeverityInput,
    dimension_ids: z.array(z.string()).min(1),
    indicator_ids: z.array(z.string()).default([]),
    location: zLocation,
    description: z.string(),
    impact: z.string().default(""),
    recommendation: z.string().default(""),
    confidence: z.coerce
      .number()
      .transform((n) => Math.min(1, Math.max(0, n)))
      .default(0.5),
    verification_status: zVerification.default("verified_in_text"),
  })
  .strict();

const zRiskFlag = z
  .object({
    code: z.string(),
    severity: zSeverityInput,
    finding_ids: z.array(z.string()).default([]),
  })
  .strict();

const zLimitation = z
  .object({
    code: z.string(),
    description: z.string().default(""),
    affected_dimensions: z.array(z.string()).default([]),
  })
  .strict();

const zSummary = z
  .object({
    strengths: z.array(z.string()).default([]),
    main_weaknesses: z.array(z.string()).default([]),
    conclusion: z.string().default(""),
    confidence: z.coerce
      .number()
      .transform((n) => Math.min(1, Math.max(0, n)))
      .default(0.5),
  })
  .strict();

/** Raw payload the LLM returns. We keep `comment` + `suggestions`
 *  because they're the fields the drafter receives as feedback on
 *  the next loop; everything else is for display + archival. */
export const ArticleScoreRawSchema = z
  .object({
    dimension_scores: z.array(zDimension).min(1),
    findings: z.array(zFinding).default([]),
    risk_flags: z.array(zRiskFlag).default([]),
    limitations: z.array(zLimitation).default([]),
    summary: zSummary.default({
      strengths: [],
      main_weaknesses: [],
      conclusion: "",
      confidence: 0.5,
    }),
    comment: z.string().default(""),
    suggestions: z.array(z.string()).default([]),
  })
  .strict();

export type ArticleScoreRaw = z.infer<typeof ArticleScoreRawSchema>;

// ---------------------------------------------------------------------------
// 4. Engine — turns the raw LLM payload into the final article score.
// ---------------------------------------------------------------------------

export interface DimensionScore {
  id: string;
  name: string;
  weight: number;
  /** Mean of indicator scores (0-5). Stored for display. */
  indicator_mean: number;
  /** Dimension's slice of overall_score (0-100). */
  weighted_score: number;
}

export interface ComputedScore {
  /** Sum of dimension weighted scores, 0-100. Engine-computed, never trusted from the LLM. */
  overall_score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  /** Sum of applicable dimension weights — allows normalization if any dim was dropped. */
  applicable_weight: number;
  /** Sum of applicable dimensions that the LLM actually scored. */
  assessed_weight: number;
  coverage: number;
  dimension_scores: DimensionScore[];
}

/** Compute per-dimension + overall score from the raw payload. */
export function computeScore(raw: ArticleScoreRaw): ComputedScore {
  const requested = new Map(raw.dimension_scores.map((d) => [d.id, d]));

  const dimension_scores: DimensionScore[] = [];
  let applicable_weight = 0;
  let assessed_weight = 0;
  let weighted_total = 0;

  for (const def of PROFILE) {
    applicable_weight += def.weight;
    const got = requested.get(def.id);
    if (!got) continue;

    const indWeight = new Map(def.indicators.map((i) => [i.id, i.weight]));
    let indWeightSum = 0;
    let weightedSum = 0;
    let indicatorCount = 0;
    let indicator_total = 0;
    for (const ind of got.indicators) {
      const w = indWeight.get(ind.id);
      if (w === undefined) continue;
      indWeightSum += w;
      weightedSum += w * ind.score;
      indicatorCount += 1;
      indicator_total += ind.score;
    }
    if (indWeightSum === 0) continue;

    const mean_0_5 = indicator_total / Math.max(1, indicatorCount);
    const dim_0_5 = weightedSum / indWeightSum; // dimension's mean indicator score
    // Slice = dim_weight * (dim_mean / 5).
    const slice = def.weight * (dim_0_5 / 5);
    weighted_total += slice;
    assessed_weight += def.weight;
    dimension_scores.push({
      id: def.id,
      name: def.name,
      weight: def.weight,
      indicator_mean: mean_0_5,
      weighted_score: round1(slice),
    });
  }

  // Coverage on assessed weight; overall on the applicable weight basis
  // (a dropped dimension drops its slice from the numerator AND the
  // denominator — but here we always run all 8 dims, so the rare case
  // where the LLM skips one still reads as a coverage gap).
  const normDenom = assessed_weight > 0 ? assessed_weight : applicable_weight;
  const overall = normDenom > 0 ? (weighted_total * 100) / normDenom : 0;

  return {
    overall_score: round1(overall),
    grade: gradeFor(overall),
    applicable_weight,
    assessed_weight,
    coverage:
      applicable_weight > 0
        ? round1((assessed_weight / applicable_weight) * 100)
        : 0,
    dimension_scores,
  };
}

/** True when the article passes the bar. A Critical finding always
 *  blocks — the numeric score alone never certifies a Critical-defect
 *  draft. */
export function passesBar(
  score: ComputedScore,
  riskFlags: { severity: Severity }[],
  hasBlockedFindings: boolean,
): { passing: boolean; reason: string } {
  if (hasBlockedFindings) {
    return {
      passing: false,
      reason: "a Critical finding sits in risk_flags",
    };
  }
  return { passing: true, reason: "" };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ---------------------------------------------------------------------------
// 5. The score object the rest of the system sees.
// ---------------------------------------------------------------------------

export interface ArticleScore {
  profile_id: string;
  raw: ArticleScoreRaw;
  computed: ComputedScore;
  /** True when overall_score ≥ minScore AND no Critical risk_flag. */
  passing: boolean;
  /** Top-level `comment` for the drafter feedback block. */
  comment: string;
  suggestions: string[];
  /** Total computed overall_score (0-100). Convenience field — same as `computed.overall_score`. */
  total: number;
  /** The overall score of EACH judgment, when more than one was taken.
   *  The spread is the judge's noise on this draft (measured: ±1.9
   *  points on one article) — it belongs in the report, because a
   *  score without it looks more certain than it is. */
  samples?: number[] | undefined;
  /** Serving judge provider + token spend, stamped by `scoreArticle`
   *  (2026-10-26 cross-model design: judge spend was previously dropped
   *  on the floor, so loop totals under-counted the review cost). */
  judge?: {
    providerName: string;
    usage: { input: number; output: number };
    /** What the judge call did on the wire — requests, streams,
     *  discarded header-timeout retries, wall clock. */
    telemetry?: ProviderTelemetry;
  };
}

/** Merge N judgments of the SAME draft into one scorecard.
 *
 *  The per-indicator scores are averaged — the engine computes the
 *  weighted score from them, so averaging there IS averaging the
 *  score. The findings, comment, suggestions and risk flags come from
 *  the MEDIAN judgment: the middle one, not the luckiest and not the
 *  unluckiest. Averaging findings would invent defects no judge raised
 *  and hide ones they did.
 *
 *  The token spend and the wire telemetry are SUMMED: an averaged score
 *  that hid two calls' worth of cost would be a lie in the run
 *  record. */
export function mergeScores(samples: ArticleScore[]): ArticleScore {
  const first = samples[0];
  if (first === undefined) throw new Error("mergeScores needs a sample");
  if (samples.length === 1) return first;

  const sorted = [...samples].sort(
    (a, b) => a.computed.overall_score - b.computed.overall_score,
  );
  const median = sorted[Math.floor((sorted.length - 1) / 2)]!;

  // Per-indicator averages, keyed by dimension then indicator.
  const dims = new Map<
    string,
    Map<string, { sum: number; n: number; reason: string }>
  >();
  for (const s of samples) {
    for (const d of s.raw.dimension_scores) {
      const inds = dims.get(d.id) ?? new Map();
      dims.set(d.id, inds);
      for (const i of d.indicators) {
        const cur = inds.get(i.id) ?? { sum: 0, n: 0, reason: i.reason };
        cur.sum += i.score;
        cur.n += 1;
        inds.set(i.id, cur);
      }
    }
  }
  const dimension_scores = [...dims.entries()].map(([id, inds]) => ({
    id: id as ArticleScoreRaw["dimension_scores"][number]["id"],
    indicators: [...inds.entries()].map(([iid, v]) => ({
      id: iid,
      score: v.sum / v.n,
      reason: v.reason,
    })),
  }));

  const raw: ArticleScoreRaw = {
    ...median.raw,
    dimension_scores,
  };
  const computed = computeScore(raw);
  const hasBlocked = raw.risk_flags.some((rf) => rf.severity === "Critical");
  const { passing } = passesBar(computed, raw.risk_flags, hasBlocked);

  const judge = median.judge
    ? {
        providerName: median.judge.providerName,
        usage: samples.reduce(
          (sum, s) => ({
            input: sum.input + (s.judge?.usage.input ?? 0),
            output: sum.output + (s.judge?.usage.output ?? 0),
          }),
          { input: 0, output: 0 },
        ),
        ...(samples.some((s) => s.judge?.telemetry !== undefined)
          ? {
              telemetry: addTelemetry(
                undefined,
                samples.reduce<ProviderTelemetry | undefined>(
                  (acc, s) => addTelemetry(acc, s.judge?.telemetry),
                  undefined,
                ),
              ),
            }
          : {}),
      }
    : undefined;

  return {
    ...median,
    raw,
    computed,
    passing,
    total: computed.overall_score,
    // The individual judgments, so the report can show the spread the
    // average was taken over.
    samples: samples.map((s) => s.computed.overall_score),
    ...(judge !== undefined ? { judge } : {}),
  };
}

/** How much a revision must move the score to count as progress.
 *
 *  The judge's noise on one draft is ±2.5 points (measured: 85.8 /
 *  88.0 / 88.8 / 90.8 for four judgments of the same article). A gain
 *  smaller than that is indistinguishable from the dice moving, so
 *  treating it as progress (or as regression) is reading noise. */
export const IMPROVEMENT_MARGIN = 1.0;

/** How many fact-check claims are researched at once. A judgment can
 *  flag four claims in one round; each is its own web search and model
 *  call, and nothing is shared between them. */
const FACT_CHECK_POOL = 4;

/** The loop's fact check (improvement #3): one research call per unique
 *  FACT_* claim, remembered for the caller's lifetime. A research failure
 *  degrades to empty notes — the reviser then softens the claim instead
 *  of citing something new — and research must never kill the loop.
 *
 *  The uncached claims are researched TOGETHER (2026-11-25): each call is
 *  a web search plus a full research-agent answer — measured at 3.5–4
 *  minutes each — and one judgment can flag four, which serially was a
 *  14-minute silence between an attempt and the next. The notes still
 *  come back in CLAIM order, so the reviser sees what it always saw. */
export interface FactChecker {
  /** Every claim's notes, in claim order; undefined when there are none. */
  notesFor(findings: ReviseFinding[]): Promise<ResearchNote[] | undefined>;
  /** The notes a claim was verified with — empty when it was not. */
  verifiedFor(claim: string): ResearchNote[];
}

export function createFactChecker(
  research: (claims: string[]) => Promise<ResearchNote[]>,
): FactChecker {
  const cache = new Map<string, ResearchNote[]>();
  return {
    async notesFor(findings) {
      const claims = [
        ...new Set(
          findings
            .filter((f) => f.code.startsWith("FACT_"))
            .map((f) => f.quote.trim()),
        ),
      ].filter((c) => c.length > 0);
      if (claims.length === 0) return undefined;
      const uncached = claims.filter((claim) => !cache.has(claim));
      let nextClaim = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const claim = uncached[nextClaim++];
          if (claim === undefined) return;
          let notesForClaim: ResearchNote[] = [];
          try {
            notesForClaim = await research([claim]);
          } catch {
            notesForClaim = []; // degrade, never throw
          }
          cache.set(claim, notesForClaim);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(FACT_CHECK_POOL, uncached.length) }, () =>
          worker(),
        ),
      );
      const notes = claims.flatMap((claim) => cache.get(claim) ?? []);
      return notes.length > 0 ? notes : undefined;
    },
    verifiedFor: (claim) => cache.get(claim) ?? [],
  };
}

/** The defect load of a scorecard: Critical findings dominate, then
 *  Major, then Moderate; Minor findings are a whisper but still count
 *  as progress.
 *
 *  This is the signal the ladder follows instead of the raw score:
 *  "the defects shrank" is far less noisy than "the number moved". */
export function defectLoad(score: ArticleScore | null | undefined): number {
  if (score === null || score === undefined) return Number.POSITIVE_INFINITY;
  return score.raw.findings.reduce((sum, f) => {
    if (f.severity === "Critical") return sum + 3;
    if (f.severity === "Major") return sum + 2;
    if (f.severity === "Moderate") return sum + 1;
    return sum + 0.5;
  }, 0);
}

// ---------------------------------------------------------------------------
// 6. Evidence review (pass 4 in the prompt's procedure).
// ---------------------------------------------------------------------------

/** Strip findings whose quote does not appear in the article. The
 *  LLM may invent a quote under load; the engine catches it before
 *  the writer sees a phantom defect. Quoted substring ≥ 6 chars or
 *  shorter quotes that appear exactly. */
export function dropHallucinatedQuotes(
  findings: z.infer<typeof zFinding>[],
  markdown: string,
): { kept: z.infer<typeof zFinding>[]; dropped: string[] } {
  const kept: z.infer<typeof zFinding>[] = [];
  const dropped: string[] = [];
  for (const f of findings) {
    const q = f.location.quote;
    if (q.length < 6) {
      // Too short to verify reliably — accept only as a hint,
      // mark for external check. Still kept, not "dropped".
      kept.push({ ...f, verification_status: "needs_external_check" });
      continue;
    }
    if (markdown.includes(q)) {
      kept.push(f);
    } else {
      dropped.push(f.id);
    }
  }
  return { kept, dropped };
}

// ---------------------------------------------------------------------------
// 7. Public API — `scoreArticle`, `runScoredDraft`, `render...`
// ---------------------------------------------------------------------------

/** Body lives in `packages/prompts/prompts/draft-article-review.md` — edit it there. */
export const ARTICLE_REVIEW_SYSTEM_PROMPT = loadPrompt("draft-article-review");

/** The task the article was commissioned to fill. Dimension H
 *  (Instruction Compliance, weight 8) can only be scored when the judge
 *  can see what was actually asked. It could not: the judge received the
 *  article alone, so H always scored 0 and the 90/100 bar was
 *  unreachable by construction (max 92, and passing needed 97.8% of the
 *  rest). These fields close that gap — the drafter already had them. */
export interface ReviewTaskSpec {
  topic: string;
  audience?: string | undefined;
  language?: string | undefined;
  durationSec?: number | undefined;
  /** Extra constraints the operator passed (e.g. `--style`, `--bgm`). */
  constraints?: string | undefined;
}

/** What the judge is shown.
 *
 *  The review used to pass `markdown.slice(0, 12000)`. A finished
 *  article is routinely longer than that — the en-US rewrite was 36,658
 *  chars — so the judge read a prefix that stopped mid-word and then
 *  reported the truncation as a CONTENT defect: "Section 10 ends
 *  mid-sentence… the article never finishes", filed Critical, and
 *  dragged the score down with it. It happened on both drafts and it is
 *  not something a writer can fix; only the judge can see more.
 *
 *  Truncation is still a guard against a runaway draft, but it is now
 *  (a) far above any real article and (b) LOUD: when the tail is cut,
 *  the judge is told the article was cut and must not treat the cut as
 *  the author's failure to write. */
const JUDGE_ARTICLE_LIMIT = 120_000;

function judgeableArticle(markdown: string): string {
  if (markdown.length <= JUDGE_ARTICLE_LIMIT) return markdown;
  const kept = markdown.slice(0, JUDGE_ARTICLE_LIMIT);
  const omitted = markdown.length - JUDGE_ARTICLE_LIMIT;
  return `${kept}

---

[NOTE: the article above was truncated for length — ${omitted} more characters were withheld from you. Do NOT report the cut as a structural defect, a missing section, or an unfinished sentence. Judge only what you were given, and if you cannot verify a finding from this excerpt, mark it unverified.]`;
}

export function buildArticleReviewMessages(
  markdown: string,
  channelProfile?: string,
  task?: ReviewTaskSpec,
): {
  role: "system" | "user";
  content: string;
}[] {
  // Without a task spec the judge must still be told to mark H as
  // not-assessed rather than inventing a requirement it cannot see.
  const brief = task
    ? [
        "## Commissioned task",
        "",
        `- topic: ${task.topic}`,
        task.audience ? `- target audience: ${task.audience}` : null,
        task.language ? `- narration language: ${task.language}` : null,
        task.durationSec
          ? `- target duration: ${task.durationSec} seconds`
          : null,
        task.constraints
          ? `- additional constraints: ${task.constraints}`
          : null,
        "",
        "Score dimension H against THIS task. If a field is absent, judge only what is present and mark the rest `not_assessed`.",
      ]
        .filter((l) => l !== null)
        .join("\n")
    : "## Commissioned task\n\n(unknown — the judge was not given the task. Mark H1-H3 `not_assessed`; do not assume a requirement you cannot see.)";

  return [
    {
      role: "system",
      content: withChannelBlock(
        ARTICLE_REVIEW_SYSTEM_PROMPT,
        channelProfile,
        "review",
      ),
    },
    {
      role: "user",
      content: `${brief}\n\n## Article to judge\n\n${judgeableArticle(markdown)}\n\nProduce the score JSON.`,
    },
  ];
}

export class ArticleReviewError extends Error {
  override readonly cause: unknown;
  constructor(
    message: string,
    public readonly providerName: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "ArticleReviewError";
    this.cause = cause;
  }
}

/** Parse, evidence-check, and compute. Throws ArticleReviewError on
 *  provider failure or schema invalid; returns ArticleScore on success. */
export async function scoreArticle(
  markdown: string,
  provider: Provider,
  fallback?: Provider | null,
  channelProfile?: string,
  task?: ReviewTaskSpec,
): Promise<ArticleScore> {
  return scoreArticleWithMessages(
    markdown,
    buildArticleReviewMessages(markdown, channelProfile, task),
    provider,
    fallback,
  );
}

async function scoreArticleWithMessages(
  markdown: string,
  messages: ReturnType<typeof buildArticleReviewMessages>,
  provider: Provider,
  fallback?: Provider | null,
): Promise<ArticleScore> {
  const out = await chatWithFallback(provider, fallback ?? null, {
    messages,
    // No hidden reasoning — and ONLY here.
    //
    //  Measured on the 2026-11-13 article (MiniMax-M3): the judge wrote
    //  119,029 characters, of which 108,846 (91%) were thinking nobody
    //  reads. 31,916 output tokens and 161 s for a 10,183-character
    //  scorecard. With thinking off: 1,692 tokens, 9.5 s — and the same
    //  score (88.4 with reasoning, 88.8 without; four runs without
    //  reasoning spanned 85.8–90.8, so the spread is the judge's own
    //  noise, not the reasoning).
    //
    //  The DRAFT keeps its reasoning: without it the article comes out
    //  half-length (19 scenes / 215 s against a 480 s target, versus
    //  33 scenes / 480 s with reasoning) — the model plans the scene
    //  budget while it thinks.
    thinking: "disabled",
  });
  // CS-14: the judge's reasoning block carries a JSON sketch too —
  // extract it from the ANSWER, not from the thinking.
  const parsed = extractBalancedJson(stripReasoning(out.response.content));
  if (!parsed) {
    throw new ArticleReviewError(
      "no JSON object in judge response",
      out.provider,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(parsed);
  } catch (err) {
    throw new ArticleReviewError(
      `judge JSON parse failed: ${(err as Error).message}`,
      out.provider,
      err,
    );
  }
  const validated = ArticleScoreRawSchema.safeParse(raw);
  if (!validated.success) {
    throw new ArticleReviewError(
      `judge score schema invalid: ${validated.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
      out.provider,
      validated.error,
    );
  }
  const rawScore = validated.data;

  // Evidence review (pass 4 in the prompt's procedure) — drop
  // findings whose quote doesn't actually appear in the article.
  const { kept, dropped } = dropHallucinatedQuotes(rawScore.findings, markdown);
  const findings = kept;
  const riskFlags = rawScore.risk_flags.filter(
    (rf) =>
      rf.finding_ids.length === 0 ||
      rf.finding_ids.every((id) => findings.some((f) => f.id === id)),
  );

  const computed = computeScore({ ...rawScore, findings });
  const hasBlocked = riskFlags.some((rf) => rf.severity === "Critical");
  const { passing } = passesBar(computed, riskFlags, hasBlocked);

  return {
    profile_id: PROFILE_ID,
    raw: { ...rawScore, findings, risk_flags: riskFlags },
    computed,
    passing,
    comment: rawScore.comment,
    suggestions: rawScore.suggestions,
    total: computed.overall_score,
    judge: {
      providerName: out.provider,
      usage: out.response.usage,
      ...(out.response.telemetry !== undefined
        ? { telemetry: out.response.telemetry }
        : {}),
    },
  };
}

/** Sum of the three old axes — kept as a no-op so legacy callers
 *  that import `scoreTotal` keep compiling. Returns `total`. */
export function scoreTotal(s: { total: number }): number {
  return s.total;
}

// ---------------------------------------------------------------------------
// 8. Loop.
// ---------------------------------------------------------------------------

export interface ScoredAttempt {
  attempt: number;
  markdown: string;
  /** Structured article of this attempt — present for drafts and
   * revisions; the base the surgical reviser edits. */
  raw?: RawArticle;
  /** How this attempt was produced: a fresh draft, a surgical revision
   *  of an earlier attempt, a full regeneration with judge feedback, or
   *  the seed the loop started from. */
  mode?: "draft" | "revise" | "regenerate" | "seed";
  /** Why the hook hard gate rejected this attempt ("missing" = no
   *  `> **Hook** (≤20s):` line or empty text; "placeholder" = the
   *  drafter's "待编辑" filler survived). Set ⇒ the attempt is
   *  ineligible as final output and was never judged. */
  hookGate?: "missing" | "placeholder";
  score: ArticleScore | null;
  /** Why there is no score (judge failed) — absent when scored. */
  scoreError?: string;
  passing: boolean;
  usage: { input: number; output: number };
  /** Provider that served the GENERATION call — may differ from the
   *  configured one after a failover. */
  providerName: string;
  /** What the generation call did on the wire: HTTP requests issued,
   *  streams used, header-timeout retries (requests thrown away and
   *  re-issued), wall clock. The judge's own numbers ride on
   *  `score.judge.telemetry`. */
  telemetry?: ProviderTelemetry | undefined;
}

export interface ScoredDraftResult {
  /** Best-scoring candidate (first attempt wins ties). */
  markdown: string;
  /** Score of `markdown`; null when the judge never produced a score. */
  score: ArticleScore | null;
  attempts: ScoredAttempt[];
  /** True when attempt 1 was rejected and a later draft was chosen. */
  regenerated: boolean;
  /** True when the returned article met `minScore`. */
  passing: boolean;
  usage: { input: number; output: number };
  providerName: string;
  /** Provider the winning attempt's judge call was served by — may differ
   *  from `judgeProvider.name` after failover. */
  judgeProviderName: string;
  /** Judge token spend across ALL attempts (draft + judge now both
   *  visible; judge spend was previously untracked). */
  judgeUsage: { input: number; output: number };
}

export interface ScoredDraftOptions {
  /** Minimum overall_score (0-100) to accept. Default 70. */
  minScore?: number;
  /** Total number of draft attempts (not retries). Default 3. */
  maxAttempts?: number;
  /** How many INDEPENDENT judgments to average per draft.
   *
   *  The judge's noise on ONE draft is ±2.5 points — four judgments of
   *  the same article scored 85.8 / 88.0 / 88.8 / 90.8. A bar of 90
   *  sits INSIDE that band, so a single judgment cannot tell "this
   *  draft improved" from "the dice moved", and the loop ended up
   *  rewriting whole articles hoping for a lucky roll (the 2026-11-13
   *  run passed on a +7.6 jump from a blind rewrite).
   *
   *  Averaging shrinks the spread by √N and turns the score back into a
   *  usable signal. Two samples cost ~28 s and ~5k tokens — cheap since
   *  the judge stopped thinking (see the `thinking: "disabled"` request
   *  in `scoreArticle`).
   *
   *  Default 1 — the historical single-judgment behaviour. The CLI asks
   *  for 2 (`--judge-samples`, default 2): the noise is a property of
   *  the JUDGE, and the product path is where it has to be averaged
   *  away. Library callers that want the averaged score pass 2 (or
   *  more) explicitly. */
  judgeSamples?: number;
  /** Never regenerate — the seeded article belongs to a human and a
   *  regeneration would replace it wholesale. The draft loop uses a
   *  rewrite as its escape hatch; a revision has no such luxury, so the
   *  loop keeps the best revision and stops. */
  noRegenerate?: boolean;
  /** Start from an article that already exists, with findings that
   *  came from outside the judge (a `video review` report).
   *
   *  The seed is judged like any other attempt — the bar still applies
   *  — and the FIRST revision applies `findings`. The loop then
   *  continues with the judge's own findings, exactly as it would
   *  after any draft. */
  seed?: {
    /** The article the revision starts from. */
    markdown: string;
    /** The same article, structured — the reviser's base. */
    raw: RawArticle;
    /** The findings to apply in the first revision. */
    findings: ReviseFinding[];
  };
  /** Improvement #3 — verify FACT_* findings before the surgical
   *  reviser touches them. Called once per unique claim (cached), with
   *  the claim text; returns research notes the reviser may use INSTEAD
   *  of inventing sources. Failures degrade to “no notes” — research
   *  must never kill the revision loop. */
  research?: (claims: string[]) => Promise<ResearchNote[]>;
  /** Parallel best-of-N candidates per review round (2026-10-25 user
   *  directive). Each round launches up to N generate+judge pipelines
   *  concurrently and keeps the best; `maxAttempts` remains the TOTAL
   *  candidate budget, so the last round shrinks. N > 1 spends N×
   *  draft+judge tokens per round and caps wall time at one round's
   *  generation.
   *  Default (2026-10-25 user directive): 2 when duration ≥ 240 s,
   *  else 1. First-try pass rate at the 90-bar degrades with duration
   *  (measured: 300 s missed the bar 1/2 times, 90 s passed 2/2), and
   *  a missed bar used to cost a full serial regen (~20 min). */
  candidates?: number;
  /** Optional generator and failover for the first fresh round. */
  firstRound?: { provider: Provider; fallback: Provider | null };
  /** Judge provider — SHOULD differ from `provider` so scoring is
   *  cross-model (2026-10-26 design). Default: the generator provider
   *  itself, preserving the historical self-judge behavior for library
   *  callers; the CLI always passes a cross-model pick. */
  judgeProvider?: Provider;
  /** Fallback for the judge call. Default: the generator `fallback`. */
  judgeFallback?: Provider | null;
  /** Progress callback for CLI logging. May be async — the loop awaits
   *  it, so a callback that writes a run record is finished before the
   *  next attempt starts (a fire-and-forget write would be lost when
   *  the process exits). */
  onAttempt?: (a: ScoredAttempt, total: number) => void | Promise<void>;
}

function feedbackBlock(prev: ScoredAttempt, minScore: number): string {
  const s = prev.score;
  if (!s) return "";
  const lines: string[] = [
    `The previous draft scored ${s.computed.overall_score}/100 (grade ${s.computed.grade}, coverage ${s.computed.coverage}%) — below the acceptance bar of ${minScore}/100.`,
  ];
  const blockers = s.raw.risk_flags.filter((r) => r.severity === "Critical");
  if (blockers.length > 0) {
    lines.push(
      `Critical risk flags present (${blockers.map((r) => r.code).join(", ")}) — these block passing regardless of the numeric score.`,
    );
  }
  if (s.comment) lines.push(`Judge's main criticism: ${s.comment}`);
  if (s.suggestions.length > 0) {
    lines.push("Fix these specific points in the rewrite:");
    s.suggestions.forEach((x, i) => lines.push(`${i + 1}. ${x}`));
  }
  if (s.raw.findings.length > 0) {
    const majors = s.raw.findings.filter(
      (f) => f.severity === "Critical" || f.severity === "Major",
    );
    if (majors.length > 0) {
      lines.push("Critical / Major findings the rewrite must address:");
      for (const f of majors.slice(0, 5)) {
        lines.push(
          `- [${f.severity}] ${f.code} — ${f.description}${
            f.location.quote
              ? ` (evidence: "${f.location.quote.slice(0, 80)}…")`
              : ""
          }`,
        );
      }
    }
    // An unsupported claim the research could not verify: the rewrite
    // must soften it, not cite something new.
    if (majors.some((f) => f.code.startsWith("FACT_"))) {
      lines.push(NO_SOURCE_RULE);
    }
  }
  lines.push(
    "Rewrite the FULL article addressing these findings. Keep what worked; do not just touch it up cosmetically.",
  );
  return lines.join("\n");
}

/** Draft → score → (staged improvement until score ≥ minScore and no
 * Critical risk flag) → best candidate. Stages (2026-11 improvement #2):
 *
 * 1. Fresh round — up to `candidates` parallel generate+judge pipelines.
 * 2. REVISION rounds — surgical revision of the best rejected candidate
 *    (fix exactly the quoted findings, keep everything else verbatim).
 *    One draft+judge pair per round; converges without collateral damage
 *    to prose that already passed.
 * 3. REGENERATION rounds — the historical behavior: rewrite the whole
 *    article with judge feedback. Entered when the revision cannot run
 *    (no quotable findings / structure-only findings), when it fails, or
 *    when it stops improving the score — regeneration is the escape
 *    hatch, not the default, because it can regress passing prose.
 *
 * Never throws on quality — only `callDraft`/`callRevise` failures
 * propagate; a judge failure degrades to accepting the current draft
 * unreviewed. */
const HOOK_LINE_RE = /^>\s*\*\*Hook\*\*[^\n]*?[:：][ \t]*(.*)$/m;

export function hookGateProblem(markdown: string): "missing" | "placeholder" | null {
  const m = markdown.match(HOOK_LINE_RE);
  if (m === null) return "missing";
  const text = (m[1] ?? "").trim();
  if (text.length === 0) return "missing";
  if (text.includes("待编辑")) return "placeholder";
  return null;
}

const HOOK_GATE_FEEDBACK =
  '缺少可用的 Hook 行。article 必须在正文最前输出「> **Hook** (≤20s): 一句话钩子」，且钩子必须面向观众、可独立成立（它会被原样用作视频号动态描述与 Shorts hook），遵守 §Hook 的 payoff+question 标准：留下一个正文必须回答的问题。禁止占位符（如「待编辑」）与"今天我们来聊聊"式的元描述。';

export async function runScoredDraft(
  input: DraftInput,
  provider: Provider,
  fallback: Provider | null,
  opts: ScoredDraftOptions = {},
): Promise<ScoredDraftResult> {
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
  // 8 attempts (2026-10-18 user directive, paired with the A-grade bar):
  // few drafts clear 90 early, so the loop usually spends the full budget
  // and the best-scoring candidate is kept regardless of passing.
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 8);
  // Parallel best-of-N: each round launches up to `candidates`
  // generate+judge pipelines concurrently (see ScoredDraftOptions).
  // Default: 2 for films of 240 s or longer, 1 otherwise — measured
  // first-try miss rate at the bar concentrates on long articles.
  const candidates = Math.max(
    1,
    opts.candidates ?? (input.duration >= 240 ? 2 : 1),
  );
  // How many independent judgments to average per draft. The judge's
  // noise on ONE draft is ±2.5 points and the bar sits inside that
  // band, so a single judgment cannot tell progress from a lucky roll.
  // Default 1 (the historical single-judgment behaviour); the CLI asks
  // for 2.
  const judgeSamples = Math.max(1, opts.judgeSamples ?? 1);
  const judgeProvider = opts.judgeProvider ?? provider;
  const judgeFallback =
    opts.judgeFallback !== undefined ? opts.judgeFallback : fallback;

  const attempts: ScoredAttempt[] = [];
  const usage = { input: 0, output: 0 };
  const judgeUsage = { input: 0, output: 0 };
  let providerName = provider.name;
  let judgeProviderName = judgeProvider.name;
  let feedback: string | undefined;
  let attemptNo = 0;
  let round1Count = 0;

  /** One judgment of the draft, with the bounded single retry on parse
   *  breakdowns (ArticleReviewError) — used by both the draft and
   *  revision paths so neither can diverge on judge policy. A transient
   *  judge formatting hiccup used to abort the whole loop (2026-10-24,
   *  two confirmed occurrences); the retry is fixed at one —
   *  deterministic policy, no LLM-driven control flow. */
  const judgeOnce = async (
    markdown: string,
    messages: ReturnType<typeof buildArticleReviewMessages>,
  ): Promise<{
    score: ArticleScore | null;
    scoreError: string | undefined;
  }> => {
    let score: ArticleScore | null = null;
    let scoreError: string | undefined;
    for (let judgeTry = 1; judgeTry <= 2; judgeTry++) {
      try {
        score = await scoreArticleWithMessages(
          markdown,
          messages,
          judgeProvider,
          judgeFallback,
        );
        scoreError = undefined;
        break;
      } catch (err) {
        scoreError = (err as Error).message;
        const isJudgeError = err instanceof ArticleReviewError;
        if (!isJudgeError || judgeTry === 2) break;
      }
    }
    if (score?.judge) {
      judgeUsage.input += score.judge.usage.input;
      judgeUsage.output += score.judge.usage.output;
      judgeProviderName = score.judge.providerName;
    }
    return { score, scoreError };
  };

  /** N independent judgments of the same draft, averaged.
   *
   *  The per-indicator scores are averaged — the engine computes the
   *  weighted score from them, so averaging there is averaging the
   *  score itself. The findings, comment and suggestions come from the
   *  MEDIAN judgment: the middle one, not the luckiest and not the
   *  unluckiest. A judgment that broke (parse breakdown) is dropped;
   *  if none survives, the draft is unreviewed, exactly as before.
   *
   *  Every sample's tokens and telemetry are counted — an averaged
   *  score that hides two calls' worth of spend would be a lie in the
   *  run record. */
  const judgeMarkdown = async (
    markdown: string,
  ): Promise<{
    score: ArticleScore | null;
    scoreError: string | undefined;
  }> => {
    // The samples judge the same text independently, so they run
    // together. Serially they cost `judgeSamples` judge calls per
    // attempt — measured 2 × ~40 s, on every one of up to 8 attempts.
    const messages = buildArticleReviewMessages(
      markdown,
      input.channelProfile,
      {
        topic: input.topic,
        audience: input.audience,
        language: input.language,
        durationSec: input.duration,
      },
    );
    const outs = await Promise.all(
      Array.from({ length: judgeSamples }, () => judgeOnce(markdown, messages)),
    );
    const samples = outs.flatMap((out) =>
      out.score === null ? [] : [out.score],
    );
    const scoreError = outs.find((out) => out.score === null)?.scoreError;
    if (samples.length === 0) return { score: null, scoreError };
    return { score: mergeScores(samples), scoreError: undefined };
  };

  /** Findings a surgical revision can act on: a verbatim quote to
   *  target, and not a pure structure problem (reordering/removing
   *  sections is regeneration's job — the reviser must keep structure). */
  const quotableFindings = (
    s: ArticleScore,
    article?: RawArticle,
  ): ReviseFinding[] => {
    const base = s.raw.findings
      .filter(
        (f) =>
          f.location.quote.trim().length >= 2 &&
          !f.code.startsWith("STRUCTURE_"),
      )
      .map((f) => ({
        id: f.id,
        code: f.code,
        severity: f.severity,
        quote: f.location.quote,
        description: f.description,
        recommendation: f.recommendation,
      }));
    // The same claim lives in the prose section AND the scene
    // narration — target both, or the article contradicts itself.
    return article === undefined ? base : withDuplicateCopies(base, article);
  };

  /** One generate+judge pipeline. The attempt number is assigned
   *  synchronously on entry, so parallel candidates number 1..N in
   *  launch order while their awaits interleave. */
  const produce = async (
    generator: Provider,
    generatorFallback: Provider | null,
  ): Promise<ScoredAttempt> => {
    const n = ++attemptNo;
    const draftInput: DraftInput =
      feedback !== undefined ? { ...input, feedback } : input;
    const draft = await callDraft(
      draftInput,
      generator,
      generatorFallback ?? undefined,
    );
    usage.input += draft.usage.input;
    usage.output += draft.usage.output;
    providerName = draft.providerName;

    // Hook hard gate (2026-12-16 user rule: 必须在生成 article 时，生成
    // hook) — a hookless draft can never pass review, so it is rejected
    // before the judge and regenerated with HOOK_GATE_FEEDBACK.
    const gate = hookGateProblem(draft.markdown);
    if (gate !== null) {
      feedback = HOOK_GATE_FEEDBACK;
      mode = "regenerate";
      return {
        attempt: n,
        markdown: draft.markdown,
        ...(draft.raw !== undefined ? { raw: draft.raw } : {}),
        mode: "regenerate",
        hookGate: gate,
        score: null,
        passing: false,
        usage: draft.usage,
        providerName: draft.providerName,
        ...(draft.telemetry !== undefined
          ? { telemetry: draft.telemetry }
          : {}),
      };
    }

    const { score, scoreError } = await judgeMarkdown(draft.markdown);

    return {
      attempt: n,
      markdown: draft.markdown,
      raw: draft.raw,
      mode: feedback === undefined ? "draft" : "regenerate",
      score,
      ...(scoreError !== undefined ? { scoreError } : {}),
      // No score ≠ passing — it means unreviewed (judge broke); the
      // loop still accepts the draft below, but the report must not
      // claim a pass.
      passing:
        score !== null &&
        score.passing &&
        score.computed.overall_score >= minScore,
      usage: draft.usage,
      providerName: draft.providerName,
      ...(draft.telemetry !== undefined ? { telemetry: draft.telemetry } : {}),
    };
  };

  /** One surgical revise+judge pipeline off `reviseBase`. Returns null
   *  WITHOUT consuming an attempt when the revision is unusable (call
   *  failure, structure violated, or no-op output) — the caller falls
   *  back to regeneration instead of judging a dead revision. */
  const produceRevise = async (): Promise<ScoredAttempt | null> => {
    if (reviseBase === null || reviseBase.raw === undefined) return null;
    let rev;
    try {
      rev = await callRevise(
        {
          base: reviseBase.raw,
          baseMarkdown: reviseBase.markdown,
          findings: reviseFindings,
          ...(researchNotesBlock === undefined ? {} : researchNotesBlock),
          topic: input.topic,
          audience: input.audience,
          language: input.language,
          duration: input.duration,
          ...(input.channelProfile !== undefined
            ? { channelProfile: input.channelProfile }
            : {}),
        },
        provider,
        fallback ?? null,
      );
    } catch {
      // DraftError (parse breakdown after retry) — regenerate instead.
      return null;
    }
    usage.input += rev.usage.input;
    usage.output += rev.usage.output;
    providerName = rev.providerName;
    if (!rev.audit.structurePreserved || rev.markdown === reviseBase.markdown)
      return null;

    const { score, scoreError } = await judgeMarkdown(rev.markdown);
    const n = ++attemptNo;
    return {
      attempt: n,
      mode: "revise",
      markdown: rev.markdown,
      raw: rev.raw,
      score,
      ...(scoreError !== undefined ? { scoreError } : {}),
      passing:
        score !== null &&
        score.passing &&
        score.computed.overall_score >= minScore,
      usage: rev.usage,
      providerName: rev.providerName,
      ...(rev.telemetry !== undefined ? { telemetry: rev.telemetry } : {}),
    };
  };

  /** Strictly-higher replacement keeps the earlier candidate on ties —
   *  same tie behavior as the historical serial loop. */
  const betterScore = (a: ScoredAttempt, b: ScoredAttempt): ScoredAttempt => {
    const as = a.score?.computed.overall_score ?? -1;
    const bs = b.score?.computed.overall_score ?? -1;
    return bs > as ? b : a;
  };
  const bestSoFar = (): ScoredAttempt =>
    attempts.reduce(betterScore, attempts[0]!);

  // Stage routing state. `mode` starts at "revise": after a rejected
  // fresh round the next attempt is a surgical revision when the judge
  // left quotable findings; otherwise (or when the revision fails,
  // no-ops, or stops improving) the loop regenerates with feedback for
  // the remaining budget.
  let mode: "revise" | "regenerate" = "revise";
  let reviseBase: ScoredAttempt | null = null;
  let reviseFindings: ReviseFinding[] = [];
  let researchNotesBlock: { researchNotes: ResearchNote[] } | undefined;

  // The loop's fact check — none when the caller passed no research.
  const factChecker =
    opts.research === undefined ? null : createFactChecker(opts.research);

  /** Point the revision stage at a base + its quotable findings (and
   *  refresh the fact-check notes for them). Returns the base so callers
   *  assign `reviseBase` directly — keeping TS's flow analysis honest
   *  about the variable's type.
   *
   *  Two guarantees ride along:
   *
   *  - The same claim lives in TWO places (the prose section and the
   *    scene narration). The revision targets both, or the article ends
   *    up contradicting itself.
   *  - A FACT_* finding whose claim the research could NOT verify gets
   *    the no-source rule stated on it. Without it the reviser invents
   *    a citation ("余世存在《时间之书》里写过" — a book nobody
   *    supplied). */
  const prepareRevision = async (
    base: ScoredAttempt,
    findings: ReviseFinding[],
  ): Promise<ScoredAttempt> => {
    reviseBase = base;
    const notes =
      factChecker === null ? undefined : await factChecker.notesFor(findings);
    researchNotesBlock =
      notes === undefined ? undefined : { researchNotes: notes };
    reviseFindings = findings.map((f) => {
      if (!f.code.startsWith("FACT_")) return f;
      if (
        factChecker !== null &&
        factChecker.verifiedFor(f.quote.trim()).length > 0
      ) {
        return f;
      }
      return guardUnverifiedFact(f);
    });
    return base;
  };

  for (let round = 1; attempts.length < maxAttempts; round++) {
    // The SEED path (2026-11): start from an article that already
    // exists and a set of findings that came from OUTSIDE the judge
    // (a `video review` report). The seed is judged like any other
    // attempt — the bar still applies — and the first revision applies
    // the external findings. After that the loop behaves normally: the
    // judge's own findings take over, and a stalled revision still
    // escapes into a regeneration.
    if (round === 1 && opts.seed !== undefined) {
      const seed = opts.seed;
      const { score, scoreError } = await judgeMarkdown(seed.markdown);
      const attempt: ScoredAttempt = {
        attempt: ++attemptNo,
        markdown: seed.markdown,
        raw: seed.raw,
        mode: "seed",
        score,
        ...(scoreError !== undefined ? { scoreError } : {}),
        passing:
          score !== null &&
          score.passing &&
          score.computed.overall_score >= minScore,
        usage: { input: 0, output: 0 },
        // The seed is an article that already existed — no generation
        // call was made for it, so there is no provider to name.
        providerName: provider.name,
      };
      attempts.push(attempt);
      await opts.onAttempt?.(attempt, maxAttempts);
      if (score === null) break; // judge broke — no basis to iterate
      if (attempt.passing) break; // the seed already clears the bar
      if (seed.findings.length === 0) {
        // Nothing to apply — fall through to the normal loop.
        if (opts.noRegenerate === true) break;
        mode = "regenerate";
        feedback = feedbackBlock(attempt, minScore);
        continue;
      }
      reviseFindings = seed.findings;
      reviseBase = await prepareRevision(attempt, seed.findings);
      continue;
    }

    if (round > 1 && mode === "revise") {
      const rev = await produceRevise();
      if (rev === null) {
        // The revision was unusable. A seeded revision cannot fall back
        // to a regeneration (that would replace the human's article) —
        // it keeps what it has.
        if (opts.noRegenerate === true) break;
        mode = "regenerate";
        feedback = feedbackBlock(bestSoFar(), minScore);
        continue;
      }
      attempts.push(rev);
      await opts.onAttempt?.(rev, maxAttempts);
      if (rev.score === null) break; // judge broke — no basis to iterate
      if (rev.passing) break;
      if (attempts.length >= maxAttempts) break;
      const baseScore = reviseBase?.score?.computed.overall_score ?? -1;
      const gained = rev.score.computed.overall_score - baseScore;
      const baseLoad = defectLoad(reviseBase?.score);
      const revLoad = defectLoad(rev.score);
      // Progress is "the defects shrank" OR "the score moved by more
      // than the noise". The old test — "did the score go up?" — read
      // the dice: a revision that genuinely improved by one point
      // looked like a regression, and the loop threw the draft away
      // for a blind rewrite that might roll higher (2026-11-13: the
      // run passed on a +7.6 jump from exactly such a rewrite).
      const improved =
        gained > IMPROVEMENT_MARGIN ||
        (Number.isFinite(baseLoad) && revLoad < baseLoad);
      if (improved) {
        // Still working — keep refining this lineage. A surgical
        // revision preserves the prose that already passed; a blind
        // rewrite throws it away.
        const nextFindings = quotableFindings(rev.score, rev.raw);
        if (nextFindings.length === 0) {
          // The defects are gone but the score is still short — the
          // judge found nothing left to grip. The escape hatch is the
          // blind rewrite, and it carries the BEST attempt's feedback:
          // the drafter needs to know what was wrong with the article,
          // not only how low it scored.
          if (opts.noRegenerate === true) break;
          mode = "regenerate";
          feedback = feedbackBlock(bestSoFar(), minScore);
        } else {
          reviseBase = await prepareRevision(rev, nextFindings);
        }
      } else {
        // Nothing improved: the defects did not shrink and the score
        // did not move beyond the noise. Now a blind rewrite is the
        // honest escape — and with averaged scores its luck is diluted
        // too.
        if (opts.noRegenerate === true) break;
        mode = "regenerate";
        feedback = feedbackBlock(bestSoFar(), minScore);
      }
      continue;
    }

    // Fresh (round 1) or regeneration fan-out — parallel best-of-N.
    const size = Math.min(candidates, maxAttempts - attempts.length);
    const { provider: generator, fallback: generatorFallback } = (round === 1
      ? opts.firstRound
      : undefined) ?? { provider, fallback };
    const settled = await Promise.allSettled(
      Array.from({ length: size }, () => produce(generator, generatorFallback)),
    );
    const fulfilled = settled
      .filter(
        (s): s is PromiseFulfilledResult<ScoredAttempt> =>
          s.status === "fulfilled",
      )
      .map((s) => s.value);
    // Every candidate failed at the provider level — the historical serial
    // loop propagated callDraft errors, so keep that when nothing survived.
    if (fulfilled.length === 0)
      throw (settled[0] as PromiseRejectedResult).reason;
    attempts.push(...fulfilled);
    if (round === 1) round1Count = fulfilled.length;
    for (const e of fulfilled) await opts.onAttempt?.(e, maxAttempts);

    const roundBest = fulfilled.reduce(betterScore, fulfilled[0]!);

    if (roundBest.hookGate !== undefined) {
      if (attempts.length >= maxAttempts) break;
      continue;
    }

    // Judge broke on every candidate: no basis to iterate — accept.
    if (roundBest.score === null) break;
    if (roundBest.passing) break;

    // Budget spent: no point asking for another rewrite.
    if (attempts.length >= maxAttempts) break;

    if (round === 1) {
      reviseFindings = quotableFindings(roundBest.score, roundBest.raw);
      if (roundBest.raw !== undefined && reviseFindings.length > 0) {
        reviseBase = await prepareRevision(roundBest, reviseFindings);
      } else {
        // Nothing a surgical pass can grip (structure-only findings,
        // unquotable findings, or no structured base) — regenerate.
        mode = "regenerate";
      }
    }
    if (mode === "regenerate") feedback = feedbackBlock(roundBest, minScore);
  }

  // Best wins, period: after the final attempt the top-scoring candidate is
  // returned even when nothing passed the bar (user directive 2026-10-18 —
  // "after 8 times, use the top score one, no matter what"). `passing` is
  // reported honestly alongside; selection itself is score-only.
  // maxAttempts ≥ 1 ⇒ the loop ran at least once.
  //
  // The SEED is the exception: it is the baseline the revision started
  // from, not a candidate. The review's findings were asked for, so the
  // winner is the best REVISION — a revision that scores lower than the
  // seed still ships (the score is reported, not obeyed). With no
  // revision at all, the seed is the article.
  const ranked: ScoredAttempt[] =
    opts.seed === undefined
      ? attempts
      : attempts.filter((a) => a.mode !== "seed");
  const eligible = ranked.filter((a) => a.hookGate === undefined);
  let best: ScoredAttempt;
  if (eligible.length > 0) {
    best = eligible.reduce(betterScore, eligible[0]!);
  } else {
    const ungated = attempts.filter((a) => a.hookGate === undefined);
    if (ungated.length === 0)
      throw new Error(
        `hook gate rejected every candidate (${attempts.length} attempt[s]): ${HOOK_GATE_FEEDBACK}`,
      );
    best = ungated.reduce(betterScore, ungated[0]!);
  }
  // "Regenerated" means the shipped draft came from a feedback round —
  // candidates within round 1 are siblings, not regenerations.
  const regenerated =
    attempts.length > 1 && attempts.indexOf(best) >= round1Count;
  return {
    markdown: best.markdown,
    score: best.score,
    attempts,
    regenerated,
    passing: best.passing,
    usage,
    providerName,
    // The winning attempt's judge provenance; fall back to the last
    // attempt's (or the configured name when the judge never scored).
    judgeProviderName: best.score?.judge?.providerName ?? judgeProviderName,
    judgeUsage,
  };
}

// ---------------------------------------------------------------------------
// 9. Reporting.
// ---------------------------------------------------------------------------

/** Serialize the loop outcome to the `article-review.yaml` sidecar.
 *  Rich format: per-dimension weighted scores, severity-tagged
 *  findings, risk_flags, limitations, and the drafter's `comment` +
 *  `suggestions`. */
export function renderArticleReviewYaml(
  result: ScoredDraftResult,
  meta: { project: string; threshold: number; language: string },
): string {
  const esc = (s: string): string =>
    /[:#\n{}[\],&*?|>'"%@`]/.test(s) ? JSON.stringify(s) : s;
  const lines: string[] = [
    `project: ${esc(meta.project)}`,
    `language: ${meta.language}`,
    `profile: ${PROFILE_ID}`,
    `judge_model: ${esc(result.judgeProviderName)}`,
    `threshold: ${meta.threshold}`,
    `attempts_used: ${result.attempts.length}`,
    `passing: ${result.passing}`,
  ];
  // The judge's spread on the winning draft: the score is the MEAN of
  // these judgments, and a report that hides the spread makes a noisy
  // score look certain.
  const sampleScores = result.score?.samples ?? [];
  if (sampleScores.length > 1) {
    lines.push(
      `judge_samples: ${sampleScores.length}`,
      `judge_sample_scores: [${sampleScores.join(", ")}]`,
    );
  }
  if (result.score) {
    lines.push(
      `final_overall: ${result.score.computed.overall_score}`,
      `final_grade: ${result.score.computed.grade}`,
      `final_coverage: ${result.score.computed.coverage}`,
    );
  } else {
    lines.push(
      `final_overall: null`,
      `final_grade: null`,
      `final_coverage: null`,
    );
  }
  lines.push(`attempts:`);
  for (const a of result.attempts) {
    lines.push(`  - attempt: ${a.attempt}`);
    lines.push(`    mode: ${a.mode ?? "draft"}`);
    if (a.score) {
      lines.push(
        `    overall: ${a.score.computed.overall_score}`,
        `    grade: ${a.score.computed.grade}`,
        `    coverage: ${a.score.computed.coverage}`,
        `    passing: ${a.passing}`,
        `    dimensions:`,
      );
      for (const d of a.score.computed.dimension_scores) {
        lines.push(
          `      - id: ${d.id}`,
          `        name: ${esc(d.name)}`,
          `        weight: ${d.weight}`,
          `        indicator_mean: ${d.indicator_mean}`,
          `        weighted_score: ${d.weighted_score}`,
        );
      }
      if (a.score.raw.findings.length > 0) {
        lines.push(`    findings:`);
        for (const f of a.score.raw.findings) {
          lines.push(
            `      - id: ${esc(f.id)}`,
            `        code: ${esc(f.code)}`,
            `        severity: ${f.severity}`,
            `        dimension_ids: [${f.dimension_ids.map((x) => esc(x)).join(", ")}]`,
            `        indicator_ids: [${f.indicator_ids.map((x) => esc(x)).join(", ")}]`,
            `        quote: ${esc(f.location.quote)}`,
            `        description: ${esc(f.description)}`,
            `        impact: ${esc(f.impact)}`,
            `        recommendation: ${esc(f.recommendation)}`,
            `        confidence: ${f.confidence}`,
            `        verification_status: ${f.verification_status}`,
          );
        }
      }
      if (a.score.raw.risk_flags.length > 0) {
        lines.push(`    risk_flags:`);
        for (const r of a.score.raw.risk_flags) {
          lines.push(
            `      - code: ${esc(r.code)}`,
            `        severity: ${r.severity}`,
            `        finding_ids: [${r.finding_ids.map((x) => esc(x)).join(", ")}]`,
          );
        }
      }
      if (a.score.raw.limitations.length > 0) {
        lines.push(`    limitations:`);
        for (const l of a.score.raw.limitations) {
          lines.push(
            `      - code: ${esc(l.code)}`,
            `        description: ${esc(l.description)}`,
            `        affected_dimensions: [${l.affected_dimensions.map((x) => esc(x)).join(", ")}]`,
          );
        }
      }
      lines.push(`    comment: ${esc(a.score.comment)}`);
      if (a.score.suggestions.length > 0) {
        lines.push(`    suggestions:`);
        for (const s of a.score.suggestions) lines.push(`      - ${esc(s)}`);
      }
    } else {
      lines.push(
        `    score: null`,
        `    error: ${esc(a.scoreError ?? "unknown")}`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}
