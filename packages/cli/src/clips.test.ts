import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { expect, test, vi } from "vitest";
import { registerClips } from "./clips-command.js";
import { loadEditPlan } from "./edit-plan.js";
import { ffmpeg, parseSrt, renderEdit } from "./edit-render.js";
import { compileShots, registerTake } from "./shot-catalog.js";
import {
  readTakeIndex,
  readShotPlan,
  scaffoldShots,
  writeJson,
  type ShotPlan,
} from "./shot-plan.js";

test("clips generates from structured shot inputs and retains unsent endpoint images for review", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "video-frames-")),
  );
  const exitCode = process.exitCode;
  try {
    await mkdir(path.join(root, "storyboard"));
    await writeFile(
      path.join(root, "storyboard/storyboard.yaml"),
      "project: {width: 160, height: 90, fps: 24}\nscenes: [{id: scene-1, duration: 2}]\n",
    );
    const plan = await scaffoldShots(root, []);
    const generation = {
      seconds: 5,
      first_frame: "start.png",
      action: "Set the cup down before releasing the handle.",
      end_state: "The cup is steady and the hand is clear.",
      last_frame: "end.png",
    };
    await writeFile(path.join(root, "start.png"), "first");
    await writeFile(path.join(root, "end.png"), "last");
    const shot = plan.shots[0]!;
    await writeJson(root, "production/shots.json", {
      ...plan,
      shots: [{ ...shot, generation: { ...generation, end_state: "" } }],
    });
    await expect(readShotPlan(root)).rejects.toThrow(
      "generation.end_state is required",
    );
    await writeJson(root, "production/shots.json", {
      ...plan,
      shots: [{ ...shot, generation }],
    });

    const clip = path.join(root, "clip.mp4");
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=s=160x90:d=1",
      "-c:v",
      "libx264",
      clip,
    ]);
    const bytes = new Uint8Array(await readFile(clip));
    const bodies: { content: unknown[] }[] = [];
    const gatewayBodies: Array<{
      model: string;
      input: { content: unknown[] };
    }> = [];
    let cloudflareDownloads = 0;
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
    vi.stubEnv("MINIMAX_VIDEO_API_KEY", "fake-video-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/ai/run")) {
          gatewayBodies.push(JSON.parse(String(init?.body)));
          return Response.json({
            result: {
              result: {
                task: {
                  id: "cloudflare-task",
                  status: "succeeded",
                  content: {
                    url: "https://video-product.cdn.minimax.io/clip.mp4",
                  },
                },
              },
            },
          });
        }
        if (url === "https://video-product.cdn.minimax.io/clip.mp4") {
          cloudflareDownloads++;
          if (cloudflareDownloads === 1)
            return new Response(null, { status: 503 });
        }
        if (init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)));
          return Response.json({ task_id: "task-1" });
        }
        if (url.includes("/query/"))
          return Response.json({
            task: {
              status: "succeeded",
              content: { url: "https://example.test/clip.mp4" },
            },
          });
        return new Response(bytes);
      }),
    );
    const config = path.join(root, "llm.yaml");
    vi.stubEnv("LL_CONFIG", config);
    const generate = async (model: string) => {
      await writeFile(config, `models: {video: {minimax-h3: ${model}}}\n`);
      const program = new Command();
      registerClips(program);
      await program.parseAsync(["clips", root, "--generate"], { from: "user" });
    };
    await generate("MiniMax-H3");
    await generate("Future-Model");
    await generate("Future-Model");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.content).toEqual([
      {
        type: "text",
        text: `Action: ${generation.action}\nEnd state: ${generation.end_state}`,
      },
      {
        type: "image_url",
        role: "first_frame",
        image_url: { url: "data:image/png;base64,Zmlyc3Q=" },
      },
      {
        type: "image_url",
        role: "last_frame",
        image_url: { url: "data:image/png;base64,bGFzdA==" },
      },
    ]);
    expect(bodies[1]?.content).toEqual(bodies[0]?.content.slice(0, 2));
    const { takes } = await readTakeIndex(root);
    const receipts = await Promise.all(
      takes.map(async (take) =>
        JSON.parse(await readFile(path.join(root, take.source!), "utf8")),
      ),
    );
    expect(receipts).toHaveLength(2);
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lastFrame: "end.png",
          lastFrameMode: "input",
        }),
        expect.objectContaining({
          lastFrame: "end.png",
          lastFrameMode: "review",
        }),
      ]),
    );
    const generateCloudflare = async () => {
      const program = new Command();
      registerClips(program);
      await program.parseAsync(
        ["clips", root, "--generate", "--video-provider", "cloudflare-h3-lite"],
        { from: "user" },
      );
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await generateCloudflare();
    expect(process.exitCode).toBe(1);
    process.exitCode = exitCode;
    await generateCloudflare();
    await generateCloudflare();
    expect(process.exitCode).toBe(exitCode);
    expect(gatewayBodies).toEqual([
      {
        model: "minimax/h3-lite",
        input: {
          content: bodies[0]?.content,
          resolution: "480P",
          ratio: "adaptive",
          duration: 5,
        },
      },
    ]);
    expect(cloudflareDownloads).toBe(2);
    expect((await readTakeIndex(root)).takes).toHaveLength(3);

    await writeFile(
      config,
      `routing:
  clips:
    default: cloudflare-h3-lite
    fallback:
      cloudflare-h3-lite: [minimax-h3]
`,
    );
    const generateFromRoute = async () => {
      const program = new Command();
      registerClips(program);
      await program.parseAsync(
        ["clips", root, "--generate", "--variant", "configured-fallback"],
        { from: "user" },
      );
    };
    vi.stubEnv("CLOUDFLARE_API_TOKEN", undefined);
    await generateFromRoute();
    expect(bodies).toHaveLength(3);
    expect(gatewayBodies).toHaveLength(1);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
    await generateFromRoute();
    expect(bodies).toHaveLength(3);
    expect(gatewayBodies).toHaveLength(1);
    expect((await readTakeIndex(root)).takes).toHaveLength(4);
  } finally {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});

