import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * `config/model-prices.yaml` — 人工核实的模型价格表 + 预算闸门（设计：
 * docs/plans/2026-12-06-model-prices-design.md）。
 *
 * 纪律：价格条目只由人写（`video prices check` 只出 diff 报告）；账本由
 * make 聚合追加。任何消费路径对 price 缺省（pending）一律按 unknown 处理，
 * 绝不当 0——宁可没有价格，不要过期或错误的价格。
 */

export const PRICE_CAPABILITIES = ["image", "chat", "tts", "video"] as const;
export type PriceCapability = (typeof PRICE_CAPABILITIES)[number];

const UNITS = [
  "per-image",
  "per-1k-tokens",
  "per-minute",
  "per-1k-chars",
  "per-video",
] as const;

export const PriceEntrySchema = z
  .object({
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    capability: z.enum(PRICE_CAPABILITIES),
    quality: z.string().trim().min(1).optional(),
    unit: z.enum(UNITS),
    /** 待核实的条目缺省——消费方按 unknown 处理。0 = 真免费，与 unknown 是两回事。 */
    price: z.number().min(0).optional(),
    currency: z.enum(["usd", "cny"]).default("usd"),
    /** 人工档位：1=首选 2=备选 3=兜底。 */
    tier: z.number().int().min(1).max(3).default(2),
    source: z.enum(["measured", "official", "third-party"]),
    source_url: z.string().url().optional(),
    /** ISO 日期（该条最近一次核实）。 */
    verified: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    note: z.string().optional(),
    /** 无价格的目录条目必须显式标记。 */
    pending: z.boolean().optional(),
    /** 该模型走哪家套餐（plans[].provider）。在套餐窗口内边际成本≈0。 */
    plan: z.string().optional(),
  })
  .refine((entry) => entry.price !== undefined || entry.pending === true, {
    message: "无价格的条目必须标记 pending: true",
  });

export type PriceEntry = z.infer<typeof PriceEntrySchema>;

/** 套餐维度：窗口与限额决定「什么时候用谁」，比单价更影响批量决策。 */
export const ProviderPlanSchema = z.object({
  provider: z.string().trim().min(1),
  plan: z.string().trim().min(1),
  /** "5h rolling" | "daily (00:00 UTC reset)" | "monthly" | "-" */
  window: z.string().trim().min(1),
  /** 周维度：unlimited（滚动窗口恢复即无限）| limited（有限，需节约）| none（无周概念） */
  weekly: z.enum(["unlimited", "limited", "none"]).default("none"),
  covers: z.array(z.enum(PRICE_CAPABILITIES)),
  /** 剩余额度从哪读：API / 控制台人工查看。 */
  quota_source: z.string().trim().min(1),
  note: z.string().optional(),
});

export type ProviderPlan = z.infer<typeof ProviderPlanSchema>;

export function planFor(
  prices: ModelPrices,
  provider: string,
): ProviderPlan | undefined {
  return prices.plans?.find((plan) => plan.provider === provider);
}

export const ModelPricesSchema = z.object({
  schema: z.literal("model-prices/1"),
  updated: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  prices: z.array(PriceEntrySchema).min(1),
  plans: z.array(ProviderPlanSchema).optional(),
  budget: z
    .object({
      monthly_usd: z.number().positive(),
      warn_at: z.number().min(0).max(1).default(0.8),
    })
    .optional(),
});

export type ModelPrices = z.infer<typeof ModelPricesSchema>;

/** 单条价格的新鲜度：30 天内 fresh，31–90 天 warn，>90 天 stale。 */
export type Staleness = "fresh" | "warn" | "stale";

export function staleness(verified: string, today: Date): Staleness {
  const then = new Date(`${verified}T00:00:00Z`);
  const now = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  const days = Math.round((now - then.getTime()) / 86_400_000);
  if (days > 90) return "stale";
  if (days > 30) return "warn";
  return "fresh";
}

/** 四元组键（provider/model/capability/quality），账本与查找共用。 */
export function priceKey(
  entry: Pick<PriceEntry, "provider" | "model" | "capability" | "quality">,
): string {
  return [
    entry.provider,
    entry.model,
    entry.capability,
    entry.quality ?? "",
  ].join("/");
}

export function lookupPrice(
  prices: ModelPrices,
  want: {
    provider: string;
    model: string;
    capability: PriceCapability;
    quality?: string;
  },
): PriceEntry | undefined {
  return prices.prices.find(
    (entry) =>
      entry.provider === want.provider &&
      entry.model === want.model &&
      entry.capability === want.capability &&
      (want.quality === undefined || entry.quality === want.quality),
  );
}

/** 按 units 估算花费；待核实条目返回 undefined（unknown，绝不当 0）。 */
export function estimatePrice(
  entry: PriceEntry,
  units: number,
): { amount: number; currency: string } | undefined {
  if (entry.price === undefined) return undefined;
  return { amount: entry.price * units, currency: entry.currency };
}

/** repo 根定位：与 llm.yaml 的加载器同约定（向上找 pnpm-workspace.yaml）。 */
export function pricesPath(repoRoot: string): string {
  return path.join(repoRoot, "config", "model-prices.yaml");
}

export function loadModelPrices(repoRoot: string): ModelPrices {
  const file = pricesPath(repoRoot);
  if (!existsSync(file)) {
    throw new Error(
      `model prices table not found at ${file} — create it (docs/plans/2026-12-06-model-prices-design.md)`,
    );
  }
  const raw = (() => {
    try {
      return parseYaml(readFileSync(file, "utf8")) as unknown;
    } catch (err) {
      throw new Error(`${file} is malformed: ${(err as Error).message}`);
    }
  })();
  const parsed = ModelPricesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .slice(0, 5)
      .join("; ");
    throw new Error(`${file} is malformed: ${issues}`);
  }
  return parsed.data;
}
