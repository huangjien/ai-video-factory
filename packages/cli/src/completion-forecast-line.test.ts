import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  articleMarkdownDurationSec,
  forecastLine,
  projectDurationSec,
  storyboardDurationSec,
} from "./completion-forecast-line.js";

const dirs: string[] = [];

function makeProject(): string {
  const root = mkdtempSync(path.join(tmpdir(), "forecast-line-"));
  dirs.push(root);
  mkdirSync(path.join(root, "storyboard"), { recursive: true });
  writeFileSync(
    path.join(root, "storyboard", "storyboard.yaml"),
    "scenes:\n  - duration: 100\n  - duration: 120\n",
  );
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("project duration resolution", () => {
  it("sums storyboard scene durations", () => {
    const root = makeProject();
    expect(storyboardDurationSec(root)).toBe(220);
    expect(projectDurationSec(root)).toBe(220);
  });

  it("prefers the storyboard over article.md (TTS-synced film timing)", () => {
    const root = makeProject();
    writeFileSync(path.join(root, "article.md"), "not a valid article");
    expect(projectDurationSec(root)).toBe(220);
  });

  it("returns null when neither source yields durations", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "forecast-line-empty-"));
    dirs.push(empty);
    expect(projectDurationSec(empty)).toBeNull();
    expect(articleMarkdownDurationSec("# nothing here")).toBeNull();
  });
});

describe("forecastLine", () => {
  it("formats the shared curve line for a 220s film", () => {
    const line = forecastLine(220);
    expect(line).toBe(
      "forecast: 完播预估 ≈ 16.0%（带宽 13.0–19.0，±3pp） · 均看 ≈ 35s · 视频号·文学横屏基线 27−秒/20（目标 ≥20% → ≤130s）",
    );
  });

  it("returns null for null durations", () => {
    expect(forecastLine(null)).toBeNull();
  });
});
