import { seedBacklogFromYaml, seedChannelRecord } from "./test-backlog-seed.js";
import { initBacklogStore } from "./backlog-store.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { clearAllCooldowns } from "@video/llm";
import type * as LlmModule from "@video/llm";

// The provider classes are the network seam: both fakes delegate to one
// shared mock so tests can count every call across seats. Everything else
// from @video/llm (chatWithFallback, extractBalancedJson, defaultModel)
// stays REAL.
const { chatMock, makeFake } = vi.hoisted(() => {
  const chatMock = vi.fn();
  const makeFake = (name: string) =>
    class {
      readonly name = name;
      chat = (req: LlmModule.ChatRequest) => chatMock(name, req);
    };
  return { chatMock, makeFake };
});

vi.mock("@video/llm", async (importOriginal) => {
  const actual = await importOriginal<typeof LlmModule>();
  return {
    ...actual,
    GeminiProvider: makeFake("gemini"),
    OpenAIProvider: makeFake("openai"),
    // The seats-override test seats glm; no other case does, and a real
    // GLMProvider would leave the test for the network.
    GLMProvider: makeFake("glm"),
  };
});

import {
  buildPanelMessages,
  parsePanelReply,
  panelInputs,
  rankPanel,
  runBacklogJudgePanel,
  type Film,
  type Idea,
  type PanelReply,
} from "./backlog-judge-panel.js";
import {
  loadBacklogForJudging,
  saveBacklogStore,
  type BacklogEntry,
} from "./backlog-store.js";

const films: Film[] = [
  { slug: "old", title: "An old film" },
  { slug: "other", title: "Another film" },
];

const ideas: Idea[] = [
  { id: "a", topic: "Fresh angle", note: "", anchors: [] },
  { id: "b", topic: "Balanced", note: "Opening — Payoff", anchors: [] },
  { id: "c", topic: "Repeated", note: "", anchors: [] },
];

/** One editor's checked answer: its order, the ideas it matched to the
 *  first film, the reasons it gave, and its absolute 0-100 scores
 *  (default: every idea at 50 — the tests that care pass their own). */
function reply(
  place: number[],
  retells: number[] = [],
  why: Record<number, string> = {},
  scores: Record<number, number> = {},
): PanelReply {
  const filled =
    Object.keys(scores).length > 0
      ? scores
      : Object.fromEntries(place.map((_, i) => [i + 1, 50]));
  return {
    place,
    retells: new Map(
      retells.map((n) => [n, { film: films[0]!, why: "the same question" }]),
    ),
    why: new Map(Object.entries(why).map(([n, reason]) => [Number(n), reason])),
    scores: new Map(Object.entries(filled).map(([n, s]) => [Number(n), s])),
  };
}

describe("panel reply", () => {
  it("reads a fenced reply into places, re-tells, reasons and scores", () => {
    const answer = parsePanelReply(
      "```json\n" +
        JSON.stringify({
          retells: [{ n: 3, produced: "P1", why: "the same question" }],
          top: [{ n: 2, why: " a clear hook " }],
          ranking: [2, 1, 3],
          scores: [
            { n: 1, s: 72 },
            { n: 2, s: 88 },
            { n: 3, s: 21 },
          ],
        }) +
        "\n```",
      3,
      films,
    );
    expect(answer.place).toEqual([2, 1, 3]);
    expect(answer.retells.get(3)).toEqual({
      film: films[0],
      why: "the same question",
    });
    expect(answer.why.get(2)).toBe("a clear hook");
    expect([...answer.scores.entries()]).toEqual([
      [1, 72],
      [2, 88],
      [3, 21],
    ]);
  });

  it("rejects an order that is not a permutation, and says why", () => {
    expect(() =>
      parsePanelReply(JSON.stringify({ ranking: [1, 2, 2] }), 3, films),
    ).toThrow(/"ranking" lists idea 2 twice/);
    expect(() =>
      parsePanelReply(JSON.stringify({ ranking: [1, 2] }), 3, films),
    ).toThrow(/"ranking" lists 2 of 3 ideas/);
    expect(() =>
      parsePanelReply(
        JSON.stringify({
          ranking: [1, 2, 3],
          retells: [{ n: 1, produced: "P9" }],
        }),
        3,
        films,
      ),
    ).toThrow(/"retells" for idea 1 names no produced video/);
    expect(() => parsePanelReply("not json", 3, films)).toThrow(
      /not one JSON object/,
    );
  });

  it("rejects absolute scores that are missing, out of range or duplicated", () => {
    expect(() =>
      parsePanelReply(JSON.stringify({ ranking: [1, 2, 3] }), 3, films),
    ).toThrow(/"scores" is missing ideas 1, 2, 3/);
    expect(() =>
      parsePanelReply(
        JSON.stringify({
          ranking: [1, 2, 3],
          scores: [
            { n: 1, s: 50 },
            { n: 2, s: 101 },
            { n: 3, s: 50 },
          ],
        }),
        3,
        films,
      ),
    ).toThrow(/"scores" for idea 2 is not a 0-100 number/);
    expect(() =>
      parsePanelReply(
        JSON.stringify({
          ranking: [1, 2, 3],
          scores: [
            { n: 1, s: 50 },
            { n: 1, s: 60 },
            { n: 2, s: 50 },
            { n: 3, s: 50 },
          ],
        }),
        3,
        films,
      ),
    ).toThrow(/"scores" lists idea 1 twice/);
  });
});

