import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  syncBacklogArchiveToCloudflare,
  syncBacklogToCloudflare,
  syncDatabaseExportToCloudflare,
} from "./backlog-cloud.js";
import {
  initBacklogStore,
  loadBacklogStore,
  saveBacklogStore,
} from "./backlog-store.js";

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

  it("uploads only the open entries to /backlog", async () => {
    const store = loadBacklogStore(repoRoot);
    store.ideas.push(
      {
        id: "open",
        topic: "open idea",
        status: "idea",
        source: "manual",
        created: "2026-12-24",
      },
      {
        id: "done",
        topic: "done idea",
        status: "drafted",
        source: "manual",
        created: "2026-12-24",
      },
    );
    saveBacklogStore(repoRoot, store);
    let uploaded = "";
    await syncBacklogToCloudflare(
      repoRoot,
      fetchReturning(async (url, init) => {
        if (init?.method === "PUT") {
          uploaded = new TextDecoder().decode(init.body as Uint8Array);
          return jsonResponse("{}", 201);
        }
        return jsonResponse("not_found", 404);
      }),
    );
    expect(uploaded).toContain("id: open");
    expect(uploaded).not.toContain("id: done");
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
    expect(puts[0]?.url).toBe("https://data.example.com/api/v1/backlog");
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

describe("syncBacklogArchiveToCloudflare", () => {
  it("puts the archive export in the assets namespace", async () => {
    const store = loadBacklogStore(repoRoot);
    store.ideas.push(
      {
        id: "open",
        topic: "open idea",
        status: "idea",
        source: "manual",
        created: "2026-12-24",
      },
      {
        id: "done",
        topic: "done idea",
        status: "drafted",
        source: "manual",
        created: "2026-12-24",
      },
    );
    saveBacklogStore(repoRoot, store);
    const puts: { url: string; init?: RequestInit }[] = [];
    const result = await syncBacklogArchiveToCloudflare(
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
      "https://data.example.com/api/v1/assets/backlog-archive.yaml",
    );
    const body = new TextDecoder().decode(puts[0]?.init?.body as Uint8Array);
    expect(body).toContain("id: done");
    expect(body).not.toContain("id: open");
  });
});

describe("syncDatabaseExportToCloudflare", () => {
  it("puts the export in the assets namespace", async () => {
    const file = path.join(repoRoot, "export.jsonl");
    writeFileSync(file, '{"table":"ideas","row":{}}\n', "utf8");
    const puts: { url: string; init?: RequestInit }[] = [];
    const result = await syncDatabaseExportToCloudflare(
      file,
      "assets/db/factory-2026-12-14.jsonl",
      fetchReturning(async (url, init) => {
        if (init?.method === "PUT") {
          puts.push({ url: String(url), init });
          return jsonResponse("{}", 201);
        }
        return jsonResponse("not_found", 404);
      }),
    );
    expect(result.status).toBe("synced");
    expect(puts[0]?.url).toBe(
      "https://data.example.com/api/v1/assets/db/factory-2026-12-14.jsonl",
    );
    const headers = new Headers(puts[0]?.init?.headers);
    expect(headers.get("Content-Type")).toBe("application/x-ndjson");
    expect(headers.get("X-Content-SHA256")).toMatch(/^[a-f0-9]{64}$/);
  });

  it("skips without a token", async () => {
    vi.stubEnv("DATA_API_TOKEN", "");
    const file = path.join(repoRoot, "export.db");
    writeFileSync(file, "not a database", "utf8");
    const result = await syncDatabaseExportToCloudflare(
      file,
      "assets/db/factory-2026-12-14.db",
    );
    expect(result.status).toBe("skipped");
  });
});
