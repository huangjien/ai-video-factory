import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  OpenAICompatProvider,
  type OpenAICompatSpec,
} from "./openai-compat.js";
import { GENERATOR_POOL, CHAT_PROVIDERS, declaredCompat } from "./config.js";

// The headers-timeout fallback is gated by the shared undici Agent, whose
// ceiling is read from LLM_HTTP_TIMEOUT_MS on first fetch (http.ts — the
// agent is created lazily, so this must be set before the first request).
// 1 s keeps the stall test quick; every other request in this file hits
// a local mock that answers immediately, well inside that ceiling.
process.env["LLM_HTTP_TIMEOUT_MS"] = "1000";

const baseReq = { messages: [{ role: "user" as const, content: "hi" }] };

/** SSE payload for the streamed re-request: one content frame, a usage
 *  frame, then [DONE]. */
function sseBody(opts: {
  content: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}): string {
  const frames = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: opts.content } }] })}\n\n`,
  ];
  if (opts.usage) {
    frames.push(
      `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: opts.usage })}\n\n`,
    );
  }
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

/** Server for the headers-timeout fallback: the first (non-stream)
 *  request never gets headers — the client gives up at the 1 s ceiling —
 *  and the streamed re-request gets SSE frames back. */
async function stallThenSse(): Promise<{
  url: string;
  bodies: string[];
  close: () => Promise<void>;
}> {
  const bodies: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      bodies.push(body);
      // The only field this test needs from the body it sent itself.
      const parsed = JSON.parse(body) as { stream?: boolean };
      if (parsed.stream === true) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.end(
          sseBody({
            content: "streamed",
            usage: { prompt_tokens: 7, completion_tokens: 3 },
          }),
        );
        return;
      }
      // Hold the response headers well past the client's ceiling. A real
      // wall-clock timer is the point: the timeout under test is undici's
      // live network-stack headers timeout, which fake timers cannot
      // drive. The client aborts at ~1 s and the 'close' handler clears
      // this failsafe before it ever fires.
      const hold = setTimeout(() => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end('{"choices":[{"message":{"content":"too late"}}]}');
      }, 10_000);
      res.on("close", () => clearTimeout(hold));
    });
  });
  const l = await listen(server);
  return {
    url: l.url,
    bodies,
    // Executor form: the repo's TS lib target predates Promise.withResolvers.
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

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
  let lastBody: Record<string, unknown> | undefined;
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
        // Whole request body, for the parameter-mapping assertions below.
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ) as Record<string, unknown>;
        lastBody = parsed;
        lastModel = typeof parsed.model === "string" ? parsed.model : undefined;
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
    expect(
      (
        await spec()
          .chat(baseReq)
          .catch((e) => e)
      ).telemetry,
    ).toMatchObject({ requests: 1 });
  });

  it("maps temperature, response_format and max_tokens, and drops thinking", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    await spec().chat({
      ...baseReq,
      temperature: 0.2,
      response_format: { type: "json_object" },
      maxTokens: 512,
      thinking: "disabled",
    });
    expect(lastBody).toMatchObject({
      model: "deepseek-flash",
      temperature: 0.2,
      response_format: { type: "json_object" },
      max_tokens: 512,
    });
    // ChatRequest.thinking is a GLM-specific switch; the generic
    // OpenAI-compatible body must not carry it.
    expect(lastBody).not.toHaveProperty("thinking");

    await spec().chat({ ...baseReq });
    expect(lastBody).not.toHaveProperty("temperature");
    expect(lastBody).not.toHaveProperty("response_format");
    expect(lastBody).not.toHaveProperty("max_tokens");
  });

  it("defaults usage and reasoning tokens when the response omits them", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    responseBody = { choices: [{ message: { content: "bare" } }] };
    const r = await spec().chat(baseReq);
    expect(r.content).toBe("bare");
    expect(r.usage).toEqual({ input: 0, output: 0 });
    expect(r.telemetry?.reasoningTokens).toBe(0);
    expect(r.telemetry?.requests).toBe(1);
    expect(r.telemetry?.durationMs).toBeGreaterThanOrEqual(0);
    responseBody = {
      choices: [
        { message: { content: "ok-compat" }, index: 0, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 30,
        completion_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    };
  });

  it("rejects with provider and body_excerpt when content is missing or not a string", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    responseBody = { choices: [] };
    await expect(spec().chat(baseReq)).rejects.toMatchObject({
      message: "deepseek response missing content",
      provider: "deepseek",
      body_excerpt: JSON.stringify({ choices: [] }),
    });
    responseBody = { choices: [{ message: { content: 42 } }] };
    await expect(spec().chat(baseReq)).rejects.toMatchObject({
      provider: "deepseek",
      body_excerpt: expect.stringContaining("42"),
    });
    responseBody = {
      choices: [
        { message: { content: "ok-compat" }, index: 0, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 30,
        completion_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    };
  });

  it("caps the error body_excerpt at 200 chars and keeps attempt telemetry", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    statusToSend = 500;
    responseBody = { error: { message: "x".repeat(400) } };
    const err = await spec()
      .chat(baseReq)
      .catch((e) => e);
    expect(err.status).toBe(500);
    expect(err.body_excerpt).toHaveLength(200);
    expect(err.message).toContain("deepseek API 500:");
    expect(err.telemetry).toMatchObject({ requests: 1 });
    statusToSend = 200;
    responseBody = {
      choices: [
        { message: { content: "ok-compat" }, index: 0, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 30,
        completion_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    };
  });

  it("a 200 with an empty body surfaces the raw parse error, unwrapped", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    // JSON.stringify(undefined) is undefined, so res.end sends no body:
    // JSON.parse("") throws before the provider tagging runs.
    responseBody = undefined;
    const err = await spec()
      .chat(baseReq)
      .catch((e) => e);
    expect(err).toBeInstanceOf(SyntaxError);
    expect(err.provider).toBeUndefined();
    responseBody = {
      choices: [
        { message: { content: "ok-compat" }, index: 0, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 30,
        completion_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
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

describe("OpenAICompatProvider — headers-timeout stream fallback", () => {
  it("re-issues a headers-timed-out request as a stream and rebuilds the response", async () => {
    process.env["DEEPSEEK_API_KEY"] = "compat-test-key";
    const stall = await stallThenSse();
    try {
      const p = new OpenAICompatProvider({
        name: "deepseek",
        baseUrl: stall.url,
        keyEnv: "DEEPSEEK_API_KEY",
        model: "deepseek-flash",
      });
      // No explicit timeoutMs: the fallback must work on the defaults —
      // the pool's 1 s header ceiling (set at the top of this file)
      // fires long before the 40 min request-level signal.
      const r = await p.chat({ ...baseReq });
      expect(r.content).toBe("streamed");
      expect(r.usage).toEqual({ input: 7, output: 3 });
      expect(r.telemetry).toMatchObject({
        requests: 2,
        streams: 1,
        headersTimeoutRetries: 1,
      });
      // The re-issued request is a stream carrying the original body.
      expect(stall.bodies).toHaveLength(2);
      // Shape the provider re-issues (requestBody + stream flag).
      const reissued = JSON.parse(stall.bodies[1] ?? "{}") as {
        stream?: boolean;
        model?: string;
      };
      expect(reissued.stream).toBe(true);
      expect(reissued.model).toBe("deepseek-flash");
    } finally {
      await stall.close();
    }
  });
});
