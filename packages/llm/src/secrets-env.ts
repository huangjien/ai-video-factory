import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * The secrets store this repo already documents (`~/.zshrc` sources
 * every `~/.config/secrets/*.env` into the shell).
 *
 * Lives here (not in the CLI) because more than one layer reads it now:
 * the launchd installer bakes provider keys from it, and the credits
 * probes fall back to it when the shell env has no key.
 */
export const SECRETS_ENV_FILE = path.join(
  homedir(),
  ".config",
  "secrets",
  "ai.env",
);

/**
 * Read KEY=VALUE pairs out of the secrets store. `export KEY=value` lines
 * are accepted too — the store's own README says to write them that way.
 */
export function readSecretsEnv(
  file: string = SECRETS_ENV_FILE,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ")
      ? trimmed.slice(7).trim()
      : trimmed;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (value !== "") out[key] = value;
  }
  return out;
}
