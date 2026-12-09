import type { Command } from "commander";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  loadModelConfig,
  loadModelPrices,
  loadProviderConfig,
  lookupPrice,
  staleness,
  type ModelPrices,
  type PriceEntry,
  type Staleness,
} from "@video/llm";
import { findRepoRoot } from "./learn-command.js";

/**
 * `video prices` — 人工核实的模型价格表（config/model-prices.yaml）的查看、
 * 新鲜度检查与网站发布。设计：docs/plans/2026-12-06-model-prices-design.md。
 * 更新纪律：价格条目只由人写；本命令永不自动落表。
 */

const STALE_MARK: Record<Staleness, string> = {
  fresh: "",
  warn: " ⚠ verified>30d",
  stale: " ✗ verified>90d（依赖价格的闸门拒绝）",
};

function entryLine(entry: PriceEntry, today: Date): string {
  const price =
    entry.price === undefined
      ? "待核实"
      : `${entry.price} ${entry.currency}/${entry.unit}`;
  const mark = STALE_MARK[staleness(entry.verified, today)];
  const quality = entry.quality !== undefined ? ` @${entry.quality}` : "";
  const inPlan = entry.plan !== undefined ? " [套餐内≈0]" : "";
  const note = entry.note !== undefined ? ` — ${entry.note}` : "";
  return `  T${entry.tier}  ${entry.provider}/${entry.model}${quality}  ${price}${inPlan}${mark}${note}`;
}

function renderList(prices: ModelPrices, today: Date): string {
  const lines: string[] = [
    `model prices — 表核实于 ${prices.updated}（来源分级 measured > official > third-party）`,
  ];
  for (const capability of ["image", "chat", "tts", "video"] as const) {
    const entries = prices.prices.filter(
      (entry) => entry.capability === capability,
    );
    if (entries.length === 0) continue;
    lines.push(`\n[${capability}]`);
    for (const entry of entries.sort((a, b) => a.tier - b.tier)) {
      lines.push(entryLine(entry, today));
    }
  }
  if (prices.plans !== undefined && prices.plans.length > 0) {
    lines.push("\n[plans — 套餐窗口与限额（决策第一输入）]");
    for (const plan of prices.plans) {
      lines.push(
        `  ${plan.provider} · ${plan.plan} · 窗口 ${plan.window} · 周额度 ${plan.weekly} · 覆盖 ${plan.covers.join("/")} — ${plan.quota_source}`,
      );
      if (plan.note !== undefined) lines.push(`    ${plan.note}`);
    }
  }
  const budget = prices.budget;
  if (budget !== undefined) {
    lines.push(
      `\n[budget] 月度上限 ${budget.monthly_usd} usd，warn_at ${budget.warn_at * 100}%（闸门接入见设计文档）`,
    );
  }
  // 覆盖检查：config/llm.yaml 里真实参与决策的模型，缺价即显式标出。
  // llm.yaml 的 role 名 → 价格表的 capability；decision 走对话模型计价。
  const ROLE_CAPABILITY: Record<string, PriceEntry["capability"]> = {
    chat: "chat",
    decision: "chat",
    image: "image",
    tts: "tts",
    video: "video",
  };
  const missing: string[] = [];
  for (const [role, providers] of Object.entries(loadModelConfig())) {
    const capability = ROLE_CAPABILITY[role];
    if (capability === undefined) continue;
    for (const [providerName, model] of Object.entries(providers)) {
      const hit = lookupPrice(prices, {
        provider: providerName,
        model,
        capability,
      });
      if (hit === undefined) missing.push(`${role}: ${providerName}/${model}`);
    }
  }
  if (missing.length > 0) {
    lines.push("\n[llm.yaml 覆盖缺口 — 这些在用模型还没有价格条目]");
    for (const item of missing) lines.push(`  ${item}`);
  }
  return lines.join("\n");
}

/** YAML → JSON → data API `config/` 前缀。website 侧 policy 需放行该前缀。 */
async function publish(repoRoot: string): Promise<number> {
  const token = process.env["DATA_API_TOKEN"];
  if (token === undefined || token === "") {
    console.error(
      "DATA_API_TOKEN is not set — source ~/.config/secrets/cloudflare.env first",
    );
    return 2;
  }
  const endpoint = new URL(
    process.env["DATA_API_URL"] ?? "https://data.huangjien.com/api/v1/",
  );
  if (!endpoint.pathname.endsWith("/"))
    endpoint.pathname = `${endpoint.pathname}/`;

  const documents: { name: string; body: string }[] = [
    {
      name: "model-prices.json",
      body: JSON.stringify(loadModelPrices(repoRoot), null, 2),
    },
    {
      name: "llm.json",
      body: JSON.stringify(
        loadProviderConfig(path.join(repoRoot, "config", "llm.yaml")),
        null,
        2,
      ),
    },
  ];

  let failed = 0;
  for (const doc of documents) {
    const target = new URL(`config/${doc.name}`, endpoint);
    const res = await fetch(target, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: doc.body,
    });
    const text = await res.text();
    if (res.ok) {
      console.log(`  ✓ published ${target.href} (HTTP ${res.status})`);
    } else {
      failed += 1;
      console.error(
        `  ✗ ${target.href}: HTTP ${res.status} ${text.slice(0, 160)}`,
      );
    }
  }
  if (failed > 0) {
    console.error(
      `${failed} document(s) failed — the website's data API policy must allow the config/ prefix before this lands`,
    );
    return 1;
  }
  return 0;
}

export function registerPrices(program: Command): void {
  program
    .command("prices")
    .description(
      "模型价格表（config/model-prices.yaml）：查看新鲜度与覆盖缺口，发布 JSON 给 website 同页展示",
    )
    .argument("[verb]", "list（默认）| publish")
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (verb: string | undefined, opts: { cwd?: string }) => {
      const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
      if (!existsSync(path.join(repoRoot, "config", "model-prices.yaml"))) {
        console.error(
          `no config/model-prices.yaml under ${repoRoot} — see docs/plans/2026-12-06-model-prices-design.md`,
        );
        process.exitCode = 1;
        return;
      }
      if (verb === "publish") {
        process.exitCode = await publish(repoRoot);
        return;
      }
      if (verb !== undefined && verb !== "list") {
        console.error(`unknown verb "${verb}" — expected list | publish`);
        process.exitCode = 2;
        return;
      }
      console.log(renderList(loadModelPrices(repoRoot), new Date()));
    });
}