test("independent takes compile to a soundtrack-locked edit with an explicit animatic gate", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "video-clips-test-")),
  );
  try {
    await mkdir(path.join(root, "storyboard"));
    await writeFile(
      path.join(root, "storyboard/storyboard.yaml"),
      "project: {width: 160, height: 90, fps: 24}\nscenes: [{id: scene-09, duration: 2}]\n",
    );
    const plan: ShotPlan = await scaffoldShots(root, ["scene-9"]);
    expect(plan.shots[0]?.scene).toBe("scene-9");
    const shot = plan.shots[0]!;
    shot.motion = true;
    const plate = path.join(root, "plate.mp4");
    const candidate = path.join(root, "actual.mp4");
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=160x90:r=24:d=2",
      "-c:v",
      "libx264",
      plate,
    ]);
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x90:r=24:d=3",
      "-c:v",
      "libx264",
      candidate,
    ]);
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-c:a",
      "pcm_s16le",
      path.join(root, "speech.wav"),
    ]);
    await writeFile(
      path.join(root, "speech.srt"),
      "1\n00:00:00,500 --> 00:00:01,000\nTimed\n",
    );
    plan.soundtrack = { file: "speech.wav", subtitles: "speech.srt" };
    const catalog = await readTakeIndex(root);
    await registerTake(root, plan, catalog, {
      shot: shot.id,
      id: "plate",
      file: "plate.mp4",
      kind: "still",
      status: "animatic",
    });
    await registerTake(root, plan, catalog, {
      shot: shot.id,
      id: "new",
      file: "actual.mp4",
      kind: "generated",
      status: "candidate",
    });
    await expect(compileShots(root, plan, catalog, [], false)).rejects.toThrow(
      "missing approved footage",
    );
    const animatic = await compileShots(root, plan, catalog, [], true);
    expect(animatic.previewOnly).toEqual([shot.id]);
    expect(animatic.cuts[0]?.takes[0]?.file).toMatch(/plate-/);
    await registerTake(root, plan, catalog, {
      shot: shot.id,
      id: "new",
      file: "actual.mp4",
      kind: "generated",
      status: "approved",
      range: { start: 0.5, end: 2.5 },
      keep: { start: 1, end: 2 },
    });
    const joined = await compileShots(root, plan, catalog, [], false);
    expect(joined.previewOnly).toBeUndefined();
    expect(joined.cuts[0]).toMatchObject({
      start: 0.5,
      end: 2.5,
      locked: true,
    });
    await writeJson(root, "edit/plan.json", joined);
    const output = path.join(root, "revision");
    await mkdir(output);
    const result = await renderEdit(
      root,
      await loadEditPlan(root, "edit/plan.json"),
      output,
    );
    expect(result.probe).toMatchObject({ duration: 2, hasAudio: true });
    expect(
      parseSrt(await readFile(path.join(output, "captions.srt"), "utf8")),
    ).toEqual([{ start: 0.5, end: 1, text: "Timed" }]);
    await writeFile(
      path.join(root, catalog.takes.find((take) => take.id === "new")!.file),
      "changed",
    );
    await expect(compileShots(root, plan, catalog, [], false)).rejects.toThrow(
      "take changed",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);
