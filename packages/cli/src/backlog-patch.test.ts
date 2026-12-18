import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyMerge,
  asMergeDocument,
  cloneValue,
  diffRecords,
  diffStore,
  sameValue,
} from "./backlog-patch.js";
import { openSqlite, sqliteAvailable } from "./sqlite.js";

/**
 * The merge document is the vocabulary the file side and the database
 * side share: it says what CHANGED, so a writer never carries a stale
 * copy of a field it did not touch.
 */

describe("diffRecords — what changed", () => {
  it("names the changed field, not the whole record", () => {
    const document = diffRecords(
      { topic: "a", status: "idea" },
      { topic: "a", status: "dropped" },
    );
    expect(document).toEqual({ status: "dropped" });
  });

  it("compares a nested map field by field", () => {
    const document = diffRecords(
      { quality: { sfx: "mock", at: "t1" } },
      { quality: { sfx: "real", at: "t1" } },
    );
    expect(document).toEqual({ quality: { sfx: "real" } });
  });

  it("says a removed field with a null", () => {
    const document = diffRecords({ topic: "a", note: "n" }, { topic: "a" });
    expect(document).toEqual({ note: null });
  });

  it("says a new field with its value", () => {
    const document = diffRecords({ topic: "a" }, { topic: "a", project: "p" });
    expect(document).toEqual({ project: "p" });
  });

  it("finds nothing when nothing changed", () => {
    expect(diffRecords({ topic: "a" }, { topic: "a" })).toBeUndefined();
  });
});

describe("applyMerge — RFC 7396", () => {
  it("removes the field a null names", () => {
    const target: Record<string, unknown> = { topic: "a", note: "n" };
    applyMerge(target, { note: null });
    expect(target).toEqual({ topic: "a" });
  });

  it("merges into a nested map instead of replacing it", () => {
    const target: Record<string, unknown> = {
      quality: { sfx: "mock", at: "t1" },
    };
    applyMerge(target, { quality: { sfx: "real" } });
    expect(target).toEqual({ quality: { sfx: "real", at: "t1" } });
  });

  it("replaces a scalar with a map", () => {
    const target: Record<string, unknown> = { quality: "mock" };
    applyMerge(target, { quality: { sfx: "real" } });
    expect(target).toEqual({ quality: { sfx: "real" } });
  });
});

describe("diffStore — what one writer changed", () => {
  it("tells the added, the changed and the removed apart", () => {
    const intent = diffStore(
      [
        { id: "a", topic: "old" },
        { id: "b", topic: "gone" },
      ],
      [
        { id: "a", topic: "new" },
        { id: "c", topic: "fresh" },
      ],
    );
    expect([...intent.changed]).toEqual([["a", { topic: "new" }]]);
    expect(intent.added).toEqual([{ id: "c", topic: "fresh" }]);
    expect(intent.removed).toEqual(["b"]);
  });
});

describe("asMergeDocument", () => {
  it("drops the fields JSON drops anyway", () => {
    expect(asMergeDocument({ topic: "a", project: undefined })).toEqual({
      topic: "a",
    });
  });
});

describe("the edges of a value", () => {
  it("drops the keys JSON drops anyway", () => {
    expect(cloneValue({ a: undefined, b: 1 })).toEqual({ b: 1 });
  });

  it("tells a list from a map", () => {
    expect(sameValue([1], { 0: 1 })).toBe(false);
  });

  it("tells lists of another length apart", () => {
    expect(sameValue([1], [1, 2])).toBe(false);
  });

  it("tells a map with another key from the same map", () => {
    expect(sameValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it("ignores a field the old version never had a value for", () => {
    expect(diffRecords({ a: undefined, b: 1 }, { b: 1 })).toBeUndefined();
  });
});

/** A key that is not a number: SQLite's JSONB sorts the keys that look
 *  like integers first, which is a storage detail, not a merge rule.
 *  The store's keys — a field name, a stage, a lane — never do. */
const jsonKey = fc
  .string({ maxLength: 4 })
  .filter((key) => !/^-?\d+$/.test(key));

/** A JSON value, without the floats — the two sides must agree on the
 *  bytes, and a float has two spellings. */
const jsonValue = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.string({ maxLength: 4 }),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
    fc.array(tie("value"), { maxLength: 3 }),
    fc.dictionary(jsonKey, tie("value"), { maxKeys: 4 }),
  ),
})).value;

const jsonObject = fc.dictionary(jsonKey, jsonValue, { maxKeys: 4 });

/** The same, without a null: the store has no null-valued field, and a
 *  merge document cannot tell "null" from "gone". */
const jsonValueNoNull = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.string({ maxLength: 4 }),
    fc.integer(),
    fc.boolean(),
    fc.array(tie("value"), { maxLength: 3 }),
    fc.dictionary(jsonKey, tie("value"), { maxKeys: 4 }),
  ),
})).value;

const jsonObjectNoNull = fc.dictionary(jsonKey, jsonValueNoNull, {
  maxKeys: 4,
});

describe.skipIf(!sqliteAvailable())(
  "the file side and the database side merge alike",
  () => {
    it("applies a document the way SQLite's json_patch does", () => {
      const db = openSqlite(":memory:");
      try {
        const merged = db.prepare("SELECT json_patch(?, ?) AS merged");
        fc.assert(
          fc.property(jsonObject, jsonObject, (target, document) => {
            const sql = String(
              merged.get(JSON.stringify(target), JSON.stringify(document))?.[
                "merged"
              ],
            );
            const ts = structuredClone(target) as Record<string, unknown>;
            applyMerge(ts, document);
            expect(JSON.stringify(ts)).toBe(sql);
          }),
          { numRuns: 200 },
        );
      } finally {
        db.close();
      }
    });

    it("merges the way the change was measured", () => {
      fc.assert(
        fc.property(jsonObject, jsonObjectNoNull, (base, next) => {
          const document = diffRecords(base, next);
          const merged = structuredClone(base) as Record<string, unknown>;
          if (document !== undefined) applyMerge(merged, document);
          expect(sameValue(merged, next)).toBe(true);
        }),
        { numRuns: 200 },
      );
    });
  },
);
