/**
 * Provider credits — the remaining balance / quota of each AI provider
 * this pipeline can spend. Design: docs/plans/2026-12-19-provider-credits-design.md.
 *
 * Three HTTP providers (the browser-rendered ones — openai, gemini — are
 * out of scope): deepseek, minimax (Token Plan), glm (BigModel coding
 * plan). Each probe is an API-key HTTP call with its own timeout; a probe
 * that fails never hides the others.
 *
 * minimax reads the same Token Plan endpoint the backlog-auto gate uses
 * (`fetchMiniMaxQuota` lives here now): one reply carries both the
 * `general` and the `video` bucket with their 5h / weekly percentages and
 * reset times.
 */

import { readSecretsEnv } from "./secrets-env.js";

export const CREDIT_PROVIDERS = ["deepseek", "minimax", "glm"] as const;
export type CreditProvider = (typeof CREDIT_PROVIDERS)[number];

/** How the provider names itself in a credits line. */
export const CREDIT_LABELS: Record<CreditProvider, string> = {
  deepseek: "deepseek",
  minimax: "minimax",
  glm: "glm/bigmodel",
};

/** The env var holding each provider's key. */
export const CREDIT_ENV_KEYS: Record<CreditProvider, string> = {
  deepseek: "DEEPSEEK_API_KEY",
  minimax: "MINIMAX_API_KEY",
  glm: "GLM_API_KEY",
};

export interface ProviderCredit {
  provider: CreditProvider;
  ok: boolean;
  /** The printable one-line summary ("USD 0.00 + CNY 35.98"), or the
   *  failure line ("no key (X unset)" / "error: HTTP 500"). */
  text: string;
  error?: string;
}

