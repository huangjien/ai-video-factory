import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectCredits,
  fetchMiniMaxQuota,
  formatCreditLine,
  isCreditProvider,
} from "./credits.js";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const HOUR = 3_600_000;

const DEEPSEEK_OK = {
  is_available: true,
  balance_infos: [
    { currency: "USD", total_balance: "0.00" },
    { currency: "CNY", total_balance: "35.98" },
  ],
};

const GLM_OK = {
  code: 200,
  msg: "ok",
  data: {
    limits: [
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 },
      {
        type: "TOKENS_LIMIT",
        unit: 6,
        number: 1,
        percentage: 100,
        nextResetTime: NOW + 5.2 * HOUR,
      },
      {
        type: "TIME_LIMIT",
        unit: 5,
        number: 1,
        percentage: 2,
        nextResetTime: NOW + 148.1 * HOUR,
      },
    ],
  },
};

const MINIMAX_OK = {
  model_remains: [
    {
      model_name: "general",
      current_interval_remaining_percent: 0,
      current_weekly_remaining_percent: 100,
      end_time: NOW + 1 * HOUR,
      weekly_end_time: NOW + 100 * HOUR,
    },
    {
      model_name: "video",
      current_interval_remaining_percent: 100,
      current_weekly_remaining_percent: 100,
      end_time: NOW + 10 * HOUR,
      weekly_end_time: NOW + 100 * HOUR,
    },
  ],
  base_resp: { status_code: 0, status_msg: "success" },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const key of [
    "DEEPSEEK_API_KEY",
    "MINIMAX_API_KEY",
    "GLM_API_KEY",
  ]) {
    saved[key] = process.env[key];
  }
  process.env["DEEPSEEK_API_KEY"] = "k-deepseek";
  process.env["MINIMAX_API_KEY"] = "k-minimax";
  process.env["GLM_API_KEY"] = "k-glm";
});

afterEach(() => {
  vi.useRealTimers();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function routedFetch(
  overrides: Partial<Record<"deepseek" | "minimax" | "glm", Response>> = {},
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.includes("deepseek")) return overrides.deepseek ?? jsonResponse(DEEPSEEK_OK);
    if (url.includes("minimax")) return overrides.minimax ?? jsonResponse(MINIMAX_OK);
    if (url.includes("bigmodel")) return overrides.glm ?? jsonResponse(GLM_OK);
    throw new Error(`unexpected url ${url}`);
  }) as unknown as typeof fetch;
}

describe("collectCredits — the three HTTP providers", () => {
  it("formats deepseek / minimax / glm exactly like the shell script did", async () => {
    const credits = await collectCredits({ fetchImpl: routedFetch() });
    expect(credits.map((c) => c.provider)).toEqual([
      "deepseek",
      "minimax",
      "glm",
    ]);
    expect(credits.every((c) => c.ok)).toBe(true);
    const [deepseek, minimax, glm] = credits;
    expect(deepseek!.text).toBe("USD 0.00 + CNY 35.98");
    expect(minimax!.text).toBe(
      "general: 0% 5h-left, reset 1.0h | 100% week-left | video: 100% 5h-left, reset 10.0h | 100% week-left",
    );
    expect(glm!.text).toBe(
      "5h 100% left | week 0% left, reset 5.2h | MCP month 98% left, reset 148.1h",
    );
  });

  it("keeps a provider failure local — the others still answer", async () => {
    const credits = await collectCredits({
      fetchImpl: routedFetch({ glm: jsonResponse({ error: "boom" }, 500) }),
    });
    const byProvider = Object.fromEntries(credits.map((c) => [c.provider, c]));
    expect(byProvider.deepseek!.ok).toBe(true);
    expect(byProvider.minimax!.ok).toBe(true);
    expect(byProvider.glm!.ok).toBe(false);
    expect(byProvider.glm!.error).toBe("HTTP 500");
    expect(byProvider.glm!.text).toBe("error: HTTP 500");
  });

  it("reports a missing key per provider instead of throwing", async () => {
    delete process.env["DEEPSEEK_API_KEY"];
    const credits = await collectCredits({
      providers: ["deepseek"],
      fetchImpl: routedFetch(),
      // a non-existent file removes the secrets-store fallback from the test
      secretsFile: "/dev/null/nope.env",
    });
    expect(credits[0]).toMatchObject({
      provider: "deepseek",
      ok: false,
      text: "no key (DEEPSEEK_API_KEY unset)",
    });
  });

  it("treats a GLM non-200 code as that provider's error", async () => {
    const credits = await collectCredits({
      providers: ["glm"],
      fetchImpl: routedFetch({ glm: jsonResponse({ code: 1234 }) }),
    });
    expect(credits[0]!.ok).toBe(false);
    expect(credits[0]!.error).toBe("BigModel code 1234");
  });

  it("falls back to the secrets store when the env has no key", async () => {
    delete process.env["GLM_API_KEY"];
    const buffer = await import("node:fs").then(async (fs) => {
      const os = await import("node:os");
      const path = await import("node:path");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credits-test-"));
      const file = path.join(dir, "ai.env");
      fs.writeFileSync(file, "GLM_API_KEY=from-store\n", "utf8");
      return { dir, file };
    });
    try {
      const credits = await collectCredits({
        providers: ["glm"],
        fetchImpl: routedFetch(),
        secretsFile: buffer.file,
      });
      expect(credits[0]!.ok).toBe(true);
    } finally {
      const fs = await import("node:fs");
      fs.rmSync(buffer.dir, { recursive: true, force: true });
    }
  });
});

describe("fetchMiniMaxQuota — moved from backlog-auto, now with reset times", () => {
  it("still returns only the two general-bucket percentages when the reply has no times", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          model_remains: [
            {
              model_name: "general",
              current_interval_remaining_percent: 90,
              current_weekly_remaining_percent: 90,
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const quota = await fetchMiniMaxQuota(fetchImpl);
    expect(quota).toEqual({ intervalRemaining: 90, weeklyRemaining: 90 });
  });

  it("carries the reset hours when the reply has end_time / weekly_end_time", async () => {
    const quota = await fetchMiniMaxQuota(routedFetch());
    expect(quota).toEqual({
      intervalRemaining: 0,
      weeklyRemaining: 100,
      intervalResetHours: 1,
      weeklyResetHours: 100,
    });
  });
});

describe("small helpers", () => {
  it("isCreditProvider accepts the three HTTP ids only", () => {
    expect(isCreditProvider("deepseek")).toBe(true);
    expect(isCreditProvider("minimax")).toBe(true);
    expect(isCreditProvider("glm")).toBe(true);
    expect(isCreditProvider("openai")).toBe(false);
    expect(isCreditProvider("gemini")).toBe(false);
  });

  it("formatCreditLine pads the label to 14 columns like the shell script", () => {
    expect(
      formatCreditLine({ provider: "deepseek", ok: true, text: "USD 1.00" }),
    ).toBe("deepseek       USD 1.00");
    expect(
      formatCreditLine({ provider: "glm", ok: true, text: "5h 100% left" }),
    ).toBe("glm/bigmodel   5h 100% left");
  });
});
