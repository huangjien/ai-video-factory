import * as fc from "fast-check";
import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BacklogStore } from "./backlog-store.js";
import { openBacklogDb, readIdeas } from "./backlog-db.js";
import { sqliteAvailable } from "./sqlite.js";
import {
  archivePath,
  assertTransition,
  canTransition,
  initBacklogStore,
  isStaleDrafting,
  judgeableEntries,
  loadBacklogEntry,
  loadBacklogForJudging,
  loadBacklogStore,
  nextBacklogId,
  novelGatesPending,
  recordProgress,
  recordPublish,
  topEligibleScored,
  hasScoredEntries,
  saveBacklogStore,
  topJudgeScored,
  type BacklogEntry,
} from "./backlog-store.js";

let repoRoot: string;
beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-backlog-store-"));
});
afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

function entry(partial: Partial<BacklogEntry>): BacklogEntry {
  return {
    id: "2026-11-18-demo",
    topic: "为什么停火线能冻结几十年",
    status: "idea",
    source: "manual",
    created: "2026-11-18",
    ...partial,
  };
}

describe("loadBacklogStore — the database is the store", () => {
  it("refuses to invent an empty store when the database is missing", () => {
    expect(() => loadBacklogStore(repoRoot)).toThrow(
      /the backlog database is missing or broken/,
    );
  });

  it("reads the entries from the database", () => {
    seedBacklogFromYaml(
      repoRoot,
      "schema: backlog/1\nideas:\n  - id: x\n    topic: t\n    status: idea\n    source: manual\n    created: '2026-12-01'\n",
    );
    const store = loadBacklogStore(repoRoot);
    expect(store.ideas.map((idea) => idea.id)).toEqual(["x"]);
  });

  it("ignores the export's content — the database says what the store is", () => {
    seedBacklogFromYaml(
      repoRoot,
      "schema: backlog/1\nideas:\n  - id: x\n    topic: t\n    status: idea\n    source: manual\n    created: '2026-12-01'\n",
    );
    // A hand edit to the export is not a change to the store: the
    // database is the authority, and the next write rewrites the file.
    writeFileSync(
      path.join(repoRoot, "backlog.yaml"),
      "schema: backlog/1\nideas: []\n",
      "utf8",
    );
    expect(loadBacklogStore(repoRoot).ideas.map((idea) => idea.id)).toEqual([
      "x",
    ]);
  });
});

describe("init and round-trip", () => {
  it("creates the database and both exports with the schema header", () => {
    initBacklogStore(repoRoot);
    expect(existsSync(path.join(repoRoot, "backlog.yaml"))).toBe(true);
    expect(existsSync(archivePath(repoRoot))).toBe(true);
    expect(readFileSync(path.join(repoRoot, "backlog.yaml"), "utf8")).toMatch(
      /schema: backlog\/1/,
    );
    expect(readFileSync(archivePath(repoRoot), "utf8")).toMatch(
      /schema: backlog\/1/,
    );
  });

  it("splits open entries into backlog.yaml and terminal ones into the archive", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(
      entry({ id: "open-idea", status: "idea" }),
      entry({ id: "open-proposed", status: "proposed" }),
      entry({ id: "open-drafting", status: "drafting" }),
      entry({ id: "done", status: "drafted" }),
      entry({ id: "gone", status: "dropped" }),
    );
    saveBacklogStore(repoRoot, store);
    const open = readFileSync(path.join(repoRoot, "backlog.yaml"), "utf8");
    const archive = readFileSync(archivePath(repoRoot), "utf8");
    expect(open).toContain("open-idea");
    expect(open).toContain("open-proposed");
    expect(open).toContain("open-drafting");
    expect(open).not.toContain("id: done");
    expect(open).not.toContain("id: gone");
    expect(archive).toContain("id: done");
    expect(archive).toContain("id: gone");
    expect(archive).not.toContain("open-idea");
  });

  it("moves an entry to the archive when it becomes terminal", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ id: "a", status: "drafting" }));
    saveBacklogStore(repoRoot, store);
    expect(readFileSync(path.join(repoRoot, "backlog.yaml"), "utf8")).toContain(
      "id: a",
    );
    const writer = loadBacklogStore(repoRoot);
    writer.ideas[0]!.status = "drafted";
    saveBacklogStore(repoRoot, writer);
    expect(
      readFileSync(path.join(repoRoot, "backlog.yaml"), "utf8"),
    ).not.toContain("id: a");
    expect(readFileSync(archivePath(repoRoot), "utf8")).toContain("id: a");
  });

  it("round-trips entries including the long content block", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(
      entry({
        content: "长笔记第一行\n\n第二段也是长文……".repeat(50),
        anchors: ["板门店停战协定"],
      }),
    );
    saveBacklogStore(repoRoot, store);
    const loaded = loadBacklogEntry(repoRoot, "2026-11-18-demo");
    expect(loaded?.content).toContain("第二段也是长文");
    expect(loaded?.anchors).toEqual(["板门店停战协定"]);
  });
});

