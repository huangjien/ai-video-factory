import { describe, expect, it } from "vitest";
import { parseProviderJson } from "./factory.js";
import { ProviderCallError } from "./provider.js";

class ProbeError extends ProviderCallError {
  constructor(message: string, providerName: string, cause?: unknown) {
    super(message, providerName, cause);
    this.name = "ProbeError";
  }
}

describe("parseProviderJson", () => {
  it("parses the first balanced JSON object", () => {
    expect(parseProviderJson('noise {"a":1} tail', "glm", ProbeError)).toEqual({
      a: 1,
    });
  });

  it("throws the pinned no-JSON message with the provider named", () => {
    expect(() => parseProviderJson("no object here", "glm", ProbeError)).toThrow(
      /no JSON object in judge response/,
    );
  });

  it("throws the pinned parse-failure message carrying the cause", () => {
    try {
      parseProviderJson('{"a": 1,}', "minimax", ProbeError);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).name).toBe("ProbeError");
      expect((err as Error).message).toMatch(/judge JSON parse failed/);
      expect((err as ProbeError).providerName).toBe("minimax");
      expect((err as ProbeError).cause).toBeInstanceOf(Error);
    }
  });
});
