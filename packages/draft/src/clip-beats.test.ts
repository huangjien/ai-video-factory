import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatRequest, ChatResponse, Provider } from "@video/llm";
import {
  beatCountFor,
  planSceneBeats,
  MAX_BEATS_PER_SCENE,
} from "./clip-beats.js";

function fakeProvider(
  respond: (req: ChatRequest) => string,
): Provider & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  return {
    name: "fake",
    calls,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      calls.push(req);
      return { content: respond(req), usage: { input: 1, output: 1 } };
    },
  };
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "vf-clip-beats-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const BRIEF = "Subject: the man at the counter.\nStyle: watercolor.";

describe("beatCountFor", () => {
  it("covers the scene length in 6s beats", () => {
    expect(beatCountFor(16)).toBe(3);
    expect(beatCountFor(33)).toBe(6);
  });
  it("clamps to [3, MAX]", () => {
    expect(beatCountFor(2)).toBe(3);
    expect(beatCountFor(600)).toBe(MAX_BEATS_PER_SCENE);
    expect(beatCountFor(Number.NaN)).toBe(3);
  });
});

describe("planSceneBeats", () => {
  it("plans one motion line per beat and caches the plan", async () => {
    const provider = fakeProvider(
      () =>
        "Animate ONLY: the man lifts his gaze; everything else stays still.\n" +
        "Animate ONLY: his hand slides two coins across the counter; everything else stays still.\n" +
        "Animate ONLY: dust drifts through the window light; both hold still.",
    );
    const r = await planSceneBeats(
      { brief: BRIEF, durationSec: 16 },
      provider,
      dir,
    );
    expect(r.cacheHit).toBe(false);
    expect(r.beats).toHaveLength(3);
    expect(r.beats[0]).toContain("Animate ONLY:");
    expect(provider.calls).toHaveLength(1);
    const userMsg = provider.calls[0]?.messages.find((m) => m.role === "user");
    expect(userMsg?.content).toContain("plan exactly 3 beats");
    expect(userMsg?.content).toContain(BRIEF.trim());

    const again = await planSceneBeats(
      { brief: BRIEF, durationSec: 16 },
      fakeProvider(() => "should not be called"),
      dir,
    );
    expect(again.cacheHit).toBe(true);
    expect(again.beats).toEqual(r.beats);
    const cacheDir = path.join(dir, "assets", "images", ".clip-beats-cache");
    expect((await readdir(cacheDir)).length).toBe(1);
  });

  it("refuses plans with fewer usable beats than the scene needs", async () => {
    const provider = fakeProvider(() => "Animate ONLY: one lone motion.");
    await expect(
      planSceneBeats({ brief: BRIEF, durationSec: 33 }, provider, dir),
    ).rejects.toThrow(/no usable beats/);
  });
});
