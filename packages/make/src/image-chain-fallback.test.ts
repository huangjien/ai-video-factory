import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAllCooldowns,
  CooldownActiveError,
  cooldownRemainingMs,
  noteRateLimited,
  providerChain,
  mediaRouting,
} from "@video/llm";
import type { ParsedArticle } from "@video/draft";
import {
  hasCloudflareImageCredentials,
  type ImageProvider,
} from "@video/media-generators";
import {
  assertUniformImageServing,
  createImageChain,
  declaredImageFamilies,
  generateSceneVisuals,
  generateWithChain,
  isTransientImageProviderError,
} from "./index.js";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const REQ = {
  prompt: "a quiet harbor at dusk",
  width: 1920,
  height: 1080,
};

/** 1x1 red JPEG, base64 — the known-good constant the h3 tests use. */
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDX/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";

const H3_B64_RESPONSE = {
  created: 1,
  data: [{ b64_json: TINY_JPEG_B64, size: "1920x1080" }],
  usage: { generated_images: 1, total_tokens: 100 },
  output_format: "jpeg",
};

// Per-call factories, not shared constants: a Response body streams once,
// so each fetch call needs its own instance.
const h3Quota = (): Response =>
  new Response('{"base_resp":{"status_code":1004}}', { status: 429 });
const h3BadRequest = (): Response =>
  new Response("invalid prompt", { status: 400 });
const cfRunOk = (): Response =>
  Response.json({
    state: "Completed",
    result: { image: "https://cdn.minimax.io/img/x.jpg" },
  });
const cdnJpeg = (): Response =>
  new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });

/** Intercept the global fetch the providers use; returns every URL seen,
 *  so tests can assert which providers were (not) called. */
function stubFetch(handler: (url: string) => Response): { calls: string[] } {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      return handler(url);
    }),
  );
  return { calls };
}

const cfCalls = (calls: string[]): number =>
  calls.filter((u) => u.includes("/ai/run")).length;

