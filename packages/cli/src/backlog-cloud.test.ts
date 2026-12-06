import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLOUD_BACKLOG_PATH,
  syncBacklogToCloudflare,
} from "./backlog-cloud.js";
import { initBacklogStore } from "./backlog-store.js";

let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-backlog-cloud-"));
  initBacklogStore(repoRoot);
  vi.stubEnv("DATA_API_TOKEN", "test-token");
  vi.stubEnv("DATA_API_URL", "https://data.example.com/api/v1/");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function jsonResponse(body: string, status: number, sha?: string) {
  const headers = new Headers(
    sha !== undefined ? { "X-Content-SHA256": sha } : {},
  );
  return new Response(body, { status, headers });
}

function fetchReturning(
  impl: (url: URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return (async (url: URL | string, init?: RequestInit) =>
    impl(new URL(String(url)), init)) as typeof fetch;
}

describe("syncBacklogToCloudflare", () => {
  it("skips without a token — an offline run can still record", async () => {
    vi.stubEnv("DATA_API_TOKEN", "");
    const result = await syncBacklogToCloudflare(repoRoot);
    expect(result.status).toBe("skipped");
  });

  it("uploads when the remote copy does not exist", async () => {
    const puts: { url: string; init?: RequestInit }[] = [];
    const result = await syncBacklogToCloudflare(
      repoRoot,
      fetchReturning(async (url, init) => {
        if (init?.method === "PUT") {
          puts.push({ url: String(url), init });
          return jsonResponse("{}", 201);
        }
        return jsonResponse("not_found", 404);
      }),
    );
    expect(result.status).toBe("synced");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.url).toBe(
      `https://data.example.com/api/v1/${CLOUD_BACKLOG_PATH}`,
    );
    const headers = new Headers(puts[0]?.init?.headers);
    expect(headers.get("Content-Type")).toBe("application/yaml");
    expect(headers.get("X-Content-SHA256")).toMatch(/^[a-f0-9]{64}$/);
  });

  it("leaves the file alone when the remote copy matches", async () => {
    const local = readFileSync(path.join(repoRoot, "backlog.yaml"));
    const sha = createHash("sha256")
      .update(new Uint8Array(local))
      .digest("hex");
    const result = await syncBacklogToCloudflare(
      repoRoot,
      fetchReturning(async () => jsonResponse("store", 200, sha)),
    );
    expect(result.status).toBe("unchanged");
  });

  it("reports a failed push without throwing", async () => {
    const result = await syncBacklogToCloudflare(
      repoRoot,
      fetchReturning(async (url, init) => {
        if (init?.method === "PUT") return jsonResponse("denied", 403);
        return jsonResponse("not_found", 404);
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("403");
  });
});
