/** 完播率-时长预报（视频号·文学横屏基线）。
 *
 *  2026-12-24 频道分析五点拟合（docs/analytics/2026-12-24-report.md）：
 *    完播% ≈ 27 − 时长秒/20（每 +20s ≈ −1pp）
 *  数据点：耳中人 25%@75s、拆楼人 21.9%@107s、酒虫 18.1%@162s、
 *  蒋济亡儿 19.9%@208s、长片档 ~10%@350s。带外 ±3pp 才算内容信号；
 *  目标完播 ≥20% → 时长预算 ≤130s；3–6min 长片预期 8–12% 属正常。
 *
 *  纯函数，供各处质量门与成片输出共用——显示口径唯一。 */

export const COMPLETION_CURVE_INTERCEPT_PCT = 27;
export const COMPLETION_CURVE_SLOPE_PCT_PER_SEC = 1 / 20;
export const COMPLETION_CURVE_BAND_PP = 3;
export const COMPLETION_TARGET_PCT = 20;
/** Report-stated duration budget for the >=20% target. */
export const COMPLETION_TARGET_BUDGET_SEC = 130;

export interface CompletionForecast {
  durationSec: number;
  /** Predicted completion rate, percent, clamped into 0..100. */
  predictedPct: number;
  /** Reading band edges (predicted ±3pp, clamped). */
  lowPct: number;
  highPct: number;
  /** 完播 × 时长 — the absolute attention seconds the curve predicts. */
  meanWatchSec: number;
  /** 20% target duration budget from the report. */
  targetBudgetSec: number;
}

/** Forecast the video-channel completion rate for a film of `durationSec`.
 *  Returns null for invalid/non-positive durations. */
export function forecastCompletion(
  durationSec: number,
): CompletionForecast | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const raw =
    COMPLETION_CURVE_INTERCEPT_PCT -
    durationSec * COMPLETION_CURVE_SLOPE_PCT_PER_SEC;
  const predictedPct = Math.min(100, Math.max(0, raw));
  const lowPct = Math.min(
    100,
    Math.max(0, raw - COMPLETION_CURVE_BAND_PP),
  );
  const highPct = Math.min(
    100,
    Math.max(0, raw + COMPLETION_CURVE_BAND_PP),
  );
  return {
    durationSec,
    predictedPct,
    lowPct,
    highPct,
    meanWatchSec: (predictedPct / 100) * durationSec,
    targetBudgetSec: COMPLETION_TARGET_BUDGET_SEC,
  };
}

/** One-line forecast used at quality gates and final outputs:
 *  `forecast: 完播≈16.0% (13.0–19.0, ±3pp) · 均看≈35s · 视频号文学横屏基线 (27−秒/20; ≥20% → ≤130s)`.
 *  Returns null when the duration is unusable. */
export function formatCompletionForecast(durationSec: number): string | null {
  const f = forecastCompletion(durationSec);
  if (f === null) return null;
  return (
    `完播预估 ≈ ${f.predictedPct.toFixed(1)}%` +
    `（带宽 ${f.lowPct.toFixed(1)}–${f.highPct.toFixed(1)}，±3pp）` +
    ` · 均看 ≈ ${Math.round(f.meanWatchSec)}s` +
    ` · 视频号·文学横屏基线 27−秒/20（目标 ≥20% → ≤${f.targetBudgetSec}s）`
  );
}
