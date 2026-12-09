import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ModelPricesSchema,
  estimatePrice,
  loadModelPrices,
  lookupPrice,
  priceKey,
  staleness,
  type ModelPrices,
} from "./prices.js";

import type { PriceEntry } from "./prices.js";

const entry = (overrides: Partial<PriceEntry>): PriceEntry => ({
  provider: "openai",
  model: "gpt-image-2.6-flare",
  capability: "image",
  unit: "per-image",
  price: 0.0203,
  currency: "usd",
  tier: 1,
  source: "measured",
  verified: "2026-11-16",
  ...overrides,
});

const table = (overrides: Partial<ModelPrices>): ModelPrices => ({
  schema: "model-prices/1",
  updated: "2026-12-06",
  prices: [entry({})],
  budget: { monthly_usd: 60, warn_at: 0.8 },
  ...overrides,
});

describe("ModelPricesSchema", () => {
  it("accepts a minimal table", () => {
    expect(ModelPricesSchema.safeParse(table({})).success).toBe(true);
  });

  it("rejects an unpriced entry that is not marked pending", () => {
    const bad = table({ prices: [entry({ price: undefined })] });
    expect(ModelPricesSchema.safeParse(bad).success).toBe(false);
  });

  it("accepts a pending catalog entry without a price", () => {
    const pending = table({
      prices: [entry({ price: undefined, pending: true, note: "待人工核实" })],
    });
    expect(ModelPricesSchema.safeParse(pending).success).toBe(true);
  });

  it("accepts the plans section and an entry that references a plan", () => {
    const withPlans = table({
      plans: [
        {
          provider: "minimax",
          plan: "coding-plan",
          window: "5h rolling",
          weekly: "unlimited",
          covers: ["chat", "tts", "image"],
          quota_source: "Token Plan API",
        },
      ],
      prices: [entry({ plan: "minimax" })],
    });
    expect(ModelPricesSchema.safeParse(withPlans).success).toBe(true);
  });

  it("rejects a bad verified date", () => {
    const bad = table({ prices: [entry({ verified: "2026/11/16" })] });
    expect(ModelPricesSchema.safeParse(bad).success).toBe(false);
  });
});

describe("staleness", () => {
  const today = new Date("2026-12-06T00:00:00Z");
  it("is fresh within 30 days", () => {
    expect(staleness("2026-12-01", today)).toBe("fresh");
    expect(staleness("2026-11-10", today)).toBe("fresh");
  });
  it("warns past 30 days", () => {
    expect(staleness("2026-11-01", today)).toBe("warn");
  });
  it("goes stale past 90 days", () => {
    expect(staleness("2026-08-01", today)).toBe("stale");
  });
});

describe("lookupPrice / estimatePrice", () => {
  const prices = table({
    prices: [
      entry({}),
      entry({
        provider: "edge",
        model: "zh-CN-YunjianNeural",
        capability: "tts",
        unit: "per-minute",
        price: 0,
        tier: 2,
        source: "official",
      }),
    ],
  });

  it("matches on provider/model/capability", () => {
    expect(
      lookupPrice(prices, {
        provider: "openai",
        model: "gpt-image-2.6-flare",
        capability: "image",
      })?.price,
    ).toBe(0.0203);
  });
  it("returns undefined for unknown models", () => {
    expect(
      lookupPrice(prices, {
        provider: "glm",
        model: "glm-5.4",
        capability: "chat",
      }),
    ).toBeUndefined();
  });
  it("estimates spend from units", () => {
    const hit = lookupPrice(prices, {
      provider: "openai",
      model: "gpt-image-2.6-flare",
      capability: "image",
    })!;
    expect(estimatePrice(hit, 47)).toEqual({ amount: 0.9541, currency: "usd" });
  });
  it("keeps a pending entry unknown — never free", () => {
    const pending = { ...entry({ price: undefined, pending: true }) };
    expect(estimatePrice(pending, 47)).toBeUndefined();
    expect(priceKey(pending)).toBe("openai/gpt-image-2.6-flare/image/");
  });
});

describe("loadModelPrices", () => {
  it("throws with the file path when malformed", () => {
    const root = mkdtempSync(path.join(tmpdir(), "vf-prices-"));
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(
      path.join(root, "config", "model-prices.yaml"),
      "schema: [unclosed",
    );
    expect(() => loadModelPrices(root)).toThrow(
      /model-prices\.yaml is malformed/,
    );
    rmSync(root, { recursive: true, force: true });
  });
});
