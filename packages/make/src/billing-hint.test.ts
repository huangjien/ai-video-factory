import { describe, expect, it } from "vitest";
import { billingHintFor } from "./index.js";

// The scene loop surfaces this hint verbatim in make's thrown failure, so
// the messages here are the real provider spellings, not invented ones.
describe("billingHintFor", () => {
  it("surfaces the provider's out-of-credits message verbatim", () => {
    const reason =
      "openai: OpenAI image API 429 credit_balance_exhausted — no credits left. Fix: add credits at https://platform.openai.com/settings/organization/billing/, then re-run make (cached scenes stay cached). Reference-image scenes cannot fall back to another provider: cast identity would drift.";
    expect(billingHintFor(reason)).toBe(reason);
  });

  it("matches the other exhaustion spellings", () => {
    expect(
      billingHintFor(
        "OpenAI image API 429 insufficient_quota — no credits left",
      ),
    ).not.toBeNull();
    expect(
      billingHintFor(
        "OpenAI image API 429: You have no credits remaining. Add credits to continue.",
      ),
    ).not.toBeNull();
  });

  it("returns null for a plain rate limit or a generic failure", () => {
    expect(
      billingHintFor(
        "OpenAI image API 429: Rate limit reached for gpt-image-2.6-flare",
      ),
    ).toBeNull();
    expect(billingHintFor("gemini: upstream 500")).toBeNull();
    expect(billingHintFor("minimax-h3-image: 400 bad_request")).toBeNull();
    expect(billingHintFor("")).toBeNull();
  });
});
