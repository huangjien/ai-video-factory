import { parse as parseYaml } from "yaml";
import type { BacklogEntry, BacklogStore } from "./backlog-store.js";
import { initBacklogStore, saveBacklogStore } from "./backlog-store.js";
import { openBacklogDb } from "./backlog-db.js";

/**
 * Seed a store from YAML text.
 *
 * The tests write the store as YAML because that is how it reads; the
 * database is where it lives. This is the one place that bridges the
 * two, so the tests do not each have to know the store's storage.
 */
export function seedBacklogFromYaml(repoRoot: string, yaml: string): void {
  const parsed = parseYaml(yaml) as Partial<BacklogStore> | null;
  const ideas = (parsed?.ideas ?? []) as BacklogEntry[];
  initBacklogStore(repoRoot);
  saveBacklogStore(repoRoot, {
    schema: parsed?.schema ?? "backlog/1",
    ideas,
  });
}

/** The channel's record in the database: one video and one day's
 *  observation of it. This is the evidence the judge reads. */
export function seedChannelRecord(
  repoRoot: string,
  options: {
    platform?: string;
    videoId?: string;
    title?: string;
    lane?: string;
    observedAt?: string;
    views?: number;
    likes?: number;
  } = {},
): void {
  const db = openBacklogDb(repoRoot, { create: true });
  try {
    const platform = options.platform ?? "youtube";
    const videoId = options.videoId ?? "vid-1";
    db.prepare(
      `INSERT OR REPLACE INTO videos
         (platform, video_id, title, duration_sec, published_at, lane, lang, is_short)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      platform,
      videoId,
      options.title ?? "测试视频",
      240,
      "2026-11-01",
      options.lane ?? "未分类",
      "zh",
      0,
    );
    db.prepare(
      `INSERT OR REPLACE INTO video_metrics
         (platform, video_id, observed_at, views, likes, comments)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      platform,
      videoId,
      options.observedAt ?? "2026-11-25",
      options.views ?? 14,
      options.likes ?? 1,
      0,
    );
  } finally {
    db.close();
  }
}
