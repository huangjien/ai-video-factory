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
    await expect(
      p.chat({ ...baseReq, thinking: "disabled" }),
    ).rejects.toThrow(/unknown model/);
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
});
