import { initBacklogStore } from "./backlog-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

// The html subcommand opens the rendered page via the OS opener on
// darwin; mock exec so no browser actually launches from a test.
const openMock = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: readonly string[],
      cb: (error: Error | null) => void,
    ) => {
      queueMicrotask(() => cb(null));
      return undefined;
    },
  ),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: openMock,
}));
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
import {
  registerBacklog,
  runBacklogAdd,
  runBacklogApprove,
  runBacklogDrop,
  runBacklogList,
  runBacklogRecord,
  runBacklogReset,
} from "./backlog-command.js";
import {
  loadBacklogEntry,
  loadBacklogStore,
  saveBacklogStore,
  type BacklogEntry,
  type BacklogStore,
} from "./backlog-store.js";

let repoRoot: string;
let consoleOutput: string[];
let consoleErrors: string[];
const origLog = console.log;
const origErr = console.error;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-backlog-cmd-"));
  initBacklogStore(repoRoot);
  consoleOutput = [];
  consoleErrors = [];
  console.log = (...a: unknown[]) => consoleOutput.push(a.join(" "));
  console.error = (...a: unknown[]) => consoleErrors.push(a.join(" "));
});
afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  rmSync(repoRoot, { recursive: true, force: true });
});

function addArticle(project: string, body: string): void {
  const dir = path.join(repoRoot, "projects", project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "article.md"), body, "utf8");
}

function seedEntry(partial: Partial<BacklogEntry>): BacklogEntry {
  const store = initStore();
  const entry: BacklogEntry = {
    id: partial.id ?? "2026-01-01-seeded",
    topic: partial.topic ?? "播种的点子",
    status: partial.status ?? "idea",
    source: partial.source ?? "manual",
    created: partial.created ?? "2026-01-01",
    ...partial,
  };
  store.ideas.push(entry);
  saveBacklogStore(repoRoot, store);
  return entry;
}

function initStore(): BacklogStore {
  try {
    return loadBacklogStore(repoRoot);
  } catch {
    // unreachable for a fresh fixture — loadBacklogStore never throws on missing
    return { schema: "backlog/1", ideas: [] };
  }
}

describe("runBacklogAdd", () => {
  it("creates the store and stamps the entry", async () => {
    const code = await runBacklogAdd({
      topic: "为什么军官要定期轮岗",
      note: "防山头 vs 经验连续性",
      cwd: repoRoot,
    });
    expect(code).toBe(0);
    expect(existsSync(path.join(repoRoot, "backlog.yaml"))).toBe(true);
    const store = loadBacklogStore(repoRoot);
    expect(store.ideas).toHaveLength(1);
    expect(store.ideas[0]?.status).toBe("idea");
    expect(store.ideas[0]?.source).toBe("manual");
    expect(store.ideas[0]?.topic).toBe("为什么军官要定期轮岗");
  });

  it("carries note, anchors, content and lang", async () => {
    const contentFile = path.join(repoRoot, "note.md");
    writeFileSync(contentFile, "一段很长的头脑风暴内容。".repeat(20), "utf8");
    await runBacklogAdd({
      topic: "停火线机制",
      note: "监督机制与利益冻结",
      anchors: ["板门店停战协定", "克什米尔 LoC"],
      contentFile,
      lang: "zh-CN",
      cwd: repoRoot,
    });
    const entry = loadBacklogStore(repoRoot).ideas[0]!;
    expect(entry.anchors).toEqual(["板门店停战协定", "克什米尔 LoC"]);
    expect(entry.content).toContain("头脑风暴");
    expect(entry.lang).toBe("zh-CN");
  });

  it("rejects a missing or empty --content-file", async () => {
    expect(
      await runBacklogAdd({
        topic: "t",
        contentFile: "no-such.md",
        cwd: repoRoot,
      }),
    ).toBe(1);
    const empty = path.join(repoRoot, "empty.md");
    writeFileSync(empty, "   \n", "utf8");
    expect(
      await runBacklogAdd({ topic: "t", contentFile: empty, cwd: repoRoot }),
    ).toBe(1);
    // Nothing was added: the store still holds no entries.
    expect(loadBacklogStore(repoRoot).ideas).toEqual([]);
  });

  it("blocks on catalog overlap and --force overrules", async () => {
    addArticle(
      "任务式指挥",
      "---\nproject: t\n---\n\n# 任务式指挥\n\n条令与放权的历史。",
    );
    const blocked = await runBacklogAdd({
      topic: "任务式指挥",
      cwd: repoRoot,
    });
    expect(blocked).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /overlap with the existing catalog/,
    );
    expect(consoleErrors.join("\n")).toMatch(/任务式指挥/);
    expect(loadBacklogStore(repoRoot).ideas).toHaveLength(0);

    const forced = await runBacklogAdd({
      topic: "任务式指挥",
      force: true,
      cwd: repoRoot,
    });
    expect(forced).toBe(0);
    expect(loadBacklogStore(repoRoot).ideas).toHaveLength(1);
    expect(consoleOutput.join("\n")).toMatch(/overridden by --force/);
  });

  it("does NOT false-positive on a fresh topic", async () => {
    addArticle("航母与军种文化", "# 航母组织\n\n舰载机联队。");
    const code = await runBacklogAdd({ topic: "军官轮岗制度", cwd: repoRoot });
    expect(code).toBe(0);
    expect(consoleOutput.join("\n")).not.toMatch(/overlap/);
  });

  it("stores the draft duration and rejects a bad one", async () => {
    await runBacklogAdd({
      topic: "欧·亨利《女巫的面包》",
      duration: 440,
      cwd: repoRoot,
    });
    expect(loadBacklogStore(repoRoot).ideas[0]?.duration).toBe(440);
    const bad = await runBacklogAdd({
      topic: "另一篇",
      duration: 0,
      cwd: repoRoot,
    });
    expect(bad).toBe(1);
    expect(consoleErrors.join("\n")).toContain(
      "--duration must be a whole number of seconds",
    );
  });
});

