import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BacklogEntry } from "./backlog-store.js";
import type { AnalyticsSnapshot } from "./channel-analytics-analysis.js";
import { sqliteAvailable } from "./sqlite.js";
import {
  BACKLOG_DB_SCHEMA_VERSION,
  evidenceRows,
  BacklogDbError,
  importAnalyticsSnapshot,
  openBacklogDb,
  patchIdeas,
  pruneTable,
  tableRows,
  publishReceiptsOf,
  readIdeas,
  tableCounts,
  upsertIdeas,
  verifyStore,
  verifyTable,
} from "./backlog-db.js";

/**
 * The database side of the backlog: the entry must survive the round
 * trip unchanged, the nested maps must land in their fact tables, the
 * analytics snapshots must become a time series (not six copies of one
 * table), and a missing database must be an error rather than an empty
 * store.
 */

const ENTRY: BacklogEntry = {
  id: "2026-12-11-demo-1",
  topic: "为什么停火线能冻结几十年",
  note: "监督机制 + 利益冻结",
  anchors: ["板门店停战协议", "克什米尔 LoC"],
  status: "drafted",
  project: "demo-1",
  source: "manual",
  created: "2026-12-11",
  drafted_at: "2026-12-11T10:00:00.000Z",
  links: { "yt-en": "https://youtu.be/abc" },
  publish: {
    "wechat-zh": {
      title: "停火线",
      description: "正文",
      topics: ["历史"],
      durationSec: 240,
      visible: 1,
      publishedAt: "2026-12-11T12:00:00.000Z",
    },
  },
  progress: { "make-zh": "2026-12-11T09:00:00.000Z" },
  judge: {
    score: 88,
    rank: 2,
    eligible: true,
    judged_at: "2026-12-11T08:00:00.000Z",
  },
};

const SNAPSHOT: AnalyticsSnapshot = {
  schema: "channel-analytics/1",
  generatedAt: "2026-12-11T00:00:00.000Z",
  notes: [],
  rows: [
    {
      platform: "youtube",
      id: "vid-1",
      title: "为什么停火线能冻结几十年",
      durationSec: 240,
      publishedAt: "2026-12-01",
      views: 100,
      likes: 8,
      comments: 2,
    },
  ],
};

let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "backlog-db-"));
});

afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

