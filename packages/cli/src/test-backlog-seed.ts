import { parse as parseYaml } from "yaml";
import type { BacklogEntry, BacklogStore } from "./backlog-store.js";
import { initBacklogStore, saveBacklogStore } from "./backlog-store.js";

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
