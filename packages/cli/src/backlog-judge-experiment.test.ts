import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { inspectDecision } from "./decision-inspect.js";
import {
  buildExperimentRequest,
  rankExperiment,
  runBacklogJudgeExperiment,
} from "./backlog-judge-experiment.js";

vi.mock("./decision-inspect.js", () => ({ inspectDecision: vi.fn() }));

describe("backlog judge experiment", () => {
  const ideas = [
    { id: "a", title: "Strong, but one weak axis", note: "" },
    { id: "b", title: "Balanced", note: "Opening — Payoff" },
    { id: "c", title: "Repeated", note: "" },
  ];
  const values = (
    title: number,
    retention: number,
    payoff: number,
    duplicate = 0,
  ) => ({
    click: title,
    retention,
    payoff,
    duplicate,
  });

  it("builds one shared request with separate score axes and a duplicate check per idea", () => {
    const request = buildExperimentRequest(ideas, ["Earlier film"]);
    expect(request.questions).toHaveLength(12);
    expect(request.questions[4]).toMatchObject({
      id: "click_2",
      kind: "score",
    });
    expect(request.questions[7]).toMatchObject({
      id: "duplicate_2",
      kind: "noul",
    });
    expect(request.input[0]?.text).toContain('"opening_pitch":"Opening"');
    expect(request.input[0]?.text).toContain('"payoff_pitch":"Payoff"');
    expect(request.input[0]?.text).toContain("Earlier film");
  });

  it("averages providers and keeps weak or flagged ideas out of the stable top five", () => {
    const ranking = rankExperiment(ideas, {
      google: [values(2, 0.7, 2), values(1.7, 1, 1.5), values(2, 2, 2, 0.8)],
      openai: [values(2, 0.9, 2), values(1.9, 1.4, 1.5), values(2, 2, 2, 0.9)],
    });
    expect(
      ranking.map(({ id, status, stable }) => [id, status, stable]),
    ).toEqual([
      ["b", "shortlist", true],
      ["c", "duplicate", false],
      ["a", "revise", false],
    ]);
    expect(ranking[0]?.score).toBeCloseTo(4.59);
    expect(ranking[2]?.combined.retention).toBeCloseTo(0.8);
  });

  it("flags one provider's duplication warning for review", () => {
    const ranking = rankExperiment(ideas.slice(0, 1), {
      google: [values(2, 2, 2, 0.85)],
      openai: [values(2, 2, 2, 0.1)],
    });
    expect(ranking[0]).toMatchObject({ status: "verify", stable: false });
  });

  it("lets one judge's vote stand when the other did not answer", () => {
    const ranking = rankExperiment(ideas, {
      google: [values(2, 0.7, 2), values(1.7, 1, 1.5), values(2, 2, 2, 0.8)],
    });
    expect(ranking.map(({ id, status }) => [id, status])).toEqual([
      ["b", "shortlist"],
      ["c", "duplicate"],
      ["a", "revise"],
    ]);
    expect(ranking[0]?.score).toBeCloseTo(4.29);
    // The absent judge leaves no ratings behind — nothing to average with.
    expect(ranking[0]?.google).toEqual(values(1.7, 1, 1.5));
    expect(ranking[0]?.openai).toBeUndefined();
  });

  it("refuses to rank when no judge answered", () => {
    expect(() => rankExperiment(ideas, {})).toThrow(/at least one judge/);
  });
});

type Judge = "google" | "openai";

/** Every answer a judge gives for idea 1: 1.5 on each axis, 10% duplicate. */
const answered = ["click", "retention", "payoff", "duplicate"].map((axis) => ({
  questionId: `${axis}_1`,
  answer: "1.5",
  confidence: 0.8,
  confidenceSource: "native",
  error: null,
  value:
    axis === "duplicate"
      ? { kind: "noul" as const, probability: 0.1 }
      : { kind: "score" as const, score: 1.5, legend: {} },
}));

interface Outcome {
  serving: Judge[];
  code: number;
  missing: Judge[];
  throws: Judge | undefined;
}

const outcomes: Outcome[] = [
  { serving: ["google", "openai"], code: 0, missing: [], throws: undefined },
  { serving: ["google"], code: 0, missing: ["openai"], throws: undefined },
  { serving: ["openai"], code: 0, missing: ["google"], throws: undefined },
  { serving: [], code: 1, missing: ["google", "openai"], throws: undefined },
  // A call that dies on the wire (timeout, connection reset) is the same
  // outage as a quota wall: that judge is dropped, not the run.
  { serving: ["google"], code: 0, missing: ["openai"], throws: "openai" },
];

