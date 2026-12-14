import { initBacklogStore } from "./backlog-store.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
});