describe.skipIf(!sqliteAvailable())("the backlog database", () => {
  it("round-trips an entry unchanged", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      upsertIdeas(db, [ENTRY]);
      const read = readIdeas(db);
      expect(read).toHaveLength(1);
      expect(read[0]).toEqual(ENTRY);
    } finally {
      db.close();
    }
  });

  it("writes nothing when the entry did not change", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      expect(upsertIdeas(db, [ENTRY])).toEqual({ written: 1, unchanged: 0 });
      expect(upsertIdeas(db, [ENTRY])).toEqual({ written: 0, unchanged: 1 });
    } finally {
      db.close();
    }
  });

  it("lands the nested maps in their fact tables", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      upsertIdeas(db, [ENTRY]);
      const counts = tableCounts(db);
      expect(counts["idea_events"]).toBe(1);
      expect(counts["publish_receipts"]).toBe(1);
      expect(counts["links"]).toBe(1);
      const receipts = publishReceiptsOf(db, ENTRY.id);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.lane).toBe("wechat-zh");
      expect(receipts[0]?.title).toBe("停火线");
    } finally {
      db.close();
    }
  });

  it("gives a link the platform and the platform's own video id", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      upsertIdeas(db, [
        {
          ...ENTRY,
          links: {
            "yt-en": "https://youtu.be/dQw4w9WgXcQ",
            "bili-zh": "https://www.bilibili.com/video/BV11TCyztEqA",
          },
        },
      ]);
      const rows = db
        .prepare("SELECT lane, platform, video_id FROM links ORDER BY lane")
        .all();
      expect(rows).toEqual([
        {
          lane: "bili-zh",
          platform: "bilibili",
          video_id: "BV11TCyztEqA",
        },
        {
          lane: "yt-en",
          platform: "youtube",
          video_id: "dQw4w9WgXcQ",
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("takes a wechat link's video id from the publish receipt", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      // A wechat link is a short share code and carries no id; the
      // receipt for the same lane is where the publisher recorded it.
      upsertIdeas(db, [
        {
          ...ENTRY,
          links: { "wechat-zh": "https://weixin.qq.com/sph/A367pKcyX" },
          publish: {
            "wechat-zh": { title: "停火线", videoId: "export/abc123" },
          },
        },
      ]);
      const row = db.prepare("SELECT platform, video_id FROM links").get();
      expect(row).toEqual({ platform: "wechat", video_id: "export/abc123" });
    } finally {
      db.close();
    }
  });

  it("leaves a link's video id empty when nothing knows it", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      upsertIdeas(db, [
        {
          ...ENTRY,
          links: { "wechat-zh": "https://weixin.qq.com/sph/A367pKcyX" },
          publish: { "wechat-zh": { title: "停火线" } },
        },
      ]);
      const row = db.prepare("SELECT platform, video_id FROM links").get();
      // The platform is known; the id is not. The gap stays countable.
      expect(row).toEqual({ platform: "wechat", video_id: null });
    } finally {
      db.close();
    }
  });

  it("refuses to open a database that does not exist", () => {
    expect(() => openBacklogDb(repoRoot)).toThrow(BacklogDbError);
    expect(() => openBacklogDb(repoRoot)).toThrow(/video db restore/);
  });

  it("turns two snapshots into a time series, not two copies", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      importAnalyticsSnapshot(db, SNAPSHOT, "2026-12-10");
      importAnalyticsSnapshot(db, SNAPSHOT, "2026-12-11");
      const counts = tableCounts(db);
      expect(counts["videos"]).toBe(1);
      expect(counts["video_metrics"]).toBe(2);
      const days = db
        .prepare("SELECT observed_at FROM video_metrics ORDER BY observed_at")
        .all()
        .map((row) => String(row["observed_at"]));
      expect(days).toEqual(["2026-12-10", "2026-12-11"]);
    } finally {
      db.close();
    }
  });

  it("reports the drift between the database and the store", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      upsertIdeas(db, [ENTRY]);
      const store = { schema: "backlog/1", ideas: [ENTRY] };
      expect(verifyStore(db, store)).toEqual([]);

      const changed: BacklogEntry = { ...ENTRY, note: "改了" };
      expect(
        verifyStore(db, { schema: "backlog/1", ideas: [changed] }),
      ).toEqual([`differs: ${ENTRY.id}`]);
      expect(verifyStore(db, { schema: "backlog/1", ideas: [] })).toEqual([
        `only in db: ${ENTRY.id}`,
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps the schema version on the database", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      const row = db.prepare("SELECT version FROM schema_version").get();
      expect(Number(row?.["version"])).toBe(BACKLOG_DB_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!sqliteAvailable())("the mirror keeps the file's order", () => {
  it("serves the entries in the order the file lists them", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      const first: BacklogEntry = {
        id: "zzz-first",
        topic: "first",
        status: "idea",
        source: "manual",
        created: "2026-12-11",
      };
      const second: BacklogEntry = {
        ...first,
        id: "aaa-second",
        topic: "second",
      };
      upsertIdeas(db, [first, second]);
      expect(readIdeas(db).map((entry) => entry.id)).toEqual([
        "zzz-first",
        "aaa-second",
      ]);
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!sqliteAvailable())(
  "patchIdeas — one writer's changed fields",
  () => {
    it("merges the changed fields instead of replacing the row", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        upsertIdeas(db, [ENTRY]);
        patchIdeas(db, [
          { id: ENTRY.id, fields: { topic: "renamed" }, ordinal: 0 },
        ]);
        patchIdeas(db, [
          { id: ENTRY.id, fields: { status: "dropped" }, ordinal: 0 },
        ]);
        const row = readIdeas(db)[0]!;
        expect(row.topic).toBe("renamed");
        expect(row.status).toBe("dropped");
      } finally {
        db.close();
      }
    });

    it("merges into a nested map instead of replacing it", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        upsertIdeas(db, [
          { ...ENTRY, quality: { sfx: "mock", at: "2026-12-11" } },
        ]);
        patchIdeas(db, [
          { id: ENTRY.id, fields: { quality: { sfx: "real" } }, ordinal: 0 },
        ]);
        expect(readIdeas(db)[0]?.quality).toEqual({
          sfx: "real",
          at: "2026-12-11",
        });
      } finally {
        db.close();
      }
    });

    it("removes the field a null names", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        upsertIdeas(db, [ENTRY]);
        patchIdeas(db, [{ id: ENTRY.id, fields: { note: null }, ordinal: 0 }]);
        expect(readIdeas(db)[0]?.note).toBeUndefined();
      } finally {
        db.close();
      }
    });

    it("writes an entry that is not in the rows yet", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        patchIdeas(db, [{ id: ENTRY.id, fields: { ...ENTRY }, ordinal: 0 }]);
        expect(readIdeas(db)[0]?.id).toBe(ENTRY.id);
      } finally {
        db.close();
      }
    });

    it("leaves the rows it was not told about alone", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        upsertIdeas(db, [ENTRY, { ...ENTRY, id: "other" }]);
        patchIdeas(db, [
          { id: ENTRY.id, fields: { topic: "renamed" }, ordinal: 0 },
        ]);
        expect(readIdeas(db).map((entry) => entry.id)).toEqual([
          ENTRY.id,
          "other",
        ]);
        expect(readIdeas(db)[1]?.topic).toBe(ENTRY.topic);
      } finally {
        db.close();
      }
    });

    it("writes the link's platform and video id on the same path", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        upsertIdeas(db, [ENTRY]);
        patchIdeas(db, [
          {
            id: ENTRY.id,
            fields: { links: { "yt-en": "https://youtu.be/dQw4w9WgXcQ" } },
            ordinal: 0,
          },
        ]);
        expect(
          db.prepare("SELECT lane, platform, video_id FROM links").all(),
        ).toEqual([
          { lane: "yt-en", platform: "youtube", video_id: "dQw4w9WgXcQ" },
        ]);
      } finally {
        db.close();
      }
    });
  },
);