describe("nextBacklogId — stable, never reused", () => {
  it("builds the id from date + slugified topic", () => {
    expect(nextBacklogId("为什么停火线能冻结几十年", [], "2026-11-18")).toBe(
      "2026-11-18-为什么停火线能冻结几十年",
    );
  });

  it("suffixes -2, -3 when the base id is taken", () => {
    const ideas = [
      entry({ id: "2026-11-18-停火线" }),
      entry({ id: "2026-11-18-停火线-2" }),
    ];
    expect(nextBacklogId("停火线", ideas, "2026-11-18")).toBe(
      "2026-11-18-停火线-3",
    );
  });
});

describe("status transitions", () => {
  it("allows the designed lifecycle", () => {
    expect(canTransition("proposed", "idea")).toBe(true);
    expect(canTransition("idea", "drafting")).toBe(true);
    expect(canTransition("drafting", "drafted")).toBe(true);
    expect(canTransition("idea", "dropped")).toBe(true);
    expect(canTransition("proposed", "dropped")).toBe(true);
  });

  it("rejects skipping and un-drafting a finished idea", () => {
    expect(canTransition("proposed", "drafting")).toBe(false);
    expect(canTransition("drafted", "dropped")).toBe(false);
    expect(canTransition("dropped", "idea")).toBe(false);
  });

  it("allows drafting → idea only via reset", () => {
    expect(canTransition("drafting", "idea")).toBe(false);
    expect(canTransition("drafting", "idea", true)).toBe(true);
  });

  it("assertTransition explains the legal moves", () => {
    const e = entry({ status: "proposed" });
    expect(() => assertTransition(e, "drafting")).toThrow(
      /legal from proposed: idea\|dropped/,
    );
  });
});

describe("isStaleDrafting", () => {
  it("flags drafting entries older than a day", () => {
    const stale = entry({
      status: "drafting",
      drafting_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    });
    expect(isStaleDrafting(stale)).toBe(true);
  });

  it("does not flag fresh drafting or other statuses", () => {
    const fresh = entry({
      status: "drafting",
      drafting_at: new Date().toISOString(),
    });
    expect(isStaleDrafting(fresh)).toBe(false);
    expect(isStaleDrafting(entry({ status: "idea" }))).toBe(false);
  });
});

it("matches completed projects by explicit link or exact title and leaves nearby ideas open", () => {
  const entries = [
    { id: "courier", topic: "欧·亨利《信使》By Courier：一个跑腿男孩" },
    { id: "linked", topic: "An alternate title", project: "by-courier" },
    { id: "related", topic: "《信使》里的跑腿文化：纽约如何传递消息" },
    { id: "unfinished", topic: "未完成的故事" },
    { id: "same-title", topic: "同名故事" },
  ];
  initBacklogStore(repoRoot);
  saveBacklogStore(repoRoot, {
    schema: "backlog/1",
    ideas: entries.map((entry) => ({
      ...entry,
      status: "idea",
      source: "manual",
      created: "2026-11-30",
    })),
  });
  const projects = [
    ["by-courier", "信使", true],
    ["unfinished", "未完成的故事", false],
    ["one", "同名故事", true],
    ["two", "同名故事", true],
  ] as const;
  for (const [slug, title, rendered] of projects) {
    const dir = path.join(repoRoot, "projects", slug);
    mkdirSync(path.join(dir, "output"), { recursive: true });
    writeFileSync(path.join(dir, "article.md"), `# ${title}\n`);
    if (rendered)
      writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "rendered");
  }
  expect(
    loadBacklogForJudging(repoRoot).ideas.map(({ id, status, project }) => [
      id,
      status,
      project,
    ]),
  ).toEqual([
    ["courier", "drafted", "by-courier"],
    ["linked", "drafted", "by-courier"],
    ["related", "idea", undefined],
    ["unfinished", "idea", undefined],
    ["same-title", "idea", undefined],
  ]);
});

