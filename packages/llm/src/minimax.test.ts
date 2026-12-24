import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { MiniMaxProvider } from "./minimax.js";

const baseReq = { messages: [{ role: "user" as const, content: "hi" }] };

function listen(server: Server): Promise<{ url: string; port: number }> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}
// The headers-timeout fallback is gated by the shared undici Agent, whose
// ceiling is read from LLM_HTTP_TIMEOUT_MS on first fetch (http.ts — the
// agent is created lazily, so this must be set before the first request).
// 1 s keeps the stall tests quick; every other request in this file hits
// a local mock that answers immediately, well inside that ceiling.
process.env["LLM_HTTP_TIMEOUT_MS"] = "1000";

/** SSE payload for the streamed re-request: one content frame, an
 *  optional usage frame, then [DONE]. */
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
async function stallThenSse(sse: () => string): Promise<{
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
      if (JSON.parse(body).stream === true) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.end(sse());
        return;
      }
      // Hold the response headers well past the client's ceiling. A real
      // wall-clock timer is the point here: the timeout under test is
      // undici's live network-stack headers timeout, which fake timers
      // cannot drive. The client aborts at ~1 s and the 'close' handler
      // clears this failsafe before it ever fires.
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
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("MiniMaxProvider (todo 2) — platform.minimax.io docs", () => {
  let server: Server;
  let baseUrl: string;
  let lastBody: string | undefined;
  let lastAuth: string | undefined;
  let statusToSend = 200;
  let responseBody: unknown = {
    id: "x",
    choices: [
      { message: { content: "hello" }, index: 0, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 7 },
  };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("sends Bearer auth and parses MiniMax response", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    const r = await p.chat({ ...baseReq, model: "MiniMax-M3" });
    expect(r.content).toBe("hello");
    expect(r.usage).toEqual({ input: 12, output: 7 });
    expect(lastAuth).toBe("Bearer test-key");
    const body = JSON.parse(lastBody ?? "{}");
    expect(body.model).toBe("MiniMax-M3");
    expect(body.messages[0].content).toBe("hi");
  });

  it("throws ChatError with provider=name on 401", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    statusToSend = 401;
    responseBody = { error: "unauthorized" };
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    await expect(p.chat(baseReq)).rejects.toMatchObject({
      provider: "minimax",
      status: 401,
    });
    statusToSend = 200;
  });

  it("throws explicit message when MINIMAX_API_KEY is missing", async () => {
    delete process.env["MINIMAX_API_KEY"];
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    await expect(p.chat(baseReq)).rejects.toThrow(/MINIMAX_API_KEY not set/);
    process.env["MINIMAX_API_KEY"] = "test-key";
  });

  it("includes body excerpt in error without leaking the key", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    statusToSend = 500;
    responseBody = { error: "boom" };
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    const err = await p.chat(baseReq).catch((e) => e);
    expect(String(err).includes("test-key")).toBe(false);
    expect(err.body_excerpt).toContain("boom");
    statusToSend = 200;
    responseBody = {
      id: "x",
      choices: [
        { message: { content: "hello" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    };
  });

  it("default model is MiniMax-M3 when not specified", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    await p.chat(baseReq);
    const body = JSON.parse(lastBody ?? "{}");
    expect(body.model).toBe("MiniMax-M3");
  });

  it("turns the model's reasoning off when the request asks for it", async () => {
    // The judge asked for no thinking: MiniMax-M3 then skips the
    // reasoning entirely (platform.minimax.io — "Thinking Control"),
    // which is where 91% of the judge's output tokens used to go.
    process.env["MINIMAX_API_KEY"] = "test-key";
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    await p.chat({ ...baseReq, thinking: "disabled" });
    const body = JSON.parse(lastBody ?? "{}");
    expect(body.thinking).toEqual({ type: "disabled" });
  });

  it("sends no thinking field when the request does not ask", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    await p.chat(baseReq);
    const body = JSON.parse(lastBody ?? "{}");
    expect(body).not.toHaveProperty("thinking");
  });

  it("records how many output tokens went into reasoning", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    responseBody = {
      choices: [
        { message: { content: "hello" }, index: 0, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 7,
        completion_tokens_details: { reasoning_tokens: 900 },
      },
    };
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    const r = await p.chat(baseReq);
    expect(r.telemetry?.reasoningTokens).toBe(900);
    responseBody = {
      id: "x",
      choices: [
        { message: { content: "hello" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    };
  });

  it("carries max_tokens and temperature into the request", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    await p.chat({ ...baseReq, maxTokens: 5_000, temperature: 0.3 });
    const body = JSON.parse(lastBody ?? "{}");
    expect(body.max_tokens).toBe(5_000);
    expect(body.temperature).toBe(0.3);
  });

  it("reads MINIMAX_API_HOST when no apiHost option is given", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    process.env["MINIMAX_API_HOST"] = baseUrl;
    try {
      const p = new MiniMaxProvider();
      const r = await p.chat(baseReq);
      expect(r.content).toBe("hello");
    } finally {
      delete process.env["MINIMAX_API_HOST"];
    }
  });

  it("the apiHost option wins over MINIMAX_API_HOST", async () => {
    // If the env var wrongly won, the call would go to the discard port
    // and fail instead of reaching the local mock.
    process.env["MINIMAX_API_KEY"] = "test-key";
    process.env["MINIMAX_API_HOST"] = "http://127.0.0.1:9";
    try {
      const p = new MiniMaxProvider({ apiHost: baseUrl });
      const r = await p.chat(baseReq);
      expect(r.content).toBe("hello");
    } finally {
      delete process.env["MINIMAX_API_HOST"];
    }
  });

  it("falls back to a stream when the provider stalls past the headers timeout", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    const s = await stallThenSse(() =>
      sseBody({
        content: "Hello",
        usage: { prompt_tokens: 5, completion_tokens: 9 },
      }),
    );
    try {
      const p = new MiniMaxProvider({ apiHost: s.url });
      const r = await p.chat(baseReq);
      expect(r.content).toBe("Hello");
      expect(r.usage).toEqual({ input: 5, output: 9 });
      expect(r.telemetry).toMatchObject({
        requests: 2,
        streams: 1,
        headersTimeoutRetries: 1,
      });
      // OpenAI-style streams only include usage when stream_options asks
      // for it — omitting it used to fabricate 0/0 into run records.
      const streamReq = JSON.parse(s.bodies[1] ?? "{}");
      expect(streamReq.stream).toBe(true);
      expect(streamReq.stream_options).toEqual({ include_usage: true });
    } finally {
      await s.close();
    }
  });

  it("warns instead of writing a fabricated 0/0 when the stream carries no usage", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    const s = await stallThenSse(() => sseBody({ content: "Hello" }));
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const p = new MiniMaxProvider({ apiHost: s.url });
      const r = await p.chat(baseReq);
      expect(r.usage).toEqual({ input: 0, output: 0 });
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes("no usage")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      await s.close();
    }
  });

  it("throws ChatError with a body excerpt when the response has no content", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    responseBody = { choices: [] };
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    const err = await p.chat(baseReq).catch((e) => e);
    expect(err.message).toMatch(/missing content/);
    expect(err.provider).toBe("minimax");
    expect(err.body_excerpt).toContain("choices");
    responseBody = {
      id: "x",
      choices: [
        { message: { content: "hello" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    };
  });

  it("defaults usage to zero when the response omits it", async () => {
    process.env["MINIMAX_API_KEY"] = "test-key";
    responseBody = {
      choices: [
        { message: { content: "hello" }, index: 0, finish_reason: "stop" },
      ],
    };
    const p = new MiniMaxProvider({ apiHost: baseUrl });
    const r = await p.chat(baseReq);
    expect(r.usage).toEqual({ input: 0, output: 0 });
    expect(r.telemetry?.reasoningTokens).toBe(0);
    responseBody = {
      id: "x",
      choices: [
        { message: { content: "hello" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    };
  });

  it("keeps the failed attempt's telemetry on the error when the host is unreachable", async () => {
    // A connection refusal is a real failure (no stream retry), but the
    // burned request must stay visible to the retry layer.
    process.env["MINIMAX_API_KEY"] = "test-key";
    const p = new MiniMaxProvider({ apiHost: "http://127.0.0.1:9" });
    const err = await p.chat(baseReq).catch((e) => e);
    expect(err.telemetry).toMatchObject({ requests: 1, streams: 0 });
  });
});