describe.skipIf(!sqliteAvailable())(
  "upsertIdeas — the authoritative write",
  () => {
    it("replaces the row, so a field the file dropped is gone", () => {
      const db = openBacklogDb(repoRoot, { create: true });
      try {
        const { note: _note, ...withoutNote } = ENTRY;
        upsertIdeas(db, [ENTRY]);
        upsertIdeas(db, [withoutNote]);
        expect(readIdeas(db)[0]?.note).toBeUndefined();
      } finally {
        db.close();
      }
    });
  },
);

describe.skipIf(!sqliteAvailable())("the tables the sources own", () => {
  it("counts the rows the sources do not have", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      for (let n = 0; n < 6; n += 1) {
        db.prepare("INSERT INTO videos (platform, video_id) VALUES (?, ?)").run(
          "youtube",
          `vid-${n}`,
        );
      }
      const drift = verifyTable(db, "videos", new Set<string>());
      expect(drift.length).toBeGreaterThan(0);
      expect(drift.join("\n")).toContain(
        "videos: 0 row(s) missing in db, 6 row(s) only in db",
      );
    } finally {
      db.close();
    }
  });

  it("says which table has no shape", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      expect(() => tableRows(db, "nonsense")).toThrow("no row shape");
    } finally {
      db.close();
    }
  });

  it("keeps the table whole when a delete fails", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      db.prepare("INSERT INTO videos (platform, video_id) VALUES (?, ?)").run(
        "youtube",
        "vid-1",
      );
      db.exec(
        "CREATE TRIGGER no_delete BEFORE DELETE ON videos BEGIN SELECT RAISE(ABORT, 'no'); END",
      );
      expect(() => pruneTable(db, "videos", new Set<string>())).toThrow();
      // The transaction rolled back: the row is still there.
      expect(tableRows(db, "videos").size).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!sqliteAvailable())("the evidence the judge reads", () => {
  it("is one row per platform and lane, with the day's counts", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      db.prepare(
        "INSERT INTO videos (platform, video_id, title, lane, is_short) VALUES (?, ?, ?, ?, ?)",
      ).run("youtube", "v1", "甲", "军制与战争史", 0);
      db.prepare(
        "INSERT INTO videos (platform, video_id, title, lane, is_short) VALUES (?, ?, ?, ?, ?)",
      ).run("youtube", "v2", "乙", "军制与战争史", 1);
      db.prepare(
        "INSERT INTO video_metrics (platform, video_id, observed_at, views, likes) VALUES (?, ?, ?, ?, ?)",
      ).run("youtube", "v1", "2026-12-13", 20, 2);
      db.prepare(
        "INSERT INTO video_metrics (platform, video_id, observed_at, views, likes) VALUES (?, ?, ?, ?, ?)",
      ).run("youtube", "v2", "2026-12-13", 10, 0);
      // An older day does not count: the evidence is the latest one.
      db.prepare(
        "INSERT INTO video_metrics (platform, video_id, observed_at, views, likes) VALUES (?, ?, ?, ?, ?)",
      ).run("youtube", "v1", "2026-12-01", 999, 99);

      const rows = evidenceRows(db);
      expect(rows).toEqual([
        {
          platform: "youtube",
          lane: "军制与战争史",
          films: 2,
          avgViews: 15,
          avgLikes: 1,
          shorts: 1,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("is empty when the channel has no observations", () => {
    const db = openBacklogDb(repoRoot, { create: true });
    try {
      expect(evidenceRows(db)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
