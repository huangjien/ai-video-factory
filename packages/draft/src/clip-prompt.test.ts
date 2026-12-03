import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatRequest, ChatResponse, Provider } from "@video/llm";
import {
  buildClipPromptMessages,
  expandSceneClipPrompt,
  fallbackClipPrompt,
} from "./clip-prompt.js";
import { stylePromptSuffix } from "./image-style.js";

function fakeProvider(
  respond: (req: ChatRequest) => string,
): Provider & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  return {
    name: "fake",
    calls,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      calls.push(req);
      return {
        content: respond(req),
        usage: { input: 1, output: 1 },
      };
    },
  };
}

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "vf-clip-prompt-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const SCENE = {
  id: "scene_1",
  visual: "martha slicing bread behind the counter",
  caption: "一磅黄油",
  narration: "她要了一磅黄油。",
};
const FRAME_PROMPT =
  "Subject: Martha Mitcham—1902 New York—blue dress, white apron.\n" +
  stylePromptSuffix("watercolor");
const CLIP_PROMPT = [
  "Subject: Martha Mitcham in her blue dress and white apron behind the counter.",
  "Action: 0-2s: she sets the knife down; 2-5s: she wraps the butter in wax paper.",
  "Scene and light: the bakery interior holds; window light from camera left stays steady.",
  "Camera: fixed tripod, shallow depth of field, background stays soft.",
  "Style: translucent watercolor illustration, cobalt blue and warm ochre palette.",
  "Negative: deformed limbs, distorted faces, extra fingers, flickering, blur, text, watermark.",
].join("\n");

describe("buildClipPromptMessages", () => {
  it("carries the scene facts, the clip length and the fixed frame prompt", () => {
    const messages = buildClipPromptMessages(SCENE, {
      durationSec: 6,
      framePrompt: FRAME_PROMPT,
    });
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain("Scene ID: scene_1");
    expect(user).toContain("Clip length: 6s");
    expect(user).toContain(
      "Caption (on-screen text — it must stay readable and still): 一磅黄油",
    );
    expect(user).toContain(
      "Visual direction: martha slicing bread behind the counter",
    );
    expect(user).toContain("FIXED first frame");
    expect(user).toContain(FRAME_PROMPT.trim());
  });

  it("normalizes a missing duration to the 5s default", () => {
    const messages = buildClipPromptMessages(SCENE, {
      durationSec: Number.NaN,
      framePrompt: FRAME_PROMPT,
    });
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain("Clip length: 5s");
  });
});

describe("expandSceneClipPrompt", () => {
  it("expands via the provider, writes the cache + auditable sidecar", async () => {
    const provider = fakeProvider(() => CLIP_PROMPT);
    const r = await expandSceneClipPrompt(SCENE, provider, dir, 1, {
      durationSec: 5,
      framePrompt: FRAME_PROMPT,
    });
    expect(r.cacheHit).toBe(false);
    expect(r.prompt).toContain("wraps the butter");
    expect(provider.calls).toHaveLength(1);

    const sidecar = await readFile(
      path.join(dir, "assets", "images", "scene_1.clip.prompt.txt"),
      "utf8",
    );
    expect(sidecar).toBe(r.prompt);
  });

  it("second identical call is a cache hit with zero provider calls", async () => {
    const provider = fakeProvider(() => "should not be called");
    const r = await expandSceneClipPrompt(SCENE, provider, dir, 1, {
      durationSec: 5,
      framePrompt: FRAME_PROMPT,
    });
    expect(r.cacheHit).toBe(true);
    expect(r.prompt).toContain("wraps the butter");
    expect(provider.calls).toHaveLength(0);
  });

  it("a regenerated frame prompt is a cache miss (the clip follows the frame)", async () => {
    const provider = fakeProvider(() => CLIP_PROMPT + " recomposed");
    const r = await expandSceneClipPrompt(SCENE, provider, dir, 1, {
      durationSec: 5,
      framePrompt: FRAME_PROMPT + " with a rearranged shelf",
    });
    expect(r.cacheHit).toBe(false);
    expect(r.prompt).toContain("recomposed");
  });

  it("a different clip length is a cache miss (the timeline must fit it)", async () => {
    const provider = fakeProvider(() => CLIP_PROMPT + " longer");
    const r = await expandSceneClipPrompt(SCENE, provider, dir, 1, {
      durationSec: 10,
      framePrompt: FRAME_PROMPT,
    });
    expect(r.cacheHit).toBe(false);
  });

  it("refuses an expansion that came back empty", async () => {
    // A truncated reasoning reply leaves nothing usable: a clip prompt
    // with no motion description would waste a video-generation spend.
    const provider = fakeProvider(() => "<think>the subject should move and");
    await expect(
      expandSceneClipPrompt(
        { ...SCENE, visual: "an empty bakery at dawn" },
        provider,
        dir,
        2,
        {
          durationSec: 5,
          framePrompt: FRAME_PROMPT,
        },
      ),
    ).rejects.toThrow(/no prompt/);
  });
});

describe("fallbackClipPrompt", () => {
  it("carries the visual, the timeline bound and the negative line", () => {
    const p = fallbackClipPrompt(SCENE.visual, 8);
    expect(p).toContain(SCENE.visual);
    expect(p).toContain("0-8s");
    expect(p).toContain("Negative:");
  });
});