it.each(outcomes)(
  "ranks with whichever judges answer (serving=$serving)",
  async ({ serving, code, missing, throws }) => {
    const root = mkdtempSync(path.join(tmpdir(), "judge-test-"));
    let reportPath: string | undefined;
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("OPENAI_API_KEY", "test");
    vi.stubEnv("GEMINI_API_KEY", "test");
    const requests: string[] = [];
    try {
      writeFileSync(path.join(root, "pnpm-workspace.yaml"), "");
      const backlog = JSON.stringify({
        schema: "backlog/1",
        ideas: [
          {
            id: "a",
            topic: "<Example>",
            status: "idea",
            source: "manual",
            created: "2026-11-27",
          },
        ],
      });
      const backlogPath = path.join(root, "backlog.yaml");
      writeFileSync(backlogPath, backlog);
      vi.mocked(inspectDecision).mockImplementation(
        async ({ requestPath, provider }) => {
          requests.push(requestPath);
          const name = provider?.name ?? "";
          if (throws === name) throw new Error("socket hang up");
          return {
            answers: serving.includes(name as Judge) ? answered : [],
            provider: name,
            model: name,
            usage: { input: 0, output: 0 },
            latencyMs: 0,
            error: null,
            attachments: [],
          };
        },
      );

      expect(await runBacklogJudgeExperiment({ cwd: root, json: true })).toBe(
        code,
      );
      // Every judge with a key is asked; a silent one must not silence the rest.
      expect(requests).toHaveLength(2);
      expect(requests[0]).toBe(requests[1]);
      expect(readFileSync(backlogPath, "utf8")).toBe(backlog);
      if (code === 1) {
        expect(output).not.toHaveBeenCalled();
        const failed = errors.mock.calls
          .map((call) => String(call[0]))
          .find((line) => line.includes("experiment failed"));
        expect(failed).toContain("google click_1");
        expect(failed).toContain("openai click_1");
        // Flagged as an outage, so the auto-producer can tell "no judge
        // answered" from a run that broke some other way.
        const cache = readFileSync(
          path.join(root, "runs", "backlog-judge-weighted.yaml"),
          "utf8",
        );
        expect(cache).toContain("no_judge: true");
        expect(cache).toContain("google click_1: missing answer");
      } else {
        const result = JSON.parse(String(output.mock.calls[0]?.[0])) as {
          reportPath: string;
          resultPath: string;
          ranking: unknown[];
        };
        reportPath = result.reportPath;
        expect(result.ranking).toHaveLength(1);
        expect(readFileSync(reportPath, "utf8")).toContain("&lt;Example&gt;");
        const saved = readFileSync(result.resultPath, "utf8");
        expect(saved).toContain('"score": 4.5');
        for (const judge of serving)
          expect(saved).toContain(`"${judge}": {\n      "status": "served"`);
        for (const judge of missing) {
          expect(saved).toContain(`"${judge}": {\n      "status": "missing"`);
          expect(saved).toContain(
            throws === judge
              ? "socket hang up"
              : `${judge} click_1: missing answer`,
          );
          // A one-judge ranking is cached as such, with the reason.
          expect(
            readFileSync(
              path.join(root, "runs", "backlog-judge-weighted.yaml"),
              "utf8",
            ),
          ).toContain("degraded:");
          // The report names the absent judge on every row.
          expect(readFileSync(reportPath, "utf8")).toContain("未参与");
          expect(errors).toHaveBeenCalledWith(
            expect.stringMatching(new RegExp(`! ${judge} did not answer`)),
          );
        }
      }
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
      if (reportPath)
        rmSync(path.dirname(reportPath), { recursive: true, force: true });
    }
  },
);

it("does not call a judge that has no key, and still ranks", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "judge-test-"));
  let reportPath: string | undefined;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", "test");
  const asked: string[] = [];
  try {
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "");
    writeFileSync(
      path.join(root, "backlog.yaml"),
      JSON.stringify({
        schema: "backlog/1",
        ideas: [
          {
            id: "a",
            topic: "<Example>",
            status: "idea",
            source: "manual",
            created: "2026-11-27",
          },
        ],
      }),
    );
    vi.mocked(inspectDecision).mockImplementation(async ({ provider }) => {
      asked.push(provider?.name ?? "");
      return {
        answers: answered,
        provider: "google",
        model: "google",
        usage: { input: 0, output: 0 },
        latencyMs: 0,
        error: null,
        attachments: [],
      };
    });

    expect(await runBacklogJudgeExperiment({ cwd: root, json: true })).toBe(0);
    expect(asked).toEqual(["google"]);
    const result = JSON.parse(String(output.mock.calls[0]?.[0])) as {
      reportPath: string;
      resultPath: string;
    };
    reportPath = result.reportPath;
    expect(readFileSync(result.resultPath, "utf8")).toContain(
      '"status": "missing"',
    );
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    if (reportPath)
      rmSync(path.dirname(reportPath), { recursive: true, force: true });
  }
});
