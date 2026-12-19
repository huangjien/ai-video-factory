import {
  collectCredits,
  CREDIT_LABELS,
  formatCreditLine,
  isCreditProvider,
  isQuotaError,
  type CreditProvider,
} from "@video/llm";

/**
 * The "在需要时显示" half of the credits feature (design:
 * docs/plans/2026-12-19-provider-credits-design.md §3):
 *
 *   #2  `video draft`    — after the provider-selection line, the balance of
 *                          every provider in play;
 *   #4  quota failure    — the failing provider's balance appended to the
 *                          error, once per run.
 *
 * Both probes never block the flow: a failed probe is skipped silently and
 * nothing here throws into the caller. Tests set VIDEO_CREDITS=off
 * (vitest-global-setup.ts) so no test touches the network for a credits line.
 */

export function creditsDisplayEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (env["VIDEO_CREDITS"] ?? "").toLowerCase() !== "off";
}

/** Display point #2 — `video draft`'s provider line. Providers without an
 *  HTTP credits probe (openai/gemini are browser-rendered) are skipped. */
export async function printCreditsFor(
  names: readonly string[],
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  if (!creditsDisplayEnabled()) return;
  const providers = [...new Set(names.filter(isCreditProvider))];
  if (providers.length === 0) return;
  try {
    const credits = await collectCredits({
      providers,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
    for (const credit of credits) {
      if (credit.ok) console.log(`  credits: ${formatCreditLine(credit)}`);
    }
  } catch {
    /* display only — never block a run for a credits line */
  }
}

// --- display point #4: quota failure hint ---------------------------------

let reported = false;

/** Reset the once-per-run flag (tests). */
export function resetQuotaHintForTest(): void {
  reported = false;
}

function messageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err !== null && typeof err === "object") {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "";
}

/** 429 / 402 / insufficient balance / quota wording — the shapes the
 *  providers actually refuse with (GLM code 1310 carries "usage limit" in
 *  its JSON; OpenAI says "no credits remaining"; Gemini says "prepayment
 *  credits are depleted"). */
export function isQuotaFailureMessage(message: string): boolean {
  if (isQuotaError(message)) return true;
  return /402|insufficient|credits? (?:are |is )?(?:depleted|exhausted)|no credits/i.test(
    message,
  );
}

/** Which credits provider the error came from, when it can be told. */
export function quotaFailureProvider(
  err: unknown,
): CreditProvider | undefined {
  if (err !== null && typeof err === "object") {
    const e = err as { provider?: unknown; providerName?: unknown };
    if (typeof e.provider === "string" && isCreditProvider(e.provider)) {
      return e.provider;
    }
    if (
      typeof e.providerName === "string" &&
      isCreditProvider(e.providerName)
    ) {
      return e.providerName;
    }
  }
  const message = messageOf(err);
  if (/GLM API|bigmodel/i.test(message)) return "glm";
  if (/MiniMax API|minimax/i.test(message)) return "minimax";
  if (/deepseek/i.test(message)) return "deepseek";
  return undefined;
}

/**
 * Display point #4 — after a quota/balance refusal, print the failing
 * provider's remaining balance plus the `video credits` pointer. Once per
 * run; never throws.
 */
export async function reportQuotaHint(
  err: unknown,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  if (reported) return;
  const message = messageOf(err);
  if (!isQuotaFailureMessage(message)) return;
  reported = true;
  const provider = quotaFailureProvider(err);
  try {
    if (provider === undefined) {
      console.error(
        "  ! quota/balance error — `video credits` shows every provider's remaining balance",
      );
      return;
    }
    const [credit] = await collectCredits({
      providers: [provider],
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
    const detail = credit?.ok === true ? `  ${credit.text}` : "";
    console.error(
      `  ! quota/balance — ${CREDIT_LABELS[provider]}${detail}`,
    );
    console.error(
      "    `video credits` — every provider's remaining balance",
    );
  } catch {
    /* a hint must never mask the real error */
  }
}
