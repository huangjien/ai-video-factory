import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
} from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { runAudioAssets } from "./index.js";

const execFileAsync = promisify(execFile);

const originalEarshotBin = process.env.EARSHOT_BIN;
/** Pin auto-resolution away from a locally installed earshot. */
function disableEarshot(): void {
  process.env.EARSHOT_BIN = "";
}
function restoreEarshot(): void {
  if (originalEarshotBin === undefined) delete process.env.EARSHOT_BIN;
  else process.env.EARSHOT_BIN = originalEarshotBin;
}

/**
 * video make --bgm-dir/--sfx-dir wire the FileBasedAudioAssetProvider into
 * the pipeline so real audio from the user's library lands in
 * assets/audio-assets/. Without the flags the mock silent placeholder is
 * written. Guards the regression where BGM ducking mixed 1s of silence
 * because every asset was a mock.
 */

describe("runAudioAssets with bgmDir/sfxDir", () => {
  let dir: string;
  let projectRoot: string;
  let bgmLib: string;
  let sfxLib: string;

  const CONFIG = {
    bgm: "calm",
    sfx: { scene_1: "whoosh", scene_20: "ding" },
  };

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "video-audio-dirs-"));
    projectRoot = path.join(dir, "projects", "fixture");
    bgmLib = path.join(dir, "bgm-lib");
    sfxLib = path.join(dir, "sfx-lib");
    mkdirSync(bgmLib, { recursive: true });
    mkdirSync(sfxLib, { recursive: true });

    // Real (non-silent) WAVs: distinct tones so we can assert byte identity.
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=2",
      path.join(bgmLib, "calm.wav"),
    ]);
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:duration=1",
      path.join(sfxLib, "whoosh.wav"),
    ]);
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=1320:duration=1",
      path.join(sfxLib, "ding.wav"),
    ]);
    writeFileSync(
      path.join(bgmLib, "calm.license.txt"),
      "MIT test fixture",
      "utf8",
    );
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("copies the real BGM from bgmDir (same bytes, license surfaced)", { timeout: 120_000 }, async () => {
    const outputs = await runAudioAssets(projectRoot, CONFIG, {
      bgmDir: bgmLib,
    });
    const outPath = path.join(
      projectRoot,
      "assets",
      "audio-assets",
      "bgm",
      "calm.wav",
    );
    expect(existsSync(outPath)).toBe(true);
    expect(
      readFileSync(outPath).equals(readFileSync(path.join(bgmLib, "calm.wav"))),
    ).toBe(true);
    expect(outputs.join("\n")).toContain("MIT test fixture");

    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=duration",
      "-of",
      "csv=p=0",
      outPath,
    ]);
    expect(parseFloat(stdout.trim())).toBeGreaterThanOrEqual(1.9);
  });

  it("copies real SFX only for the kind whose dir was given; the other stays mock", { timeout: 120_000 }, async () => {
    const root2 = path.join(dir, "projects", "fixture-sfx-only");
    await runAudioAssets(root2, CONFIG, { sfxDir: sfxLib });
    const whoosh = path.join(
      root2,
      "assets",
      "audio-assets",
      "sfx",
      "whoosh.wav",
    );
    const bgm = path.join(root2, "assets", "audio-assets", "bgm", "calm.wav");
    expect(
      readFileSync(whoosh).equals(
        readFileSync(path.join(sfxLib, "whoosh.wav")),
      ),
    ).toBe(true);
    // No bgmDir → BGM is NOT staged. Without a user-supplied library the
    // tag is resolved against `assets/bgm/` at mix time and handed to ffmpeg
    // in place, so nothing is copied (a mock placeholder here would also
    // shadow the real library track).
    expect(existsSync(bgm)).toBe(false);
  });

  it("defaults to mock placeholders when no dirs are given", { timeout: 120_000 }, async () => {
    const root3 = path.join(dir, "projects", "fixture-mock");
    disableEarshot();
    try {
      await runAudioAssets(root3, CONFIG);
    } finally {
      restoreEarshot();
    }
    // BGM is resolved at mix time, not materialised (see above); SFX still
    // falls back to a mock placeholder so the mix has valid audio.
    expect(
      existsSync(path.join(root3, "assets", "audio-assets", "bgm", "calm.wav")),
    ).toBe(false);
    expect(
      readFileSync(
        path.join(root3, "assets", "audio-assets", "sfx", "whoosh.wav"),
      ).byteLength,
    ).toBe(8044);
  });

  it("fails readably when the tag is missing from the given dir", { timeout: 120_000 }, async () => {
    const root4 = path.join(dir, "projects", "fixture-missing");
    await expect(
      runAudioAssets(root4, { bgm: "nonexistent" }, { bgmDir: bgmLib }),
    ).rejects.toThrow(/nonexistent/);
  });
});

