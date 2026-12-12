import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { registerPrices } from "./prices-command.js";

let consoleOutput: string[] = [];
let consoleErrors: string[] = [];
const origLog = console.log;
const origErr = console.error;
let fixtureRoot: string | undefined;

/** An ISO date `days` days before today — fresh/warn/stale boundaries are
 *  relative to the run date (staleness: ≤30 fresh, 31–90 warn, >90 stale). */
function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

const PRICES_YAML = (fresh: string, warn: string) => `schema: model-prices/1
updated: "2026-12-06"
prices:
  - provider: openai
    model: gpt-image-2.6-flare
    capability: image
    quality: low
    unit: per-image
    price: 0.02
    currency: usd
    tier: 1
    source: official
    verified: "${fresh}"
  - provider: minimax
    model: MiniMax-M3
    capability: chat
    unit: per-1k-tokens
    price: 0
    currency: usd
    tier: 1
    source: measured
    verified: "${warn}"
    plan: coding-plan
  - provider: glm
    model: glm-legacy
    capability: chat
    unit: per-1k-tokens
    currency: usd
    tier: 3
    source: third-party
    verified: "2020-01-01"
    pending: true
  - provider: minimax
    model: MiniMax-H3-Lite
    capability: video
    unit: per-video
    price: 0.35
    currency: usd
    tier: 1
    source: official
    verified: "${fresh}"
plans:
  - provider: minimax
    plan: coding-plan
    window: 5h rolling
    weekly: unlimited
    covers: [chat, tts, image]
    quota_source: "Token Plan API"
    note: "窗口内边际成本≈0"
budget:
  monthly_usd: 20
  warn_at: 0.8
`;

// The llm.yaml the price list is audited against: MiniMax-M3 has a price
// entry, glm-priceless does not → exactly one known coverage gap we assert.
const LLM_YAML = `models:
  chat:
    glm: glm-priceless
    minimax: MiniMax-M3
`;

function mkFixture(): string {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "video-prices-"));
  mkdirSync(path.join(fixtureRoot, "config"), { recursive: true });
  writeFileSync(
    path.join(fixtureRoot, "config", "model-prices.yaml"),
    PRICES_YAML(isoDaysAgo(10), isoDaysAgo(60)),
  );
  writeFileSync(path.join(fixtureRoot, "config", "llm.yaml"), LLM_YAML);
  return fixtureRoot;
}

function captureConsole() {
  console.log = (...a: unknown[]) => {
    consoleOutput.push(a.join(" "));
  };
  console.error = (...a: unknown[]) => {
    consoleErrors.push(a.join(" "));
  };
}

async function runPrices(root: string, args: string[]) {
  captureConsole();
  const program = new Command();
  registerPrices(program);
  await program.parseAsync(["prices", ...args, "--cwd", root], {
    from: "user",
  });
}

beforeEach(() => {
  consoleOutput = [];
  consoleErrors = [];
  process.exitCode = undefined;
});

afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (fixtureRoot !== undefined) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = undefined;
  }
});