describe("rank panel", () => {
  it("orders open ideas by mean place, then one editor's re-tell, then both editors'", () => {
    const ranking = rankPanel(ideas, {
      gemini: reply([7, 1, 80], [3], { 2: "a clear hook" }),
      openai: reply([2, 3, 81], [3]),
    });
    expect(
      ranking.map(({ id, rank, eligible }) => [id, rank, eligible]),
    ).toEqual([
      ["b", 1, true],
      ["a", 2, true],
      ["c", 3, false],
    ]);
    expect(ranking[0]).toMatchObject({
      reason: "a clear hook",
      panel: { panel: { gemini: 1, openai: 3 }, stable: true, status: "open" },
    });
    // In one editor's top five but not the other's.
    expect(ranking[1]?.panel).toMatchObject({ stable: false, status: "open" });
    expect(ranking[1]?.reason).toBe("");
    // Absolute rubric scores: mean, each editor's own, and their spread.
    expect(ranking[0]?.panel?.absolute).toEqual({
      mean: 50,
      by: { gemini: 50, openai: 50 },
      spread: 0,
    });
    expect(ranking[2]?.panel).toMatchObject({
      stable: false,
      status: "duplicate",
      retells: [
        {
          slug: "old",
          title: "An old film",
          by: ["gemini", "openai"],
          why: "the same question / the same question",
        },
      ],
    });
  });

  it("records the absolute-score spread when the editors disagree", () => {
    // place[7,1,80]: idea b is ranked first by gemini; its scores are
    // 40/45 — a 5-point spread. Idea c scores 10/30 — 20 points apart.
    const ranking = rankPanel(ideas, {
      gemini: reply([7, 1, 80], [], {}, { 1: 88, 2: 40, 3: 10 }),
      openai: reply([2, 3, 81], [], {}, { 1: 60, 2: 45, 3: 30 }),
    });
    expect(ranking[0]?.panel?.absolute).toEqual({
      mean: 42.5,
      by: { gemini: 40, openai: 45 },
      spread: 5,
    });
    expect(ranking[2]?.panel?.absolute?.spread).toBe(20);
  });

  it("sends an idea one editor matched to a finished film to review", () => {
    const ranking = rankPanel(ideas, {
      gemini: reply([1, 1, 3], [], { 1: "the reason" }),
      openai: reply([3, 1, 2], [1]),
    });
    expect(ranking.map(({ id }) => id)).toEqual(["b", "c", "a"]);
    expect(ranking[2]?.panel).toMatchObject({
      status: "verify",
      retells: [{ by: ["openai"] }],
    });
    expect(ranking[2]?.eligible).toBe(false);
  });

  it("lets one editor's word stand when the other did not answer", () => {
    const ranking = rankPanel(ideas, {
      openai: reply([3, 1, 2], [1], { 2: "a clear hook" }),
    });
    expect(ranking.map(({ id, eligible }) => [id, eligible])).toEqual([
      ["b", true],
      ["c", true],
      ["a", false],
    ]);
    // The absent editor leaves no place behind — nothing to average with.
    expect(ranking[0]?.panel?.panel).toEqual({ openai: 1 });
    expect(ranking[2]?.panel).toMatchObject({ status: "duplicate" });
  });

  it("refuses to rank when no editor answered", () => {
    expect(() => rankPanel(ideas, {})).toThrow(/at least one editor/);
  });
});

