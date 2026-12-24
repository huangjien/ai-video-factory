import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatCreditsTable,
  parseCreditProvider,
  runCredits,
} from "./credits-command.js";
import {
  isQuotaFailureMessage,
  printCreditsFor,
  quotaFailureProvider,
  reportQuotaHint,
  resetQuotaHintForTest,
} from "./credits-display.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const DEEPSEEK_OK = {
  balance_infos: [{ currency: "CNY", total_balance: "35.98" }],
};
const GLM_OK = {
  code: 200,
  data: {
    limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 }],
  },
};
const MINIMAX_OK = {
  model_remains: [
    {
      model_name: "general",
      current_interval_remaining_percent: 50,
      current_weekly_remaining_percent: 100,
    },
  ],
  base_resp: { status_code: 0 },
};

function routedFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.includes("deepseek")) return jsonResponse(DEEPSEEK_OK);
    if (url.includes("minimax")) return jsonResponse(MINIMAX_OK);
    if (url.includes("bigmodel")) return jsonResponse(GLM_OK);
    throw new Error(`unexpected url ${url}`);
  }) as unknown as typeof fetch;
}

const saved: Record<string, string | undefined> = {};
let savedVideoCredits: string | undefined;
let logs: string[];
let errors: string[];

beforeEach(() => {
  for (const key of ["DEEPSEEK_API_KEY", "MINIMAX_API_KEY", "GLM_API_KEY"]) {
    saved[key] = process.env[key];
    process.env[key] = "test-key";
  }
  savedVideoCredits = process.env["VIDEO_CREDITS"];
  logs = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  resetQuotaHintForTest();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedVideoCredits === undefined) delete process.env["VIDEO_CREDITS"];
  else process.env["VIDEO_CREDITS"] = savedVideoCredits;
  vi.restoreAllMocks();
});

describe("video credits — the table", () => {
  it("prints one padded line per provider", async () => {
    const code = await runCredits({ fetchImpl: routedFetch() });
    expect(code).toBe(0);
    expect(logs.join("\n")).toBe(
      [
        "deepseek       CNY 35.98",
        "minimax        general: 50% 5h-left | 100% week-left",
        "glm/bigmodel   5h 100% left",
      ].join("\n"),
    );
  });

  it("--json emits the structured array", async () => {
    const code = await runCredits({ json: true, fetchImpl: routedFetch() });
    expect(code).toBe(0);
    const parsed = JSON.parse(logs.join("\n")) as {
      provider: string;
      ok: boolean;
    }[];
    expect(parsed.map((c) => c.provider)).toEqual([
      "deepseek",
      "minimax",
      "glm",
    ]);
    expect(parsed.every((c) => c.ok)).toBe(true);
  });

  it("--provider filters (accepts the display label too)", async () => {
    const code = await runCredits({
      provider: "glm/bigmodel",
      fetchImpl: routedFetch(),
    });
    expect(code).toBe(0);
    expect(logs.join("\n")).toBe("glm/bigmodel   5h 100% left");
  });

  it("an unknown --provider is a usage error", async () => {
    const code = await runCredits({ provider: "openai" });
    expect(code).toBe(2);
    expect(errors.join("\n")).toMatch(/unknown provider "openai"/);
  });

  it("exits 1 only when EVERY provider failed (the shell script's rule)", async () => {
    const failing = (async () =>
      new Response("nope", { status: 500 })) as unknown as typeof fetch;
    // one provider fails, the others answer → 0
    const partial = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("deepseek")) return jsonResponse({}, 500);
      if (url.includes("minimax")) return jsonResponse(MINIMAX_OK);
      if (url.includes("bigmodel")) return jsonResponse(GLM_OK);
      throw new Error(url);
    }) as unknown as typeof fetch;
    expect(await runCredits({ fetchImpl: partial })).toBe(0);
    logs = [];
    expect(await runCredits({ fetchImpl: failing })).toBe(1);
    expect(logs.join("\n")).toMatch(/error: HTTP 500/);
  });

  it("formatCreditsTable handles a failure line too", () => {
    expect(
      formatCreditsTable([
        { provider: "deepseek", ok: false, text: "no key (X unset)" },
      ]),
    ).toBe("deepseek       no key (X unset)");
  });

  it("parseCreditProvider accepts ids and the glm label", () => {
    expect(parseCreditProvider("glm")).toBe("glm");
    expect(parseCreditProvider("GLM/bigmodel")).toBe("glm");
    expect(parseCreditProvider("bigmodel")).toBe("glm");
    expect(parseCreditProvider("openai")).toBeUndefined();
  });
});