describe("prices list", () => {
  it("renders sections in capability order with tiers, freshness marks, plans and budget", async () => {
    const root = mkFixture();
    vi.stubEnv("LL_CONFIG", path.join(root, "config", "llm.yaml"));
    await runPrices(root, ["list"]);
    expect(process.exitCode).toBeUndefined();

    const out = consoleOutput.join("\n");
    // Sections follow the fixed image → chat → tts → video order; tts has
    // no entries and is skipped.
    expect(out.indexOf("[image]")).toBeGreaterThan(-1);
    expect(out.indexOf("[image]")).toBeLessThan(out.indexOf("[chat]"));
    expect(out.indexOf("[chat]")).toBeLessThan(out.indexOf("[video]"));
    expect(out).not.toContain("[tts]");
    expect(out).toContain("model prices — 表核实于 2026-12-06");

    // Entry line: quality tag, price+unit, plan badge, staleness mark.
    expect(out).toContain("T1  openai/gpt-image-2.6-flare @low  0.02 usd/per-image");
    expect(out).toContain(
      "T1  minimax/MiniMax-M3  0 usd/per-1k-tokens [套餐内≈0] ⚠ verified>30d",
    );
    // A pending entry renders 待核实, never 0 — and the stale entry is flagged.
    expect(out).toContain(
      "T3  glm/glm-legacy  待核实 ✗ verified>90d（依赖价格的闸门拒绝）",
    );
    expect(out).toContain("T1  minimax/MiniMax-H3-Lite  0.35 usd/per-video");

    // Plans and budget sections.
    expect(out).toContain(
      "minimax · coding-plan · 窗口 5h rolling · 周额度 unlimited · 覆盖 chat/tts/image — Token Plan API",
    );
    expect(out).toContain("窗口内边际成本≈0");
    expect(out).toContain("[budget] 月度上限 20 usd，warn_at 80%");
  });

  it("lists llm.yaml models that have no price entry as coverage gaps", async () => {
    const root = mkFixture();
    vi.stubEnv("LL_CONFIG", path.join(root, "config", "llm.yaml"));
    await runPrices(root, []);
    const out = consoleOutput.join("\n");
    expect(out).toContain("[llm.yaml 覆盖缺口 — 这些在用模型还没有价格条目]");
    expect(out).toContain("chat: glm/glm-priceless");
    // The covered model must NOT be reported as missing.
    expect(out).not.toMatch(/chat: minimax\/MiniMax-M3/);
  });

  it("fails when the repo has no model-prices.yaml", async () => {
    const root = mkFixture();
    rmSync(path.join(root, "config", "model-prices.yaml"));
    await runPrices(root, ["list"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/no config\/model-prices\.yaml/);
  });

  it("rejects an unknown verb with exit code 2", async () => {
    const root = mkFixture();
    await runPrices(root, ["bogus"]);
    expect(process.exitCode).toBe(2);
    expect(consoleErrors.join("\n")).toMatch(/unknown verb "bogus"/);
  });
});

describe("prices publish", () => {
  it("fails with exit code 2 when DATA_API_TOKEN is unset", async () => {
    const root = mkFixture();
    vi.stubEnv("DATA_API_TOKEN", "");
    await runPrices(root, ["publish"]);
    expect(process.exitCode).toBe(2);
    expect(consoleErrors.join("\n")).toMatch(/DATA_API_TOKEN is not set/);
  });

  it("PUTs both config documents to the data API and exits 0", async () => {
    const root = mkFixture();
    vi.stubEnv("DATA_API_TOKEN", "tok-1");
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response("stored", { status: 200 }));
    vi.stubGlobal("fetch", request);

    await runPrices(root, ["publish"]);
    expect(process.exitCode).toBe(0);
    expect(request).toHaveBeenCalledTimes(2);

    const [url1, init1] = request.mock.calls[0]!;
    expect(String(url1)).toBe(
      "https://data.huangjien.com/api/v1/config/model-prices.json",
    );
    expect(init1?.method).toBe("PUT");
    expect((init1?.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok-1",
    );
    const doc1 = JSON.parse(String(init1?.body));
    expect(doc1.schema).toBe("model-prices/1");
    expect(doc1.prices).toHaveLength(4);

    const [url2, init2] = request.mock.calls[1]!;
    expect(String(url2)).toBe(
      "https://data.huangjien.com/api/v1/config/llm.json",
    );
    // llm.json is the ROLE routing table (loadProviderConfig), not models.
    const doc2 = JSON.parse(String(init2?.body)) as {
      review: { primary: string; fallback?: string };
    };
    expect(doc2.review).toEqual({ primary: "glm", fallback: "minimax" });

    expect(consoleOutput.join("\n")).toContain("✓ published");
  });

  it("normalizes a DATA_API_URL without a trailing slash", async () => {
    const root = mkFixture();
    vi.stubEnv("DATA_API_TOKEN", "tok-1");
    vi.stubEnv("DATA_API_URL", "http://127.0.0.1:8741/data");
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response("stored", { status: 200 }));
    vi.stubGlobal("fetch", request);

    await runPrices(root, ["publish"]);
    expect(process.exitCode).toBe(0);
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "http://127.0.0.1:8741/data/config/model-prices.json",
    );
  });

  it("exits 1 when any document fails, naming the count", async () => {
    const root = mkFixture();
    vi.stubEnv("DATA_API_TOKEN", "tok-1");
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("stored", { status: 200 }))
      .mockResolvedValueOnce(
        new Response("policy denied", { status: 403 }),
      );
    vi.stubGlobal("fetch", request);

    await runPrices(root, ["publish"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/1 document\(s\) failed/);
    expect(consoleErrors.join("\n")).toMatch(/HTTP 403 policy denied/);
  });
});
