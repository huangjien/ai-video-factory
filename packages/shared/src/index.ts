import { createHash } from "node:crypto";

/**
 * Hex SHA-256 of a string or buffer, optionally with a prefix.
 *
 * One helper for the ~15 private copies across the repo (`fileSha256`,
 * `sha256Of`, inline `createHash("sha256")…digest("hex")` chains). The
 * `prefix?` flag reproduces the `sha256:…` variants some callers carry in
 * cache keys and receipts.
 */
export function sha256Hex(value: string | Uint8Array, prefix = ""): string {
  const hex = createHash("sha256").update(value).digest("hex");
  return prefix ? `${prefix}${hex}` : hex;
}

/**
 * Round to the nearest integer, then clamp into `[min, max]`.
 *
 * The repo's standard axis-score guard: judges emit floats and the
 * occasional out-of-range value; `Number(null)`/`Number(false)` are 0,
 * so callers validate type first and use this only for bounds.
 */
export function clampRound(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Split into consecutive batches of at most `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