describe("display point #2 — video draft provider credits line", () => {
  it("prints only the providers that answered, prefixed with the credits marker", async () => {
    process.env["VIDEO_CREDITS"] = "on";
    try {
      await printCreditsFor(["glm", "minimax", "openai"], {
        fetchImpl: routedFetch(),
      });
    } finally {
      process.env["VIDEO_CREDITS"] = savedVideoCredits ?? "off";
    }
    expect(logs.join("\n")).toBe(
      [
        "  credits: glm/bigmodel   5h 100% left",
        "  credits: minimax        general: 50% 5h-left | 100% week-left",
      ].join("\n"),
    );
  });

  it("is silent when VIDEO_CREDITS=off (hermetic tests)", async () => {
    process.env["VIDEO_CREDITS"] = "off";
    try {
      await printCreditsFor(["glm"], { fetchImpl: routedFetch() });
    } finally {
      process.env["VIDEO_CREDITS"] = savedVideoCredits ?? "off";
    }
    expect(logs).toEqual([]);
  });

  it("skips silently when the probe fails", async () => {
    process.env["VIDEO_CREDITS"] = "on";
    const boom = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    try {
      await expect(
        printCreditsFor(["glm"], { fetchImpl: boom }),
      ).resolves.toBeUndefined();
    } finally {
      process.env["VIDEO_CREDITS"] = savedVideoCredits ?? "off";
    }
    expect(logs).toEqual([]);
  });
});

describe("display point #4 — quota failure hint", () => {
  it("recognises the providers' quota/balance wording", () => {
    expect(isQuotaFailureMessage("GLM API 429: usage limit")).toBe(true);
    expect(isQuotaFailureMessage("OpenAI API 429: no credits remaining")).toBe(
      true,
    );
    expect(isQuotaFailureMessage("Your prepayment credits are depleted")).toBe(
      true,
    );
    expect(isQuotaFailureMessage("HTTP 402: insufficient balance")).toBe(true);
    expect(isQuotaFailureMessage("model returned invalid JSON")).toBe(false);
  });

  it("identifies the provider from err.provider or the message", () => {
    expect(
      quotaFailureProvider(Object.assign(new Error("x"), { provider: "glm" })),
    ).toBe("glm");
    expect(quotaFailureProvider("GLM API 429: whatever")).toBe("glm");
    expect(quotaFailureProvider("MiniMax API 429: usage limit")).toBe(
      "minimax",
    );
    expect(quotaFailureProvider("OpenAI API 429: no credits")).toBeUndefined();
  });

  it("prints the provider's balance and the video credits pointer, once per run", async () => {
    await reportQuotaHint(new Error("GLM API 429: usage limit"), {
      fetchImpl: routedFetch(),
    });
    await reportQuotaHint(new Error("GLM API 429: usage limit"), {
      fetchImpl: routedFetch(),
    });
    const out = errors.join("\n");
    expect(out).toContain("! quota/balance — glm/bigmodel  5h 100% left");
    expect(out).toContain("`video credits`");
    // once per run: the second call printed nothing more
    expect(out.split("! quota/balance")).toHaveLength(2);
  });

  it("says video credits even when the provider is unknown", async () => {
    await reportQuotaHint(new Error("OpenAI API 429: no credits remaining"));
    expect(errors.join("\n")).toContain("`video credits`");
  });

  it("says nothing for a non-quota error", async () => {
    await reportQuotaHint(new Error("model returned invalid JSON"));
    expect(errors).toEqual([]);
  });
});