describe("the backlog page follows the pool (2026-12-08)", () => {
  it("regenerates the page when an idea is added", async () => {
    expect(existsSync(path.join(repoRoot, "backlog.html"))).toBe(false);
    const code = await runBacklogAdd({
      topic: "为什么军官要定期轮岗",
      cwd: repoRoot,
    });
    expect(code).toBe(0);
    const page = path.join(repoRoot, "backlog.html");
    expect(existsSync(page)).toBe(true);
    expect(readFileSync(page, "utf8")).toContain("为什么军官要定期轮岗");
  });

  it("regenerates the page when an entry changes state", async () => {
    seedEntry({ id: "2026-01-01-x", topic: "会掉色的点子", status: "idea" });
    await runBacklogAdd({ topic: "新点子", cwd: repoRoot });
    await runBacklogDrop({ id: "2026-01-01-x", cwd: repoRoot });
    const page = readFileSync(path.join(repoRoot, "backlog.html"), "utf8");
    // The dropped idea leaves the open pool; the page must not keep it.
    expect(page).not.toContain("会掉色的点子");
    expect(page).toContain("新点子");
  });

  it("keeps the page when a receipt is stamped", async () => {
    const entry = seedEntry({
      id: "2026-01-01-y",
      topic: "带闸门的点子",
      status: "idea",
      kind: "novel",
    });
    const code = await runBacklogRecord({
      target: entry.id,
      stages: ["script-review"],
      cwd: repoRoot,
    });
    expect(code).toBe(0);
    expect(readFileSync(path.join(repoRoot, "backlog.html"), "utf8")).toContain(
      "带闸门的点子",
    );
  });
});

describe("list / approve / drop / reset lifecycle", () => {
  it("list hides dropped by default and filters by status", async () => {
    const dropped = seedEntry({
      id: "2026-01-01-dropped",
      status: "dropped",
      drop_reason: "写过了",
    });
    const kept = seedEntry({ id: "2026-01-02-kept" });

    await runBacklogList({ cwd: repoRoot });
    const text = consoleOutput.join("\n");
    expect(text).toContain(kept.id);
    expect(text).not.toContain(dropped.id);

    await runBacklogList({ status: "dropped", cwd: repoRoot });
    expect(consoleOutput.join("\n")).toMatch(/dropped: 写过了/);
  });

  it("approve moves proposed → idea and rejects illegal moves", async () => {
    seedEntry({
      id: "2026-01-01-harvested",
      status: "proposed",
      source: "harvest:docs/plans/x.md",
    });

    expect(
      await runBacklogApprove({ id: "2026-01-01-harvested", cwd: repoRoot }),
    ).toBe(0);
    expect(loadBacklogEntry(repoRoot, "2026-01-01-harvested")?.status).toBe(
      "idea",
    );

    consoleErrors = [];
    expect(
      await runBacklogApprove({ id: "2026-01-01-harvested", cwd: repoRoot }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/cannot move/);
  });

  it("reset recovers a stuck drafting entry", async () => {
    const seeded = seedEntry({
      status: "drafting",
      drafting_at: new Date().toISOString(),
    });

    expect(await runBacklogReset({ id: seeded.id, cwd: repoRoot })).toBe(0);
    const entry = loadBacklogEntry(repoRoot, seeded.id)!;
    expect(entry.status).toBe("idea");
    expect(entry.drafting_at).toBeUndefined();
  });

  it("reports unknown ids with the available list", async () => {
    seedEntry({});
    consoleErrors = [];
    expect(await runBacklogDrop({ id: "no-such-id", cwd: repoRoot })).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /no backlog entry "no-such-id" — ids:/,
    );
  });
});