describe("recordPublish — the publish receipt in the store", () => {
  it("keeps what the post said, not only the link", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ project: "demo-film" }));
    saveBacklogStore(repoRoot, store);
    expect(
      recordPublish(repoRoot, "demo-film", "wechat-zh", {
        title: "《最后一片叶子》｜欧·亨利",
        description: "纽约格林威治村，一场肺炎让年轻画家琼西卧床不起。",
        topics: ["欧亨利", "经典短篇"],
        width: 1920,
        height: 1080,
        durationSec: 438,
        collection: "欧亨利短篇",
        visible: 1,
        source: "_NThJYJ7HTU",
        publishedAt: "2026-12-10T23:23:53Z",
      }),
    ).toBe(true);
    const stamped = loadBacklogEntry(repoRoot, "2026-11-18-demo");
    expect(stamped?.publish?.["wechat-zh"]).toMatchObject({
      title: "《最后一片叶子》｜欧·亨利",
      width: 1920,
      height: 1080,
      collection: "欧亨利短篇",
      visible: 1,
      source: "_NThJYJ7HTU",
    });
    expect(stamped?.publish?.["wechat-zh"]?.topics).toEqual([
      "欧亨利",
      "经典短篇",
    ]);
  });

  it("never overwrites a receipt — the first publish is the record", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ project: "demo-film" }));
    saveBacklogStore(repoRoot, store);
    recordPublish(repoRoot, "demo-film", "wechat-zh", { title: "第一次" });
    expect(
      recordPublish(repoRoot, "demo-film", "wechat-zh", { title: "第二次" }),
    ).toBe(false);
    expect(
      loadBacklogEntry(repoRoot, "2026-11-18-demo")?.publish?.["wechat-zh"]
        ?.title,
    ).toBe("第一次");
  });

  it("preserves the first generated publication receipt independently for each lane", () => {
    const lane = fc.constantFrom("wechat-zh", "bilibili-zh", "youtube-en");
    const receipt = fc.record({
      title: fc.stringMatching(/^[A-Za-z0-9]{1,35}$/),
      width: fc.integer({ min: 100, max: 4000 }),
      height: fc.integer({ min: 100, max: 4000 }),
    });
    initBacklogStore(repoRoot);
    fc.assert(
      fc.property(
        fc.array(fc.tuple(lane, receipt), { minLength: 1, maxLength: 12 }),
        fc.boolean(),
        (attempts, byProject) => {
          saveBacklogStore(repoRoot, {
            schema: "backlog/1",
            ideas: [entry({ project: "demo-film" })],
          });
          const firstByLane = new Map<
            string,
            { title: string; width: number; height: number }
          >();
          for (const [platform, payload] of attempts) {
            const first = !firstByLane.has(platform);
            expect(
              recordPublish(
                repoRoot,
                byProject ? "demo-film" : "2026-11-18-demo",
                platform,
                payload,
              ),
            ).toBe(first);
            if (first) firstByLane.set(platform, payload);
          }
          expect(
            loadBacklogEntry(repoRoot, "2026-11-18-demo")?.publish,
          ).toEqual(Object.fromEntries(firstByLane));
        },
      ),
      { numRuns: 60 },
    );
  });

  it("matches an entry id and reports a miss", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ id: "2026-12-07-novel", kind: "novel" }));
    saveBacklogStore(repoRoot, store);
    expect(
      recordPublish(repoRoot, "2026-12-07-novel", "wechat-zh", {
        title: "标题",
      }),
    ).toBe(true);
    expect(
      recordPublish(repoRoot, "not-in-the-store", "wechat-zh", {
        title: "标题",
      }),
    ).toBe(false);
  });
});

