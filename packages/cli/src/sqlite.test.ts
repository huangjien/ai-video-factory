import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as NodeModule from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `openSqlite` is the lazy loader for `node:sqlite`: the happy path is
 * a plain `DatabaseSync`, and a runtime without the module must come
 * back as `SqliteUnavailableError`, not a crash at import time. The
 * `node:module` mock below is the only way to simulate that missing
 * runtime — `node:sqlite` is a compiled-in builtin here, so it cannot
 * be made to fail through the filesystem.
 */
const state = vi.hoisted(() => ({ fail: false }));

vi.mock("node:module", async () => {
  const actual = await vi.importActual<typeof NodeModule>("node:module");
  return {
    createRequire: (url: string) => {
      const require = actual.createRequire(url);
      return (id: string) => {
        if (state.fail) throw new Error("node:sqlite not compiled in");
        return require(id);
      };
    },
  };
});

import {
  SqliteUnavailableError,
  openSqlite,
  sqliteAvailable,
} from "./sqlite.js";

const dirs: string[] = [];

beforeEach(() => {
  state.fail = false;
});

afterEach(() => {
  state.fail = false;
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!sqliteAvailable())("openSqlite", () => {
  it("opens a writable database file that persists across handles", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sqlite-fixture-"));
    dirs.push(dir);
    const file = path.join(dir, "backlog.db");

    const db = openSqlite(file);
    db.exec(
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL UNIQUE)",
    );
    const insert = db.prepare("INSERT INTO notes (body) VALUES (?)");
    insert.run("first");
    insert.run("second");
    db.close();

    // A fresh handle sees the same schema and rows — the on-disk file.
    const again = openSqlite(file);
    expect(again.prepare("SELECT body FROM notes ORDER BY id").all()).toEqual([
      { body: "first" },
      { body: "second" },
    ]);
    // The UNIQUE constraint the schema declares is enforced.
    expect(() =>
      again.prepare("INSERT INTO notes (body) VALUES (?)").run("first"),
    ).toThrow();
    again.close();
  });

  it("upserts through the returned handle", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sqlite-upsert-"));
    dirs.push(dir);
    const db = openSqlite(path.join(dir, "upsert.db"));
    db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    const upsert = db.prepare(
      "INSERT INTO kv (k, v) VALUES (?, ?) " +
        "ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    );
    upsert.run("voice", "yunjian");
    upsert.run("voice", "yunxi");
    expect(db.prepare("SELECT v FROM kv WHERE k = ?").get("voice")).toEqual({
      v: "yunxi",
    });
    db.close();
  });

  it("readOnly handles can read but not write", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sqlite-ro-"));
    dirs.push(dir);
    const file = path.join(dir, "ro.db");
    const writer = openSqlite(file);
    writer.exec("CREATE TABLE t (x INTEGER)");
    writer.prepare("INSERT INTO t (x) VALUES (?)").run(1);
    writer.close();

    const reader = openSqlite(file, { readOnly: true });
    expect(reader.prepare("SELECT x FROM t").get()).toEqual({ x: 1 });
    expect(() =>
      reader.prepare("INSERT INTO t (x) VALUES (?)").run(2),
    ).toThrow();
    reader.close();
  });

  it("reports a missing node:sqlite as SqliteUnavailableError", () => {
    state.fail = true;
    expect(sqliteAvailable()).toBe(false);
    try {
      openSqlite(path.join(tmpdir(), "sqlite-unavailable.db"));
      expect.unreachable("openSqlite should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SqliteUnavailableError);
      expect((err as Error).message).toContain("Node 23.4+");
      expect((err as Error).name).toBe("SqliteUnavailableError");
    }
  });
});
