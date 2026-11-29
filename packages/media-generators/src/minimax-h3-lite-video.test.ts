import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { MiniMaxH3LiteVideoProvider } from "./minimax-h3-lite-video.js";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

interface Capture {
  lastCreate: Record<string, unknown>;
  lastCreateAuth: string | undefined;
  lastPollAuth: string | undefined;
}

describe("MiniMaxH3LiteVideoProvider — /v2/video_generation (H3-Lite)", () => {
  let server: Server;
  let baseUrl: string;
  let capture: Capture;
  let createStatus = 200;
  let createBody: unknown = { task_id: "task-123" };
  let pollStatus = "succeeded";
  let pollTask: Record<string, unknown> = {};
  let downloadStatus = 200;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? "";
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      if (url === "/v2/video_generation") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          capture.lastCreate = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          );
          capture.lastCreateAuth = req.headers.authorization;
        });
        res.statusCode = createStatus;
        res.end(JSON.stringify(createBody));
        return;
      }
      if (url.startsWith("/v2/query/video_generation/")) {
        capture.lastPollAuth = req.headers.authorization;
        res.end(
          JSON.stringify({
            task: {
              id: "task-123",
              model: "MiniMax-H3-Lite",
              status: pollStatus,
              ...(pollStatus === "succeeded"
                ? { content: { url: `${baseUrl}/signed-download` } }
                : {}),
              ...(pollTask as Record<string, unknown>),
            },
          }),
        );
        return;
      }
      if (url.includes("/signed-download")) {
        res.statusCode = downloadStatus;
        if (downloadStatus === 200) {
          res.setHeader("Content-Type", "video/mp4");
          res.end(Buffer.from("FAKE-MP4-BYTES"));
        } else {
          res.end(JSON.stringify({ error: "expired" }));
        }
        return;
      }
      res.end("{}");
    });
    baseUrl = await listen(server);
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    capture = {
      lastCreate: {},
      lastCreateAuth: undefined,
      lastPollAuth: undefined,
    };
    createStatus = 200;
    createBody = { task_id: "task-123" };
    pollStatus = "succeeded";
    pollTask = {};
    downloadStatus = 200;
    process.env["MINIMAX_VIDEO_API_KEY"] = "video-key";
    delete process.env["MINIMAX_API_KEY"];
  });

  it("creates a task, polls until succeeded, downloads the mp4", async () => {
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    const result = await p.generate({
      prompt: "test prompt",
      width: 1080,
      height: 1920,
      durationSec: 5,
    });
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    expect(result.contentType).toBe("video/mp4");
  });

  it("sends model MiniMax-H3-Lite, the video key, and a concrete ratio for text-to-video", async () => {
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({
      prompt: "x",
      width: 1920,
      height: 1080,
      durationSec: 6,
    });
    expect(capture.lastCreate["model"]).toBe("MiniMax-H3-Lite");
    expect(capture.lastCreateAuth).toBe("Bearer video-key");
    expect(capture.lastPollAuth).toBe("Bearer video-key");
    expect(capture.lastCreate["resolution"]).toBe("768P");
    expect(capture.lastCreate["duration"]).toBe(6);
    // 1920x1080 is 16:9 — t2v rejects "adaptive", so a concrete ratio is sent.
    expect(capture.lastCreate["ratio"]).toBe("16:9");
    const content = capture.lastCreate["content"] as { type: string }[];
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe("text");
  });

  it("sends the first frame as an image_url content item with adaptive ratio", async () => {
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({
      prompt: "x",
      width: 1080,
      height: 1920,
      durationSec: 5,
      firstFrameImageUrl: "data:image/jpeg;base64,XYZ",
    });
    expect(capture.lastCreate["ratio"]).toBe("adaptive");
    const content = capture.lastCreate["content"] as {
      type: string;
      image_url?: { url: string };
      role?: string;
    }[];
    expect(content).toHaveLength(2);
    expect(content[1]?.type).toBe("image_url");
    expect(content[1]?.image_url?.url).toBe("data:image/jpeg;base64,XYZ");
    expect(content[1]?.role).toBe("first_frame");
  });

  it("clamps the duration into the 4-15s window H3-Lite accepts", async () => {
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({ prompt: "x", width: 1280, height: 720, durationSec: 2 });
    expect(capture.lastCreate["duration"]).toBe(4);
    await p.generate({
      prompt: "x",
      width: 1280,
      height: 720,
      durationSec: 40,
    });
    expect(capture.lastCreate["duration"]).toBe(15);
  });

  it("never uses MINIMAX_API_KEY — the balance-charging key is the video key only", async () => {
    process.env["MINIMAX_API_KEY"] = "plan-key";
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({ prompt: "x", width: 1280, height: 720, durationSec: 5 });
    expect(capture.lastCreateAuth).toBe("Bearer video-key");
  });

  it("throws when MINIMAX_VIDEO_API_KEY is missing", async () => {
    delete process.env["MINIMAX_VIDEO_API_KEY"];
    const p = new MiniMaxH3LiteVideoProvider({ apiHost: baseUrl });
    await expect(
      p.generate({ prompt: "x", width: 1280, height: 720, durationSec: 5 }),
    ).rejects.toThrow(/MINIMAX_VIDEO_API_KEY not set/);
  });

  it("does not leak the key in error messages", async () => {
    pollStatus = "failed";
    pollTask = { error: { code: "2013", message: "boom" } };
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 500,
    });
    const err = await p
      .generate({ prompt: "x", width: 1280, height: 720, durationSec: 5 })
      .catch((e: unknown) => e);
    expect(String(err)).not.toContain("video-key");
  });

  it("surfaces the upstream error body when create fails", async () => {
    createStatus = 402;
    createBody = {
      type: "error",
      error: {
        type: "insufficient_balance_error",
        message: "insufficient balance (1008)",
        http_code: "402",
      },
    };
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 500,
    });
    const err = await p
      .generate({ prompt: "x", width: 1280, height: 720, durationSec: 5 })
      .catch((e: unknown) => e);
    expect(String(err)).toMatch(/402/);
    expect(String(err)).toMatch(/insufficient balance/);
    expect((err as { status?: number }).status).toBe(402);
  });

  it("surfaces the task failure reason when the task fails", async () => {
    pollStatus = "failed";
    pollTask = { error: { code: "2013", message: "sensitive content" } };
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 500,
    });
    await expect(
      p.generate({ prompt: "x", width: 1280, height: 720, durationSec: 5 }),
    ).rejects.toThrow(/sensitive content/);
  });

  it("times out when the task never finishes", async () => {
    pollStatus = "running";
    const p = new MiniMaxH3LiteVideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 30,
    });
    await expect(
      p.generate({ prompt: "x", width: 1280, height: 720, durationSec: 5 }),
    ).rejects.toThrow(/timed out/i);
  });
});
