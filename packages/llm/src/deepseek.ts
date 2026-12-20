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
import { defaultModel } from "./config.js";

export interface DeepSeekProviderOptions {
  baseUrl?: string | undefined;
  defaultModel?: string | undefined;
}

/** DeepSeek platform (OpenAI-compatible). Served models read
 *  `models.chat.deepseek` from config/llm.yaml — `deepseek-flash`
 *  (DeepSeek-V4.1-Flash) as of 2026-12-20. Pay-as-you-go, billed in CNY
 *  against DEEPSEEK_API_KEY. */
const DEFAULT_BASE = "https://api.deepseek.com";

/** OpenAI-compatible DeepSeek chat client.
 * Endpoint: `${baseUrl}/chat/completions` · Auth: Bearer `DEEPSEEK_API_KEY`
 */
export class DeepSeekProvider implements Provider {
  readonly name = "deepseek";
  private readonly baseUrl: string;
  private readonly defaultModel: string;

  constructor(opts: DeepSeekProviderOptions = {}) {
    this.baseUrl = opts.baseUrl ?? process.env["DEEPSEEK_BASE_URL"] ?? DEFAULT_BASE;
    this.defaultModel = opts.defaultModel ?? defaultModel("chat", "deepseek");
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
    const key = process.env["DEEPSEEK_API_KEY"];
    if (!key) {
      const err = new Error(
        "DEEPSEEK_API_KEY not set in environment",
      ) as ChatError;
      err.provider = this.name;
      throw err;
    }
    const requestBody = {
      model: req.model ?? this.defaultModel,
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
      const res = await llmFetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(requestBody),
        // The header wait is bounded by the shared Agent (see
        // packages/llm/src/http.ts), not by undici's 300 s default.
        // `AbortSignal.timeout` is the outer bound on the whole request.
        signal: AbortSignal.timeout(req.timeoutMs ?? LLM_TIMEOUT_MS),
      });
      if (!res.ok) {
        const excerpt = (await res.text()).slice(0, 200);
        const err = new Error(
          `DeepSeek API ${res.status}: ${excerpt.slice(0, 80)}`,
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
          url: `${this.baseUrl}/chat/completions`,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`,
          },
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
      const err = new Error("DeepSeek response missing content") as ChatError;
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
