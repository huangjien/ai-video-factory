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
import { GeminiProvider } from "./gemini.js";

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
  candidates: [
    { content: { parts: [{ text: "hello" }] } },
  ],
  usageMetadata: {
    promptTokenCount: 12,
    candidatesTokenCount: 7,
    thoughtsTokenCount: 4,
  },
};

describe("GeminiProvider — generativelanguage wire protocol", () => {
  let server: Server;
  let baseUrl: string;
  let lastUrl: string | undefined;
  let lastKeyHeader: string | undefined;
  let lastBody: string | undefined;
  let statusToSend = 200;
  let responseBody: unknown = FRESH_OK_BODY;

  const envBackup: Record<string, string | undefined> = {};
  const ENV_KEYS = ["GEMINI_API_KEY", "GEMINI_BASE_URL", "GEMINI_MODEL"];

  beforeEach(() => {
    for (const k of ENV_KEYS) envBackup[k] = process.env[k];
    delete process.env["GEMINI_BASE_URL"];
    delete process.env["GEMINI_MODEL"];
    lastUrl = undefined;
    lastKeyHeader = undefined;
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
      lastKeyHeader = req.headers["x-goog-api-key"] as string | undefined;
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
    delete process.env["GEMINI_API_KEY"];
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("POSTs to models/{model}:generateContent with the x-goog-api-key header", async () => {
    process.env["GEMINI_API_KEY"] = "test-key";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({ ...baseReq, model: "gemini-x" });
    expect(lastUrl).toBe("/models/gemini-x:generateContent");
    expect(lastKeyHeader).toBe("test-key");
  });

  it("URL-encodes the model id in the path", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({ ...baseReq, model: "gemini/x odd" });
    expect(lastUrl).toBe(
      `/models/${encodeURIComponent("gemini/x odd")}:generateContent`,
    );
  });

  it("falls back to the config default model when the request omits one", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({ ...baseReq });
    expect(lastUrl).toBe("/models/gemini-3.5-flash:generateContent");
  });

  it("honors GEMINI_MODEL env over the config default", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    process.env["GEMINI_MODEL"] = "gemini-from-env";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({ ...baseReq });
    expect(lastUrl).toBe("/models/gemini-from-env:generateContent");
  });

  it("maps assistant→model roles and lifts system messages into systemInstruction", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({
      messages: [
        { role: "system", content: "be brief" },
        { role: "system", content: "use json" },
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
        { role: "user", content: "why?" },
      ],
      model: "gemini-x",
    });
    const sent = JSON.parse(lastBody!);
    expect(sent.contents).toEqual([
      { role: "user", parts: [{ text: "q" }] },
      { role: "model", parts: [{ text: "a" }] },
      { role: "user", parts: [{ text: "why?" }] },
    ]);
    expect(sent.systemInstruction).toEqual({
      parts: [{ text: "be brief\n\nuse json" }],
    });
  });

  it("sends no systemInstruction when there is no system message", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({ ...baseReq, model: "gemini-x" });
    const sent = JSON.parse(lastBody!);
    expect(sent.systemInstruction).toBeUndefined();
  });

  it("builds one generationConfig with temperature, responseMimeType and maxOutputTokens", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({
      ...baseReq,
      model: "gemini-x",
      temperature: 0.2,
      response_format: { type: "json_object" },
      maxTokens: 300,
    });
    const sent = JSON.parse(lastBody!);
    expect(sent.generationConfig).toEqual({
      temperature: 0.2,
      responseMimeType: "application/json",
      maxOutputTokens: 300,
    });
  });

  it("omits generationConfig entirely when no generation options are set", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    const p = new GeminiProvider({ baseUrl });
    await p.chat({ ...baseReq, model: "gemini-x" });
    expect(JSON.parse(lastBody!).generationConfig).toBeUndefined();
  });

  it("joins multi-part candidate text and maps usageMetadata counters", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    responseBody = {
      candidates: [
        { content: { parts: [{ text: "hel" }, { text: "lo" }, {}] } },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 6,
        thoughtsTokenCount: 3,
      },
    };
    const p = new GeminiProvider({ baseUrl });
    const r = await p.chat({ ...baseReq, model: "gemini-x" });
    expect(r.content).toBe("hello");
    expect(r.usage).toEqual({ input: 10, output: 6 });
    expect(r.telemetry?.requests).toBe(1);
    expect(r.telemetry?.reasoningTokens).toBe(3);
    expect(r.telemetry?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("throws ChatError with provider/status/body_excerpt on 429", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    statusToSend = 429;
    responseBody = { error: { message: "resource exhausted" } };
    const p = new GeminiProvider({ baseUrl });
    const err = (await p
      .chat({ ...baseReq, model: "gemini-x" })
      .catch((e) => e)) as ChatError;
    expect(err.provider).toBe("gemini");
    expect(err.status).toBe(429);
    expect(err.body_excerpt).toContain("resource exhausted");
    expect(err.message).toContain("Gemini API 429");
    expect(err.telemetry?.requests).toBe(1);
  });

  it("throws an explicit error when GEMINI_API_KEY is missing", async () => {
    const p = new GeminiProvider({ baseUrl });
    await expect(p.chat({ ...baseReq })).rejects.toThrow(
      "GEMINI_API_KEY not set in environment",
    );
    expect(lastUrl).toBeUndefined();
  });

  it("throws when the candidate has no text parts", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    responseBody = { candidates: [{ content: { parts: [{}] } }] };
    const p = new GeminiProvider({ baseUrl });
    await expect(p.chat({ ...baseReq, model: "gemini-x" })).rejects.toThrow(
      "Gemini response missing content",
    );
  });

  it("throws when the response has no candidates at all", async () => {
    process.env["GEMINI_API_KEY"] = "k";
    responseBody = { promptFeedback: { blockReason: "SAFETY" } };
    const p = new GeminiProvider({ baseUrl });
    await expect(p.chat({ ...baseReq, model: "gemini-x" })).rejects.toThrow(
      "Gemini response missing content",
    );
  });
});
