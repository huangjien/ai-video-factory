import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EarshotSfxProvider,
  earshotBinary,
  parseEarshotResult,
} from "./earshot.js";

/** A stand-in for the earshot CLI: records its argv, writes the -o file
 *  and prints the JSON result `earshot make --json` prints. */
function stubBinary(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}`, "utf8");
  chmodSync(file, 0o755);
  return file;
}

const OK_STUB = `
printf '%s\\n' "$@" > "$EARSHOT_STUB_ARGS"
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi
done
printf 'RIFFfake-wav' > "$out"
echo '{"sound":"whoosh/sweep","takes":[{"dur_s":0.42,"peak_s":0.3}]}'
`;

describe("EarshotSfxProvider", () => {
  let dir: string;
  let argsLog: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "earshot-provider-"));
    argsLog = path.join(dir, "args.txt");
    process.env.EARSHOT_STUB_ARGS = argsLog;
  });

  afterAll(() => {
    delete process.env.EARSHOT_STUB_ARGS;
    rmSync(dir, { recursive: true, force: true });
  });

  it("renders a WAV through the CLI, passing the prompt words", async () => {
    const binary = stubBinary(dir, "earshot-ok", OK_STUB);
    const provider = new EarshotSfxProvider({ binary, seed: 2 });
    const result = await provider.pickSoundEffect({
      tag: "whoosh",
      prompt: "a whoosh for a transition, fast, wide",
    });
    expect(Buffer.from(result.bytes).toString("utf8")).toBe("RIFFfake-wav");
    expect(result.contentType).toBe("audio/wav");
    expect(result.durationSec).toBe(0.42);
    expect(result.source).toBe("earshot:whoosh/sweep");
    expect(result.license).toContain("earshot");
    const args = readFileSync(argsLog, "utf8").trim().split("\n");
    expect(args.slice(0, 3)).toEqual([
      "make",
      "a whoosh for a transition, fast, wide",
      "-o",
    ]);
    expect(args).toContain("--json");
    expect(args.slice(args.indexOf("--seed"), args.indexOf("--seed") + 2)).toEqual([
      "--seed",
      "2",
    ]);
  });

  it("falls back to the tag when no prompt is given", async () => {
    const binary = stubBinary(dir, "earshot-tag", OK_STUB);
    await new EarshotSfxProvider({ binary }).pickSoundEffect({ tag: "ding" });
    const args = readFileSync(argsLog, "utf8").trim().split("\n");
    expect(args[1]).toBe("ding");
  });

  it("reports a failing CLI as an AudioAssetError", async () => {
    const binary = stubBinary(dir, "earshot-fail", "echo boom >&2\nexit 3\n");
    await expect(
      new EarshotSfxProvider({ binary }).pickSoundEffect({ tag: "whoosh" }),
    ).rejects.toThrow(/earshot failed/);
  });

  it("refuses BGM requests — earshot has no music", async () => {
    const binary = stubBinary(dir, "earshot-bgm", OK_STUB);
    await expect(
      new EarshotSfxProvider({ binary }).pickBackgroundMusic({ tag: "calm" }),
    ).rejects.toThrow(/sound effects only/);
  });

  it("parses a malformed result without failing the render", () => {
    expect(parseEarshotResult("not json")).toEqual({
      sound: "unknown",
      durationSec: null,
    });
    expect(parseEarshotResult('{"sound":"x"}')).toEqual({
      sound: "x",
      durationSec: null,
    });
  });
});

describe("earshotBinary", () => {
  it("returns null when EARSHOT_BIN is set to an empty string", () => {
    const previous = process.env.EARSHOT_BIN;
    process.env.EARSHOT_BIN = "";
    try {
      expect(earshotBinary()).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.EARSHOT_BIN;
      else process.env.EARSHOT_BIN = previous;
    }
  });

  it("returns the explicit binary when EARSHOT_BIN points at it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "earshot-bin-"));
    const binary = stubBinary(dir, "earshot", OK_STUB);
    const previous = process.env.EARSHOT_BIN;
    process.env.EARSHOT_BIN = binary;
    try {
      expect(earshotBinary()).toBe(binary);
    } finally {
      if (previous === undefined) delete process.env.EARSHOT_BIN;
      else process.env.EARSHOT_BIN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
