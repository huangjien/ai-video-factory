import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { initBacklogStore } from "./backlog-store.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  collectFacts,
  formatAge,
  listProjectRoots,
  loadBacklogEntries,
  nextActionFor,
} from "./status-overview.js";

describe("status overview", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vf-overview-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  async function makeProject(name: string): Promise<string> {
    const proj = path.join(root, "projects", name);
    await mkdir(proj, { recursive: true });
    return proj;
  }

  async function touch(file: string, body = "x"): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body, "utf8");
  }

  it("reports the artifacts a project actually has", async () => {
    const proj = await makeProject("ov-one");
    await touch(path.join(proj, "article.md"));
    await touch(path.join(proj, "storyboard", "storyboard.yaml"));
    await touch(path.join(proj, "output", "final-mixed.mp4"));
    await touch(path.join(proj, "vertical", "output", "final-mixed.mp4"));
    await touch(path.join(proj, "vertical", "youtube", "shorts.mp4"));
    await touch(path.join(proj, "bilibili", "bvid.txt"));
    await touch(path.join(proj, "youtube", "upload.json"));
    const facts = await collectFacts(proj);
    expect(facts.slug).toBe("ov-one");
    expect(facts.article).toBe(true);
    expect(facts.storyboard).toBe(true);
    expect(facts.master).toBe(true);
    expect(facts.vertical).toBe(true);
    expect(facts.shorts).toBe(true);
    expect(facts.published).toBe(true);
    expect(facts.uploaded).toBe(true);
    expect(facts.masterAgeMs).toBeTypeOf("number");
  });

  it("lists only the project directories that hold a film", async () => {
    await makeProject("ov-a");
    await touch(path.join(root, "projects", "ov-a", "article.md"));
    await makeProject("ov-empty");
    expect(listProjectRoots(root)).toEqual([
      path.join(root, "projects", "ov-a"),
    ]);
  });

  it("walks the pipeline in order: draft → make → publish → vertical → shorts", async () => {
    const proj = await makeProject("ov-chain");
    let facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "video draft ov-chain",
    );

    await touch(path.join(proj, "article.md"));
    await touch(path.join(proj, "storyboard", "storyboard.yaml"));
    facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "video make ov-chain",
    );

    await touch(path.join(proj, "output", "final-mixed.mp4"));
    facts = await collectFacts(proj);
    expect(
      nextActionFor(facts, loadBacklogEntries(root).get("ov-chain")),
    ).toContain("bilibili-upload.py ov-chain");

    await touch(path.join(proj, "bilibili", "bvid.txt"));
    facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "video youtube ov-chain --upload --privacy private",
    );

    await touch(path.join(proj, "youtube", "upload.json"));
    facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "video vertical ov-chain",
    );

    await touch(path.join(proj, "vertical", "output", "final-mixed.mp4"));
    facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "video shorts projects/ov-chain/vertical --upload",
    );

    await touch(path.join(proj, "vertical", "youtube", "shorts.mp4"));
    facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "done — nothing to continue",
    );
  });

  it("stops a novel at its pending approval gate", async () => {
    const proj = await makeProject("ov-novel");
    await touch(path.join(proj, "article.md"));
    await touch(path.join(proj, "storyboard", "storyboard.yaml"));
    seedBacklogFromYaml(
      root,
      [
        "schema: backlog/1",
        "ideas:",
        "  - id: 2026-12-08-ov-novel",
        "    topic: 一个故事",
        "    status: drafted",
        "    created: 2026-12-08",
        "    project: ov-novel",
        "    kind: novel",
        "",
      ].join("\n"),
    );
    const facts = await collectFacts(proj);
    expect(
      nextActionFor(facts, loadBacklogEntries(root).get("ov-novel")),
    ).toContain("等待审批");
    expect(
      nextActionFor(facts, loadBacklogEntries(root).get("ov-novel")),
    ).toContain("video backlog record ov-novel script-review");
  });

  it("keeps the disk chain when the backlog store is malformed", async () => {
    const proj = await makeProject("ov-broken");
    await touch(path.join(proj, "article.md"));
    await touch(path.join(proj, "storyboard", "storyboard.yaml"));
    await touch(
      path.join(root, "backlog.yaml"),
      "schema: backlog/1\nideas: [\n",
    );
    const facts = await collectFacts(proj);
    expect(nextActionFor(facts, loadBacklogEntries(root).get("ov-chain"))).toBe(
      "video make ov-broken",
    );
  });

  it("lists a tree that only a finished film identifies", async () => {
    // A Python-pipeline film: a rendered movie and nothing else. It has
    // no storyboard and no state.yaml — the CLI used to say "no project
    // matching" for a film that was published and uploaded.
    const proj = path.join(root, "projects", "legacy-film");
    await mkdir(path.join(proj, "output"), { recursive: true });
    await writeFile(
      path.join(proj, "output", "legacy-film.mp4"),
      "video",
      "utf8",
    );
    expect(listProjectRoots(root)).toEqual([
      path.join(root, "projects", "legacy-film"),
    ]);
  });

  it("has nothing to run for a film the CLI pipeline does not own", async () => {
    const proj = path.join(root, "projects", "legacy-film");
    await mkdir(path.join(proj, "output"), { recursive: true });
    await writeFile(
      path.join(proj, "output", "legacy-film.mp4"),
      "video",
      "utf8",
    );
    const facts = await collectFacts(proj);
    expect(facts.master).toBe(true);
    expect(nextActionFor(facts, undefined)).toContain("外部管线");
  });
  it("stops suggesting work for a closed project", async () => {
    const proj = await makeProject("ov-closed");
    await touch(path.join(proj, "article.md"));
    await touch(path.join(proj, "storyboard", "storyboard.yaml"));
    await touch(path.join(proj, "output", "final-mixed.mp4"));
    await touch(proj + path.sep + "closed");
    const facts = await collectFacts(proj);
    expect(facts.closed).toBe(true);
    expect(nextActionFor(facts, undefined)).toContain("已完结");
  });

  it("formats an age in concrete units", () => {
    expect(formatAge(5_000)).toBe("5s");
    expect(formatAge(120_000)).toBe("2m");
    expect(formatAge(7_200_000)).toBe("2h");
    expect(formatAge(259_200_000)).toBe("3d");
  });
});