describe("image chain quota failover — 2026-12-16 偷桃", () => {
  const route = mediaRouting("scene_image");

  beforeEach(() => {
    clearAllCooldowns();
    vi.stubEnv(
      "LLM_COOLDOWN_FILE",
      path.join(
        mkdtempSync(path.join(tmpdir(), "image-chain-fallback-")),
        "cooldowns.json",
      ),
    );
    vi.stubEnv("MINIMAX_API_KEY", "test-key");
  });

  afterEach(() => {
    clearAllCooldowns();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("a 429 on pinned minimax-h3 falls through to the Cloudflare twin, and says so", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const { calls } = stubFetch((url) => {
      if (url.includes("/v1/images/generations")) return h3Quota();
      if (url.includes("/ai/run")) return cfRunOk();
      return cdnJpeg();
    });
    const chain = createImageChain(providerChain(route, "minimax-h3"));

    const result = await generateWithChain(chain, REQ, { pinned: true });

    expect(result.servedBy).toBe("cloudflare-minimax-h3");
    expect(result.fallthroughs).toEqual([
      {
        name: "minimax-h3",
        line: "provider minimax-h3 rate-limited/quota — falling back to cloudflare-minimax-h3",
      },
    ]);
    // ONE h3 attempt — no same-provider retry inside one scene job.
    expect(calls.filter((u) => u.includes("/v1/images/")).length).toBe(1);
    // the 429 opened the cross-scene cooldown window
    expect(cooldownRemainingMs("minimax-h3")).toBeGreaterThan(0);
  });

  it("an active cooldown skips the pinned provider without spending a call on it", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    noteRateLimited("minimax-h3", { status: 429, message: "429 rate limit" });
    const { calls } = stubFetch((url) => {
      if (url.includes("/v1/images/"))
        throw new Error(`h3 must not be called: ${url}`);
      if (url.includes("/ai/run")) return cfRunOk();
      return cdnJpeg();
    });
    const chain = createImageChain(providerChain(route, "minimax-h3"));

    const result = await generateWithChain(chain, REQ, { pinned: true });

    expect(result.servedBy).toBe("cloudflare-minimax-h3");
    expect(calls.filter((u) => u.includes("/v1/images/")).length).toBe(0);
    expect(result.fallthroughs[0]?.line).toContain("rate-limit cooldown");
    expect(result.fallthroughs[0]?.line).toContain(
      "falling back to cloudflare-minimax-h3",
    );
  });

  it("a CooldownActiveError from the pinned provider is a fall-through trigger", async () => {
    const cooling: ImageProvider = {
      name: "minimax-h3",
      generate: async () => {
        throw new CooldownActiveError("minimax-h3", 600_000);
      },
    };
    const twin: ImageProvider = {
      name: "cloudflare-minimax-h3",
      generate: async () => ({ bytes: JPEG, contentType: "image/jpeg" }),
    };

    const result = await generateWithChain(
      [
        { name: "minimax-h3", provider: cooling },
        { name: "cloudflare-minimax-h3", provider: twin },
      ],
      REQ,
      { pinned: true },
    );

    expect(result.servedBy).toBe("cloudflare-minimax-h3");
    expect(result.fallthroughs).toEqual([
      {
        name: "minimax-h3",
        line: "provider minimax-h3 rate-limited/quota — falling back to cloudflare-minimax-h3",
      },
    ]);
  });

  it("a non-transient pinned failure keeps failing the scene — no silent cross-model art", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const { calls } = stubFetch((url) => {
      if (url.includes("/v1/images/generations")) return h3BadRequest();
      return cdnJpeg();
    });
    const chain = createImageChain(providerChain(route, "minimax-h3"));

    await expect(
      generateWithChain(chain, REQ, { pinned: true }),
    ).rejects.toThrow(/^minimax-h3: MiniMax H3 image API 400/);

    // the Cloudflare twin was never tried, and the 400 did not poison
    // the cooldown registry
    expect(cfCalls(calls)).toBe(0);
    expect(cooldownRemainingMs("minimax-h3")).toBe(0);
  });

  it("unlocked chains keep advancing on hard errors — each abandonment now logged", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const { calls } = stubFetch((url) => {
      if (url.includes("/v1/images/generations")) return h3BadRequest();
      if (url.includes("/ai/run")) return cfRunOk();
      return cdnJpeg();
    });
    const chain = createImageChain(providerChain(route, "minimax-h3"));

    const result = await generateWithChain(chain, REQ);

    expect(result.servedBy).toBe("cloudflare-minimax-h3");
    expect(result.fallthroughs[0]?.name).toBe("minimax-h3");
    expect(result.fallthroughs[0]?.line).toMatch(
      /^provider minimax-h3 failed \(MiniMax H3 image API 400.*— falling back to cloudflare-minimax-h3$/,
    );
  });

  it("multi-reference scenes still route h3-family first (2026-12-12 rule intact)", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const { calls } = stubFetch((url) => {
      if (url.includes("/v1/images/edits")) {
        return Response.json(H3_B64_RESPONSE);
      }
      return cdnJpeg();
    });
    const chain = createImageChain(providerChain(route, "minimax", true));
    // The 2026-12-28 muse tail rides at the end of every chain; the
    // h3-family-first rule is untouched.
    expect(chain.map((c) => c.name)).toEqual([
      "minimax",
      "minimax-h3",
      "cloudflare-minimax-h3",
      "cloudflare-muse",
    ]);

    const references = [1, 2, 3].map((n) => ({
      base64: Buffer.from(`ref${n}`).toString("base64"),
      contentType: "image/jpeg",
    }));
    const result = await generateWithChain(chain, {
      ...REQ,
      referenceImages: references,
    });

    // image-01 (one reference max) is filtered by the request's three
    // references; the h3 family serves the scene, cf never spent.
    expect(result.servedBy).toBe("minimax-h3");
    expect(result.fallthroughs).toEqual([]);
    expect(cfCalls(calls)).toBe(0);
  });

  it("without Cloudflare credentials the twin link is skipped and the original failure surfaces", async () => {
    // The dev machine may carry real credentials — the case under test
    // is their absence.
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    expect(hasCloudflareImageCredentials()).toBe(false);
    const chain = createImageChain(providerChain(route, "minimax-h3"));
    expect(chain.map((c) => c.name)).toEqual(["minimax-h3"]);

    const { calls } = stubFetch(() => h3Quota());

    await expect(
      generateWithChain(chain, REQ, { pinned: true }),
    ).rejects.toThrow(/^minimax-h3: MiniMax H3 image API 429/);
    expect(cfCalls(calls)).toBe(0);
  });

  it("fails a cloudflare-minimax-h3 pin without credentials before any scene work", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    await expect(
      generateSceneVisuals(
        "/nonexistent",
        { scenes: [], frontmatter: {} } as unknown as ParsedArticle,
        { provider: "cloudflare-minimax-h3" },
      ),
    ).rejects.toThrow(
      /requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/,
    );
  });
});

describe("isTransientImageProviderError", () => {
  it("matches rate-limit/quota shapes and CooldownActiveError, nothing else", () => {
    expect(isTransientImageProviderError({ status: 429 })).toBe(true);
    expect(isTransientImageProviderError({ status: 402 })).toBe(true);
    expect(
      isTransientImageProviderError({
        message: "Token Plan usage limit reached",
      }),
    ).toBe(true);
    expect(
      isTransientImageProviderError(
        new CooldownActiveError("minimax-h3", 600_000),
      ),
    ).toBe(true);
    expect(isTransientImageProviderError({ status: 400 })).toBe(false);
    expect(
      isTransientImageProviderError(
        new Error("MINIMAX_API_KEY not set in environment"),
      ),
    ).toBe(false);
    expect(isTransientImageProviderError(null)).toBe(false);
  });
});

