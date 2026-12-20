import type {
  ChatError,
  ChatRequest,
  ChatResponse,
  Provider,
  ProviderTelemetry,
} from "./provider.js";
import { LLM_TIMEOUT_MS } from "./timeout.js";
import { chatStream, isHeadersTimeout } from "./stream.js";
import { llmFetch } from "./http.js";

export interface OpenAICompatSpec {
  /** Registry/config name — appears in error messages and run records. */
  readonly name: string;
  /** e.g. https://api.deepseek.com — the client posts to `${base}/chat/completions`. */
  readonly baseUrl: string;
  /** Env var holding the Bearer key. */
  readonly keyEnv: string;
  /** Model id — self-contained in the spec, no models.chat lookup. */
  readonly model: string;
}

/** Generic OpenAI-compatible chat client, fully parameterized so a new
 *  provider is a llm.yaml `openai_compat` entry, not code. Headers-timeout
 *  stream fallback included; provider-specific protocol quirks (thinking
 *  retries, native APIs) belong in dedicated classes instead. */
export class OpenAICompatProvider implements Provider {
  readonly name: string;
  private readonly spec: OpenAICompatSpec;

  constructor(spec: OpenAICompatSpec) {
    this.spec = spec;
    this.name = spec.name;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const started = Date.now();
    const telemetry: ProviderTelemetry = {
      requests: 0,
      streams: 0,
      headersTimeoutRetries: 0,
      reasoningTokens: 0,
      durationMs: 0,
    };
    const key = process.env[this.spec.keyEnv];
    if (!key) {
      const err = new Error(
        `${this.spec.keyEnv} not set in environment`,
      ) as ChatError;
      err.provider = this.name;
      throw err;
    }
    const url = `${this.spec.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    };
    const requestBody = {
      model: req.model ?? this.spec.model,
      messages: req.messages,
      ...(req.temperature !== undefined
        ? { temperature: req.temperature }
        : {}),
      ...(req.response_format ? { response_format: req.response_format } : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    };
    let body: string;
    try {
      telemetry.requests += 1;
      const res = await llmFetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        // The header wait is bounded by the shared Agent (see
        // packages/llm/src/http.ts), not by undici's 300 s default.
        // `AbortSignal.timeout` is the outer bound on the whole request.
        signal: AbortSignal.timeout(req.timeoutMs ?? LLM_TIMEOUT_MS),
      });
      if (!res.ok) {
        const excerpt = (await res.text()).slice(0, 200);
        const err = new Error(
          `${this.name} API ${res.status}: ${excerpt.slice(0, 80)}`,
        ) as ChatError;
        err.provider = this.name;
        err.status = res.status;
        err.body_excerpt = excerpt;
        throw err;
      }
      body = await res.text();
    } catch (err) {
      // Keep the wire-level detail with the error: the retry layer
      // accounts for the requests a failed attempt burned, so a
      // discarded request is never invisible.
      if (err !== null && typeof err === "object") {
        (err as ChatError).telemetry = { ...telemetry };
      }
      if (isHeadersTimeout(err)) {
        // Safety net only: with the raised ceiling the header wait no
        // longer expires at 300 s, so this path should be unreachable.
        // If a provider ever does stall that long, re-issue the request as
        // a STREAM, which sends headers immediately — see
        // packages/llm/src/stream.ts.
        telemetry.requests += 1;
        telemetry.streams += 1;
        telemetry.headersTimeoutRetries += 1;
        const streamed = await chatStream({
          url,
          headers,
          body: requestBody,
          timeoutMs: req.timeoutMs ?? LLM_TIMEOUT_MS,
        });
        body = JSON.stringify({
          choices: [{ message: { content: streamed.content } }],
          usage: {
            prompt_tokens: streamed.usage.input,
            completion_tokens: streamed.usage.output,
          },
        });
      } else {
        throw err;
      }
    }
    const parsed = JSON.parse(body) as {
      choices: { message: { content: string } }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };
    const content = parsed.choices[0]?.message.content;
    if (typeof content !== "string") {
      const err = new Error(
        `${this.name} response missing content`,
      ) as ChatError;
      err.provider = this.name;
      err.body_excerpt = body.slice(0, 200);
      err.telemetry = { ...telemetry };
      throw err;
    }
    telemetry.reasoningTokens =
      parsed.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
    telemetry.durationMs = Date.now() - started;
    return {
      content,
      usage: {
        input: parsed.usage?.prompt_tokens ?? 0,
        output: parsed.usage?.completion_tokens ?? 0,
      },
      telemetry,
    };
  }
}
