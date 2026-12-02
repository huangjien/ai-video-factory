import { z } from "zod/v3";
import {
  callStructured,
  extractFencedYaml,
  structuredYamlParser,
  type ChatMessage,
  type Provider,
  type Usage,
} from "@video/llm";
import { buildFallbackPackage, type FallbackInput } from "./fallback.js";
import {
  BILIBILI_TAG_MAX,
  BILIBILI_TAGS_MAX,
  BilibiliPackageSchema,
  type BilibiliPackage,
} from "./schemas.js";
import { buildBilibiliMessages, type BilibiliInput } from "./prompt.js";

/** The agent's tag list is a draft, not a form submission. A tag over
 *  Bilibili's 20-char cap — or an eleventh tag — is a slip the model makes
 *  often enough that rejecting the whole package over it degraded the
 *  nightly lane's English edition to the tagless fallback, which the
 *  uploader then rejects (code 21005). Such tags are dropped and the title
 *  and description the model wrote survive. A tag that is not a string is
 *  a confused answer, not a slip: it is left for the schema to reject. */
const dropUnsubmittableTags = (tags: unknown): unknown => {
  if (!Array.isArray(tags)) return tags;
  if (tags.some((tag) => typeof tag !== "string")) return tags;
  return (tags as string[])
    .filter((tag) => tag.length > 0 && tag.length <= BILIBILI_TAG_MAX)
    .slice(0, BILIBILI_TAGS_MAX);
};

const AgentBilibiliPackageSchema = BilibiliPackageSchema.extend({
  tags: z.preprocess(dropUnsubmittableTags, BilibiliPackageSchema.shape.tags),
});

export class BilibiliError extends Error {
  constructor(
    message: string,
    readonly providerName?: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "BilibiliError";
  }
}

/** Pull the YAML body out of a fenced block, or accept a bare document. */
export function extractYaml(content: string): string {
  return extractFencedYaml(content);
}

export interface CallBilibiliResult {
  bilibili: BilibiliPackage;
  /** Which path produced the package. `fallback` is a degraded but valid
   * package built from the article with no model involved. */
  source: "agent" | "fallback";
  providerName?: string;
  usage?: Usage | undefined;
  /** Human-readable reason the agent path was abandoned, when it was. */
  warning?: string | undefined;
  messages?: ChatMessage[] | undefined;
}

/**
 * Generate the Bilibili package.
 *
 * Unlike `callYouTube`, this NEVER throws for a bad model response: a
 * provider outage, a content filter, malformed YAML, or a schema violation
 * all degrade to `buildFallbackPackage`. The YouTube agent hard-fails on
 * exactly these, which is why packaging it by hand was the only way to ship
 * a video this week. A submission is worth more than a polished title.
 */
export async function callBilibili(
  input: BilibiliInput,
  provider: Provider,
  fallbackProvider?: Provider | null,
  coverReuse?: { youtubeCoverPrompt?: string | undefined },
): Promise<CallBilibiliResult> {
  const messages = buildBilibiliMessages(input);

  const degrade = (
    warning: string,
    providerName?: string,
  ): CallBilibiliResult => {
    const fb = buildFallbackPackage({
      article: input.article,
      ...(input.imageStyle !== undefined
        ? { imageStyle: input.imageStyle }
        : {}),
      ...(coverReuse?.youtubeCoverPrompt !== undefined
        ? { youtubeCoverPrompt: coverReuse.youtubeCoverPrompt }
        : {}),
    });
    return {
      bilibili: fb,
      source: "fallback",
      ...(providerName !== undefined ? { providerName } : {}),
      warning,
    };
  };

  try {
    const r = await callStructured<BilibiliPackage>({
      messages,
      provider,
      fallback: fallbackProvider ?? null,
      parse: structuredYamlParser({
        schema: AgentBilibiliPackageSchema,
        schemaLabel: "Bilibili package schema",
        toError: (message, providerName, cause) =>
          new BilibiliError(message, providerName, cause),
      }),
    });
    return {
      bilibili: r.data,
      source: "agent",
      providerName: r.providerName,
      usage: r.usage,
      messages: r.messages,
    };
  } catch (err) {
    // A provider outage, a content filter, malformed YAML, or a schema
    // violation — all degrade, never throw (the policy that shipped a
    // video when the model typoed).
    if (err instanceof BilibiliError) {
      return degrade(err.message, err.providerName);
    }
    return degrade(`LLM call failed: ${(err as Error).message}`);
  }
}