describe("image chain quota failover — the muse tail (2026-12-28)", () => {
  const route = mediaRouting("scene_image");

  beforeEach(() => {
    clearAllCooldowns();
    vi.stubEnv(
      "LLM_COOLDOWN_FILE",
      path.join(
        mkdtempSync(path.join(tmpdir(), "image-chain-muse-")),
        "cooldowns.json",
      ),
    );
    vi.stubEnv("MINIMAX_API_KEY", "test-key");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
  });

  afterEach(() => {
    clearAllCooldowns();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  /** The chain for a pinned minimax-h3 film now ends with muse; the two
   *  Cloudflare providers share /ai/run, so the mock reads the model id
   *  from the request body. */
  function stubRun(respond: (model: string) => Response): {
    calls: { url: string; model?: string }[];
  } {
    const calls: { url: string; model?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/ai/run")) {
          const body = JSON.parse(String(init?.body)) as { model: string };
          calls.push({ url, model: body.model });
          return respond(body.model);
        }
        calls.push({ url });
        // The direct MiniMax API (/v1/images/…) answers quota refusals
        // here; only CDN image downloads return bytes.
        if (url.includes("/v1/images/")) return h3Quota();
        return cdnJpeg();
      }),
    );
    return { calls };
  }

  it("both MiniMax-family entries quota out → muse serves, loudly logged", async () => {
    const { calls } = stubRun((model) =>
      model === "meta/muse-image-2.0"
        ? Response.json({
            result: { image: "https://cdn.meta.ai/img/x.jpg" },
          })
        : h3Quota(),
    );
    const chain = createImageChain(providerChain(route, "minimax-h3"));
    expect(chain.map(({ name }) => name)).toEqual([
      "minimax-h3",
      "cloudflare-minimax-h3",
      "cloudflare-muse",
    ]);

    const result = await generateWithChain(chain, REQ, { pinned: true });

    expect(result.servedBy).toBe("cloudflare-muse");
    expect(result.fallthroughs.map(({ line }) => line)).toEqual([
      "provider minimax-h3 rate-limited/quota — falling back to cloudflare-minimax-h3",
      "provider cloudflare-minimax-h3 rate-limited/quota — falling back to cloudflare-muse",
    ]);
    expect(calls.filter((c) => c.model === "meta/muse-image-2.0").length).toBe(
      1,
    );
    // Both drained entries opened cooldowns — the NEXT scene skips them
    // and goes straight to muse (the per-run circuit).
    expect(cooldownRemainingMs("minimax-h3")).toBeGreaterThan(0);
    expect(cooldownRemainingMs("cloudflare-minimax-h3")).toBeGreaterThan(0);
    expect(cooldownRemainingMs("cloudflare-muse")).toBe(0);
  });

  it("the muse tail stays untouched while the Cloudflare twin still serves", async () => {
    const { calls } = stubRun((model) =>
      model === "meta/muse-image-2.0"
        ? Response.json({ result: {} })
        : cfRunOk(),
    );
    const chain = createImageChain(providerChain(route, "minimax-h3"));

    const result = await generateWithChain(chain, REQ, { pinned: true });

    expect(result.servedBy).toBe("cloudflare-minimax-h3");
    expect(calls.filter((c) => c.model === "meta/muse-image-2.0").length).toBe(
      0,
    );
  });

  it("declaredImageFamilies — muse混入按声明放行，第三方模型仍然 trips", () => {
    // The chain actually built for a pinned minimax-h3 film (muse creds
    // present) declares three families; a minimax+muse mix passes.
    const chain = createImageChain(providerChain(route, "minimax-h3"));
    const allowed = declaredImageFamilies([chain]);
    // cloudflare-minimax-h3 strips to the same family as minimax-h3,
    // so the declared set has two entries, not three.
    expect(allowed).toEqual(["minimax-h3", "muse"]);
    expect(() =>
      assertUniformImageServing(
        [
          { scene: 1, servedBy: "minimax-h3" },
          { scene: 2, servedBy: "cloudflare-muse" },
        ],
        { allowed },
      ),
    ).not.toThrow();
    // Undeclared third model still fails the film.
    expect(() =>
      assertUniformImageServing(
        [
          { scene: 1, servedBy: "minimax-h3" },
          { scene: 2, servedBy: "openai" },
        ],
        { allowed },
      ),
    ).toThrow(/style drift/);
  });
});
