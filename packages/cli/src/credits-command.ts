import type { Command } from "commander";
import {
  collectCredits,
  CREDIT_PROVIDERS,
  formatCreditLine,
  isCreditProvider,
  type CreditProvider,
  type ProviderCredit,
} from "@video/llm";

/**
 * `video credits` — the remaining balance / quota of each AI provider the
 * pipeline can spend. Design: docs/plans/2026-12-19-provider-credits-design.md.
 *
 * Three HTTP providers (deepseek, minimax, glm); the same numbers show up
 * automatically where they matter: `video draft` prints the providers in
 * play, the backlog-auto gate adds reset times to its quota condition, and
 * a quota failure appends the provider's line to the error.
 */

export interface CreditsCliOptions {
  json?: boolean;
  provider?: string;
  /** TEST SEAM: fetch used by the probes. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  secretsFile?: string;
}

export function formatCreditsTable(credits: readonly ProviderCredit[]): string {
  return credits.map(formatCreditLine).join("\n");
}

/** Accept the canonical id (`glm`) or its display label (`glm/bigmodel`). */
export function parseCreditProvider(value: string): CreditProvider | undefined {
  const raw = value.trim().toLowerCase();
  if (isCreditProvider(raw)) return raw;
  if (raw === "bigmodel" || raw === "glm/bigmodel") return "glm";
  return undefined;
}

export async function runCredits(
  opts: CreditsCliOptions = {},
): Promise<number> {
  let providers: readonly CreditProvider[] | undefined;
  if (opts.provider !== undefined) {
    const parsed = parseCreditProvider(opts.provider);
    if (parsed === undefined) {
      console.error(
        `unknown provider "${opts.provider}" — expected ${CREDIT_PROVIDERS.join(" | ")} (or glm/bigmodel)`,
      );
      return 2;
    }
    providers = [parsed];
  }
  const credits = await collectCredits({
    ...(providers !== undefined ? { providers } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.secretsFile !== undefined
      ? { secretsFile: opts.secretsFile }
      : {}),
  });
  if (opts.json === true) {
    console.log(JSON.stringify(credits, null, 2));
  } else {
    console.log(formatCreditsTable(credits));
  }
  // Same policy as the shell script: non-zero only when EVERY provider
  // failed — a missing DEEPSEEK key must not make the command look broken.
  const failed = credits.filter((credit) => !credit.ok).length;
  return failed === credits.length ? 1 : 0;
}

export function registerCredits(program: Command): void {
  program
    .command("credits")
    .description(
      "各 AI provider 余量（deepseek / minimax / glm，HTTP API）— one line per provider, --json for machines",
    )
    .option("--json", "machine-readable [{provider, ok, text, error?}]")
    .option(
      "--provider <name>",
      `only this provider: ${CREDIT_PROVIDERS.join(" | ")}`,
    )
    .action(async (opts: CreditsCliOptions) => {
      process.exitCode = await runCredits(opts);
    });
}
