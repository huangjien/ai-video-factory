import { ProviderCallError } from "./provider.js";
import { extractBalancedJson } from "./structured-agent.js";

/**
 * Extract and parse the first balanced JSON object in a provider reply,
 * throwing `Err` with the provider named on either failure. The two
 * messages are pinned by tests: "no JSON object in judge response" and
 * "judge JSON parse failed: …".
 */
export function parseProviderJson<Err extends ProviderCallError>(
  content: string,
  providerName: string,
  Err: new (message: string, providerName: string, cause?: unknown) => Err,
): unknown {
  const json = extractBalancedJson(content);
  if (!json) {
    throw new Err("no JSON object in judge response", providerName);
  }
  try {
    return JSON.parse(json);
  } catch (err) {
    throw new Err(
      `judge JSON parse failed: ${(err as Error).message}`,
      providerName,
      err,
    );
  }
}
