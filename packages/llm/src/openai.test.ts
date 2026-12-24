import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatError } from "./provider.js";
import { OpenAIProvider } from "./openai.js";
import { defaultModel } from "./config.js";

const baseReq = { messages: [{ role: "user" as const, content: "hi" }] };

function listen(server: Server): Promise<{ url: string }> {
  // The repo's TS lib target predates Promise.withResolvers — executor
  // form here (same as retry.ts).
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const FRESH_OK_BODY = {
  choices: [{ message: { content: "hello" } }],
  usage: {
    prompt_tokens: 12,
    completion_tokens: 7,
    completion_tokens_details: { reasoning_tokens: 5 },
  },
};

describe("OpenAIProvider — OpenAI chat completions wire protocol", () => {
  let server: Server;
  let baseUrl: string;
  let lastUrl: string | undefined;
  let lastAuth: string | undefined;
  let lastBody: string | undefined;
  let statusToSend = 200;
  let responseBody: unknown = FRESH_OK_BODY;

  const envBackup: Record<string, string | undefined> = {};
  const ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"];

  beforeEach(() => {
    for (const k of ENV_KEYS) envBackup[k] = process.env[k];
    delete process.env["OPENAI_BASE_URL"];
    delete process.env["OPENAI_MODEL"];
    lastUrl = undefined;
    lastAuth = undefined;
    lastBody = undefined;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (envBackup[k] === undefined) delete process.env[k];
      else process.env[k] = envBackup[k];
    }
    statusToSend = 200;
    responseBody = FRESH_OK_BODY;
  });

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      lastUrl = req.url;
      lastAuth = req.headers["authorization"] as string | undefined;
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        lastBody = Buffer.concat(chunks).toString("utf8");
        res.statusCode = statusToSend;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
      });
    });
    const l = await listen(server);
    baseUrl = l.url;
    delete process.env["OPENAI_API_KEY"];
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("POSTs to ${baseUrl}/chat/completions with Bearer auth", async () => {
    process.env["OPENAI_API_KEY"] = "test-key";
    const p = new OpenAIProvider({ baseUrl });
    await p.chat({ ...baseReq, model: "gpt-x" });
    expect(lastUrl).toBe("/chat/completions");
    expect(lastAuth).toBe("Bearer test-key");
    expect(JSON.parse(lastBody!).model).toBe("gpt-x");
  });

  it("falls back to the config default model when the request omits one", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    const p = new OpenAIProvider({ baseUrl });
    await p.chat({ ...baseReq });
    expect(JSON.parse(lastBody!).model).toBe(defaultModel("chat", "openai"));
  });

  it("honors OPENAI_MODEL env over the config default", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    process.env["OPENAI_MODEL"] = "gpt-from-env";
    const p = new OpenAIProvider({ baseUrl });
    await p.chat({ ...baseReq });
    expect(JSON.parse(lastBody!).model).toBe("gpt-from-env");
  });

  it("includes temperature, response_format and max_tokens; drops thinking", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    const p = new OpenAIProvider({ baseUrl });
    await p.chat({
      ...baseReq,
      temperature: 0.3,
      response_format: { type: "json_object" },
      maxTokens: 500,
      thinking: "disabled",
    });
    const sent = JSON.parse(lastBody!);
    expect(sent.temperature).toBe(0.3);
    expect(sent.response_format).toEqual({ type: "json_object" });
    expect(sent.max_tokens).toBe(500);
    expect(sent.thinking).toBeUndefined();
  });

  it("omits optional fields when unset", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    const p = new OpenAIProvider({ baseUrl });
    await p.chat({ ...baseReq });
    const sent = JSON.parse(lastBody!);
    expect(sent.temperature).toBeUndefined();
    expect(sent.response_format).toBeUndefined();
    expect(sent.max_tokens).toBeUndefined();
  });

  it("parses content, usage and reasoning tokens into telemetry", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    const p = new OpenAIProvider({ baseUrl });
    const r = await p.chat({ ...baseReq, model: "gpt-x" });
    expect(r.content).toBe("hello");
    expect(r.usage).toEqual({ input: 12, output: 7 });
    expect(r.telemetry?.requests).toBe(1);
    expect(r.telemetry?.streams).toBe(0);
    expect(r.telemetry?.reasoningTokens).toBe(5);
    expect(r.telemetry?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("usage defaults to 0 when the response carries no usage block", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    responseBody = { choices: [{ message: { content: "hi" } }] };
    const p = new OpenAIProvider({ baseUrl });
    const r = await p.chat({ ...baseReq, model: "gpt-x" });
    expect(r.usage).toEqual({ input: 0, output: 0 });
    expect(r.telemetry?.reasoningTokens).toBe(0);
  });

  it("throws ChatError with provider/status/body_excerpt on 429", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    statusToSend = 429;
    responseBody = { error: { message: "quota exceeded" } };
    const p = new OpenAIProvider({ baseUrl });
    const err = (await p
      .chat({ ...baseReq, model: "gpt-x" })
      .catch((e) => e)) as ChatError;
    expect(err.provider).toBe("openai");
    expect(err.status).toBe(429);
    expect(err.body_excerpt).toContain("quota exceeded");
    expect(err.message).toContain("OpenAI API 429");
    // The failed request still attaches telemetry for diagnostics.
    expect(err.telemetry?.requests).toBe(1);
  });

  it("throws an explicit error when OPENAI_API_KEY is missing", async () => {
    const p = new OpenAIProvider({ baseUrl });
    await expect(p.chat({ ...baseReq })).rejects.toThrow(
      "OPENAI_API_KEY not set in environment",
    );
    expect(lastUrl).toBeUndefined();
  });

  it("throws when the response has no message content", async () => {
    process.env["OPENAI_API_KEY"] = "k";
    responseBody = { choices: [] };
    const p = new OpenAIProvider({ baseUrl });
    await expect(p.chat({ ...baseReq, model: "gpt-x" })).rejects.toThrow(
      "OpenAI response missing content",
    );
  });
});