describe("recordProgress — stage receipts in the store", () => {
  it("stamps the entry whose project matches, first completion wins", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ project: "demo-film" }));
    saveBacklogStore(repoRoot, store);
    expect(
      recordProgress(
        repoRoot,
        "demo-film",
        ["make-zh"],
        "2026-12-06T08:00:00Z",
      ),
    ).toBe(true);
    // A second receipt for the same stage must not move the timestamp —
    // the first completion is the record.
    expect(
      recordProgress(
        repoRoot,
        "demo-film",
        ["make-zh"],
        "2026-12-07T08:00:00Z",
      ),
    ).toBe(false);
    const stamped = loadBacklogEntry(repoRoot, "2026-11-18-demo");
    expect(stamped?.progress?.["make-zh"]).toBe("2026-12-06T08:00:00Z");
  });

  it("stamps several stages in one call and leaves other entries alone", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(
      entry({ id: "2026-11-18-other", project: "other-film" }),
      entry({ project: "demo-film" }),
    );
    saveBacklogStore(repoRoot, store);
    expect(
      recordProgress(repoRoot, "demo-film", ["translate-en", "make-en"]),
    ).toBe(true);
    const other = loadBacklogEntry(repoRoot, "2026-11-18-other");
    expect(other?.progress).toBeUndefined();
    const stamped = loadBacklogEntry(repoRoot, "2026-11-18-demo");
    expect(stamped?.progress?.["translate-en"]).toBeDefined();
    expect(stamped?.progress?.["make-en"]).toBeDefined();
  });

  it("returns false when no entry carries the project", () => {
    initBacklogStore(repoRoot);
    expect(recordProgress(repoRoot, "not-in-the-store", ["make-zh"])).toBe(
      false,
    );
  });

  it("also matches an entry id — novel gates stamp pre-draft entries", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ id: "2026-12-07-novel", kind: "novel" }));
    saveBacklogStore(repoRoot, store);
    expect(
      recordProgress(
        repoRoot,
        "2026-12-07-novel",
        ["script-review"],
        "2026-12-07T08:00:00Z",
      ),
    ).toBe(true);
    expect(
      loadBacklogEntry(repoRoot, "2026-12-07-novel")?.progress?.[
        "script-review"
      ],
    ).toBe("2026-12-07T08:00:00Z");
  });
});

describe("novelGatesPending — the two human approval gates", () => {
  it("a non-novel entry has no gates", () => {
    expect(novelGatesPending(entry({}))).toEqual([]);
  });

  it("a novel entry carries the three gates in fixed order until stamped", () => {
    const novel = entry({ kind: "novel" });
    expect(novelGatesPending(novel)).toEqual([
      "script-review",
      "characters",
      "storyboard-frames",
    ]);
    novel.progress = { "script-review": "2026-12-07T08:00:00Z" };
    expect(novelGatesPending(novel)).toEqual([
      "characters",
      "storyboard-frames",
    ]);
    novel.progress = {
      "script-review": "2026-12-07T08:00:00Z",
      characters: "2026-12-07T09:00:00Z",
      "storyboard-frames": "2026-12-07T10:00:00Z",
    };
    expect(novelGatesPending(novel)).toEqual([]);
  });
});

describe("judge scores live in the store", () => {
  it("topJudgeScored picks the highest-scored open entry", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(
      entry({
        id: "2026-11-18-low",
        judge: { score: 40, rank: 3, eligible: true, judged_at: "2026-12-01" },
      }),
      entry({
        id: "2026-11-18-high",
        judge: { score: 91, rank: 1, eligible: true, judged_at: "2026-12-01" },
      }),
      // A scored DROPPED entry never competes.
      entry({
        id: "2026-11-18-dropped",
        status: "dropped",
        judge: { score: 99, rank: 1, eligible: true, judged_at: "2026-12-01" },
      }),
    );
    saveBacklogStore(repoRoot, store);
    expect(topJudgeScored(loadBacklogStore(repoRoot))?.id).toBe(
      "2026-11-18-high",
    );
  });

  it("judgeableEntries leaves out entries a judge already scored", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(
      entry({
        id: "2026-11-18-scored",
        judge: { score: 91, rank: 1, eligible: true, judged_at: "2026-12-01" },
      }),
      entry({ id: "2026-11-18-fresh" }),
      entry({ id: "2026-11-18-draft", status: "drafted" }),
    );
    expect(judgeableEntries(store).map((e) => e.id)).toEqual([
      "2026-11-18-fresh",
    ]);
  });
});