describe("runBacklogRecord — novel gate receipts", () => {
  it("rejects an unknown kind", async () => {
    const seeded = seedEntry({});
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        kind: "essay",
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/unknown kind "essay"/);
  });

  it("add stores kind: novel with --kind", async () => {
    expect(
      await runBacklogAdd({
        topic: "《毛大福》改编",
        kind: "novel",
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(loadBacklogStore(repoRoot).ideas[0]?.kind).toBe("novel");
  });

  it("stamps kind by entry id before a project exists", async () => {
    const seeded = seedEntry({});
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        kind: "novel",
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(loadBacklogEntry(repoRoot, seeded.id)?.kind).toBe("novel");
  });

  it("stamps gate receipts by project slug; the first stamp wins", async () => {
    const seeded = seedEntry({
      status: "drafted",
      project: "novel-film",
      kind: "novel",
    });
    expect(
      await runBacklogRecord({
        target: "novel-film",
        stages: ["script-review", "characters"],
        cwd: repoRoot,
      }),
    ).toBe(0);
    const entry = loadBacklogEntry(repoRoot, seeded.id)!;
    expect(entry?.progress?.["script-review"]).toBeDefined();
    expect(entry?.progress?.["characters"]).toBeDefined();
    consoleOutput = [];
    expect(
      await runBacklogRecord({
        target: "novel-film",
        stages: ["characters"],
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(consoleOutput.join("\n")).toMatch(/nothing to record/);
  });

  it("refuses gate stamps on a non-novel entry", async () => {
    const seeded = seedEntry({ status: "drafted", project: "essay-film" });
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: "essay-film",
        stages: ["characters"],
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/是小说审批闸门/);
    expect(
      loadBacklogEntry(repoRoot, seeded.id)?.progress?.["characters"],
    ).toBeUndefined();
  });

  it("refuses a project slug that names no directory", async () => {
    const seeded = seedEntry({ status: "idea" });
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        project: "no-such-film",
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /projects\/no-such-film does not exist/,
    );
  });

  it("refuses to set a status other than drafted", async () => {
    const seeded = seedEntry({ status: "idea" });
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        status: "dropped",
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/only "drafted" can be set/);
  });

  it("reconciles a film produced outside the backlog", async () => {
    mkdirSync(path.join(repoRoot, "projects", "ad-hoc-film"), {
      recursive: true,
    });
    const seeded = seedEntry({ status: "idea" });
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        project: "ad-hoc-film",
        status: "drafted",
        cwd: repoRoot,
      }),
    ).toBe(0);
    const entry = loadBacklogEntry(repoRoot, seeded.id)!;
    expect(entry?.status).toBe("drafted");
    expect(entry?.project).toBe("ad-hoc-film");
    expect(entry?.drafted_at).toBeDefined();
  });

  it("refuses to mark an entry drafted without a project", async () => {
    const seeded = seedEntry({ status: "idea" });
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        status: "drafted",
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/has no project/);
  });

  it("appends and resolves defects", async () => {
    const seeded = seedEntry({ status: "drafted", project: "novel-film" });
    expect(
      await runBacklogRecord({
        target: "novel-film",
        stages: [],
        defect: "scene_60 残留纹理",
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(loadBacklogEntry(repoRoot, seeded.id)?.defects).toEqual([
      "scene_60 残留纹理",
    ]);
    expect(
      await runBacklogRecord({
        target: "novel-film",
        stages: [],
        defectResolve: 1,
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(loadBacklogEntry(repoRoot, seeded.id)?.defects).toBeUndefined();
  });

  it("reports an unknown target", async () => {
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: "ghost",
        stages: ["script-review"],
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /no backlog entry matches "ghost" by id or project/,
    );
  });

  it("lists ids with their projects when the target matches nothing", async () => {
    seedEntry({ id: "2026-01-01-q", project: "film-q" });
    seedEntry({ id: "2026-01-01-bare" });
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: "ghost",
        stages: [],
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /entries: 2026-01-01-q \(film-q\), 2026-01-01-bare/,
    );
  });
});
describe("runBacklogAdd — validation and near-duplicate gates", () => {
  it("rejects an unknown --kind", async () => {
    expect(
      await runBacklogAdd({
        topic: "官制考",
        kind: "essay",
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/unknown kind "essay"/);
    expect(loadBacklogStore(repoRoot).ideas).toEqual([]);
  });

  it("rejects a fractional --duration", async () => {
    expect(
      await runBacklogAdd({ topic: "另一篇", duration: 2.5, cwd: repoRoot }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toContain(
      "--duration must be a whole number of seconds",
    );
    expect(loadBacklogStore(repoRoot).ideas).toEqual([]);
  });

  it("blocks a near-duplicate twin; --force keeps it with a warning", async () => {
    expect(
      await runBacklogAdd({ topic: "停火线为何冻结几十年", cwd: repoRoot }),
    ).toBe(0);

    consoleErrors = [];
    const blocked = await runBacklogAdd({
      topic: "停火线为何冻结几十年：机制篇",
      cwd: repoRoot,
    });
    expect(blocked).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /near-duplicate of existing backlog entry "停火线为何冻结几十年"/,
    );
    expect(loadBacklogStore(repoRoot).ideas).toHaveLength(1);

    consoleOutput = [];
    const forced = await runBacklogAdd({
      topic: "停火线为何冻结几十年：机制篇",
      force: true,
      cwd: repoRoot,
    });
    expect(forced).toBe(0);
    expect(consoleOutput.join("\n")).toMatch(
      /near-duplicate warning overridden by --force/,
    );
    expect(loadBacklogStore(repoRoot).ideas).toHaveLength(2);
  });
});

describe("runBacklogList — views and warnings", () => {
  it("explains an empty pool", async () => {
    expect(await runBacklogList({ cwd: repoRoot })).toBe(0);
    expect(consoleOutput.join("\n")).toContain(
      'backlog is empty — add ideas with `video backlog add "<topic>"`',
    );
  });

  it("explains a filtered-empty view", async () => {
    seedEntry({});
    expect(await runBacklogList({ status: "dropped", cwd: repoRoot })).toBe(0);
    expect(consoleOutput.join("\n")).toContain(
      "no entries in this view — `--all` shows dropped ones too",
    );
  });

  it("--all shows dropped entries", async () => {
    const dropped = seedEntry({ id: "2026-01-01-d", status: "dropped" });
    const kept = seedEntry({ id: "2026-01-01-k" });
    expect(await runBacklogList({ all: true, cwd: repoRoot })).toBe(0);
    const text = consoleOutput.join("\n");
    expect(text).toContain(dropped.id);
    expect(text).toContain(kept.id);
  });

  it("warns about a stale drafting entry", async () => {
    const stale = seedEntry({
      id: "2026-01-01-stale",
      status: "drafting",
      drafting_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const fresh = seedEntry({ id: "2026-01-02-fresh" });
    expect(await runBacklogList({ cwd: repoRoot })).toBe(0);
    const text = consoleOutput.join("\n");
    expect(text).toContain(`! ${stale.id} stuck in drafting since`);
    expect(text).toContain("`video backlog reset 2026-01-01-stale`");
    expect(text).toContain(fresh.id);
  });

  it("renders the project link and published receipts per entry", async () => {
    seedEntry({
      id: "2026-01-01-pub",
      topic: "已发布的点子",
      status: "drafted",
      project: "film-x",
      publish: {
        "wechat-zh": { title: "测试标题", source: "film-x" },
      },
    });
    expect(await runBacklogList({ cwd: repoRoot })).toBe(0);
    const text = consoleOutput.join("\n");
    expect(text).toContain("→ film-x");
    expect(text).toContain("published wechat-zh《测试标题》");
  });
});

describe("lifecycle edges", () => {
  it("records the drop reason on the entry", async () => {
    const seeded = seedEntry({});
    expect(
      await runBacklogDrop({
        id: seeded.id,
        reason: "写重了",
        cwd: repoRoot,
      }),
    ).toBe(0);
    const entry = loadBacklogEntry(repoRoot, seeded.id)!;
    expect(entry.status).toBe("dropped");
    expect(entry.drop_reason).toBe("写重了");
  });

  it("reports ids as (none) on an empty pool", async () => {
    consoleErrors = [];
    expect(await runBacklogDrop({ id: "ghost", cwd: repoRoot })).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/ids: \(none\)/);
  });
});

describe("a broken store fails loudly", () => {
  function breakDb(): void {
    writeFileSync(path.join(repoRoot, "data", "factory.db"), "not a database");
  }

  it("approve reports the broken database", async () => {
    breakDb();
    consoleErrors = [];
    expect(await runBacklogApprove({ id: "2026-01-01-x", cwd: repoRoot })).toBe(
      1,
    );
    expect(consoleErrors.join("\n")).toMatch(
      /the backlog database is missing or broken/,
    );
  });

  it("record reports the broken database", async () => {
    breakDb();
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: "2026-01-01-x",
        stages: ["script-review"],
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      /the backlog database is missing or broken/,
    );
  });
});

describe("runBacklogRecord — defect and reconciliation edges", () => {
  it("rejects a defect index below 1", async () => {
    const seeded = seedEntry({});
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        defectResolve: 0,
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/序号从 1 开始（收到 0）/);
  });

  it("rejects resolving a defect the entry does not carry", async () => {
    const seeded = seedEntry({});
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: seeded.id,
        stages: [],
        defectResolve: 1,
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      new RegExp(`没有第 1 条缺陷 — 见 backlog status 的 defects 行`),
    );
  });

  it("refuses --status drafted on an already drafted entry", async () => {
    const seeded = seedEntry({ status: "drafted", project: "film-y" });
    consoleErrors = [];
    expect(
      await runBacklogRecord({
        target: "film-y",
        stages: [],
        status: "drafted",
        cwd: repoRoot,
      }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(
      new RegExp(`${seeded.id} is drafted — only an open entry`),
    );
  });

  it("stamps non-gate stages on a non-novel entry", async () => {
    const seeded = seedEntry({ status: "drafted", project: "essay-film" });
    expect(
      await runBacklogRecord({
        target: "essay-film",
        stages: ["render"],
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(
      loadBacklogEntry(repoRoot, seeded.id)?.progress?.["render"],
    ).toBeDefined();
  });
});

describe("runBacklogRecord — re-link and multi-defect edges", () => {
  it("re-linking the same project changes nothing", async () => {
    const seeded = seedEntry({
      id: "2026-01-01-same",
      project: "same-film",
      status: "drafted",
      kind: "novel",
    });
    mkdirSync(path.join(repoRoot, "projects", "same-film"), {
      recursive: true,
    });
    consoleOutput = [];
    expect(
      await runBacklogRecord({
        target: "same-film",
        stages: [],
        project: "same-film",
        kind: "novel",
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(consoleOutput.join("\n")).toMatch(/nothing to record/);
    expect(loadBacklogEntry(repoRoot, seeded.id)?.project).toBe("same-film");
  });

  it("resolving one of several defects keeps the rest", async () => {
    const seeded = seedEntry({
      id: "2026-01-01-multi",
      status: "drafted",
      project: "multi",
      defects: ["甲", "乙"],
    });
    expect(
      await runBacklogRecord({
        target: "multi",
        stages: [],
        defectResolve: 1,
        cwd: repoRoot,
      }),
    ).toBe(0);
    expect(loadBacklogEntry(repoRoot, seeded.id)?.defects).toEqual(["乙"]);
  });

  it("verbs fall back to process.cwd() when no cwd is passed", async () => {
    const prev = process.cwd();
    process.chdir(repoRoot);
    try {
      const proposed = seedEntry({ id: "2026-01-01-p1", status: "proposed" });
      const drafting = seedEntry({
        id: "2026-01-01-p2",
        status: "drafting",
        drafting_at: new Date().toISOString(),
      });
      expect(await runBacklogAdd({ topic: "默认目录" })).toBe(0);
      expect(await runBacklogList({})).toBe(0);
      expect(await runBacklogApprove({ id: proposed.id })).toBe(0);
      expect(await runBacklogReset({ id: drafting.id })).toBe(0);
      expect(await runBacklogDrop({ id: proposed.id, reason: "过了" })).toBe(0);
      expect(await runBacklogRecord({ target: drafting.id, stages: [] })).toBe(
        0,
      );
    } finally {
      process.chdir(prev);
    }
    const added = loadBacklogStore(repoRoot).ideas.find(
      (e) => e.topic === "默认目录",
    );
    expect(added).toBeDefined();
    expect(loadBacklogEntry(repoRoot, "2026-01-01-p2")?.status).toBe("idea");
  });
});

describe("registerBacklog — commander wiring", () => {
  function cli(): Command {
    const p = new Command();
    p.exitOverride(); // never process.exit on help/errors
    registerBacklog(p);
    return p;
  }

  function argv(parts: string[]): string[] {
    return ["node", "video", "backlog", ...parts];
  }

  it("add maps every flag through", async () => {
    const contentFile = path.join(repoRoot, "cli-note.md");
    writeFileSync(contentFile, "长篇笔记正文。", "utf8");
    await cli().parseAsync(
      argv([
        "add",
        "军官轮岗",
        "--note",
        "机制一句话",
        "--anchor",
        "板门店",
        "--anchor",
        "克什米尔",
        "--content-file",
        contentFile,
        "--lang",
        "zh-CN",
        "--duration",
        "90",
        "--kind",
        "novel",
        "--force",
        "--cwd",
        repoRoot,
      ]),
    );
    expect(process.exitCode).toBe(0);
    const entry = loadBacklogStore(repoRoot).ideas[0]!;
    expect(entry.topic).toBe("军官轮岗");
    expect(entry.note).toBe("机制一句话");
    expect(entry.anchors).toEqual(["板门店", "克什米尔"]);
    expect(entry.content).toContain("长篇笔记正文");
    expect(entry.lang).toBe("zh-CN");
    expect(entry.duration).toBe(90);
    expect(entry.kind).toBe("novel");
    process.exitCode = 0;
  });

  it("list --json --all emits machine-readable rows including dropped", async () => {
    seedEntry({ id: "2026-01-01-d", status: "dropped" });
    seedEntry({ id: "2026-01-01-k" });
    await cli().parseAsync(
      argv(["list", "--json", "--all", "--status", "idea", "--cwd", repoRoot]),
    );
    expect(process.exitCode).toBe(0);
    const payload = JSON.parse(consoleOutput.join("\n")) as {
      schema: string;
      ideas: { id: string }[];
    };
    expect(payload.schema).toBe("backlog/1");
    const ids = payload.ideas.map((idea) => idea.id);
    expect(ids).toContain("2026-01-01-d");
    expect(ids).toContain("2026-01-01-k");
    process.exitCode = 0;
  });

  it("approve / drop --reason / reset flow through the CLI", async () => {
    seedEntry({ id: "2026-01-01-p", status: "proposed" });
    await cli().parseAsync(
      argv(["approve", "2026-01-01-p", "--cwd", repoRoot]),
    );
    expect(process.exitCode).toBe(0);
    expect(loadBacklogEntry(repoRoot, "2026-01-01-p")?.status).toBe("idea");

    const drafting = seedEntry({
      id: "2026-01-01-dr",
      status: "drafting",
      drafting_at: new Date().toISOString(),
    });
    await cli().parseAsync(argv(["reset", drafting.id, "--cwd", repoRoot]));
    expect(process.exitCode).toBe(0);
    const reset = loadBacklogEntry(repoRoot, drafting.id)!;
    expect(reset.status).toBe("idea");
    expect(reset.drafting_at).toBeUndefined();

    await cli().parseAsync(
      argv([
        "drop",
        "2026-01-01-p",
        "--reason",
        "too broad",
        "--cwd",
        repoRoot,
      ]),
    );
    expect(process.exitCode).toBe(0);
    expect(loadBacklogEntry(repoRoot, "2026-01-01-p")?.drop_reason).toBe(
      "too broad",
    );
    process.exitCode = 0;
  });

  it("record maps stages, defects and --defect-resolve", async () => {
    seedEntry({
      id: "2026-01-01-n",
      topic: "《毛大福》改编",
      kind: "novel",
      status: "drafted",
      project: "maofu",
    });

    await cli().parseAsync(
      argv([
        "record",
        "maofu",
        "script-review",
        "characters",
        "--defect",
        "scene_60 残留纹理",
        "--cwd",
        repoRoot,
      ]),
    );
    expect(process.exitCode).toBe(0);
    const stamped = loadBacklogEntry(repoRoot, "2026-01-01-n")!;
    expect(stamped.progress?.["script-review"]).toBeDefined();
    expect(stamped.progress?.["characters"]).toBeDefined();
    expect(stamped.defects).toEqual(["scene_60 残留纹理"]);

    consoleOutput = [];
    await cli().parseAsync(
      argv(["record", "maofu", "--defect-resolve", "1", "--cwd", repoRoot]),
    );
    expect(process.exitCode).toBe(0);
    expect(consoleOutput.join("\n")).toContain("已解决缺陷: scene_60 残留纹理");
    expect(loadBacklogEntry(repoRoot, "2026-01-01-n")?.defects).toBeUndefined();
    process.exitCode = 0;
  });

  it("html renders the page without opening a browser", async () => {
    seedEntry({ id: "2026-01-01-h", topic: "页面点子" });
    await cli().parseAsync(argv(["html", "--no-open", "--cwd", repoRoot]));
    expect(process.exitCode).toBe(0);
    const page = path.join(repoRoot, "backlog.html");
    expect(existsSync(page)).toBe(true);
    expect(readFileSync(page, "utf8")).toContain("页面点子");
    expect(consoleOutput.join("\n")).toContain("backlog.html");
    process.exitCode = 0;
  });

  it("html hands the page to the OS opener unless --no-open", async () => {
    seedEntry({ id: "2026-01-01-o", topic: "自动打开" });
    openMock.mockClear();
    await cli().parseAsync(argv(["html", "--cwd", repoRoot]));
    expect(process.exitCode).toBe(0);
    if (process.platform === "darwin") {
      expect(openMock).toHaveBeenCalledWith(
        "open",
        [path.join(repoRoot, "backlog.html")],
        expect.any(Function),
      );
    }
    process.exitCode = 0;
  });

  it("record reconciles a film with --kind/--project/--status/--defect in one call", async () => {
    mkdirSync(path.join(repoRoot, "projects", "new-film"), {
      recursive: true,
    });
    const seeded = seedEntry({ id: "2026-01-01-r", topic: "外部成片" });
    await cli().parseAsync(
      argv([
        "record",
        seeded.id,
        "--kind",
        "novel",
        "--project",
        "new-film",
        "--status",
        "drafted",
        "--defect",
        "色偏",
        "--cwd",
        repoRoot,
      ]),
    );
    expect(process.exitCode).toBe(0);
    const entry = loadBacklogEntry(repoRoot, seeded.id)!;
    expect(entry.status).toBe("drafted");
    expect(entry.project).toBe("new-film");
    expect(entry.kind).toBe("novel");
    expect(entry.defects).toEqual(["色偏"]);
    expect(consoleOutput.join("\n")).toContain("status: drafted");
    process.exitCode = 0;
  });

  it("bare CLI verbs default to the process cwd", async () => {
    seedEntry({ id: "2026-01-01-b1", status: "proposed" });
    const drafting = seedEntry({
      id: "2026-01-01-b2",
      status: "drafting",
      drafting_at: new Date().toISOString(),
    });
    const prev = process.cwd();
    process.chdir(repoRoot);
    try {
      await cli().parseAsync(["node", "video", "backlog", "add", "裸调用"]);
      await cli().parseAsync(["node", "video", "backlog", "list"]);
      await cli().parseAsync([
        "node",
        "video",
        "backlog",
        "approve",
        "2026-01-01-b1",
      ]);
      await cli().parseAsync([
        "node",
        "video",
        "backlog",
        "reset",
        drafting.id,
      ]);
      await cli().parseAsync([
        "node",
        "video",
        "backlog",
        "drop",
        "2026-01-01-b1",
      ]);
      await cli().parseAsync([
        "node",
        "video",
        "backlog",
        "record",
        drafting.id,
      ]);
      await cli().parseAsync(["node", "video", "backlog", "html", "--no-open"]);
    } finally {
      process.chdir(prev);
    }
    expect(process.exitCode).toBe(0);
    expect(loadBacklogEntry(repoRoot, drafting.id)?.status).toBe("idea");
    expect(
      loadBacklogEntry(repoRoot, "2026-01-01-b1")?.drop_reason,
    ).toBeUndefined();
    process.exitCode = 0;
  });
});
