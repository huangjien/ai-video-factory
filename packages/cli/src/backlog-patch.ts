/**
 * Field-level changes between two versions of a backlog entry.
 *
 * A merge document (RFC 7396) says what CHANGED, not what the whole
 * thing is: `{"status": "dropped"}` is the change, while
 * `{"status": "dropped", "topic": "…"}` is a claim about a field nobody
 * touched — and a stale claim is how one writer's field disappears when
 * another writer saves.
 *
 * The database applies the same document with SQLite's `json_patch`, so
 * the file side and the database side merge the same way: a writer that
 * changed one field never carries a copy of the others.
 */

/** A field-level change, in the shape RFC 7396 defines. `null` means
 *  "this field is gone" — the store has no null-valued field, so a null
 *  in a document can only mean a removal. */
export type MergeDocument = Record<string, unknown>;

/** Whether a value is a map to merge — not a scalar, not a list. */
function isMergeMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A copy of a value without the undefined-valued keys JSON drops
 *  anyway — the copy must be what the file and the database see. */
export function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isMergeMap(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      copy[key] = cloneValue(item);
    }
    return copy;
  }
  return value;
}

/** Whether two values are the same JSON value. Key order is not part of
 *  the value: a map with the same keys in another order is the same
 *  fact, and the file keeps its own order. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((item, index) => sameValue(item, right[index]));
  }
  if (isMergeMap(left) && isMergeMap(right)) {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    const rightKeys = Object.keys(right).filter(
      (key) => right[key] !== undefined,
    );
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => rightKeys.includes(key) && sameValue(left[key], right[key]),
    );
  }
  return false;
}

/** A record as a merge document: every field it has, minus the
 *  undefined-valued ones JSON drops anyway. */
export function asMergeDocument(
  record: Record<string, unknown>,
): MergeDocument {
  const document: MergeDocument = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    document[key] = cloneValue(value);
  }
  return document;
}

/** The changes between two versions of a record, as a merge document.
 *  `undefined` when nothing changed.
 *
 *  A nested map is compared field by field, so a change inside it does
 *  not claim the rest of the map: `{"quality": {"sfx": "real"}}` leaves
 *  the map's other keys alone. A field that is gone becomes `null`.
 *
 *  A field that is now null cannot be told apart from a field that is
 *  gone — a merge document has no word for "null" — and the store has
 *  no null-valued field, so the two do not arise. */
export function diffRecords(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
): MergeDocument | undefined {
  const document: MergeDocument = {};
  for (const [key, before] of Object.entries(base)) {
    if (before === undefined) continue;
    const after = next[key];
    if (after === undefined) {
      document[key] = null;
      continue;
    }
    if (isMergeMap(before) && isMergeMap(after)) {
      const nested = diffRecords(before, after);
      if (nested !== undefined) document[key] = nested;
      continue;
    }
    if (!sameValue(before, after)) document[key] = cloneValue(after);
  }
  for (const [key, after] of Object.entries(next)) {
    if (key in base || after === undefined) continue;
    document[key] = cloneValue(after);
  }
  return Object.keys(document).length > 0 ? document : undefined;
}

/** Apply a merge document to a record, in place — the same merge the
 *  database does with SQLite's `json_patch`.
 *
 *  A `null` removes the field. A map merges into the map it lands on,
 *  and into an empty map when the field was not a map: the nulls inside
 *  it are removals too. Anything else replaces what was there. */
export function applyMerge(
  target: Record<string, unknown>,
  document: MergeDocument,
): void {
  for (const [key, value] of Object.entries(document)) {
    if (value === null) {
      delete target[key];
      continue;
    }
    if (isMergeMap(value)) {
      const current = target[key];
      const base = isMergeMap(current) ? current : {};
      applyMerge(base, value);
      target[key] = base;
      continue;
    }
    target[key] = cloneValue(value);
  }
}

/** What one writer changed in the store. */
export interface StoreIntent<T = unknown> {
  /** the entries whose fields changed, and the fields that changed */
  changed: Map<string, MergeDocument>;
  /** the entries the writer added */
  added: T[];
  /** the ids the writer removed */
  removed: string[];
}

/** What changed between the store a writer loaded and the store it holds
 *  now. The entries are matched by id: an entry that is in both is
 *  compared field by field, an entry only in the new one was added, an
 *  entry only in the old one was removed. */
export function diffStore<T extends { id: string }>(
  base: T[],
  next: T[],
): StoreIntent<T> {
  const changed = new Map<string, MergeDocument>();
  const added: T[] = [];
  const removed: string[] = [];
  const baseById = new Map(base.map((entry) => [entry.id, entry]));
  const nextById = new Map(next.map((entry) => [entry.id, entry]));
  for (const entry of base) {
    const after = nextById.get(entry.id);
    if (after === undefined) {
      removed.push(entry.id);
      continue;
    }
    const document = diffRecords(
      entry as unknown as Record<string, unknown>,
      after as unknown as Record<string, unknown>,
    );
    if (document !== undefined) changed.set(entry.id, document);
  }
  for (const entry of next) {
    if (baseById.has(entry.id)) continue;
    added.push(entry);
  }
  return { changed, added, removed };
}