describe("topEligibleScored / hasScoredEntries", () => {
  const scored = (
    id: string,
    score: number,
    eligible: boolean,
  ): Partial<BacklogEntry> => ({
    id,
    judge: { score, rank: 1, eligible, judged_at: "2026-12-06T00:00:00Z" },
  });

  it("skips an ineligible top score and picks the lower-scoring eligible entry", () => {
    const store: BacklogStore = {
      schema: "backlog/1",
      ideas: [
        entry({ ...scored("dup", 95, false) }),
        entry({ ...scored("real", 60, true) }),
      ],
    };
    expect(topEligibleScored(store)?.id).toBe("real");
    // The unfiltered read still sees the duplicate — the caller's
    // "every scored idea is a retell" message is only for the all-dup case.
    expect(hasScoredEntries(store)).toBe(true);
  });

  it("hasScoredEntries is false when nothing open carries a score", () => {
    const store: BacklogStore = {
      schema: "backlog/1",
      ideas: [entry({ status: "idea" })],
    };
    expect(hasScoredEntries(store)).toBe(false);
    expect(topEligibleScored(store)).toBeUndefined();
  });
});

describe("deferred_until — the scheduling hold", () => {
  const scored = (id: string, score: number): Partial<BacklogEntry> => ({
    id,
    judge: { score, rank: 1, eligible: true, judged_at: "2026-12-06T00:00:00Z" },
  });

  it("topEligibleScored skips a deferred entry and picks the lower-scoring open one", () => {
    const store: BacklogStore = {
      schema: "backlog/1",
      ideas: [
        entry({ ...scored("held", 100), deferred_until: "2099-01-01" }),
        entry({ ...scored("open", 60) }),
      ],
    };
    expect(topEligibleScored(store)?.id).toBe("open");
    expect(topJudgeScored(store)?.id).toBe("open");
    // A held entry is not a retell — the "everything is a duplicate"
    // message must not fire while the hold stands.
    expect(hasScoredEntries(store)).toBe(true);
  });

  it("a past (or unparseable) deferred_until fails open — the entry is pickable", () => {
    const store: BacklogStore = {
      schema: "backlog/1",
      ideas: [
        entry({ ...scored("expired", 50), deferred_until: "2020-01-01" }),
        entry({ ...scored("broken", 40), deferred_until: "not-a-date" }),
      ],
    };
    expect(topEligibleScored(store)?.id).toBe("expired");
  });

  it("hasScoredEntries ignores deferred entries — the pick can say why it refused", () => {
    const store: BacklogStore = {
      schema: "backlog/1",
      ideas: [entry({ ...scored("held", 100), deferred_until: "2099-01-01" })],
    };
    expect(hasScoredEntries(store)).toBe(false);
    expect(topEligibleScored(store)).toBeUndefined();
  });

  it("judgeableEntries leaves out held entries — the panel never ranks them", () => {
    const store: BacklogStore = {
      schema: "backlog/1",
      ideas: [
        entry({ id: "2026-11-18-held", deferred_until: "2099-01-01" }),
        entry({ id: "2026-11-18-fresh" }),
      ],
    };
    expect(judgeableEntries(store).map((e) => e.id)).toEqual([
      "2026-11-18-fresh",
    ]);
  });
});