export interface CollectCreditsOptions {
  providers?: readonly CreditProvider[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** TEST SEAM: secrets-store file read for missing env keys. */
  secretsFile?: string;
}

export const DEFAULT_CREDIT_TIMEOUT_MS = 15_000;

const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
const MINIMAX_TOKEN_PLAN_URL = "https://api.minimax.io/v1/token_plan/remains";
const GLM_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";

export function isCreditProvider(name: string): name is CreditProvider {
  return (CREDIT_PROVIDERS as readonly string[]).includes(name);
}

// --- minimax Token Plan ---------------------------------------------------

export interface MiniMaxQuota {
  intervalRemaining: number;
  weeklyRemaining: number;
  /** Hours until the 5h window resets (from the reply's end_time). */
  intervalResetHours?: number;
  /** Hours until the weekly window resets (from weekly_end_time). */
  weeklyResetHours?: number;
}

interface ModelRemain {
  model_name?: string;
  current_interval_remaining_percent?: number;
  current_weekly_remaining_percent?: number;
  end_time?: number;
  weekly_end_time?: number;
}

interface TokenPlanReply {
  model_remains?: ModelRemain[];
}

function hoursUntil(epochMs: unknown, nowMs: number): number | undefined {
  if (typeof epochMs !== "number" || !Number.isFinite(epochMs))
    return undefined;
  return Math.max(0, (epochMs - nowMs) / 3_600_000);
}

/** Read the Token Plan quota. The `general` bucket covers LLM+TTS+image
 *  generation — the services this pipeline actually spends. */
export async function fetchMiniMaxQuota(
  fetchImpl: typeof fetch = fetch,
): Promise<MiniMaxQuota> {
  const key = process.env["MINIMAX_API_KEY"];
  if (key === undefined || key === "") {
    throw new Error(
      "MINIMAX_API_KEY is not set — cannot read Token Plan quota",
    );
  }
  const res = await fetchImpl(MINIMAX_TOKEN_PLAN_URL, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    throw new Error(`Token Plan API returned ${res.status}`);
  }
  const json = (await res.json()) as TokenPlanReply;
  const general = json.model_remains?.find((m) => m.model_name === "general");
  if (
    general === undefined ||
    typeof general.current_interval_remaining_percent !== "number" ||
    typeof general.current_weekly_remaining_percent !== "number"
  ) {
    throw new Error("Token Plan reply carries no general-bucket percentages");
  }
  const now = Date.now();
  const intervalResetHours = hoursUntil(general.end_time, now);
  const weeklyResetHours = hoursUntil(general.weekly_end_time, now);
  return {
    intervalRemaining: general.current_interval_remaining_percent,
    weeklyRemaining: general.current_weekly_remaining_percent,
    ...(intervalResetHours !== undefined ? { intervalResetHours } : {}),
    ...(weeklyResetHours !== undefined ? { weeklyResetHours } : {}),
  };
}

// --- probes ---------------------------------------------------------------

function formatReset(hours: number | undefined): string {
  return hours === undefined ? "" : `, reset ${hours.toFixed(1)}h`;
}

function minimaxLine(body: TokenPlanReply, nowMs: number): string {
  const parts: string[] = [];
  for (const m of body.model_remains ?? []) {
    if (
      typeof m.current_interval_remaining_percent !== "number" ||
      typeof m.current_weekly_remaining_percent !== "number"
    ) {
      continue;
    }
    const reset = formatReset(hoursUntil(m.end_time, nowMs));
    parts.push(
      `${m.model_name ?? "?"}: ${m.current_interval_remaining_percent}% 5h-left${reset} | ${m.current_weekly_remaining_percent}% week-left`,
    );
  }
  if (parts.length === 0)
    throw new Error("Token Plan reply carries no model rows");
  return parts.join(" | ");
}

const GLM_LIMIT_LABELS: Record<string, string> = {
  "TOKENS_LIMIT/3/5": "5h",
  "TOKENS_LIMIT/6/1": "week",
  "TIME_LIMIT/5/1": "MCP month",
};

interface GlmLimit {
  type?: string;
  unit?: number;
  number?: number;
  percentage?: number;
  nextResetTime?: number;
}

function glmLine(
  body: { data?: { limits?: GlmLimit[] } },
  nowMs: number,
): string {
  const parts: string[] = [];
  for (const item of body.data?.limits ?? []) {
    const label = GLM_LIMIT_LABELS[`${item.type}/${item.unit}/${item.number}`];
    const used = item.percentage;
    if (
      label === undefined ||
      typeof used !== "number" ||
      used < 0 ||
      used > 100
    ) {
      continue;
    }
    const part =
      `${label} ${100 - used}% left` +
      formatReset(hoursUntil(item.nextResetTime, nowMs));
    parts.push(part);
  }
  if (parts.length === 0) throw new Error("no Coding Plan quotas returned");
  return parts.join(" | ");
}

function deepseekLine(body: {
  balance_infos?: { currency?: string; total_balance?: string }[];
}): string {
  const parts = (body.balance_infos ?? [])
    .filter(
      (b) => typeof b.currency === "string" && b.total_balance !== undefined,
    )
    .map((b) => `${b.currency} ${b.total_balance}`);
  if (parts.length === 0) throw new Error("no balance_infos in the reply");
  return parts.join(" + ");
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  key: string,
  timeoutMs: number,
): Promise<unknown> {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${key}`,
      "User-Agent": "credits/1.0",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function probe(
  provider: CreditProvider,
  key: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<string> {
  if (provider === "deepseek") {
    const body = (await getJson(
      fetchImpl,
      DEEPSEEK_BALANCE_URL,
      key,
      timeoutMs,
    )) as Parameters<typeof deepseekLine>[0];
    return deepseekLine(body);
  }
  if (provider === "minimax") {
    const body = (await getJson(
      fetchImpl,
      MINIMAX_TOKEN_PLAN_URL,
      key,
      timeoutMs,
    )) as TokenPlanReply & {
      base_resp?: { status_code?: number; status_msg?: string };
    };
    const status = body.base_resp?.status_code;
    if (status !== undefined && status !== 0) {
      throw new Error(
        `console session problem: ${body.base_resp?.status_msg ?? status}`,
      );
    }
    return minimaxLine(body, nowMs);
  }
  const body = (await getJson(fetchImpl, GLM_QUOTA_URL, key, timeoutMs)) as {
    code?: number | string;
    data?: { limits?: GlmLimit[] };
  };
  if (String(body.code) !== "200") {
    throw new Error(`BigModel code ${body.code}`);
  }
  return glmLine(body, nowMs);
}

/**
 * Collect the remaining balance of every requested provider, in parallel.
 *
 * Each provider answers independently: a missing key, an HTTP error or a
 * timeout becomes that provider's own `ok: false` line and never throws.
 * Exit-code policy lives with the caller (`video credits`: non-zero only
 * when ALL providers failed, like the shell script it replaces).
 */
export async function collectCredits(
  opts: CollectCreditsOptions = {},
): Promise<ProviderCredit[]> {
  const providers = opts.providers ?? CREDIT_PROVIDERS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CREDIT_TIMEOUT_MS;
  const secrets =
    opts.secretsFile !== undefined
      ? readSecretsEnv(opts.secretsFile)
      : readSecretsEnv();
  const nowMs = Date.now();

  return Promise.all(
    providers.map(async (provider): Promise<ProviderCredit> => {
      const envVar = CREDIT_ENV_KEYS[provider];
      const key = (process.env[envVar] ?? secrets[envVar] ?? "").trim();
      if (key === "") {
        const text = `no key (${envVar} unset)`;
        return { provider, ok: false, text, error: text };
      }
      try {
        const text = await probe(provider, key, fetchImpl, timeoutMs, nowMs);
        return { provider, ok: true, text };
      } catch (err) {
        const text = `error: ${(err as Error).message}`;
        return { provider, ok: false, text, error: (err as Error).message };
      }
    }),
  );
}

/** One printable line: `deepseek       USD 0.00 + CNY 35.98`. */
export function formatCreditLine(credit: ProviderCredit): string {
  return `${CREDIT_LABELS[credit.provider].padEnd(14)} ${credit.text}`;
}
