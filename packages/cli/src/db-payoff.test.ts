import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  projectCosts,
  providerPerformance,
  publishReach,
  unattributedSpend,
  unresolvedLanes,
  unresolvedLinks,
} from "./db-payoff.js";
import { migrateBacklogDb } from "./backlog-db.js";
import { openSqlite, sqliteAvailable } from "./sqlite.js";
import type { DatabaseSync } from "node:sqlite";

let db: DatabaseSync;
let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "db-payoff-"));
  db = openSqlite(path.join(repoRoot, "payoff.db"));
  migrateBacklogDb(db);
});

afterEach(() => {
  db.close();
  rmSync(repoRoot, { recursive: true, force: true });
});

/** One idea, one published video, one observation per day. */
function seed(): void {
  db.exec(`
    INSERT INTO ideas (id, ordinal, topic, status, project, payload) VALUES
      ('idea-a', 0, 'A', 'published', 'proj-1', '{}'),
      ('idea-b', 1, 'B', 'published', 'proj-1', '{}'),
      ('idea-c', 2, 'C', 'published', 'proj-2', '{}');

    INSERT INTO links (idea_id, lane, url, platform, video_id) VALUES
      ('idea-a', 'yt-zh', 'https://youtu.be/aaaaaaaaaaa', 'youtube', 'aaaaaaaaaaa'),
      ('idea-b', 'yt-zh', 'https://youtu.be/bbbbbbbbbbb', 'youtube', 'bbbbbbbbbb'),
      ('idea-c', 'yt-zh', 'https://youtu.be/ccccccccccc', 'youtube', 'ccccccccccc'),
      ('idea-c', 'wechat-zh', 'https://weixin.qq.com/sph/CODE', 'wechat', NULL);

    INSERT INTO videos (platform, video_id, title, duration_sec, published_at, lane, lang, is_short) VALUES
      ('youtube', 'aaaaaaaaaaa', 'A', 60, '2026-12-01', 'yt-zh', 'zh', 0),
      ('youtube', 'bbbbbbbbbb', 'B', 60, '2026-12-01', 'yt-zh', 'zh', 0),
      ('youtube', 'ccccccccccc', 'C', 60, '2026-12-01', 'yt-zh', 'zh', 0);

    INSERT INTO video_metrics (platform, video_id, observed_at, views) VALUES
      ('youtube', 'aaaaaaaaaaa', '2026-12-02', 10),
      ('youtube', 'aaaaaaaaaaa', '2026-12-03', 20),
      ('youtube', 'aaaaaaaaaaa', '2026-12-04', 30),
      ('youtube', 'bbbbbbbbbb', '2026-12-02', 40),
      ('youtube', 'ccccccccccc', '2026-12-02', 50);

    INSERT INTO run_steps
      (run_id, project, provider, estimated_cost_usd, status) VALUES
      ('r1', 'proj-1', 'openai', 1.5, 'ok'),
      ('r2', 'proj-1', 'openai', 0.5, 'ok'),
      ('r3', 'proj-2', 'minimax', 2.0, 'ok'),
      ('r4', 'proj-3', 'minimax', 3.0, 'ok');
  `);
}

describe.skipIf(!sqliteAvailable())("the payoff queries", () => {
  it("counts the plays of the first three days", () => {
    seed();
    // A: three observations in the window, B and C: one each.
    expect(publishReach(db)).toEqual({ rows: 5, videos: 3 });
  });

  it("leaves a video's later observations out of the reach window", () => {
    seed();
    db.exec(
      "INSERT INTO video_metrics (platform, video_id, observed_at, views) VALUES ('youtube', 'aaaaaaaaaaa', '2026-12-10', 999)",
    );
    expect(publishReach(db).rows).toBe(5);
  });

  it("reports what a project cost and how much it reached", () => {
    seed();
    const rows = projectCosts(db);
    // proj-1 cost 2.0 and two videos (latest views 30 + 40 = 70).
    // proj-2 cost 2.0 and one video (50 views). proj-3 has no video.
    expect(rows).toEqual([
      { project: "proj-1", cost: 2, films: 2, views: 70 },
      { project: "proj-2", cost: 2, films: 1, views: 50 },
    ]);
  });

  it("reports a provider's spend and the reach of its projects", () => {
    seed();
    const rows = providerPerformance(db);
    // openai: 2.0 over 2 steps, one project, that project's reach.
    expect(rows[0]).toEqual({
      provider: "openai",
      cost: 2,
      steps: 2,
      projects: 1,
      films: 2,
      views: 70,
    });
    // minimax: 2.0 on proj-2 (one video). Its 3.0 on proj-3 is spend
    // with no published video — that is reported by
    // `unattributedSpend`, not folded into this row.
    expect(rows[1]).toEqual({
      provider: "minimax",
      cost: 2,
      steps: 1,
      projects: 1,
      films: 1,
      views: 50,
    });
  });

  it("shows the spend the joins cannot attribute", () => {
    seed();
    const unattributed = unattributedSpend(db);
    // proj-3 cost 3.0 has no published video at all.
    expect(unattributed.projects).toEqual([{ project: "proj-3", cost: 3 }]);
    // minimax spent 3.0 on proj-3 — spend with no video to show for
    // it — so it is listed here even though it also has a row above.
    expect(unattributed.providers).toEqual([
      { provider: "minimax", cost: 3, steps: 1 },
    ]);
  });

  it("counts the links whose video id is unknown", () => {
    seed();
    expect(unresolvedLanes(db)).toEqual([
      { platform: "wechat", lane: "wechat-zh", count: 1 },
    ]);
    expect(unresolvedLinks(db)).toEqual([
      {
        idea_id: "idea-c",
        lane: "wechat-zh",
        platform: "wechat",
        video_id: null,
      },
    ]);
  });
});
