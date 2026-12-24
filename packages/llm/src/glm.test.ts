import { defaultModel } from "./config.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { GLMProvider } from "./glm.js";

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
// 1 s keeps the stall test quick; every other request in this file hits
// a local mock that answers immediately, well inside that ceiling.
process.env["LLM_HTTP_TIMEOUT_MS"] = "1000";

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

describe("GLMProvider (todo 3) — docs.z.ai/devpack", () => {
  let server: Server;
  let baseUrl: string;
  let lastAuth: string | undefined;
  let statusToSend = 200;
  let responseBody: unknown = {
    choices: [
      { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 30, completion_tokens: 18 },
  };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      lastAuth = req.headers["authorization"] as string | undefined;
      res.statusCode = statusToSend;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(responseBody));
    });
    const l = await listen(server);
    baseUrl = l.url;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("sends Bearer auth and parses GLM OpenAI-compatible response", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    const p = new GLMProvider({ baseUrl });
    const r = await p.chat({ ...baseReq, model: "glm-5.3" });
    expect(r.content).toBe("ok-glm");
    expect(r.usage).toEqual({ input: 30, output: 18 });
    expect(lastAuth).toBe("Bearer glm-test-key");
  });

  it("uses the configured GLM chat model by default", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    const p = new GLMProvider({ baseUrl });
    await p.chat(baseReq);
    expect(p["defaultModel"]).toBe(defaultModel("chat", "glm"));
  });

  it("sends the thinking switch — GLM-5.4 honours it", async () => {
    // 2026-11-28: the old test asserted the field was DROPPED, on the
    // grounds that GLM-5.3 rejects `thinking: {"type":"disabled"}`. That
    // is true of 5.3 but not of the configured model (glm-5.4): the same
    // request body, same model, same endpoint, differing only in this
    // field, answered in 42.8 s with reasoning_tokens 0 — against
    // 589.3 s and 76,817 reasoning tokens without it. Every call was
    // paying for reasoning nobody read.
    process.env["GLM_API_KEY"] = "glm-test-key";
    let body: string | undefined;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        body = Buffer.concat(chunks).toString("utf8");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    await p.chat({ ...baseReq, thinking: "disabled" });
    expect(JSON.parse(body ?? "{}").thinking).toEqual({ type: "disabled" });
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("re-issues without the thinking field when the model rejects it", async () => {
    // An older deployment (GLM-5.3) answers a rejected switch with a
    // 400 that MENTIONS thinking. That one call is re-issued without
    // the field — a slow answer beats no answer.
    process.env["GLM_API_KEY"] = "glm-test-key";
    const bodies: string[] = [];
    let calls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString("utf8"));
        calls += 1;
        if (calls === 1) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: { message: "thinking.type 不支持，请移除该参数" },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    const r = await p.chat({ ...baseReq, thinking: "disabled" });
    expect(r.content).toBe("ok-glm");
    expect(calls).toBe(2);
    expect(JSON.parse(bodies[0] ?? "{}")).toHaveProperty("thinking");
    expect(JSON.parse(bodies[1] ?? "{}")).not.toHaveProperty("thinking");
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("does not re-issue when the failure is not about thinking", async () => {
    // A 400 for another reason is a real failure: re-issuing without one
    // field would not fix it and would double the cost.
    process.env["GLM_API_KEY"] = "glm-test-key";
    let calls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      calls += 1;
      req.resume();
      req.on("end", () => {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "unknown model" } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    await expect(p.chat({ ...baseReq, thinking: "disabled" })).rejects.toThrow(
      /unknown model/,
    );
    expect(calls).toBe(1);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("carries the caller's token cap and timeout into the request", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    let body: string | undefined;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        body = Buffer.concat(chunks).toString("utf8");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    await p.chat({ ...baseReq, maxTokens: 24_000 });
    expect(JSON.parse(body ?? "{}").max_tokens).toBe(24_000);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("records how many output tokens went into reasoning", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 30,
        completion_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 1_234 },
      },
    };
    const p = new GLMProvider({ baseUrl });
    const r = await p.chat(baseReq);
    expect(r.telemetry?.reasoningTokens).toBe(1_234);
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });

  it("throws ChatError with provider=glm on 401", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    statusToSend = 401;
    responseBody = { error: "unauthorized" };
    const p = new GLMProvider({ baseUrl });
    await expect(p.chat(baseReq)).rejects.toMatchObject({
      provider: "glm",
      status: 401,
    });
    statusToSend = 200;
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });

  it("throws explicit message when GLM_API_KEY is missing", async () => {
    delete process.env["GLM_API_KEY"];
    const p = new GLMProvider({ baseUrl });
    await expect(p.chat(baseReq)).rejects.toThrow(/GLM_API_KEY not set/);
    process.env["GLM_API_KEY"] = "glm-test-key";
  });

  it("does not include the key in error messages", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    statusToSend = 500;
    responseBody = { error: "glmfail" };
    const p = new GLMProvider({ baseUrl });
    const err = await p.chat(baseReq).catch((e) => e);
    expect(String(err).includes("glm-test-key")).toBe(false);
    expect(err.body_excerpt).toContain("glmfail");
    statusToSend = 200;
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });

  it("carries temperature and response_format into the request", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    let body: string | undefined;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        body = Buffer.concat(chunks).toString("utf8");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    await p.chat({
      ...baseReq,
      temperature: 0.2,
      response_format: { type: "json_object" },
    });
    expect(JSON.parse(body ?? "{}").temperature).toBe(0.2);
    expect(JSON.parse(body ?? "{}").response_format).toEqual({
      type: "json_object",
    });
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("reads GLM_BASE_URL when no baseUrl option is given", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    process.env["GLM_BASE_URL"] = baseUrl;
    try {
      const p = new GLMProvider();
      const r = await p.chat(baseReq);
      expect(r.content).toBe("ok-glm");
    } finally {
      delete process.env["GLM_BASE_URL"];
    }
  });

  it("the baseUrl option wins over GLM_BASE_URL", async () => {
    // If the env var wrongly won, the call would go to the discard port
    // and fail instead of reaching the local mock.
    process.env["GLM_API_KEY"] = "glm-test-key";
    process.env["GLM_BASE_URL"] = "http://127.0.0.1:9";
    try {
      const p = new GLMProvider({ baseUrl });
      const r = await p.chat(baseReq);
      expect(r.content).toBe("ok-glm");
    } finally {
      delete process.env["GLM_BASE_URL"];
    }
  });

  it("does not re-issue when the request carried no thinking switch", async () => {
    // thinkingRejected matches this 400, but the caller never asked for
    // a thinking switch — dropping a field the request does not have
    // cannot fix anything, so the failure stands.
    process.env["GLM_API_KEY"] = "glm-test-key";
    let calls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      calls += 1;
      req.resume();
      req.on("end", () => {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "thinking.type 不支持" } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    const err = await p.chat(baseReq).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.telemetry).toMatchObject({ requests: 1 });
    expect(calls).toBe(1);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("does not re-issue a 5xx even when it mentions thinking", async () => {
    // A 5xx is a real outage; re-issuing without the field would just
    // double the cost of the outage.
    process.env["GLM_API_KEY"] = "glm-test-key";
    let calls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      calls += 1;
      req.resume();
      req.on("end", () => {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: { message: "thinking upstream unavailable" },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    const err = await p
      .chat({ ...baseReq, thinking: "disabled" })
      .catch((e) => e);
    expect(err.status).toBe(500);
    expect(err.telemetry).toMatchObject({ requests: 1 });
    expect(calls).toBe(1);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("surfaces the second failure when the re-issued call also fails", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    let calls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      calls += 1;
      req.resume();
      req.on("end", () => {
        res.statusCode = calls === 1 ? 400 : 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(
            calls === 1
              ? { error: { message: "thinking.type 不支持" } }
              : { error: { message: "upstream exploded" } },
          ),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const p = new GLMProvider({ baseUrl: `http://127.0.0.1:${port}` });
    await expect(p.chat({ ...baseReq, thinking: "disabled" })).rejects.toThrow(
      /GLM API 500/,
    );
    expect(calls).toBe(2);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("falls back to a stream when the provider stalls past the headers timeout", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    const s = await stallThenSse(() =>
      sseBody({
        content: "ok-glm",
        usage: { prompt_tokens: 5, completion_tokens: 9 },
      }),
    );
    try {
      const p = new GLMProvider({ baseUrl: s.url });
      const r = await p.chat(baseReq);
      expect(r.content).toBe("ok-glm");
      expect(r.usage).toEqual({ input: 5, output: 9 });
      expect(r.telemetry).toMatchObject({
        requests: 2,
        streams: 1,
        headersTimeoutRetries: 1,
      });
      const streamReq = JSON.parse(s.bodies[1] ?? "{}");
      expect(streamReq.stream).toBe(true);
      // Unlike MiniMax, GLM does not attach stream_options to the
      // re-issued request.
      expect(streamReq).not.toHaveProperty("stream_options");
    } finally {
      await s.close();
    }
  });

  it("throws ChatError with a body excerpt when the response has no content", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    responseBody = { choices: [] };
    const p = new GLMProvider({ baseUrl });
    const err = await p.chat(baseReq).catch((e) => e);
    expect(err.message).toMatch(/missing content/);
    expect(err.provider).toBe("glm");
    expect(err.body_excerpt).toContain("choices");
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });

  it("defaults usage to zero when the response omits it", async () => {
    process.env["GLM_API_KEY"] = "glm-test-key";
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
    };
    const p = new GLMProvider({ baseUrl });
    const r = await p.chat(baseReq);
    expect(r.usage).toEqual({ input: 0, output: 0 });
    expect(r.telemetry?.reasoningTokens).toBe(0);
    responseBody = {
      choices: [
        { message: { content: "ok-glm" }, index: 0, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 18 },
    };
  });
});