describe("panel inputs", () => {
  it("carries every finished film once, the open ideas, and the viewing data", () => {
    const root = mkdtempSync(path.join(tmpdir(), "panel-inputs-"));
    initBacklogStore(root);
    try {
      writeFileSync(path.join(root, "pnpm-workspace.yaml"), "");
      const entry = (
        id: string,
        topic: string,
        status: BacklogEntry["status"],
      ) => ({
        id,
        topic,
        status,
        source: "manual",
        created: "2026-11-27",
      });
      saveBacklogStore(root, {
        schema: "backlog/1",
        ideas: [
          {
            ...entry("a", "A idea", "idea"),
            note: "A hook — ⚠ possible overlap: x (输入)",
          },
          entry("b", "B idea", "proposed"),
          entry("c", "C idea", "drafted"),
          entry("d", "Already filmed", "proposed"),
        ],
      });
      const project = (slug: string, title: string, finished: boolean) => {
        const dir = path.join(root, "projects", slug);
        mkdirSync(path.join(dir, "output"), { recursive: true });
        writeFileSync(path.join(dir, "article.md"), `# ${title}\n`);
        if (finished)
          writeFileSync(
            path.join(dir, "output", "final-mixed.mp4"),
            "rendered",
          );
      };
      project("old-film", "An old film", true);
      // An edition of the same film.
      project("old-film-short-en", "An old film", true);
      project("already-filmed", "Already filmed", true);
      project("unfinished", "Not finished", false);
      seedChannelRecord(root, {
        lane: "军制与战争史",
        observedAt: "2026-12-02",
      });

      const inputs = panelInputs(root, loadBacklogForJudging(root));
      // `d` retells a finished film word for word; the store resolves it
      // before the panel is asked.
      expect(inputs.open.map((idea) => idea.id)).toEqual(["a", "b"]);
      // The harvester's overlap warning never reaches the editors.
      expect(inputs.open[0]?.note).toBe("A hook");
      expect(inputs.produced).toEqual([
        { slug: "already-filmed", title: "Already filmed" },
        { slug: "old-film", title: "An old film" },
      ]);
      const prompt = inputs.messages[1]!.content;
      expect(prompt).toContain("- P1: Already filmed\n- P2: An old film");
      expect(prompt).toContain("- n: 1\n  topic: A idea\n  note: A hook");
      expect(prompt).toContain("- n: 2\n  topic: B idea");
      expect(prompt).not.toContain("C idea");
      // The channel's record reaches the panel as rows: one per
      // platform × lane, with the counts.
      expect(prompt).toContain(
        "youtube / 军制与战争史: 1 films, avg views 14, avg likes 1, shorts 0",
      );

      // Finishing a film changes what the panel must match against.
      writeFileSync(
        path.join(root, "projects", "unfinished", "output", "final-mixed.mp4"),
        "rendered",
      );
      expect(
        panelInputs(root, loadBacklogForJudging(root)).fingerprint,
      ).not.toBe(inputs.fingerprint);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves the viewing data out when there is no analytics report", () => {
    const messages = buildPanelMessages(ideas.slice(0, 1), films);
    expect(messages[1]!.content).not.toContain("REAL viewing data");
    expect(messages[1]!.content).toContain("- P1: An old film");
    expect(messages[0]?.role).toBe("system");
  });

  it("counts a published video the projects/ tree no longer holds", () => {
    // 2026-12-11: an idea re-telling the published 《留白》 ranked first
    // because the judges only saw the films still on disk. The published
    // catalogue comes from the analytics snapshot.
    const root = mkdtempSync(path.join(tmpdir(), "panel-published-"));
    initBacklogStore(root);
    try {
      writeFileSync(path.join(root, "pnpm-workspace.yaml"), "");
      saveBacklogStore(root, {
        schema: "backlog/1",
        ideas: [
          {
            id: "a",
            topic: "Blank paper as picture",
            status: "idea",
            source: "manual",
            created: "2026-11-27",
          },
        ],
      });
      mkdirSync(path.join(root, "docs", "analytics"), { recursive: true });
      writeFileSync(
        path.join(root, "docs", "analytics", "2026-12-11-data.json"),
        JSON.stringify({
          schema: "channel-analytics/1",
          generatedAt: "2026-12-11T00:00:00.000Z",
          notes: [],
          rows: [
            {
              platform: "youtube",
              id: "eHEoEUFlzbk",
              title: "留白：空处怎么画出一条江？ #Shorts",
              durationSec: 49,
              publishedAt: "2026-11-30",
              views: 9,
              likes: 0,
              comments: 0,
            },
            {
              platform: "wechat",
              id: "export/x",
              title: "视频号短标题",
              durationSec: 49,
              publishedAt: "2026-11-30",
              views: 0,
              likes: 0,
              comments: 0,
            },
          ],
        }),
      );
      const inputs = panelInputs(root, loadBacklogForJudging(root));
      expect(inputs.produced).toEqual([
        {
          slug: "youtube:eHEoEUFlzbk",
          title: "留白：空处怎么画出一条江？ #Shorts",
        },
      ]);
      expect(inputs.messages[1]!.content).toContain(
        "- P1: 留白：空处怎么画出一条江？ #Shorts",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// --- the run ---------------------------------------------------------------

type Seat = "gemini" | "openai";

/** A seat that answers ranks the one open idea first, with a reason, and
 *  scores it 82 on the absolute rubric. */
const answered = JSON.stringify({
  retells: [],
  top: [{ n: 1, why: "a clear hook" }],
  ranking: [1],
  scores: [{ n: 1, s: 82 }],
});

interface Outcome {
  serving: Seat[];
  code: number;
  missing: Seat[];
  throws: Seat | undefined;
}

const outcomes: Outcome[] = [
  { serving: ["gemini", "openai"], code: 0, missing: [], throws: undefined },
  { serving: ["gemini"], code: 0, missing: ["openai"], throws: undefined },
  { serving: ["openai"], code: 0, missing: ["gemini"], throws: undefined },
  { serving: [], code: 1, missing: ["gemini", "openai"], throws: undefined },
  // A call that dies on the wire (quota, connection reset) is the same
  // outage as a silent seat: that editor is dropped, not the run.
  { serving: ["gemini"], code: 0, missing: ["openai"], throws: "openai" },
];

let output: MockInstance<typeof console.log>;
let errors: MockInstance<typeof console.error>;

/** The seats are configuration (config/llm.yaml → judge_panel.seats).
 *  This suite exercises two specific editors, so it pins them through the
 *  override file the loader reads — the panel's behaviour must not depend
 *  on which editors the repository happens to seat today. */
const seatsOverride = path.join(
  mkdtempSync(path.join(tmpdir(), "panel-seats-")),
  "llm.yaml",
);
writeFileSync(
  seatsOverride,
  "judge_panel:\n  seats: [gemini, openai]\n",
  "utf8",
);

beforeEach(() => {
  process.env["LL_CONFIG"] = seatsOverride;
  // The it.each cases below park "openai" behind a real 10-minute rate-
  // limit cooldown (chatWithFallback notes it, withRetry then refuses
  // the next call before it reaches the mock). Clear the registry so
  // every test starts with both seats callable.
  clearAllCooldowns();
  output = vi.spyOn(console, "log").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env["LL_CONFIG"];
  vi.restoreAllMocks();
});

/** A repo with one open idea (`<Example>`), escaped where the page shows it. */
function repo(): string {
  const root = mkdtempSync(path.join(tmpdir(), "panel-judge-"));
  initBacklogStore(root);
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "");
  seedBacklogFromYaml(
    root,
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
  return root;
}

it.each(outcomes)(
  "ranks with whichever editors answer (serving=$serving)",
  async ({ serving, code, missing, throws }) => {
    const root = repo();
    try {
      const backlog = readFileSync(path.join(root, "backlog.yaml"));
      vi.stubEnv("GEMINI_API_KEY", "test");
      vi.stubEnv("OPENAI_API_KEY", "test");
      const asked: string[] = [];
      chatMock.mockImplementation(async (name: string) => {
        asked.push(name);
        if (throws === name)
          throw Object.assign(new Error("OpenAI API 429: no credits"), {
            status: 429,
          });
        return {
          content: serving.includes(name as Seat) ? answered : '{"ranking":[]}',
          usage: { input: 0, output: 0 },
        };
      });

      expect(await runBacklogJudgePanel({ cwd: root, json: true })).toBe(code);
      // Every seat with a key is asked; a silent one is asked once more,
      // and must not silence the rest.
      expect([...new Set(asked)].sort()).toEqual(["gemini", "openai"]);
      for (const judge of serving)
        expect(asked.filter((name) => name === judge)).toHaveLength(1);
      for (const judge of missing)
        expect(asked.filter((name) => name === judge)).toHaveLength(
          throws === judge ? 1 : 2,
        );
      const stamped = parseYaml(
        readFileSync(path.join(root, "backlog.yaml"), "utf8"),
      ) as {
        ideas: {
          id: string;
          topic: string;
          status: string;
          judge?: {
            score: number;
            rank: number;
            eligible: boolean;
            judged_at: string;
            absolute?: number;
            absolute_by?: Record<string, number>;
            absolute_spread?: number;
          };
        }[];
      };
      const snapshot = path.join(root, "runs", "backlog-judge-panel.yaml");
      if (code === 1) {
        // A total outage ranks nothing — and stamps nothing: the store
        // must not grow a verdict the panel never gave.
        expect(output).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledWith(
          expect.stringMatching(
            /backlog judge failed: gemini: .*lists 0 of 1 ideas.* \| openai: /,
          ),
        );
        // Flagged as an outage, so the auto-producer can tell "no editor
        // answered" from a run that broke some other way.
        expect(readFileSync(snapshot, "utf8")).toContain("no_judge: true");
        expect(stamped.ideas[0]?.judge).toBeUndefined();
        return;
      }
      // The judge stamps its verdict into the store (2026-12-06: scores
      // live in backlog.yaml, so a scored entry is never re-computed) —
      // and nothing else on the entry moves.
      expect(stamped.ideas[0]).toMatchObject({
        id: "a",
        topic: "<Example>",
        status: "idea",
        judge: {
          score: 100,
          rank: 1,
          eligible: true,
          absolute: 82,
          absolute_by: Object.fromEntries(serving.map((judge) => [judge, 82])),
          absolute_spread: 0,
        },
      });
      const result = JSON.parse(String(output.mock.calls[0]?.[0])) as {
        page: string;
        resultPath: string;
        ranking: {
          id: string;
          rank: number;
          eligible: boolean;
          reason: string;
          panel: {
            status: string;
            stable: boolean;
            panel: Record<string, number>;
            absolute: {
              mean: number;
              by: Record<string, number>;
              spread: number;
            };
          };
        }[];
        editors: Record<Seat, { status: string; reason?: string }>;
      };
      expect(result.ranking).toEqual([
        {
          id: "a",
          rank: 1,
          eligible: true,
          reason: "a clear hook",
          // The absent editor leaves no place behind — nothing to average with.
          panel: {
            status: "open",
            stable: true,
            panel: Object.fromEntries(serving.map((judge) => [judge, 1])),
            absolute: {
              mean: 82,
              by: Object.fromEntries(serving.map((judge) => [judge, 82])),
              spread: 0,
            },
          },
        },
      ]);
      // A judge run leaves the backlog page in step with the order it wrote.
      expect(readFileSync(result.page, "utf8")).toContain("&lt;Example&gt;");
      const saved = readFileSync(result.resultPath, "utf8");
      for (const judge of serving)
        expect(JSON.parse(saved).editors[judge].status).toBe("served");
      for (const judge of missing) {
        expect(JSON.parse(saved).editors[judge]).toEqual({
          status: "missing",
          reason:
            throws === judge
              ? "OpenAI API 429: no credits"
              : expect.stringContaining("lists 0 of 1 ideas"),
        });
        // A one-editor ranking is cached as such, with the reason.
        expect(readFileSync(snapshot, "utf8")).toContain("degraded:");
        expect(errors).toHaveBeenCalledWith(
          expect.stringMatching(
            new RegExp(`! ${judge} did not answer — ranked by`),
          ),
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("does not call a seat that has no key, and still ranks", async () => {
  const root = repo();
  try {
    vi.stubEnv("GEMINI_API_KEY", "test");
    vi.stubEnv("OPENAI_API_KEY", "");
    const asked: string[] = [];
    chatMock.mockImplementation(async (name: string) => {
      asked.push(name);
      return { content: answered, usage: { input: 0, output: 0 } };
    });
    expect(await runBacklogJudgePanel({ cwd: root, json: true })).toBe(0);
    expect(asked).toEqual(["gemini"]);
    const result = JSON.parse(String(output.mock.calls[0]?.[0])) as {
      editors: Record<Seat, { reason?: string }>;
    };
    expect(result.editors.openai.reason).toBe("OPENAI_API_KEY not set");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("a seats override asks exactly those seats for one run", async () => {
  const root = repo();
  try {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("MINIMAX_API_KEY", "");
    vi.stubEnv("GLM_API_KEY", "test");
    const asked: string[] = [];
    chatMock.mockImplementation(async (name: string) => {
      asked.push(name);
      return { content: answered, usage: { input: 0, output: 0 } };
    });
    expect(
      await runBacklogJudgePanel({ cwd: root, json: true, seats: ["glm"] }),
    ).toBe(0);
    expect(asked).toEqual(["glm"]);
    const result = JSON.parse(String(output.mock.calls[0]?.[0])) as {
      editors: Record<string, { status: string }>;
    };
    // The override bounds the record too: no seat outside it is even
    // reported missing.
    expect(Object.keys(result.editors)).toEqual(["glm"]);
    expect(result.editors.glm?.status).toBe("served");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("asks a seat once more when its reply is unusable, telling it what was wrong", async () => {
  const root = repo();
  try {
    vi.stubEnv("GEMINI_API_KEY", "test");
    vi.stubEnv("OPENAI_API_KEY", "test");
    const repairs: string[] = [];
    chatMock.mockImplementation(
      async (_name: string, req: LlmModule.ChatRequest) => {
        const repairing = req.messages.length > 2;
        if (repairing) repairs.push(String(req.messages.at(-1)?.content));
        return {
          content: JSON.stringify(
            repairing
              ? { ranking: [1], scores: [{ n: 1, s: 82 }] }
              : { ranking: [] },
          ),
          usage: { input: 0, output: 0 },
        };
      },
    );
    expect(await runBacklogJudgePanel({ cwd: root, json: true })).toBe(0);
    expect(repairs).toHaveLength(2);
    expect(repairs[0]).toContain(
      'That reply was rejected: "ranking" lists 0 of 1 ideas.',
    );
    expect(errors).not.toHaveBeenCalledWith(
      expect.stringMatching(/did not answer/),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("asks nobody when the only open idea is a finished film's title", async () => {
  const root = repo();
  try {
    seedBacklogFromYaml(
      root,
      JSON.stringify({
        schema: "backlog/1",
        ideas: [
          {
            id: "a",
            topic: "Same title",
            status: "proposed",
            source: "manual",
            created: "2026-11-27",
          },
        ],
      }),
    );
    const project = path.join(root, "projects", "same-title", "output");
    mkdirSync(project, { recursive: true });
    writeFileSync(
      path.join(root, "projects", "same-title", "article.md"),
      "# Same title\n",
    );
    writeFileSync(path.join(project, "final-mixed.mp4"), "rendered");
    vi.stubEnv("GEMINI_API_KEY", "test");
    vi.stubEnv("OPENAI_API_KEY", "test");
    expect(await runBacklogJudgePanel({ cwd: root })).toBe(0);
    expect(chatMock).not.toHaveBeenCalled();
    expect(output.mock.calls.map((call) => String(call[0]))).toContain(
      "没有待评审的选题。",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
