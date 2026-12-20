import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAICompatProvider, type OpenAICompatSpec } from "./openai-compat.js";
import { GENERATOR_POOL, CHAT_PROVIDERS, declaredCompat } from "./config.js";

const baseReq = { messages: [{ role: "user" as const, content: "hi" }] };

function listen(server: Server): Promise<{ url: string; port: number }> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

describe("OpenAICompatProvider — the zero-code provider path", () => {
  let server: Server;
  let baseUrl: string;
  let lastAuth: string | undefined;
  let lastUrl: string | undefined;
  let lastModel: string | undefined;
  let statusToSend = 200;
  let responseBody: unknown = {
    choices: [
      { message: { content: "ok-compat" }, index: 0, finish_reason: "stop" },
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
      lastUrl = req.url;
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

  const spec = (overrides: Partial<OpenAICompatSpec> = {}) =>
    new OpenAICompatProvider({
      name: "deepseek",
      baseUrl,
      keyEnv: "DEEPSEEK_API_KEY",
      model: "deepseek-flash",
      ...overrides,
    });

  it("sends Bearer auth to {base}/chat/completions and parses the response", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    const r = await spec().chat({ ...baseReq, model: "deepseek-flash" });
    expect(r.content).toBe("ok-compat");
    expect(lastAuth).toBe("Bearer compat-test-key");
    expect(lastUrl).toBe("/chat/completions");
    expect(r.usage).toEqual({ input: 30, output: 18 });
    expect(r.telemetry?.requests).toBe(1);
  });

  it("uses the spec's model when the request pins none", async () => {
    await spec().chat({ ...baseReq });
    expect(lastModel).toBe("deepseek-flash");
  });

  it("carries the provider name on HTTP errors and keeps telemetry", async () => {
    statusToSend = 402;
    responseBody = { error: { message: "insufficient balance" } };
    await expect(spec().chat(baseReq)).rejects.toMatchObject({
      provider: "deepseek",
      status: 402,
    });
    statusToSend = 200;
    responseBody = {
      choices: [
        { message: { content: "ok-compat" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });

  it("refuses to call without the spec's key env var", async () => {
    const saved = process.env["DEEPSEEK_API_KEY"];
    delete process.env["DEEPSEEK_API_KEY"];
    await expect(spec().chat(baseReq)).rejects.toThrow(
      "DEEPSEEK_API_KEY not set",
    );
    process.env["DEEPSEEK_API_KEY"] = saved;
  });

  it("deepseek — declared in the repo's llm.yaml — resolves via declaredCompat", () => {
    const d = declaredCompat("deepseek");
    expect(d).toBeDefined();
    expect(d?.model).toBe("deepseek-flash");
    expect(d?.keyEnv).toBe("DEEPSEEK_API_KEY");
    expect(d?.paid).toBe(true);
  });

  it("deepseek counts as a chat provider and as pay-as-you-go", async () => {
    const { isChatProvider, isPaidProvider } = await import("./config.js");
    expect(isChatProvider("deepseek")).toBe(true);
    expect(isPaidProvider("deepseek")).toBe(true);
    expect(CHAT_PROVIDERS).not.toContain("deepseek"); // builtin-only now
    expect(GENERATOR_POOL).not.toContain("deepseek");
  });
});