/** The generation path: with Cloudflare credentials and no --sfx-dir,
 *  SFX tags go to `elevenlabs/eleven-text-to-sound-v3` through Workers AI
 *  and land as real WAVs. The network hop is stubbed at `globalThis.fetch`
 *  (POST ai/run → audio URL, GET → MP3 bytes); the mp3→wav re-encode runs
 *  the real ffmpeg, exactly like production. */
describe("runAudioAssets with cloudflare-elevenlabs SFX generation", () => {
  let genDir: string;
  let mp3Bytes: Buffer;
  let genSfxLib: string;
  const originalFetch = globalThis.fetch;
  const GEN_CONFIG = {
    bgm: "calm",
    sfx: { scene_1: "whoosh", scene_20: "ding" } as Record<string, string>,
  };

  const calls: { url: string; body?: string }[] = [];
  const fakeFetch = async (
    url: string | URL | globalThis.Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const entry: { url: string; body?: string } = { url: String(url) };
    if (init?.body !== undefined) entry.body = String(init.body);
    calls.push(entry);
    if (calls.length % 2 === 1) {
      return new Response(
        JSON.stringify({ result: { audio: "https://cdn.example/gen.mp3" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      new Blob([
        mp3Bytes.buffer.slice(
          mp3Bytes.byteOffset,
          mp3Bytes.byteOffset + mp3Bytes.byteLength,
        ) as ArrayBuffer,
      ]),
      { status: 200 },
    );
  };

  beforeAll(async () => {
    genDir = mkdtempSync(path.join(tmpdir(), "video-audio-gen-"));
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=1",
      "-c:a",
      "libmp3lame",
      path.join(genDir, "tone.mp3"),
    ]);
    mp3Bytes = readFileSync(path.join(genDir, "tone.mp3"));
    genSfxLib = path.join(genDir, "sfx-lib");
    mkdirSync(genSfxLib, { recursive: true });
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:duration=1",
      path.join(genSfxLib, "whoosh.wav"),
    ]);
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=1320:duration=1",
      path.join(genSfxLib, "ding.wav"),
    ]);
  });

  afterAll(() => {
    rmSync(genDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    calls.length = 0;
  });

  beforeEach(() => {
    disableEarshot();
  });

  it("generates real WAVs through Workers AI when credentials are present", { timeout: 120_000 }, async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
    process.env.CLOUDFLARE_API_TOKEN = "tok";
    globalThis.fetch = fakeFetch as typeof fetch;
    const root = path.join(genDir, "projects", "gen");
    const outputs = await runAudioAssets(root, {
      sfx: { scene_8: "whoosh", scene_19: "ding" },
      sfx_prompts: { whoosh: "A single fast rope whoosh into the night sky" },
    });
    // Two tags → two POSTs (+ two downloads). The prompt override reached
    // the request; the un-prompted tag fell back to its template.
    expect(calls.filter((c) => c.body !== undefined)).toHaveLength(2);
    expect(
      calls.some((c) => c.body?.includes("rope whoosh into the night sky")),
    ).toBe(true);
    expect(
      calls.some((c) => c.body?.includes('"text":"ding sound effect"')),
    ).toBe(true);
    const modelBody = JSON.parse(
      calls.find((c) => c.body !== undefined)!.body!,
    ) as { model: string };
    expect(modelBody.model).toBe("elevenlabs/eleven-text-to-sound-v3");
    const outDir = path.join(root, "assets", "audio-assets", "sfx");
    for (const tag of ["whoosh", "ding"]) {
      const header = readFileSync(path.join(outDir, `${tag}.wav`)).subarray(
        0,
        4,
      );
      expect(header.toString("ascii")).toBe("RIFF");
    }
    expect(outputs.join("\n")).toContain("cloudflare-elevenlabs");
  });

  it("an explicit sfxDir outranks generation — no network calls", { timeout: 120_000 }, async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
    process.env.CLOUDFLARE_API_TOKEN = "tok";
    globalThis.fetch = fakeFetch as typeof fetch;
    const root = path.join(genDir, "projects", "lib-wins");
    await runAudioAssets(root, GEN_CONFIG, { sfxDir: genSfxLib });
    expect(calls).toHaveLength(0);
    expect(
      existsSync(
        path.join(root, "assets", "audio-assets", "sfx", "whoosh.wav"),
      ),
    ).toBe(true);
  });

  it("sfxProvider mock forces placeholders despite credentials", { timeout: 120_000 }, async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
    process.env.CLOUDFLARE_API_TOKEN = "tok";
    globalThis.fetch = fakeFetch as typeof fetch;
    const root = path.join(genDir, "projects", "forced-mock");
    await runAudioAssets(
      root,
      { sfx: { scene_1: "whoosh" } },
      {
        sfxProvider: "mock",
      },
    );
    expect(calls).toHaveLength(0);
    expect(
      readFileSync(
        path.join(root, "assets", "audio-assets", "sfx", "whoosh.wav"),
      ).byteLength,
    ).toBe(8044);
  });
});

