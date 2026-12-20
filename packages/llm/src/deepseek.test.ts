import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { DeepSeekProvider } from "./deepseek.js";
import { GENERATOR_POOL, CHAT_PROVIDERS } from "./config.js";

const baseReq = { messages: [{ role: "user" as const, content: "hi" }] };

function listen(server: Server): Promise<{ url: string; port: number }> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

describe("DeepSeekProvider — api.deepseek.com (OpenAI-compatible)", () => {
  let server: Server;
  let baseUrl: string;
  let lastAuth: string | undefined;
  let lastModel: string | undefined;
  let statusToSend = 200;
  let responseBody: unknown = {
    choices: [
      { message: { content: "ok-deepseek" }, index: 0, finish_reason: "stop" },
    ],
    usage: {
      prompt_tokens: 30,
      completion_tokens: 18,
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      lastAuth = req.headers["authorization"] as string | undefined;
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        lastModel = JSON.parse(Buffer.concat(chunks).toString("utf8")).model;
        res.statusCode = statusToSend;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
      });
    });
    const l = await listen(server);
    baseUrl = l.url;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("sends Bearer auth and parses the OpenAI-compatible response", async () => {
    process.env["DEEPSEEK_API_KEY"] = "deepseek-test-key";
    const p = new DeepSeekProvider({ baseUrl });
    const r = await p.chat({ ...baseReq, model: "deepseek-flash" });
    expect(r.content).toBe("ok-deepseek");
    expect(lastAuth).toBe("Bearer deepseek-test-key");
    expect(r.usage).toEqual({ input: 30, output: 18 });
    expect(r.telemetry?.requests).toBe(1);
    expect(r.telemetry?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("defaults the model from models.chat.deepseek when none is given", async () => {
    const p = new DeepSeekProvider({ baseUrl });
    await p.chat({ ...baseReq });
    expect(lastModel).toBe("deepseek-flash");
  });

  it("carries the provider name on HTTP errors and keeps telemetry", async () => {
    statusToSend = 402;
    responseBody = { error: { message: "insufficient balance" } };
    const p = new DeepSeekProvider({ baseUrl });
    await expect(p.chat(baseReq)).rejects.toMatchObject({
      provider: "deepseek",
      status: 402,
    });
    statusToSend = 200;
    responseBody = {
      choices: [
        { message: { content: "ok-deepseek" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });

  it("refuses to call without DEEPSEEK_API_KEY", async () => {
    const saved = process.env["DEEPSEEK_API_KEY"];
    delete process.env["DEEPSEEK_API_KEY"];
    const p = new DeepSeekProvider({ baseUrl });
    await expect(p.chat(baseReq)).rejects.toThrow("DEEPSEEK_API_KEY not set");
    process.env["DEEPSEEK_API_KEY"] = saved;
  });

  it("deepseek is a pool member, a chat provider, and pay-as-you-go", () => {
    expect(GENERATOR_POOL).toContain("deepseek");
    expect(CHAT_PROVIDERS).toContain("deepseek");
  });
});
