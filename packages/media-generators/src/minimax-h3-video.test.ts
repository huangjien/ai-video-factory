import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { MiniMaxH3VideoProvider } from "./minimax-h3-video.js";

function listen(server: Server): Promise<string> {
  // `Promise.withResolvers` needs lib es2024 — this repo's tsconfig lib
  // stops short of it, so the executor form stays (same as the H3-Lite
  // test's helper).
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe("MiniMaxH3VideoProvider — /v2/video_generation (H3 flagship)", () => {
  let server: Server;
  let baseUrl: string;
  let lastCreate: Record<string, unknown>;
  let lastCreateAuth: string | undefined;
  let lastPollAuth: string | undefined;
  let createStatus = 200;
  let createBody: unknown = { task_id: "task-123" };
  let pollStatus = "succeeded";

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? "";
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      if (url === "/v2/video_generation") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          lastCreate = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          lastCreateAuth = req.headers.authorization;
        });
        res.statusCode = createStatus;
        res.end(JSON.stringify(createBody));
        return;
      }
      if (url.startsWith("/v2/query/video_generation/")) {
        lastPollAuth = req.headers.authorization;
        res.end(
          JSON.stringify({
            task: {
              id: "task-123",
              status: pollStatus,
              ...(pollStatus === "succeeded"
                ? { content: { url: `${baseUrl}/signed-download` } }
                : {}),
            },
          }),
        );
        return;
      }
      if (url.includes("/signed-download")) {
        res.setHeader("Content-Type", "video/mp4");
        res.end(Buffer.from("FAKE-MP4-BYTES"));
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
    lastCreate = {};
    lastCreateAuth = undefined;
    lastPollAuth = undefined;
    createStatus = 200;
    createBody = { task_id: "task-123" };
    pollStatus = "succeeded";
    process.env["MINIMAX_VIDEO_API_KEY"] = "video-key";
    delete process.env["MINIMAX_API_KEY"];
  });

  it("reports the provider name and sends model MiniMax-H3 with the video key", async () => {
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    expect(p.name).toBe("minimax-h3-video");
    const result = await p.generate({
      prompt: "test prompt",
      width: 1920,
      height: 1080,
      durationSec: 6,
    });
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    expect(result.contentType).toBe("video/mp4");
    expect(lastCreate.model).toBe("MiniMax-H3");
    expect(lastCreateAuth).toBe("Bearer video-key");
    expect(lastPollAuth).toBe("Bearer video-key");
  });

  it("keeps the balance-charging credential separate — never reads MINIMAX_API_KEY", async () => {
    process.env["MINIMAX_API_KEY"] = "plan-key";
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({
      prompt: "test prompt",
      width: 1920,
      height: 1080,
      durationSec: 6,
    });
    expect(lastCreateAuth).toBe("Bearer video-key");
    expect(lastPollAuth).toBe("Bearer video-key");
  });

  it("resumes a recorded task without submitting another request", async () => {
    const provider = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    const result = await provider.generate(
      {
        prompt: "existing take",
        width: 1920,
        height: 1080,
        durationSec: 6,
      },
      { id: "task-123" },
    );
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    expect(lastCreateAuth).toBeUndefined();
    expect(lastPollAuth).toBe("Bearer video-key");
  });

  it("sends the first frame as a first_frame content item with adaptive ratio", async () => {
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({
      prompt: "test prompt",
      width: 1920,
      height: 1080,
      durationSec: 6,
      firstFrameImageUrl: "data:image/jpeg;base64,QUJD",
    });
    const content = lastCreate.content as {
      type: string;
      role?: string;
    }[];
    expect(lastCreate.ratio).toBe("adaptive");
    expect(
      content.some((c) => c.type === "image_url" && c.role === "first_frame"),
    ).toBe(true);
  });

  it("sends a reference image with the character-consistency role and a concrete ratio", async () => {
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({
      prompt: "test prompt",
      width: 1920,
      height: 1080,
      durationSec: 6,
      referenceImageUrl: "data:image/jpeg;base64,QUJD",
    });
    const content = lastCreate.content as {
      type: string;
      role?: string;
    }[];
    // No first frame → "adaptive" is rejected; the ratio must be concrete.
    expect(lastCreate.ratio).toBe("16:9");
    expect(
      content.some(
        (c) => c.type === "image_url" && c.role === "reference_image",
      ),
    ).toBe(true);
  });

  it("clamps the duration into the 4-15s window H3 accepts", async () => {
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await p.generate({
      prompt: "test prompt",
      width: 1920,
      height: 1080,
      durationSec: 42,
    });
    expect(lastCreate.duration).toBe(15);
  });

  it("names MiniMax H3 in errors via the label, not H3-Lite", async () => {
    createStatus = 400;
    createBody = { base_resp: { status_code: 2013, status_msg: "bad" } };
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await expect(
      p.generate({
        prompt: "test prompt",
        width: 1920,
        height: 1080,
        durationSec: 6,
      }),
    ).rejects.toThrow(/MiniMax H3 video/);
  });

  it("throws when MINIMAX_VIDEO_API_KEY is missing", async () => {
    delete process.env["MINIMAX_VIDEO_API_KEY"];
    const p = new MiniMaxH3VideoProvider({
      apiHost: baseUrl,
      pollIntervalMs: 1,
      timeoutMs: 1000,
    });
    await expect(
      p.generate({
        prompt: "test prompt",
        width: 1920,
        height: 1080,
        durationSec: 6,
      }),
    ).rejects.toThrow(/MINIMAX_VIDEO_API_KEY/);
  });
});