describe("runAudioAssets with earshot SFX generation", () => {
  let eDir: string;
  const originalFetch = globalThis.fetch;

  /** Stand-in CLI: records argv, writes the -o file, prints the JSON. */
  function stubEarshot(body: string): string {
    const file = path.join(eDir, "earshot-stub");
    writeFileSync(
      file,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "$EARSHOT_STUB_ARGS"\n${body}`,
      "utf8",
    );
    execFileSync("chmod", ["+x", file]);
    return file;
  }

  beforeAll(() => {
    eDir = mkdtempSync(path.join(tmpdir(), "video-audio-earshot-"));
  });

  afterAll(() => {
    restoreEarshot();
    delete process.env.EARSHOT_STUB_ARGS;
    globalThis.fetch = originalFetch;
    rmSync(eDir, { recursive: true, force: true });
  });

  const OK_BODY = `out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi
done
printf 'RIFFfake-wav' > "$out"
echo '{"sound":"whoosh/sweep","takes":[{"dur_s":0.42,"peak_s":0.3}]}'
`;

  it("auto prefers earshot when its CLI is installed and passes sfx_prompts", { timeout: 120_000 }, async () => {
    const argsLog = path.join(eDir, "args.txt");
    process.env.EARSHOT_BIN = stubEarshot(OK_BODY);
    process.env.EARSHOT_STUB_ARGS = argsLog;
    // Cloudflare is credentialed too: auto must still pick local earshot.
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
    process.env.CLOUDFLARE_API_TOKEN = "tok";
    globalThis.fetch = (() => {
      throw new Error("auto earshot must not hit the network");
    }) as unknown as typeof fetch;
    try {
      const root = path.join(eDir, "projects", "earshot-auto");
      const outputs = await runAudioAssets(root, {
        sfx: { scene_5: "whoosh" },
        sfx_prompts: { whoosh: "a whoosh for a transition, fast" },
      });
      expect(outputs.join("\n")).toContain("earshot:whoosh/sweep");
      expect(
        readFileSync(
          path.join(root, "assets", "audio-assets", "sfx", "whoosh.wav"),
          "utf8",
        ),
      ).toBe("RIFFfake-wav");
      expect(readFileSync(argsLog, "utf8")).toContain(
        "a whoosh for a transition, fast",
      );
    } finally {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.CLOUDFLARE_API_TOKEN;
      globalThis.fetch = originalFetch;
      restoreEarshot();
    }
  });

  it("explicit sfxProvider earshot fails readably when the CLI is missing", { timeout: 120_000 }, async () => {
    process.env.EARSHOT_BIN = "";
    const root = path.join(eDir, "projects", "earshot-missing");
    await expect(
      runAudioAssets(
        root,
        { sfx: { scene_1: "whoosh" } },
        { sfxProvider: "earshot" },
      ),
    ).rejects.toThrow(/needs the earshot CLI/);
  });

  it("sfxDir still outranks earshot", { timeout: 120_000 }, async () => {
    const lib = path.join(eDir, "sfx-lib");
    mkdirSync(lib, { recursive: true });
    writeFileSync(path.join(lib, "whoosh.wav"), "RIFFfrom-lib");
    process.env.EARSHOT_BIN = stubEarshot(OK_BODY);
    try {
      const root = path.join(eDir, "projects", "earshot-lib");
      await runAudioAssets(root, { sfx: { scene_1: "whoosh" } }, { sfxDir: lib });
      expect(
        readFileSync(
          path.join(root, "assets", "audio-assets", "sfx", "whoosh.wav"),
          "utf8",
        ),
      ).toBe("RIFFfrom-lib");
    } finally {
      restoreEarshot();
    }
  });
});