describe.skipIf(!sqliteAvailable())(
  "saveBacklogStore — the remote follows every write",
  () => {
    it("fires the cloudflare sync chain after a save", async () => {
      const calls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        calls.push(String(input));
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      // The quiet sync skips under vitest; a fake token + a refused
      // port keep the chain off the real data API even if a call
      // slips past the mock.
      vi.stubEnv("VITEST", "");
      vi.stubEnv("DATA_API_TOKEN", "test-token");
      vi.stubEnv("DATA_API_URL", "http://127.0.0.1:9/");
      vi.stubGlobal("fetch", fetchMock);
      try {
        const store = initBacklogStore(repoRoot);
        store.ideas.push(
          entry({
            id: "2026-12-28-sync-probe",
            status: "proposed",
            source: "manual",
            created: "2026-12-28",
          }),
        );
        saveBacklogStore(repoRoot, store);
        await vi.waitFor(() => {
          expect(calls.some((u) => u.includes("backlog"))).toBe(true);
          expect(calls.some((u) => u.includes("assets/backlog-archive"))).toBe(
            true,
          );
          expect(calls.some((u) => u.includes("factory/schema"))).toBe(true);
        });
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    });
  },
);
describe.skipIf(!sqliteAvailable())("the database mirror (phase 1b)", () => {
  /** A database next to the store, so the mirror is in play. */
  function mirror(): void {
    openBacklogDb(repoRoot, { create: true }).close();
  }

  it("writes the store into the mirror", () => {
    mirror();
    saveBacklogStore(repoRoot, {
      schema: "backlog/1",
      ideas: [entry({ id: "a", status: "idea" })],
    });
    const db = openBacklogDb(repoRoot);
    try {
      expect(readIdeas(db).map((idea) => idea.id)).toEqual(["a"]);
    } finally {
      db.close();
    }
  });

  it("serves the load from the mirror when the file has not moved", () => {
    mirror();
    saveBacklogStore(repoRoot, {
      schema: "backlog/1",
      ideas: [entry({ id: "a", status: "idea" })],
    });
    // The file is what the store was written from; the mirror now
    // answers, and the two agree.
    expect(loadBacklogStore(repoRoot).ideas.map((idea) => idea.id)).toEqual([
      "a",
    ]);
  });

  it("ignores a hand edit to the export — the database is the store", () => {
    mirror();
    saveBacklogStore(repoRoot, {
      schema: "backlog/1",
      ideas: [entry({ id: "a", status: "idea" })],
    });
    const file = path.join(repoRoot, "backlog.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace("status: idea", "status: dropped"),
      "utf8",
    );
    // The export is not the store: the edit does not change what the
    // commands see, and the next write rewrites the file from the
    // database.
    expect(loadBacklogStore(repoRoot).ideas[0]?.status).toBe("idea");
    const store = loadBacklogStore(repoRoot);
    store.ideas[0]!.status = "dropped";
    saveBacklogStore(repoRoot, store);
    expect(
      readFileSync(path.join(repoRoot, "backlog.yaml"), "utf8"),
    ).not.toContain("id: a");
    expect(readFileSync(archivePath(repoRoot), "utf8")).toContain(
      "status: dropped",
    );
  });

  it("puts a stamped receipt into the mirror as well as the file", () => {
    mirror();
    saveBacklogStore(repoRoot, {
      schema: "backlog/1",
      ideas: [entry({ id: "a", status: "idea", project: "demo" })],
    });
    expect(recordProgress(repoRoot, "demo", ["make-zh"])).toBe(true);
    const db = openBacklogDb(repoRoot);
    try {
      const row = db
        .prepare("SELECT stage FROM idea_events WHERE idea_id = ?")
        .all("a");
      expect(row.map((event) => String(event["stage"]))).toEqual(["make-zh"]);
    } finally {
      db.close();
    }
  });

  it("refuses to run when the database cannot be opened", () => {
    mkdirSync(path.join(repoRoot, "data"), { recursive: true });
    writeFileSync(path.join(repoRoot, "data", "factory.db"), "not a database");
    expect(() =>
      saveBacklogStore(repoRoot, {
        schema: "backlog/1",
        ideas: [entry({ id: "a", status: "idea" })],
      }),
    ).toThrow(/the backlog database is missing or broken/);
  });

  it("drops the entry that left the store, receipts and all", () => {
    mirror();
    const store = loadBacklogStore(repoRoot);
    store.ideas.push(entry({ id: "a", status: "idea" }));
    saveBacklogStore(repoRoot, store);
    const writer = loadBacklogStore(repoRoot);
    writer.ideas = writer.ideas.filter((idea) => idea.id !== "a");
    saveBacklogStore(repoRoot, writer);
    expect(loadBacklogStore(repoRoot).ideas).toEqual([]);
    const db = openBacklogDb(repoRoot);
    try {
      expect(readIdeas(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps a row the export no longer lists", () => {
    mirror();
    saveBacklogStore(repoRoot, {
      schema: "backlog/1",
      ideas: [entry({ id: "a", status: "idea" })],
    });
    // A row the file does not list — an entry the file lost.
    const db = openBacklogDb(repoRoot);
    try {
      db.prepare(
        "INSERT INTO ideas (id, ordinal, topic, status, source, created, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "gone",
        9,
        "gone",
        "idea",
        "manual",
        "2026-11-18",
        JSON.stringify({ id: "gone", topic: "gone", status: "idea" }),
      );
    } finally {
      db.close();
    }
    const writer = loadBacklogStore(repoRoot);
    writer.ideas[0]!.topic = "renamed";
    saveBacklogStore(repoRoot, writer);
    const after = openBacklogDb(repoRoot);
    try {
      // The database is the store: a row it holds is not dropped
      // because the export does not list it.
      expect(readIdeas(after).map((idea) => idea.id)).toEqual(["a", "gone"]);
    } finally {
      after.close();
    }
  });
});

describe("two writers on one entry", () => {
  /** One entry in the store, written the way a command writes it. */
  function seed(): void {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(entry({ id: "a", topic: "first", status: "idea" }));
    saveBacklogStore(repoRoot, store);
  }

  it("keeps both changes when the writers touched different fields", () => {
    seed();
    const first = loadBacklogStore(repoRoot);
    const second = loadBacklogStore(repoRoot);
    first.ideas[0]!.topic = "renamed";
    second.ideas[0]!.status = "dropped";
    saveBacklogStore(repoRoot, first);
    saveBacklogStore(repoRoot, second);
    const written = loadBacklogStore(repoRoot).ideas[0]!;
    expect(written.topic).toBe("renamed");
    expect(written.status).toBe("dropped");
  });

  it("lets the later write win on the same field", () => {
    seed();
    const first = loadBacklogStore(repoRoot);
    const second = loadBacklogStore(repoRoot);
    first.ideas[0]!.topic = "the first writer";
    second.ideas[0]!.topic = "the second writer";
    saveBacklogStore(repoRoot, first);
    saveBacklogStore(repoRoot, second);
    expect(loadBacklogStore(repoRoot).ideas[0]!.topic).toBe(
      "the second writer",
    );
  });

  it("keeps both changes in the mirror as well", () => {
    openBacklogDb(repoRoot, { create: true }).close();
    seed();
    const first = loadBacklogStore(repoRoot);
    const second = loadBacklogStore(repoRoot);
    first.ideas[0]!.topic = "renamed";
    second.ideas[0]!.status = "dropped";
    saveBacklogStore(repoRoot, first);
    saveBacklogStore(repoRoot, second);
    const db = openBacklogDb(repoRoot);
    try {
      const mirrored = readIdeas(db)[0]!;
      expect(mirrored.topic).toBe("renamed");
      expect(mirrored.status).toBe("dropped");
    } finally {
      db.close();
    }
  });

  it("keeps both changes when the other writer changed another field", () => {
    seed();
    const writer = loadBacklogStore(repoRoot);
    writer.ideas[0]!.topic = "renamed";
    saveBacklogStore(repoRoot, writer);
    const other = loadBacklogStore(repoRoot);
    other.ideas[0]!.status = "dropped";
    saveBacklogStore(repoRoot, other);
    const written = loadBacklogStore(repoRoot).ideas[0]!;
    expect(written.topic).toBe("renamed");
    expect(written.status).toBe("dropped");
  });

  it("merges into the file the other writer moved", () => {
    seed();
    const other = loadBacklogStore(repoRoot);
    const writer = loadBacklogStore(repoRoot);
    // The other writer renames the entry and adds one of its own.
    other.ideas[0]!.topic = "renamed by the other writer";
    other.ideas.push(entry({ id: "b", topic: "added by the other writer" }));
    saveBacklogStore(repoRoot, other);
    // This writer drops the entry the other writer kept, and adds one.
    writer.ideas = writer.ideas.filter((idea) => idea.id !== "a");
    writer.ideas.push(entry({ id: "c", topic: "added by this writer" }));
    saveBacklogStore(repoRoot, writer);
    const written = loadBacklogStore(repoRoot).ideas;
    // The entry the other writer added is untouched by this writer, and
    // the entry this writer added is there too.
    expect(written.map((idea) => idea.id)).toEqual(["b", "c"]);
    expect(written[0]!.topic).toBe("added by the other writer");
    expect(written[1]!.topic).toBe("added by this writer");
  });

  it("keeps the entries the export does not list", () => {
    seed();
    const writer = loadBacklogStore(repoRoot);
    const file = path.join(repoRoot, "backlog.yaml");
    writeFileSync(file, "schema: backlog/1\nideas: []\n", "utf8");
    writer.ideas[0]!.topic = "renamed";
    saveBacklogStore(repoRoot, writer);
    expect(loadBacklogStore(repoRoot).ideas.map((idea) => idea.id)).toEqual([
      "a",
    ]);
  });
});
