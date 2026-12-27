import { describe, expect, it } from "vitest";
import { forecastCompletion, formatCompletionForecast } from "./index.js";

describe("forecastCompletion", () => {
  it("fits the 2026-12-24 five-point 视频号 curve (27 − seconds/20)", () => {
    const at107 = forecastCompletion(107)!;
    expect(at107.predictedPct).toBeCloseTo(21.65, 6);
    expect(at107.lowPct).toBeCloseTo(18.65, 6);
    expect(at107.highPct).toBeCloseTo(24.65, 6);
    expect(at107.meanWatchSec).toBeCloseTo(0.2165 * 107, 6);
    expect(at107.targetBudgetSec).toBe(130);

    const at350 = forecastCompletion(350)!;
    expect(at350.predictedPct).toBeCloseTo(9.5, 6);
    expect(at350.meanWatchSec).toBeCloseTo(33.25, 6);
  });

  it("keeps the band inside 0..100 for very short and very long films", () => {
    const short = forecastCompletion(3)!;
    expect(short.predictedPct).toBeCloseTo(26.85, 6);
    expect(short.highPct).toBeCloseTo(29.85, 6);
    const long = forecastCompletion(700)!;
    expect(long.predictedPct).toBe(0);
    expect(long.lowPct).toBe(0);
    expect(long.highPct).toBe(0);
  });

  it("returns null for non-positive or non-finite durations", () => {
    expect(forecastCompletion(0)).toBeNull();
    expect(forecastCompletion(-5)).toBeNull();
    expect(forecastCompletion(Number.NaN)).toBeNull();
    expect(forecastCompletion(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("formatCompletionForecast", () => {
  it("renders the one-line gate forecast with band, mean watch and baseline", () => {
    expect(formatCompletionForecast(219.833333)).toBe(
      "完播预估 ≈ 16.0%（带宽 13.0–19.0，±3pp） · 均看 ≈ 35s · 视频号·文学横屏基线 27−秒/20（目标 ≥20% → ≤130s）",
    );
    expect(formatCompletionForecast(0)).toBeNull();
  });
});
