import { describe, expect, it } from "vitest";

import { ttsCallWasRateLimited } from "./index.js";
import { TTSError } from "@video/tts";

describe("ttsCallWasRateLimited", () => {
  it("retries MiniMax's rate limit statuses", () => {
    expect(ttsCallWasRateLimited(new TTSError("boom", "minimax", 429))).toBe(
      true,
    );
    expect(ttsCallWasRateLimited(new TTSError("boom", "minimax", 1002))).toBe(
      true,
    );
  });

  it("retries Edge's empty audio stream — a throttled request under another name", () => {
    const err = new TTSError(
      "edge tts failed: No audio was received. Please verify that your parameters are correct.",
      "edge",
    );
    expect(ttsCallWasRateLimited(err)).toBe(true);
  });

  it("leaves every other failure alone", () => {
    expect(ttsCallWasRateLimited(new TTSError("bad voice", "edge", 400))).toBe(
      false,
    );
    expect(ttsCallWasRateLimited(new Error("No audio was received."))).toBe(
      false,
    );
  });
});
